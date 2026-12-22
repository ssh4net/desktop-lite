import { getObject, setObject } from '../lib/local-storage'

export type StorageLane = 'local' | 'network'

export type RepositoryStorageOverride =
  | 'auto'
  | 'local'
  | 'local-normal'
  | 'network'
  | 'manual'

export type StorageResolutionReason =
  | 'repo-override'
  | 'user-rule'
  | 'auto-detected'
  | 'default'

export interface IResolvedStorageLane {
  readonly lane: StorageLane
  readonly reason: StorageResolutionReason
  readonly detail: string
}

export interface ILaneSyncConfig {
  /** Minimum update interval when active / recently focused (minutes). */
  readonly minIntervalMinutes: number
  /** Maximum update interval cap after long idle periods (minutes). */
  readonly maxIntervalMinutes: number
  /** Idle age scale in minutes controlling logarithmic curve growth. */
  readonly idleScaleMinutes: number
  /** Max concurrent background repository updates in this lane. */
  readonly concurrency: number
  /** Timeout for background `git status` commands (seconds). */
  readonly statusTimeoutSeconds: number
  /** Timeout for background `git fetch` / `ls-remote` commands (seconds). */
  readonly fetchTimeoutSeconds: number
}

export interface ISyncSettings {
  readonly localLane: ILaneSyncConfig
  readonly networkLane: ILaneSyncConfig
  /**
   * Path or drive prefixes explicitly treated as Network / Slow mounts
   * (e.g. `W:\`, `\\nas\work`, `/mnt/nas`, `/Volumes/Share`).
   */
  readonly networkMountPaths: ReadonlyArray<string>
  /**
   * Path or drive prefixes explicitly treated as Local disks (overrides
   * OS auto-detection).
   */
  readonly localDiskPaths: ReadonlyArray<string>
  /**
   * Optional per-repository overrides keyed by normalized repository path.
   */
  readonly repositoryOverrides: Readonly<
    Record<string, RepositoryStorageOverride>
  >
  /** Keep background sync running when the application window is unfocused. */
  readonly syncWhenUnfocused: boolean
  /** Multiplier applied to intervals while unfocused (1.0 = no slowdown). */
  readonly unfocusedMultiplier: number
  /**
   * Use lightweight `git ls-remote` pre-check before `git fetch` on Network
   * mounts so unchanged remotes don't trigger heavy SMB pack/ref I/O.
   */
  readonly useLsRemotePreCheckOnNetwork: boolean
  /**
   * Use `--untracked-files=normal` instead of `--untracked-files=all` on
   * Network mounts (default false to match standard GitHub Desktop).
   */
  readonly useNormalUntrackedOnNetwork: boolean
  /**
   * Allow foreground refreshes to update `.git/index` stat cache (omits
   * `--no-optional-locks`) so subsequent SMB `git status` runs stay fast.
   */
  readonly refreshIndexCacheOnForeground: boolean
  /**
   * Omit `--recurse-submodules=on-demand` during background `git fetch` so
   * repositories with multi-GB precompiled submodules (e.g. Blender) stay fast.
   */
  readonly skipSubmoduleFetchInBackground: boolean
}

const SyncSettingsStorageKey = 'sync-settings-v1'

export const DEFAULT_LOCAL_LANE_CONFIG: ILaneSyncConfig = {
  minIntervalMinutes: 5,
  maxIntervalMinutes: 240,
  idleScaleMinutes: 60,
  concurrency: 2,
  statusTimeoutSeconds: 30,
  fetchTimeoutSeconds: 45,
}

export const DEFAULT_NETWORK_LANE_CONFIG: ILaneSyncConfig = {
  minIntervalMinutes: 15,
  maxIntervalMinutes: 360,
  idleScaleMinutes: 60,
  concurrency: 1,
  statusTimeoutSeconds: 30,
  fetchTimeoutSeconds: 90,
}

export const DEFAULT_SYNC_SETTINGS: ISyncSettings = {
  localLane: DEFAULT_LOCAL_LANE_CONFIG,
  networkLane: DEFAULT_NETWORK_LANE_CONFIG,
  networkMountPaths: [],
  localDiskPaths: [],
  repositoryOverrides: {},
  syncWhenUnfocused: true,
  unfocusedMultiplier: 1.5,
  useLsRemotePreCheckOnNetwork: true,
  useNormalUntrackedOnNetwork: false,
  refreshIndexCacheOnForeground: true,
  skipSubmoduleFetchInBackground: false,
}

