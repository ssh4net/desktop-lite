import * as Path from 'path'
import { tauriInvoke } from '../tauri-shims/tauri-core'
import type { Repository } from '../models/repository'

export interface IDiscoveredOfficialRepo {
  readonly path: string
  readonly alias: string | null
  readonly existsOnDisk: boolean
  readonly isTutorial: boolean
}

export interface IOfficialDesktopScanResult {
  readonly sourceDir: string
  readonly foundProfile: boolean
  readonly repositories: ReadonlyArray<IDiscoveredOfficialRepo>
  readonly warnings: ReadonlyArray<string>
}

export interface IImportOfficialRepoCandidate {
  readonly path: string
  readonly alias: string | null
  readonly existsOnDisk: boolean
}

export interface IImportOfficialReposProgress {
  readonly completed: number
  readonly total: number
  readonly currentPath: string
}

export interface IImportOfficialReposReport {
  readonly imported: ReadonlyArray<Repository>
  readonly importedUnsafe: ReadonlyArray<{
    readonly repository: Repository
    readonly unsafePath: string
  }>
  readonly importedMissing: ReadonlyArray<Repository>
  readonly alreadyExists: ReadonlyArray<string>
  readonly skippedBare: ReadonlyArray<string>
  readonly skippedNotGit: ReadonlyArray<string>
  readonly errors: ReadonlyArray<{
    readonly path: string
    readonly message: string
  }>
}

export function scanOfficialDesktopRepositories(
  customDir?: string
): Promise<IOfficialDesktopScanResult> {
  return tauriInvoke<IOfficialDesktopScanResult>(
    'host_scan_official_desktop_repos',
    { customDir: customDir ?? null }
  )
}

/**
 * Normalize a local repository path for duplicate detection.
 *
 * Duplicates are matched strictly by local filesystem path (never by
 * repository name), so two clones of the same repo in different folders stay
 * distinct while equivalent paths (trailing slash or Windows casing) merge.
 */
export function normalizeLocalRepoPath(repoPath: string): string {
  let normalized = Path.normalize(repoPath.trim())
  if (__WIN32__) {
    normalized = normalized.replaceAll('\\', '/').toLowerCase()
    while (normalized.length > 3 && normalized.endsWith('/')) {
      normalized = normalized.slice(0, -1)
    }
    return normalized
  }

  while (normalized.length > 1 && normalized.endsWith('/')) {
    normalized = normalized.slice(0, -1)
  }
  return normalized
}

export function buildExistingRepoPathSet(
  existingRepos: ReadonlyArray<{ readonly path: string }>
): ReadonlySet<string> {
  const set = new Set<string>()
  for (const repo of existingRepos) {
    set.add(normalizeLocalRepoPath(repo.path))
  }
  return set
}
