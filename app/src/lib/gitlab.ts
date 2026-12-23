import { TokenStore } from './stores/token-store'
import { normalizePathForMatching } from '../models/sync-settings'

export const GitLabDotComHost = 'gitlab.com'
const GitLabTokenService = 'GitHub Desktop Lite - GitLab'

export interface IGitLabRemote {
  readonly protocol: 'https' | 'ssh'
  readonly host: string
  /** Full group/subgroup path, e.g. `org` or `org/team/sub`. */
  readonly namespace: string
  /** Project slug without trailing `.git`. */
  readonly project: string
  /** Combined `<namespace>/<project>` path. */
  readonly fullPath: string
  /** Canonical HTTPS web URL (`https://gitlab.com/<namespace>/<project>`). */
  readonly htmlURL: string
}

/**
 * Parse a `gitlab.com` HTTPS or SSH remote URL, including arbitrarily nested
 * GitLab subgroups (e.g. `https://gitlab.com/org/team/sub/repo.git` or
 * `git@gitlab.com:org/team/sub/repo.git`).
 */
export function parseGitLabRemote(remoteUrl: string): IGitLabRemote | null {
  const trimmed = remoteUrl.trim()
  if (trimmed.length === 0) {
    return null
  }

  let protocol: 'https' | 'ssh'
  let host: string
  let rawPath: string

  const httpsMatch = /^https?:\/\/(?:[^/@]+@)?([^/]+)\/(.+)$/i.exec(trimmed)
  const scpMatch = /^[^@/\s]+@([^:/\s]+):(.+)$/.exec(trimmed)
  const sshUrlMatch = /^ssh:\/\/(?:[^/@]+@)?([^/]+)\/(.+)$/i.exec(trimmed)

  if (httpsMatch !== null) {
    protocol = 'https'
    host = httpsMatch[1].toLowerCase()
    rawPath = httpsMatch[2]
  } else if (sshUrlMatch !== null) {
    protocol = 'ssh'
    host = sshUrlMatch[1].toLowerCase()
    rawPath = sshUrlMatch[2]
  } else if (scpMatch !== null) {
    protocol = 'ssh'
    host = scpMatch[1].toLowerCase()
    rawPath = scpMatch[2]
  } else {
    return null
  }

  const hostWithoutPort = host.replace(/:\d+$/, '')
  if (hostWithoutPort !== GitLabDotComHost) {
    return null
  }

  const cleaned = rawPath
    .replace(/[?#].*$/, '')
    .replace(/\/+$/, '')
    .replace(/\.git$/i, '')
    .replace(/^\/+/, '')

  const segments = cleaned.split('/').filter(Boolean)
  if (segments.length < 2) {
    return null
  }

  const project = segments[segments.length - 1]
  const namespace = segments.slice(0, -1).join('/')
  const fullPath = `${namespace}/${project}`

  return {
    protocol,
    host: hostWithoutPort,
    namespace,
    project,
    fullPath,
    htmlURL: `https://${hostWithoutPort}/${fullPath}`,
  }
}

export function getGitLabBranchUrl(
  remote: IGitLabRemote,
  branchName: string,
  view: 'tree' | 'compare',
  baseBranch?: string
): string {
  const encodedBranch = encodeURIComponent(branchName)
  if (view === 'compare') {
    const base = baseBranch ? encodeURIComponent(baseBranch) : 'HEAD'
    return `${remote.htmlURL}/-/compare/${base}...${encodedBranch}`
  }
  return `${remote.htmlURL}/-/tree/${encodedBranch}`
}

export function getGitLabCommitUrl(
  remote: IGitLabRemote,
  sha: string
): string {
  return `${remote.htmlURL}/-/commit/${encodeURIComponent(sha)}`
}

export function getGitLabNewMergeRequestUrl(
  remote: IGitLabRemote,
  sourceBranch: string,
  targetBranch?: string
): string {
  const params = new URLSearchParams()
  params.set('merge_request[source_branch]', sourceBranch)
  if (targetBranch && targetBranch !== sourceBranch) {
    params.set('merge_request[target_branch]', targetBranch)
  }
  return `${remote.htmlURL}/-/merge_requests/new?${params.toString()}`
}

/**
 * In-memory map of repository path → detected GitLab remote so UI icons,
 * menus, and history context menus can render GitLab actions synchronously
 * without spawning extra `git` subprocesses.
 */
const repoGitLabRemotes = new Map<string, IGitLabRemote>()

export function setRepositoryGitLabRemote(
  repoPath: string,
  remoteUrl: string | null
): void {
  const key = normalizePathForMatching(repoPath)
  if (!key) {
    return
  }
  const parsed = remoteUrl !== null ? parseGitLabRemote(remoteUrl) : null
  if (parsed !== null) {
    repoGitLabRemotes.set(key, parsed)
  } else {
    repoGitLabRemotes.delete(key)
  }
}

export function getRepositoryGitLabRemote(
  repoPath: string
): IGitLabRemote | null {
  const key = normalizePathForMatching(repoPath)
  if (!key) {
    return null
  }
  return repoGitLabRemotes.get(key) ?? null
}

/**
 * In-memory cache of the user's stored `gitlab.com` Personal Access Token
 * (persisted in Lite's isolated keyring / `portable-data/.credentials.json`).
 */
let cachedGitLabToken: string | null = null

export function getCachedGitLabToken(): string | null {
  return cachedGitLabToken
}

export async function loadGitLabToken(): Promise<string | null> {
  try {
    const token = await TokenStore.getItem(GitLabTokenService, GitLabDotComHost)
    cachedGitLabToken = token && token.trim().length > 0 ? token.trim() : null
  } catch (err) {
    log.warn('[gitlab] Failed to load GitLab token from keyring', err)
    cachedGitLabToken = null
  }
  return cachedGitLabToken
}

export async function saveGitLabToken(token: string): Promise<void> {
  const trimmed = token.trim()
  if (trimmed.length === 0) {
    await clearGitLabToken()
    return
  }
  await TokenStore.setItem(GitLabTokenService, GitLabDotComHost, trimmed)
  cachedGitLabToken = trimmed
}

export async function clearGitLabToken(): Promise<void> {
  cachedGitLabToken = null
  await TokenStore.deleteItem(GitLabTokenService, GitLabDotComHost)
}