function clampInt(
  value: unknown,
  fallback: number,
  min: number,
  max: number
): number {
  const num = typeof value === 'number' ? value : Number(value)
  if (!Number.isFinite(num)) {
    return fallback
  }
  return Math.max(min, Math.min(max, Math.round(num)))
}

function clampFloat(
  value: unknown,
  fallback: number,
  min: number,
  max: number
): number {
  const num = typeof value === 'number' ? value : Number(value)
  if (!Number.isFinite(num)) {
    return fallback
  }
  return Math.max(min, Math.min(max, num))
}

function sanitizeLaneConfig(
  raw: Partial<ILaneSyncConfig> | undefined,
  defaults: ILaneSyncConfig
): ILaneSyncConfig {
  const minIntervalMinutes = clampInt(
    raw?.minIntervalMinutes,
    defaults.minIntervalMinutes,
    1,
    24 * 60
  )
  const maxIntervalMinutes = clampInt(
    raw?.maxIntervalMinutes,
    defaults.maxIntervalMinutes,
    minIntervalMinutes,
    7 * 24 * 60
  )
  const idleScaleMinutes = clampInt(
    raw?.idleScaleMinutes,
    defaults.idleScaleMinutes,
    5,
    7 * 24 * 60
  )
  const concurrency = clampInt(raw?.concurrency, defaults.concurrency, 1, 8)
  const statusTimeoutSeconds = clampInt(
    raw?.statusTimeoutSeconds,
    defaults.statusTimeoutSeconds,
    5,
    600
  )
  const fetchTimeoutSeconds = clampInt(
    raw?.fetchTimeoutSeconds,
    defaults.fetchTimeoutSeconds,
    10,
    600
  )

  return {
    minIntervalMinutes,
    maxIntervalMinutes,
    idleScaleMinutes,
    concurrency,
    statusTimeoutSeconds,
    fetchTimeoutSeconds,
  }
}

function sanitizePathList(raw: unknown): ReadonlyArray<string> {
  if (!Array.isArray(raw)) {
    return []
  }
  const seen = new Set<string>()
  const out: string[] = []
  for (const item of raw) {
    if (typeof item !== 'string') {
      continue
    }
    const trimmed = item.trim()
    if (!trimmed) {
      continue
    }
    const key = normalizePathForMatching(trimmed)
    if (!seen.has(key)) {
      seen.add(key)
      out.push(trimmed)
    }
  }
  return out
}

function sanitizeOverrides(
  raw: unknown
): Readonly<Record<string, RepositoryStorageOverride>> {
  if (raw === null || typeof raw !== 'object') {
    return {}
  }
  const out: Record<string, RepositoryStorageOverride> = {}
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (
      v === 'auto' ||
      v === 'local' ||
      v === 'local-normal' ||
      v === 'network' ||
      v === 'manual'
    ) {
      const key = normalizePathForMatching(k)
      if (key.length > 0 && v !== 'auto') {
        out[key] = v
      }
    }
  }
  return out
}

export function sanitizeSyncSettings(
  raw: Partial<ISyncSettings> | undefined
): ISyncSettings {
  return {
    localLane: sanitizeLaneConfig(raw?.localLane, DEFAULT_LOCAL_LANE_CONFIG),
    networkLane: sanitizeLaneConfig(
      raw?.networkLane,
      DEFAULT_NETWORK_LANE_CONFIG
    ),
    networkMountPaths: sanitizePathList(raw?.networkMountPaths),
    localDiskPaths: sanitizePathList(raw?.localDiskPaths),
    repositoryOverrides: sanitizeOverrides(raw?.repositoryOverrides),
    syncWhenUnfocused:
      typeof raw?.syncWhenUnfocused === 'boolean'
        ? raw.syncWhenUnfocused
        : DEFAULT_SYNC_SETTINGS.syncWhenUnfocused,
    unfocusedMultiplier: clampFloat(
      raw?.unfocusedMultiplier,
      DEFAULT_SYNC_SETTINGS.unfocusedMultiplier,
      1,
      5
    ),
    useLsRemotePreCheckOnNetwork:
      typeof raw?.useLsRemotePreCheckOnNetwork === 'boolean'
        ? raw.useLsRemotePreCheckOnNetwork
        : DEFAULT_SYNC_SETTINGS.useLsRemotePreCheckOnNetwork,
    useNormalUntrackedOnNetwork:
      typeof raw?.useNormalUntrackedOnNetwork === 'boolean'
        ? raw.useNormalUntrackedOnNetwork
        : DEFAULT_SYNC_SETTINGS.useNormalUntrackedOnNetwork,
    refreshIndexCacheOnForeground:
      typeof raw?.refreshIndexCacheOnForeground === 'boolean'
        ? raw.refreshIndexCacheOnForeground
        : DEFAULT_SYNC_SETTINGS.refreshIndexCacheOnForeground,
    skipSubmoduleFetchInBackground:
      typeof raw?.skipSubmoduleFetchInBackground === 'boolean'
        ? raw.skipSubmoduleFetchInBackground
        : DEFAULT_SYNC_SETTINGS.skipSubmoduleFetchInBackground,
  }
}

