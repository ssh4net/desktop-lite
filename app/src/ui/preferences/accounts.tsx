import * as React from 'react'
import { Account, isDotComAccount } from '../../models/account'
import { IAvatarUser } from '../../models/avatar'
import { lookupPreferredEmail } from '../../lib/email'
import { getHTMLURL } from '../../lib/api'
import { Button } from '../lib/button'
import { LinkButton } from '../lib/link-button'
import { PasswordTextBox } from '../lib/password-text-box'
import { DialogContent, DialogPreferredFocusClassName } from '../dialog'
import { Avatar } from '../lib/avatar'
import { IMenuItem, showContextualMenu } from '../../lib/menu-item'
import { Octicon } from '../octicons'
import * as octicons from '../octicons/octicons.generated'
import {
  clearGitLabToken,
  getCachedGitLabToken,
  loadGitLabToken,
  saveGitLabToken,
} from '../../lib/gitlab'

interface IAccountsProps {
  readonly accounts: ReadonlyArray<Account>

  readonly onDotComSignIn: () => void
  readonly onEnterpriseSignIn: () => void
  readonly onLogout: (account: Account) => void
  readonly onManageRepositories: (account: Account) => void
}

interface IAccountsState {
  readonly hasGitLabToken: boolean
  readonly gitLabTokenInput: string
  readonly gitLabBusy: boolean
  readonly gitLabStatus: string | null
}

/**
 * Get the host to show for an account: GitHub.com, or the Enterprise host
 * including any non-default port.
 */
function getAccountHost(account: Account): string {
  return isDotComAccount(account)
    ? 'GitHub.com'
    : new URL(getHTMLURL(account.endpoint)).host
}

/**
 * Sort accounts with GitHub.com first, then by host alphabetically.
 *
 * Accounts on the same host keep their relative order.
 */
export function sortAccountsForDisplay(
  accounts: ReadonlyArray<Account>
): ReadonlyArray<Account> {
  return [...accounts].sort((x, y) => {
    const xDotCom = isDotComAccount(x)
    if (xDotCom !== isDotComAccount(y)) {
      return xDotCom ? -1 : 1
    }
    return getAccountHost(x).localeCompare(getAccountHost(y))
  })
}

export class Accounts extends React.Component<IAccountsProps, IAccountsState> {
  public constructor(props: IAccountsProps) {
    super(props)
    this.state = {
      hasGitLabToken: getCachedGitLabToken() !== null,
      gitLabTokenInput: '',
      gitLabBusy: false,
      gitLabStatus: null,
    }
  }

  public componentDidMount() {
    void loadGitLabToken().then(token => {
      this.setState({ hasGitLabToken: token !== null })
    })
  }

  public render() {
    const accounts = sortAccountsForDisplay(this.props.accounts)

    return (
      <DialogContent className="accounts-tab">
        <div className="accounts-header">
          <div className="accounts-header-text">
            <h2 id="accounts-heading">Accounts</h2>
            <p className="accounts-description">
              Sign in to GitHub.com or GitHub Enterprise to access your
              repositories.
            </p>
          </div>
          <Button
            className={`add-account-button ${DialogPreferredFocusClassName}`}
            onClick={this.showAddAccountMenu}
            ariaHaspopup="menu"
          >
            <Octicon symbol={octicons.plus} />
            {__DARWIN__ ? 'Add Account' : 'Add account'}
            <Octicon symbol={octicons.triangleDown} />
          </Button>
        </div>
        {accounts.length === 0 ? (
          <div className="accounts-list accounts-empty">
            You are not signed in to any accounts.
          </div>
        ) : (
          <ul className="accounts-list" aria-labelledby="accounts-heading">
            {accounts.map(this.renderAccount)}
          </ul>
        )}
        {this.renderGitLabSection()}
      </DialogContent>
    )
  }

