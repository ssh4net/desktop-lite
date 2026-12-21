import { tauriInvoke } from '../tauri-shims/tauri-core'
import { getBoolean, setBoolean } from './local-storage'
import { ISyncSettings, StorageLane } from '../models/sync-settings'
import { SyncActivityOutcome } from './sync-activity-log'

const PerfProfilingStorageKey = 'developer-perf-profiling-enabled'
const FlushIntervalMs = 2000
const FlushBatchSize = 40

export interface IPerfLogInfo {
  readonly logPath: string
  readonly logDir: string
  readonly sizeBytes: number
  readonly lineCount: number
  readonly rotatedSizeBytes: number
}

export type PerfProfileEvent =
  | {
      readonly type: 'session'
      readonly ts: number
      readonly action: 'start' | 'stop' | 'config'
      readonly platform: string
      readonly repositoryCount?: number
      readonly syncSettings?: ISyncSettings
    }
  | {
      readonly type: 'git-cmd'
      readonly ts: number
      readonly name: string
      readonly cmd: string
      readonly path: string
      readonly durationMs: number
      readonly exitCode: number | null
      readonly isBackground: boolean
      readonly timedOut: boolean
      readonly error?: string
    }
  | {
      readonly type: 'sync-job'
      readonly ts: number
      readonly repo: string
      readonly path: string
      readonly lane: StorageLane
      readonly forced: boolean
      readonly isSelected: boolean
      readonly pathExistsMs: number
      readonly statusMs: number | null
      readonly remotesMs: number | null
      readonly githubPushCheckMs: number | null
      readonly fetchMs: number | null
      readonly totalMs: number
      readonly changedFiles: number | null
      readonly useLsRemotePreCheck: boolean
      readonly untrackedFilesMode: 'all' | 'normal'
      readonly activeLocal: number
      readonly activeNetwork: number
      readonly outcome: Exclude<SyncActivityOutcome, 'running'>
      readonly detail?: string
    }
  | {
      readonly type: 'fg-refresh'
      readonly ts: number
      readonly repo: string
      readonly path: string
      readonly lane: StorageLane
      readonly totalMs: number
      readonly activeLocal: number
      readonly activeNetwork: number
      readonly outcome: 'ok' | 'error'
      readonly error?: string
    }

let profilingInitialized = false
let profilingEnabled = false
let pendingLines: string[] = []
let flushTimerId: number | null = null
let unloadHookInstalled = false

function ensureInitialized(): void {
  if (profilingInitialized) {
    return
  }
  profilingInitialized = true
  try {
    profilingEnabled = getBoolean(PerfProfilingStorageKey, false)
  } catch {
    profilingEnabled = false
  }
  if (!unloadHookInstalled && typeof window !== 'undefined') {
    unloadHookInstalled = true
    window.addEventListener('beforeunload', () => {
      void flushPerfLog()
    })
  }
}

export function isPerfProfilingEnabled(): boolean {
  ensureInitialized()
  return profilingEnabled
}

export function setPerfProfilingEnabled(
  enabled: boolean,
  context?: {
    readonly repositoryCount?: number
    readonly syncSettings?: ISyncSettings
  }
): void {
  ensureInitialized()
  if (profilingEnabled === enabled) {
    return
  }

  const platform = __WIN32__ ? 'win32' : __DARWIN__ ? 'darwin' : 'linux'

  if (!enabled) {
    enqueueLine({
      type: 'session',
      ts: Date.now(),
      action: 'stop',
      platform,
    })
    profilingEnabled = false
    setBoolean(PerfProfilingStorageKey, false)
    void flushPerfLog()
    return
  }

  profilingEnabled = true
  setBoolean(PerfProfilingStorageKey, true)
  enqueueLine({
    type: 'session',
    ts: Date.now(),
    action: 'start',
    platform,
    repositoryCount: context?.repositoryCount,
    syncSettings: context?.syncSettings,
  })
  void flushPerfLog()
}

export function recordPerfConfigSnapshot(
  syncSettings: ISyncSettings,
  repositoryCount: number
): void {
  if (!isPerfProfilingEnabled()) {
    return
  }
  const platform = __WIN32__ ? 'win32' : __DARWIN__ ? 'darwin' : 'linux'
  enqueueLine({
    type: 'session',
    ts: Date.now(),
    action: 'config',
    platform,
    repositoryCount,
    syncSettings,
  })
}

export function recordPerfEvent(event: PerfProfileEvent): void {
  if (!isPerfProfilingEnabled()) {
    return
  }
  enqueueLine(event)
}

function enqueueLine(event: PerfProfileEvent): void {
  try {
    pendingLines.push(JSON.stringify(event))
  } catch {
    return
  }

  if (pendingLines.length >= FlushBatchSize) {
    void flushPerfLog()
    return
  }

  if (flushTimerId === null && typeof window !== 'undefined') {
    flushTimerId = window.setTimeout(() => {
      flushTimerId = null
      void flushPerfLog()
    }, FlushIntervalMs)
  }
}

export async function flushPerfLog(): Promise<void> {
  if (flushTimerId !== null && typeof window !== 'undefined') {
    window.clearTimeout(flushTimerId)
    flushTimerId = null
  }
  if (pendingLines.length === 0) {
    return
  }
  const batch = pendingLines
  pendingLines = []
  try {
    await tauriInvoke<void>('host_perf_log_append', { lines: batch })
  } catch {
    // Drop on failure so logging never impacts app stability or memory.
  }
}

export async function getPerfLogInfo(): Promise<IPerfLogInfo> {
  await flushPerfLog()
  return tauriInvoke<IPerfLogInfo>('host_perf_log_info')
}

export async function clearPerfLog(): Promise<void> {
  pendingLines = []
  if (flushTimerId !== null && typeof window !== 'undefined') {
    window.clearTimeout(flushTimerId)
    flushTimerId = null
  }
  await tauriInvoke<void>('host_perf_log_clear')
}

/**
 * Summarize Git arguments for profiling logs while redacting credentials,
 * auth headers, and overly long payload arguments (e.g. commit messages).
 */
export function sanitizeGitArgsForPerfLog(args: ReadonlyArray<string>): string {
  const out: string[] = []
  let redactNext = false

  for (let i = 0; i < args.length && out.length < 16; i++) {
    const arg = args[i]
    if (redactNext) {
      out.push('<redacted>')
      redactNext = false
      continue
    }
    if (arg === '-c' && i + 1 < args.length) {
      const next = args[i + 1]
      const lower = next.toLowerCase()
      if (
        lower.includes('credential') ||
        lower.includes('extraheader') ||
        lower.includes('token') ||
        lower.includes('password') ||
        lower.includes('authorization')
      ) {
        out.push('-c')
        redactNext = true
        continue
      }
    }
    // Redact embedded userinfo credentials in URLs
    let cleaned = arg.replace(/(https?:\/\/)[^@\s/]+@/gi, '$1<redacted>@')
    if (cleaned.length > 80) {
      cleaned = `${cleaned.slice(0, 77)}...`
    }
    out.push(cleaned)
  }

  return out.join(' ')
}
