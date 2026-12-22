import { join } from 'path'
import { git, IGitStringExecutionOptions } from './core'
import { Repository } from '../../models/repository'
import { IFetchProgress } from '../../models/progress'
import { FetchProgressParser, executionOptionsWithProgress } from '../progress'
import { IRemote } from '../../models/remote'
import { ITrackingBranch } from '../../models/branch'
import { envForRemoteOperation } from './environment'
import { pathExists } from '../path-exists'

async function getFetchArgs(
  repository: Repository,
  remote: string,
  progressCallback: ((progress: IFetchProgress) => void) | undefined,
  recurseSubmodules = true
) {
  const hasSubmodules =
    recurseSubmodules &&
    (await pathExists(join(repository.path, '.gitmodules')))
  return [
    'fetch',
    ...(progressCallback ? ['--progress'] : []),
    '--prune',
    ...(hasSubmodules ? ['--recurse-submodules=on-demand'] : []),
    '--',
    remote,
  ]
}

/**
 * Lightweight pre-check using `git ls-remote --heads <remote>` to determine
 * whether any remote branch heads differ from the locally cached
 * `refs/remotes/<remote>/*` refs.
 *
 * Returns `true` if updates exist OR if detection is inconclusive (fail-open
 * so we never miss remote commits). Returns `false` only when remote and local
 * remote-tracking branch maps match identically.
 */
export async function hasRemoteUpdates(
  repository: Repository,
  remote: IRemote,
  timeoutMs?: number,
  signal?: AbortSignal
): Promise<boolean> {
  if (signal?.aborted) {
    return false
  }
  try {
    const [remoteRes, localRes] = await Promise.all([
      git(
        ['ls-remote', '--heads', '--', remote.name],
        repository.path,
        'lsRemoteHeads',
        {
          successExitCodes: new Set([0]),
          env: await envForRemoteOperation(remote.url, repository.login),
          isBackgroundTask: true,
          timeoutMs,
          signal,
        }
      ),
      git(
        [
          '--no-optional-locks',
          'for-each-ref',
          '--format=%(objectname)\t%(refname)',
          `refs/remotes/${remote.name}/`,
        ],
        repository.path,
        'localRemoteRefs',
        {
          successExitCodes: new Set([0]),
          timeoutMs,
          signal,
        }
      ),
    ])

    const remoteHeads = new Map<string, string>()
    for (const line of remoteRes.stdout.split(/\r?\n/)) {
      if (!line) {
        continue
      }
      const tab = line.indexOf('\t')
      if (tab <= 0) {
        continue
      }
      const sha = line.slice(0, tab).trim()
      const ref = line.slice(tab + 1).trim()
      if (ref.startsWith('refs/heads/')) {
        remoteHeads.set(ref.slice('refs/heads/'.length), sha)
      }
    }

    const localPrefix = `refs/remotes/${remote.name}/`
    const localHeads = new Map<string, string>()
    for (const line of localRes.stdout.split(/\r?\n/)) {
      if (!line) {
        continue
      }
      const tab = line.indexOf('\t')
      if (tab <= 0) {
        continue
      }
      const sha = line.slice(0, tab).trim()
      const ref = line.slice(tab + 1).trim()
      if (!ref.startsWith(localPrefix)) {
        continue
      }
      const branch = ref.slice(localPrefix.length)
      if (branch === 'HEAD') {
        continue
      }
      localHeads.set(branch, sha)
    }

    if (remoteHeads.size !== localHeads.size) {
      return true
    }

    for (const [branch, sha] of remoteHeads.entries()) {
      if (localHeads.get(branch) !== sha) {
        return true
      }
    }

    return false
  } catch (err) {
    if (signal?.aborted) {
      return false
    }
    // If `ls-remote` failed (e.g. rc=128 auth/network error or timeout), do not
    // immediately run a doomed full `git fetch`; propagate so the scheduler
    // records the error and backs off cleanly.
    throw err
  }
}

/**
 * Fetch from the given remote.
 *
 * @param repository - The repository to fetch into
 *
 * @param account    - The account to use when authenticating with the remote
 *
 * @param remote     - The remote to fetch from
 *
 * @param progressCallback - An optional function which will be invoked
 *                           with information about the current progress
 *                           of the fetch operation. When provided this enables
 *                           the '--progress' command line flag for
 *                           'git fetch'.
 * @param isBackgroundTask  - Whether the fetch is being performed as a
 *                            background task as opposed to being user initiated
 */
export async function fetch(
  repository: Repository,
  remote: IRemote,
  progressCallback?: (progress: IFetchProgress) => void,
  isBackgroundTask = false,
  timeoutMs?: number,
  signal?: AbortSignal,
  recurseSubmodules = true
): Promise<void> {
  let opts: IGitStringExecutionOptions = {
    successExitCodes: new Set([0]),
    env: await envForRemoteOperation(remote.url, repository.login),
    isBackgroundTask,
    timeoutMs,
    signal,
  }

  if (progressCallback) {
    const title = `Fetching ${remote.name}`
    const kind = 'fetch'

    opts = await executionOptionsWithProgress(
      { ...opts, trackLFSProgress: true, isBackgroundTask },
      new FetchProgressParser(),
      progress => {
        // In addition to progress output from the remote end and from
        // git itself, the stderr output from pull contains information
        // about ref updates. We don't need to bring those into the progress
        // stream so we'll just punt on anything we don't know about for now.
        if (progress.kind === 'context') {
          if (!progress.text.startsWith('remote: Counting objects')) {
            return
          }
        }

        const description =
          progress.kind === 'progress' ? progress.details.text : progress.text
        const value = progress.percent

        progressCallback({
          kind,
          title,
          description,
          value,
          remote: remote.name,
        })
      }
    )

    // Initial progress
    progressCallback({ kind, title, value: 0, remote: remote.name })
  }

  const args = await getFetchArgs(
    repository,
    remote.name,
    progressCallback,
    recurseSubmodules
  )

  await git(args, repository.path, 'fetch', opts)
}

/** Fetch a given refspec from the given remote. */
export async function fetchRefspec(
  repository: Repository,
  remote: IRemote,
  refspec: string
): Promise<void> {
  await git(
    ['fetch', '--', remote.name, refspec],
    repository.path,
    'fetchRefspec',
    {
      successExitCodes: new Set([0, 128]),
      env: await envForRemoteOperation(remote.url, repository.login),
    }
  )
}

/** Fast-forward tracking branches. */
export async function fastForwardBranches(
  repository: Repository,
  branches: ReadonlyArray<ITrackingBranch>
): Promise<void> {
  if (branches.length === 0) {
    return
  }

  const refPairs = branches.map(branch => `${branch.upstreamRef}:${branch.ref}`)

  await git(
    [
      'fetch',
      '.',
      // Make sure we don't try to update branches that can't be fast-forwarded
      // even if the user disabled this via the git config option
      // `fetch.showForcedUpdates`
      '--show-forced-updates',
      // Prevent `git fetch` from touching the `FETCH_HEAD`
      '--no-write-fetch-head',
      // Take branch refs from stdin to circumvent shell max line length
      // limitations (mainly on Windows)
      '--stdin',
    ],
    repository.path,
    'fastForwardBranches',
    {
      // Fetch exits with an exit code of 1 if one or more refs failed to update
      // which is what we expect will happen
      successExitCodes: new Set([0, 1]),
      env: {
        // This will make sure the reflog entries are correct after
        // fast-forwarding the branches.
        GIT_REFLOG_ACTION: 'pull',
      },
      stdin: refPairs.join('\n'),
    }
  )
}
