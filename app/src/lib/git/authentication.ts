import { Buffer } from 'buffer'
import { GitError as DugiteError } from 'dugite'
import { getHTMLURL } from '../api'
import { getCachedGitLabToken, GitLabDotComHost } from '../gitlab'

export interface IGitAuthAccount {
  readonly endpoint: string
  readonly login: string
  readonly token: string
}

let activeAccountsProvider: () => ReadonlyArray<IGitAuthAccount> = () => []

/**
 * Register a live provider of signed-in GitHub/GHE accounts so remote HTTPS
 * Git operations can pass the matching OAuth token in-memory via Git's
 * `http.<origin>/.extraheader` environment config without needing Electron's
 * removed credential trampoline binary.
 */
export function setGitAuthAccountsProvider(
  provider: () => ReadonlyArray<IGitAuthAccount>
): void {
  activeAccountsProvider = provider
}

/**
 * Build ephemeral in-memory `GIT_CONFIG_*` environment variables injecting an
 * `Authorization: basic` header scoped strictly to the matching GitHub/GHE
 * HTTPS origin. Never applies to plain HTTP, SSH, or non-matching hosts.
 */
export function envForGitHubHTTPSAuth(
  remoteUrl: string,
  preferredLogin?: string | null
): Record<string, string> | undefined {
  let remoteOrigin: string
  let remoteHost: string
  try {
    const parsed = new URL(remoteUrl)
    if (parsed.protocol !== 'https:') {
      return undefined
    }
    remoteOrigin = parsed.origin
    remoteHost = parsed.hostname.toLowerCase()
  } catch {
    return undefined
  }

  let authUser: string | null = null
  let authToken: string | null = null

  if (remoteHost === GitLabDotComHost) {
    const gitLabToken = getCachedGitLabToken()
    if (gitLabToken) {
      authUser = 'oauth2'
      authToken = gitLabToken
    }
  } else {
    const accounts = activeAccountsProvider()
    const matching = accounts.filter(account => {
      if (!account.token) {
        return false
      }
      try {
        return new URL(getHTMLURL(account.endpoint)).origin === remoteOrigin
      } catch {
        return false
      }
    })

    if (matching.length > 0) {
      const chosen =
        (preferredLogin
          ? matching.find(
              a => a.login.toLowerCase() === preferredLogin.toLowerCase()
            )
          : undefined) ?? matching[0]
      authUser = 'x-access-token'
      authToken = chosen.token
    }
  }

  if (authUser === null || authToken === null) {
    return undefined
  }

  const existingCountRaw = process.env.GIT_CONFIG_COUNT
  const parsedCount = existingCountRaw ? parseInt(existingCountRaw, 10) : 0
  const baseCount =
    Number.isFinite(parsedCount) && parsedCount > 0 ? parsedCount : 0

  const basicToken = Buffer.from(
    `${authUser}:${authToken}`,
    'utf8'
  ).toString('base64')

  return {
    GIT_CONFIG_COUNT: String(baseCount + 1),
    [`GIT_CONFIG_KEY_${baseCount}`]: `http.${remoteOrigin}/.extraheader`,
    [`GIT_CONFIG_VALUE_${baseCount}`]: `AUTHORIZATION: basic ${basicToken}`,
  }
}

/** Get the environment for authenticating remote operations. */
export function envForAuthentication(): Record<string, string | undefined> {
  return {
    // supported since Git 2.3, this is used to ensure we never interactively prompt
    // for credentials - even as a fallback
    GIT_TERMINAL_PROMPT: '0',
    GIT_TRACE: localStorage.getItem('git-trace') || '0',
  }
}

/** The set of errors which fit under the "authentication failed" umbrella. */
export const AuthenticationErrors: ReadonlySet<DugiteError> = new Set([
  DugiteError.HTTPSAuthenticationFailed,
  DugiteError.SSHAuthenticationFailed,
  DugiteError.HTTPSRepositoryNotFound,
  DugiteError.SSHRepositoryNotFound,
])
