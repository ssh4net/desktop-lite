import { Repository } from '../../../models/repository'
import {
  computeLogarithmicIntervalMs,
  ILaneSyncConfig,
  isRepositoryBackgroundSyncDisabled,
  ISyncSettings,
  StorageLane,
} from '../../../models/sync-settings'
import {
  classifyPathsWithOS,
  resolveRepositoryStorageLane,
} from '../../storage-classification'
import { RepositorySyncMetadataStore } from './repository-sync-metadata'

export interface ISyncJobContext {
  readonly repository: Repository
  readonly lane: StorageLane
  readonly laneConfig: ILaneSyncConfig
  readonly forced: boolean
  readonly isSelected: boolean
  readonly lastFetchAt: number | null
  readonly signal?: AbortSignal
}

export interface ISyncQueueEntry {
  readonly repository: Repository
  readonly lane: StorageLane
  readonly isSelected: boolean
  readonly isSyncing: boolean
  readonly forced: boolean
  readonly lastStatusAt: number | null
  readonly lastFetchAt: number | null
  readonly nextDueAt: number
  readonly lastError: string | null
  readonly consecutiveFailures: number
}

/** How frequently the lightweight scheduler loop checks for due repositories. */
const SchedulerTickIntervalMs = 15_000

/** Short initial grace delay after startup so the active repo opens first. */
const StartupGraceDelayMs = 4_000

/**
 * Resilient two-lane background repository sync scheduler.
 *
 * Replaces the fragile serial `RepositoryIndicatorUpdater` loop with:
 * - Independent `local` and `network` (SMB/NFS) concurrency lanes so slow or
 *   stalled network shares never head-of-line block local SSD repositories.
 * - Per-repository error containment (`try/catch/finally`) so one failing or
 *   offline repo can never kill the scheduler.
 * - Logarithmic idle-decay intervals (from `minIntervalMinutes` up to
 *   `maxIntervalMinutes`) persisted across restarts so idle repos are still
 *   guaranteed to be checked regularly.
 * - Optional unfocused continuation (with configurable slowdown multiplier).
 * - Automatic yielding of background network jobs while the user is actively
 *   refreshing a foreground network repository.
 */
export class RepositorySyncScheduler {
  private running = false
  private pauseCount = 0
  private startedAt = Date.now()
  private appFocused = true
  private tickTimerId: number | null = null
  private startupTimerId: number | null = null
  private foregroundNetworkOps = 0

  private readonly activeLocal = new Set<number>()
  private readonly activeNetwork = new Set<number>()
  private readonly forcedRepoIds = new Set<number>()

  public constructor(
    private readonly getRepositories: () => ReadonlyArray<Repository>,
    private readonly getSelectedRepositoryId: () => number | null,
    private readonly getSettings: () => ISyncSettings,
    private readonly metadata: RepositorySyncMetadataStore,
    private readonly syncRepository: (ctx: ISyncJobContext) => Promise<void>,
    private readonly onSyncFailure?: () => void
  ) {}

  public start(): void {
    if (this.running) {
      return
    }
    this.running = true
    this.startedAt = Date.now()
    log.debug('[RepositorySyncScheduler] Starting')

    this.startupTimerId = window.setTimeout(() => {
      this.startupTimerId = null
      if (!this.running) {
        return
      }
      this.scheduleTick()
      void this.pump()
    }, StartupGraceDelayMs)
  }

  public stop(): void {
    if (!this.running) {
      return
    }
    log.debug('[RepositorySyncScheduler] Stopping')
    this.running = false
    if (this.startupTimerId !== null) {
      window.clearTimeout(this.startupTimerId)
      this.startupTimerId = null
    }
    if (this.tickTimerId !== null) {
      window.clearInterval(this.tickTimerId)
      this.tickTimerId = null
    }
    this.forcedRepoIds.clear()
  }

  public pause(): void {
    this.pauseCount++
    log.debug(`[RepositorySyncScheduler] Paused (depth=${this.pauseCount})`)
  }

  public resume(): void {
    this.pauseCount = Math.max(0, this.pauseCount - 1)
    log.debug(`[RepositorySyncScheduler] Resumed (depth=${this.pauseCount})`)
    if (this.running && this.pauseCount === 0) {
      void this.pump()
    }
  }

  public get isPaused(): boolean {
    return this.pauseCount > 0
  }

  public setAppFocused(focused: boolean): void {
    this.appFocused = focused
    if (this.running && focused) {
      void this.pump()
    }
  }

