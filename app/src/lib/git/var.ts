import { join } from 'path'
import { homedir } from 'os'
import { stat } from 'fs/promises'
import { git } from './core'
import { Repository } from '../../models/repository'
import { CommitIdentity } from '../../models/commit-identity'
import { IGitExecutionOptions } from './core'

interface IIdentityCacheEntry {
  readonly mtimeKey: string
  readonly identity: CommitIdentity | null
}

const identityCache = new Map<string, IIdentityCacheEntry>()

async function getIdentityConfigMtimeKey(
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

/**
 * Gets the author identity, ie the name and email which would
 * have been used should a commit have been performed in this
 * instance. This differs from what's stored in the user.name
 * and user.email config variables in that it will match what
 * Git itself will use in a commit even if there's no name or
 * email configured. If no email or name is configured Git will
 * attempt to come up with a suitable replacement using the
 * signed-in system user and hostname.
 *
 * A null return value means that no name/and or email was set
 * and the user.useconfigonly setting prevented Git from making
 * up a user ident string. If this returns null any subsequent
 * commits can be expected to fail as well.
 */
export async function getAuthorIdentity(
  repository: Repository,
  options?: Pick<IGitExecutionOptions, 'env'>
): Promise<CommitIdentity | null> {
  return getIdentity(
    repository,
    'GIT_AUTHOR_IDENT',
    'getAuthorIdentity',
    options
  )
}

/** Get the identity Git uses for Signed-off-by trailers and the committer. */
export async function getCommitterIdentity(
  repository: Repository,
  options?: Pick<IGitExecutionOptions, 'env'>
): Promise<CommitIdentity | null> {
  return getIdentity(
    repository,
    'GIT_COMMITTER_IDENT',
    'getCommitterIdentity',
    options
  )
}

async function getIdentity(
  repository: Repository,
  variable: 'GIT_AUTHOR_IDENT' | 'GIT_COMMITTER_IDENT',
  name: string,
  options?: Pick<IGitExecutionOptions, 'env'>
): Promise<CommitIdentity | null> {
  const canCache = options?.env === undefined
  const cacheKey = `${repository.path}|${variable}`
  const mtimeKey = canCache ? await getIdentityConfigMtimeKey(repository) : null
  if (mtimeKey !== null) {
    const cached = identityCache.get(cacheKey)
    if (cached !== undefined && cached.mtimeKey === mtimeKey) {
      return cached.identity
    }
  }

  const result = await git(['var', variable], repository.path, name, {
    successExitCodes: new Set([0, 128]),
    ...options,
  })

  // If user.user.useconfigonly is set and no user.name or user.email
  if (result.exitCode === 128) {
    if (mtimeKey !== null) {
      identityCache.set(cacheKey, { mtimeKey, identity: null })
    }
    return null
  }

  let identity: CommitIdentity | null
  try {
    identity = CommitIdentity.parseIdentity(result.stdout)
  } catch {
    identity = null
  }

  if (mtimeKey !== null) {
    identityCache.set(cacheKey, { mtimeKey, identity })
  }
  return identity
}
