import { join } from 'path'
import { homedir } from 'os'
import { stat } from 'fs/promises'
import { git, IGitStringExecutionOptions } from './core'
import { GitError } from 'dugite'

import { Repository } from '../../models/repository'
import { IRemote } from '../../models/remote'
import { envForRemoteOperation } from './environment'
import { getSymbolicRef } from './refs'

interface IRemotesCacheEntry {
  readonly mtimeKey: string
  readonly remotes: ReadonlyArray<IRemote>
}

const remotesCache = new Map<string, IRemotesCacheEntry>()

async function getConfigMtimeKey(
  repository: Repository
): Promise<string | null> {
  const gitDir = repository.gitDir ?? join(repository.path, '.git')
  const repoConfigPath = join(gitDir, 'config')
  const globalConfigPath = join(homedir(), '.gitconfig')
  try {
    const repoStat = await stat(repoConfigPath)
    if (!repoStat.isFile()) {
      return null
    }
    const globalMtime = await stat(globalConfigPath)
      .then(s => `${s.mtimeMs}:${s.size}`)
      .catch(() => 'none')
    return `${repoStat.mtimeMs}:${repoStat.size}|${globalMtime}`
  } catch {
    return null
  }
}

export function invalidateRemotesCache(repository: Repository): void {
  remotesCache.delete(repository.path)
}

/**
 * List the remotes, sorted alphabetically by `name`, for a repository.
 *
 * Returns the first fetch URL for each remote, with Git's URL rewrites applied.
 * Remotes without a fetch URL are omitted.
 * Optional environment overrides apply only to these lookups.
 */
export async function getRemotes(
  repository: Repository,
  options?: Pick<IGitStringExecutionOptions, 'env'>
): Promise<ReadonlyArray<IRemote>> {
  const canCache = options?.env === undefined
  const mtimeKey = canCache ? await getConfigMtimeKey(repository) : null
  if (mtimeKey !== null) {
    const cached = remotesCache.get(repository.path)
    if (cached !== undefined && cached.mtimeKey === mtimeKey) {
      return cached.remotes
    }
  }

  // Single-spawn fast path: `git remote -v` validates the repository, reads
  // local/included/global remotes, and applies `insteadOf` URL rewrites in one
  // process instead of three (huge win on high-latency SMB/NAS mounts).
  const result = await git(
    ['-c', 'transfer.credentialsInUrl=allow', 'remote', '-v'],
    repository.path,
    'getRemotes',
    { ...options, expectedErrors: new Set([GitError.NotAGitRepository]) }
  )

  if (result.gitError === GitError.NotAGitRepository) {
    return []
  }

  const byName = new Map<string, string>()
  for (const rawLine of result.stdout.split('\n')) {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine
    if (!line.endsWith(' (fetch)')) {
      continue
    }
    const tab = line.indexOf('\t')
    if (tab <= 0) {
      continue
    }
    const name = line.slice(0, tab)
    if (byName.has(name)) {
      // Preserve the first fetch URL for each remote.
      continue
    }
    const url = line.slice(tab + 1, -' (fetch)'.length)
    if (url.length > 0) {
      byName.set(name, url)
    }
  }

  const remotes: IRemote[] = [...byName.keys()]
    .sort()
    .map(name => ({ name, url: byName.get(name)! }))

  if (mtimeKey !== null) {
    remotesCache.set(repository.path, { mtimeKey, remotes })
  }

  return remotes
}

/** Add a new remote with the given URL. */
export async function addRemote(
  repository: Repository,
  name: string,
  url: string
): Promise<IRemote> {
  await git(['remote', 'add', '--', name, url], repository.path, 'addRemote')
  invalidateRemotesCache(repository)

  return { url, name }
}

/** Removes an existing remote, or silently errors if it doesn't exist */
export async function removeRemote(
  repository: Repository,
  name: string
): Promise<void> {
  const options = {
    successExitCodes: new Set([0, 2, 128]),
  }

  await git(
    ['remote', 'remove', '--', name],
    repository.path,
    'removeRemote',
    options
  )
  invalidateRemotesCache(repository)
}

/** Changes the URL for the remote that matches the given name  */
export async function setRemoteURL(
  repository: Repository,
  name: string,
  url: string
): Promise<true> {
  await git(
    ['remote', 'set-url', '--', name, url],
    repository.path,
    'setRemoteURL'
  )
  invalidateRemotesCache(repository)
  return true
}

/**
 * Get the first fetch URL for the remote, with Git's URL rewrites applied.
 *
 * Returns null if the remote could not be found. The returned URL excludes
 * Git's output terminator but preserves whitespace belonging to the URL.
 */
export async function getRemoteURL(
  repository: Repository,
  name: string
): Promise<string | null> {
  const result = await git(
    ['remote', 'get-url', '--', name],
    repository.path,
    'getRemoteURL',
    {
      // 2 means a missing remote; 128 can also mean malformed configuration.
      successExitCodes: new Set([0, 2]),
      expectedErrors: new Set([GitError.NotAGitRepository]),
    }
  )

  if (result.exitCode !== 0) {
    return null
  }

  // The URL itself may end in LF, so strip exactly one output terminator.
  return result.stdout.slice(0, -1)
}

/**
 * Update the HEAD ref of the remote, which is the default branch.
 *
 * @param isBackgroundTask Whether the fetch is being performed as a
 *                         background task as opposed to being user initiated
 */
export async function updateRemoteHEAD(
  repository: Repository,
  remote: IRemote,
  isBackgroundTask: boolean,
  timeoutMs?: number,
  signal?: AbortSignal
): Promise<void> {
  const options = {
    successExitCodes: new Set([0, 1, 128]),
    env: await envForRemoteOperation(remote.url, repository.login),
    isBackgroundTask,
    timeoutMs,
    signal,
  }

  await git(
    ['remote', 'set-head', '-a', '--', remote.name],
    repository.path,
    'updateRemoteHEAD',
    options
  )
}

export async function getRemoteHEAD(
  repository: Repository,
  remote: string
): Promise<string | null> {
  const remoteNamespace = `refs/remotes/${remote}/`
  const match = await getSymbolicRef(repository, `${remoteNamespace}HEAD`)
  if (
    match != null &&
    match.length > remoteNamespace.length &&
    match.startsWith(remoteNamespace)
  ) {
    // strip out everything related to the remote because this
    // is likely to be a tracked branch locally
    // e.g. `main`, `develop`, etc
    return match.substring(remoteNamespace.length)
  }

  return null
}