export function loadSyncSettings(): ISyncSettings {
  try {
    const raw = getObject<Partial<ISyncSettings>>(SyncSettingsStorageKey)
    return sanitizeSyncSettings(raw)
  } catch {
    return DEFAULT_SYNC_SETTINGS
  }
}

export function saveSyncSettings(settings: ISyncSettings): ISyncSettings {
  const sanitized = sanitizeSyncSettings(settings)
  try {
    setObject(SyncSettingsStorageKey, sanitized)
  } catch (e) {
    log.error('Failed to persist sync settings', e)
  }
  return sanitized
}

/**
 * Normalize a path or prefix for cross-platform prefix matching:
 * - Converts backslashes to forward slashes
 * - Collapses redundant trailing slashes (keeping root `/` or UNC `//host/share`)
 * - Lowercases Windows drive paths and UNC paths (and all paths on win32)
 */
export function normalizePathForMatching(rawPath: string): string {
  const trimmed = rawPath.trim()
  if (trimmed.length === 0) {
    return ''
  }

  let normalized = trimmed.replace(/\\/g, '/')
  const isUnc = normalized.startsWith('//')
  const isDrivePath = /^[a-zA-Z]:/.test(normalized)

  if (isUnc) {
    normalized = '//' + normalized.slice(2).replace(/\/+/g, '/')
  } else {
    normalized = normalized.replace(/\/+/g, '/')
  }

  // Strip trailing slash unless it's `/` or `X:/`
  if (normalized.length > 1 && normalized.endsWith('/')) {
    if (!(isDrivePath && normalized.length === 3)) {
      normalized = normalized.replace(/\/+$/, '')
    }
  }

  // Normalize bare drive letter `W:` -> `W:/`
  if (/^[a-zA-Z]:$/.test(normalized)) {
    normalized = `${normalized}/`
  }

  if (__WIN32__ || isDrivePath || isUnc) {
    normalized = normalized.toLowerCase()
  }

  return normalized
}

function pathMatchesPrefix(
  normalizedPath: string,
  normalizedPrefix: string
): boolean {
  if (!normalizedPrefix || !normalizedPath) {
    return false
  }
  if (normalizedPath === normalizedPrefix) {
    return true
  }
  if (normalizedPrefix === '/' || normalizedPrefix.endsWith('/')) {
    return normalizedPath.startsWith(normalizedPrefix)
  }
  return (
    normalizedPath.startsWith(normalizedPrefix) &&
    normalizedPath[normalizedPrefix.length] === '/'
  )
}

/**
 * Resolve which storage lane (`local` vs `network`) a repository belongs to.
 *
 * Precedence:
 * 1. Explicit per-repository override (`repositoryOverrides`)
 * 2. Longest matching prefix in `networkMountPaths` / `localDiskPaths`
 *    (ties favor `network` for safety)
 * 3. Non-root OS auto-detection (`osDetectedKind`)
 * 4. Default (`local`)
 */
export function isRepositoryBackgroundSyncDisabled(
  repoPath: string,
  settings: ISyncSettings
): boolean {
  const normRepo = normalizePathForMatching(repoPath)
  return settings.repositoryOverrides[normRepo] === 'manual'
}

export function resolveRepositoryUntrackedFilesMode(
  repoPath: string,
  lane: StorageLane,
  settings: ISyncSettings
): 'all' | 'normal' {
  const normRepo = normalizePathForMatching(repoPath)
  if (settings.repositoryOverrides[normRepo] === 'local-normal') {
    return 'normal'
  }
  if (lane === 'network' && settings.useNormalUntrackedOnNetwork) {
    return 'normal'
  }
  return 'all'
}