  /**
   * Notify the scheduler that a foreground network-lane operation started or
   * ended, so background network jobs yield to interactive user actions.
   */
  public beginForegroundNetworkWork(): () => void {
    this.foregroundNetworkOps++
    let ended = false
    return () => {
      if (ended) {
        return
      }
      ended = true
      this.foregroundNetworkOps = Math.max(0, this.foregroundNetworkOps - 1)
      if (this.running && this.foregroundNetworkOps === 0) {
        void this.pump()
      }
    }
  }

  /** Queue an immediate forced sync pass for all added repositories. */
  public refreshAllNow(): void {
    const repos = this.getRepositories()
    for (const repo of repos) {
      this.forcedRepoIds.add(repo.id)
      this.metadata.clearBackoff(repo.path)
    }
    if (this.running) {
      void this.pump()
    }
  }

  /** Queue an immediate forced sync for one specific repository. */
  public refreshRepositoryNow(repository: Repository): void {
    this.forcedRepoIds.add(repository.id)
    this.metadata.clearBackoff(repository.path)
    if (this.running) {
      void this.pump()
    }
  }

  /** Trigger a scheduler check immediately (e.g., after settings or repo list change). */
  public notifyChanged(): void {
    if (this.running) {
      void this.pump()
    }
  }

  public isRepositorySyncing(repositoryId: number): boolean {
    return (
      this.activeLocal.has(repositoryId) || this.activeNetwork.has(repositoryId)
    )
  }

  /** Return a live sorted snapshot of all tracked repositories and their next due times. */
  public getQueueSnapshot(now = Date.now()): ReadonlyArray<ISyncQueueEntry> {
    const settings = this.getSettings()
    const selectedId = this.getSelectedRepositoryId()
    const repos = this.getRepositories()

    const entries: ISyncQueueEntry[] = repos.map(repository => {
      const { lane } = resolveRepositoryStorageLane(repository.path, settings)
      const record = this.metadata.get(repository.path)
      return {
        repository,
        lane,
        isSelected: selectedId === repository.id,
        isSyncing: this.isRepositorySyncing(repository.id),
        forced: this.forcedRepoIds.has(repository.id),
        lastStatusAt: record.lastStatusAt,
        lastFetchAt: record.lastFetchAt,
        nextDueAt: this.getNextDueTimestamp(repository, now),
        lastError: record.lastError,
        consecutiveFailures: record.consecutiveFailures,
      }
    })

    entries.sort((a, b) => {
      if (a.isSyncing !== b.isSyncing) {
        return a.isSyncing ? -1 : 1
      }
      if (a.forced !== b.forced) {
        return a.forced ? -1 : 1
      }
      return a.nextDueAt - b.nextDueAt
    })

    return entries
  }

  private scheduleTick(): void {
    if (this.tickTimerId !== null) {
      return
    }
    this.tickTimerId = window.setInterval(() => {
      void this.pump()
    }, SchedulerTickIntervalMs)
  }

  /**
   * Compute when a repository is next due for a background sync check (ms epoch).
   */
  public getNextDueTimestamp(repository: Repository, now = Date.now()): number {
    if (this.forcedRepoIds.has(repository.id)) {
      return 0
    }

    const settings = this.getSettings()
    if (isRepositoryBackgroundSyncDisabled(repository.path, settings)) {
      return Number.MAX_SAFE_INTEGER
    }
    const { lane } = resolveRepositoryStorageLane(repository.path, settings)
    const laneConfig =
      lane === 'network' ? settings.networkLane : settings.localLane
    const record = this.metadata.get(repository.path)

    // Respect transient failure backoff so offline SMB shares aren't spammed
    if (record.nextRetryAt !== null && record.nextRetryAt > now) {
      return record.nextRetryAt
    }

    const selectedId = this.getSelectedRepositoryId()
    const isSelected = selectedId === repository.id

    const lastCheck = record.lastStatusAt
    if (lastCheck === null) {
      // Do not immediately ambush the currently selected repo right after
      // launch while `_selectRepository` is refreshing it and the user may be
      // committing/pushing. Non-selected repos remain due right away.
      if (isSelected) {
        return this.startedAt + laneConfig.minIntervalMinutes * 60_000
      }
      return 0
    }
    const idleMs = isSelected
      ? 0
      : record.lastFocusedAt !== null
      ? Math.max(0, now - record.lastFocusedAt)
      : // Unknown focus history: treat as 24h idle rather than 0 or infinity
        24 * 60 * 60_000

    const multiplier =
      !this.appFocused && settings.syncWhenUnfocused
        ? settings.unfocusedMultiplier
        : 1

    const intervalMs = computeLogarithmicIntervalMs(
      laneConfig,
      idleMs,
      multiplier
    )
    return lastCheck + intervalMs
  }