  private renderGitLabSection() {
    const { hasGitLabToken, gitLabTokenInput, gitLabBusy, gitLabStatus } =
      this.state

    return (
      <div className="gitlab-account-section">
        <div className="gitlab-account-header">
          <div>
            <h3>GitLab.com</h3>
            <p className="accounts-description">
              Cache a GitLab Personal Access Token (
              <LinkButton uri="https://gitlab.com/-/user_settings/personal_access_tokens">
                create token with read_repository / write_repository
              </LinkButton>
              ) for silent HTTPS fetch, pull, push, and background sync without
              credential prompts.
            </p>
          </div>
          {hasGitLabToken && (
            <span className="gitlab-token-badge">Token saved</span>
          )}
        </div>
        <div className="gitlab-token-row">
          <PasswordTextBox
            label="Personal Access Token"
            placeholder={
              hasGitLabToken
                ? 'Enter a new token to replace the saved token'
                : 'glpat-…'
            }
            value={gitLabTokenInput}
            onValueChanged={this.onGitLabTokenInputChanged}
          />
          <div className="gitlab-token-actions">
            <Button
              disabled={gitLabBusy || gitLabTokenInput.trim().length === 0}
              onClick={this.onSaveGitLabToken}
            >
              {hasGitLabToken ? 'Update token' : 'Save token'}
            </Button>
            {hasGitLabToken && (
              <Button disabled={gitLabBusy} onClick={this.onRemoveGitLabToken}>
                Remove token
              </Button>
            )}
          </div>
        </div>
        {gitLabStatus !== null && (
          <p className="gitlab-token-status">{gitLabStatus}</p>
        )}
      </div>
    )
  }

  private onGitLabTokenInputChanged = (value: string) => {
    this.setState({ gitLabTokenInput: value, gitLabStatus: null })
  }

  private onSaveGitLabToken = async () => {
    const token = this.state.gitLabTokenInput.trim()
    if (!token) {
      return
    }
    this.setState({ gitLabBusy: true, gitLabStatus: null })
    try {
      await saveGitLabToken(token)
      this.setState({
        hasGitLabToken: true,
        gitLabTokenInput: '',
        gitLabBusy: false,
        gitLabStatus: 'GitLab.com token saved for HTTPS Git operations.',
      })
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      this.setState({
        gitLabBusy: false,
        gitLabStatus: `Failed to save token: ${msg}`,
      })
    }
  }

  private onRemoveGitLabToken = async () => {
    this.setState({ gitLabBusy: true, gitLabStatus: null })
    try {
      await clearGitLabToken()
      this.setState({
        hasGitLabToken: false,
        gitLabTokenInput: '',
        gitLabBusy: false,
        gitLabStatus: 'GitLab.com token removed.',
      })
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      this.setState({
        gitLabBusy: false,
        gitLabStatus: `Failed to remove token: ${msg}`,
      })
    }
  }

  private renderAccount = (account: Account) => {
    const avatarUser: IAvatarUser = {
      name: account.name,
      email: lookupPreferredEmail(account),
      avatarURL: account.avatarURL,
      endpoint: account.endpoint,
    }

    return (
      <li
        key={JSON.stringify([
          account.endpoint.toLowerCase(),
          account.login.toLowerCase(),
        ])}
        className="account-info"
      >
        <Avatar accounts={this.props.accounts} user={avatarUser} />
        <div className="user-info">
          <div className="name">{account.name}</div>
          <div className="login">
            @{account.login}
            <span className="host"> · {getAccountHost(account)}</span>
          </div>
        </div>
        <Button
          className="account-actions-button"
          onClick={this.showAccountMenu(account)}
          ariaLabel={`Actions for @${account.login}`}
          ariaHaspopup="menu"
          tooltip={`Actions for @${account.login}`}
          applyTooltipAriaDescribedBy={false}
        >
          <Octicon symbol={octicons.kebabHorizontal} />
        </Button>
      </li>
    )
  }

  private showAddAccountMenu = () => {
    const items: ReadonlyArray<IMenuItem> = [
      {
        label: 'GitHub.com',
        action: () => this.props.onDotComSignIn(),
      },
      {
        label: 'GitHub Enterprise',
        action: () => this.props.onEnterpriseSignIn(),
      },
    ]
    showContextualMenu(items)
  }

  private showAccountMenu = (account: Account) => {
    return () => {
      const items: ReadonlyArray<IMenuItem> = [
        {
          label: __DARWIN__ ? 'Manage Repositories…' : 'Manage repositories…',
          action: () => this.props.onManageRepositories(account),
        },
        { type: 'separator' },
        {
          label: __DARWIN__ ? 'Sign Out' : 'Sign out',
          action: () => this.props.onLogout(account),
        },
      ]
      showContextualMenu(items)
    }
  }
}