export function resolveStorageLane(
  repoPath: string,
  settings: ISyncSettings,
  osDetectedKind?: 'local' | 'network' | 'unknown',
  osDetectedDetail?: string
): IResolvedStorageLane {
  const normRepo = normalizePathForMatching(repoPath)

  const repoOverride = settings.repositoryOverrides[normRepo]
  if (repoOverride === 'local' || repoOverride === 'local-normal') {
    return {
      lane: 'local',
      reason: 'repo-override',
      detail:
        repoOverride === 'local-normal'
          ? 'Repository override (local, untracked=normal)'
          : 'Repository override (local)',
    }
  }
  if (repoOverride === 'network') {
    return {
      lane: 'network',
      reason: 'repo-override',
      detail: 'Repository override (network)',
    }
  }

  let bestNetworkLen = -1
  let bestNetworkRule = ''
  for (const rule of settings.networkMountPaths) {
    const normRule = normalizePathForMatching(rule)
    if (
      pathMatchesPrefix(normRepo, normRule) &&
      normRule.length > bestNetworkLen
    ) {
      bestNetworkLen = normRule.length
      bestNetworkRule = rule
    }
  }

  let bestLocalLen = -1
  let bestLocalRule = ''
  for (const rule of settings.localDiskPaths) {
    const normRule = normalizePathForMatching(rule)
    if (
      pathMatchesPrefix(normRepo, normRule) &&
      normRule.length > bestLocalLen
    ) {
      bestLocalLen = normRule.length
      bestLocalRule = rule
    }
  }

  if (bestNetworkLen >= 0 || bestLocalLen >= 0) {
    if (bestNetworkLen >= bestLocalLen) {
      return {
        lane: 'network',
        reason: 'user-rule',
        detail: `Matched network rule "${bestNetworkRule}"`,
      }
    }
    return {
      lane: 'local',
      reason: 'user-rule',
      detail: `Matched local rule "${bestLocalRule}"`,
    }
  }

  if (osDetectedKind === 'network') {
    return {
      lane: 'network',
      reason: 'auto-detected',
      detail: `Auto-detected (${osDetectedDetail || 'network'})`,
    }
  }

  if (osDetectedKind === 'local') {
    return {
      lane: 'local',
      reason: 'auto-detected',
      detail: `Auto-detected (${osDetectedDetail || 'local'})`,
    }
  }

  return {
    lane: 'local',
    reason: 'default',
    detail: osDetectedDetail
      ? `Default (${osDetectedDetail})`
      : 'Default (local)',
  }
}

/** Reference idle age at which the logarithmic curve reaches `maxIntervalMinutes` (30 days). */
const MaxReferenceIdleMinutes = 30 * 24 * 60

/**
 * Compute the logarithmic sync interval (in milliseconds) for a repository
 * based on how long it has been idle (unfocused).
 *
 * - At `idleMs = 0`: returns `minIntervalMinutes`.
 * - Grows logarithmically with idle time (`ln(1 + idleMinutes / idleScaleMinutes)`).
 * - Smoothly reaches and caps at `maxIntervalMinutes` at ~30 days idle so no
 *   repository is ever forgotten.
 */
export function computeLogarithmicIntervalMs(
  config: ILaneSyncConfig,
  idleMs: number,
  multiplier = 1
): number {
  const minMin = Math.max(1, config.minIntervalMinutes)
  const maxMin = Math.max(minMin, config.maxIntervalMinutes)
  const scale = Math.max(1, config.idleScaleMinutes)
  const idleMinutes = Math.max(0, idleMs / 60_000)

  const denom = Math.log(1 + MaxReferenceIdleMinutes / scale)
  const t =
    denom > 0 ? Math.min(1, Math.log(1 + idleMinutes / scale) / denom) : 0

  const minutes = minMin + (maxMin - minMin) * t
  const effectiveMultiplier = Math.max(1, multiplier)
  const cappedMinutes = Math.min(
    maxMin * effectiveMultiplier,
    minutes * effectiveMultiplier
  )

  return Math.round(cappedMinutes * 60_000)
}

/** Format a duration in milliseconds as a concise human-readable string (e.g. `15m`, `2h 30m`). */
export function formatSyncInterval(ms: number): string {
  const totalMinutes = Math.max(1, Math.round(ms / 60_000))
  if (totalMinutes < 60) {
    return `${totalMinutes}m`
  }
  const hours = Math.floor(totalMinutes / 60)
  const mins = totalMinutes % 60
  return mins === 0 ? `${hours}h` : `${hours}h ${mins}m`
}