  private async pump(): Promise<void> {
    if (!this.running || this.pauseCount > 0) {
      return
    }

    const settings = this.getSettings()
    if (
      !this.appFocused &&
      !settings.syncWhenUnfocused &&
      this.forcedRepoIds.size === 0
    ) {
      return
    }

    const repos = this.getRepositories()
    if (repos.length === 0) {
      return
    }

    // Ensure OS mount detection is populated for any newly added repos
    await classifyPathsWithOS(repos.map(r => r.path))
    if (!this.running || this.pauseCount > 0) {
      return
    }

    const now = Date.now()
    const localCandidates: Array<{ repo: Repository; overdueMs: number }> = []
    const networkCandidates: Array<{ repo: Repository; overdueMs: number }> = []

    for (const repo of repos) {
      if (repo.missing) {
        continue
      }
      if (
        !this.forcedRepoIds.has(repo.id) &&
        isRepositoryBackgroundSyncDisabled(repo.path, settings)
      ) {
        continue
      }
      if (this.activeLocal.has(repo.id) || this.activeNetwork.has(repo.id)) {
        continue
      }

      const dueAt = this.getNextDueTimestamp(repo, now)
      if (dueAt > now) {
        continue
      }

      const { lane } = resolveRepositoryStorageLane(repo.path, settings)
      const overdueMs = this.forcedRepoIds.has(repo.id)
        ? Number.MAX_SAFE_INTEGER
        : now - dueAt

      if (lane === 'network') {
        networkCandidates.push({ repo, overdueMs })
      } else {
        localCandidates.push({ repo, overdueMs })
      }
    }

    // Most overdue first so no repository can ever starve
    localCandidates.sort((a, b) => b.overdueMs - a.overdueMs)
    networkCandidates.sort((a, b) => b.overdueMs - a.overdueMs)

    for (const candidate of localCandidates) {
      if (this.activeLocal.size >= settings.localLane.concurrency) {
        break
      }
      this.dispatch(candidate.repo, 'local', settings.localLane)
    }

    if (this.foregroundNetworkOps === 0) {
      for (const candidate of networkCandidates) {
        if (this.activeNetwork.size >= settings.networkLane.concurrency) {
          break
        }
        this.dispatch(candidate.repo, 'network', settings.networkLane)
      }
    }
  }

  private dispatch(
    repository: Repository,
    lane: StorageLane,
    laneConfig: ILaneSyncConfig
  ): void {
    const activeSet = lane === 'network' ? this.activeNetwork : this.activeLocal
    const forced = this.forcedRepoIds.delete(repository.id)
    activeSet.add(repository.id)

    const record = this.metadata.get(repository.path)
    const isSelected = this.getSelectedRepositoryId() === repository.id

    const jobAbort = new AbortController()
    const ctx: ISyncJobContext = {
      repository,
      lane,
      laneConfig,
      forced,
      isSelected,
      lastFetchAt: record.lastFetchAt,
      signal: jobAbort.signal,
    }

    // Hard safety-net deadline so no stalled inner operation can ever wedge a
    // lane concurrency slot permanently.
    const hardTimeoutMs =
      (laneConfig.statusTimeoutSeconds + laneConfig.fetchTimeoutSeconds + 60) *
      1000
    let watchdogTimerId: number | null = null
    const watchdogPromise = new Promise<never>((_, reject) => {
      watchdogTimerId = window.setTimeout(() => {
        jobAbort.abort()
        reject(
          new Error(
            `Sync watchdog timed out after ${Math.round(
              hardTimeoutMs / 1000
            )}s`
          )
        )
      }, hardTimeoutMs)
    })

    // Strict per-repository error containment: one failure can NEVER kill the scheduler.
    Promise.race([this.syncRepository(ctx), watchdogPromise])
      .catch(err => {
        const message =
          err instanceof Error
            ? err.message
            : typeof err === 'string'
            ? err
            : 'Unknown sync error'
        log.warn(
          `[RepositorySyncScheduler] Sync failed for '${repository.name}' (${lane} lane): ${message}`
        )
        this.metadata.recordFailure(repository.path, message)
        this.onSyncFailure?.()
      })
      .finally(() => {
        if (watchdogTimerId !== null) {
          window.clearTimeout(watchdogTimerId)
          watchdogTimerId = null
        }
        activeSet.delete(repository.id)
        if (this.running) {
          // Immediately pump next due repository in this lane
          void this.pump()
        }
      })
  }
}
