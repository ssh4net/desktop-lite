import * as React from 'react'
import { DialogContent } from '../dialog'
import { LinkButton } from '../lib/link-button'
import { Row } from '../../ui/lib/row'
import { Select } from '../lib/select'
import { Shell, parse as parseShell } from '../../lib/shells'
import { suggestedExternalEditor } from '../../lib/editors/shared'
import { CustomIntegrationForm } from './custom-integration-form'
import { ICustomIntegration } from '../../lib/custom-integration'
import { TextBox } from '../lib/text-box'
import { Button } from '../lib/button'
import { InputError } from '../lib/input-description/input-error'
import { showOpenDialog } from '../main-process-proxy'
import { copilotAppMarketingUrl } from '../../lib/copilot-app'
import {
  getBrowserIntegrationStatus,
  IBrowserIntegrationStatus,
  registerBrowserIntegration,
  restoreBrowserIntegration,
} from '../../lib/browser-integration'

const CustomIntegrationValue = 'other'

interface IIntegrationsPreferencesProps {
  readonly availableEditors: ReadonlyArray<string>
  readonly selectedExternalEditor: string | null
  readonly availableShells: ReadonlyArray<Shell>
  readonly selectedShell: Shell
  readonly useCustomEditor: boolean
  readonly customEditor: ICustomIntegration
  readonly useCustomShell: boolean
  readonly customShell: ICustomIntegration
  readonly copilotAppPath: string
  readonly copilotAppPathError?: string
  readonly onSelectedEditorChanged: (editor: string) => void
  readonly onSelectedShellChanged: (shell: Shell) => void
  readonly onUseCustomEditorChanged: (useCustomEditor: boolean) => void
  readonly onCustomEditorChanged: (customEditor: ICustomIntegration) => void
  readonly onUseCustomShellChanged: (useCustomShell: boolean) => void
  readonly onCustomShellChanged: (customShell: ICustomIntegration) => void
  readonly onCopilotAppPathChanged: (path: string) => void
}

interface IIntegrationsPreferencesState {
  readonly selectedExternalEditor: string | null
  readonly selectedShell: Shell
  readonly useCustomEditor: boolean
  readonly customEditor: ICustomIntegration
  readonly useCustomShell: boolean
  readonly customShell: ICustomIntegration
  readonly copilotAppPath: string
  readonly browserIntegration: IBrowserIntegrationStatus | null
  readonly browserIntegrationBusy: boolean
  readonly browserIntegrationMessage: string | null
  readonly browserIntegrationError: string | null
}

export class Integrations extends React.Component<
  IIntegrationsPreferencesProps,
  IIntegrationsPreferencesState
> {
  private customEditorFormRef = React.createRef<CustomIntegrationForm>()
  private customShellFormRef = React.createRef<CustomIntegrationForm>()
  private isMountedComponent = false

  public constructor(props: IIntegrationsPreferencesProps) {
    super(props)

    this.state = {
      selectedExternalEditor: this.props.selectedExternalEditor,
      selectedShell: this.props.selectedShell,
      useCustomEditor: this.props.useCustomEditor,
      customEditor: this.props.customEditor,
      useCustomShell: this.props.useCustomShell,
      customShell: this.props.customShell,
      copilotAppPath: this.props.copilotAppPath,
      browserIntegration: null,
      browserIntegrationBusy: false,
      browserIntegrationMessage: null,
      browserIntegrationError: null,
    }
  }

  public async componentWillReceiveProps(
    nextProps: IIntegrationsPreferencesProps
  ) {
    const editors = nextProps.availableEditors
    let selectedExternalEditor = nextProps.selectedExternalEditor
    if (editors.length) {
      const indexOf = selectedExternalEditor
        ? editors.indexOf(selectedExternalEditor)
        : -1
      if (indexOf === -1) {
        selectedExternalEditor = editors[0]
        nextProps.onSelectedEditorChanged(selectedExternalEditor)
      }
    }

    const shells = nextProps.availableShells
    let selectedShell = nextProps.selectedShell
    if (shells.length) {
      const indexOf = shells.indexOf(selectedShell)
      if (indexOf === -1) {
        selectedShell = shells[0]
        nextProps.onSelectedShellChanged(selectedShell)
      }
    }
    this.setState({
      selectedExternalEditor,
      selectedShell,
      useCustomEditor: nextProps.useCustomEditor,
      useCustomShell: nextProps.useCustomShell,
      customShell: nextProps.customShell,
      customEditor: nextProps.customEditor,
      copilotAppPath: nextProps.copilotAppPath,
    })
  }

  public componentDidMount(): void {
    const {
      availableEditors,
      availableShells,
      useCustomEditor,
      useCustomShell,
    } = this.props

    // When there are no available editors or shells, the `Select` component
    // will have the custom editor or shell already selected, but we need
    // to handle that as initial value, otherwise the custom integration
    // form won't be rendered.

    if (availableEditors.length === 0 && !useCustomEditor) {
      this.setSelectedEditor(CustomIntegrationValue)
    }

    if (availableShells.length === 0 && !useCustomShell) {
      this.setSelectedShell(CustomIntegrationValue)
    }

    this.isMountedComponent = true
    void this.loadBrowserIntegrationStatus()
  }

  public componentWillUnmount(): void {
    this.isMountedComponent = false
  }

  private async loadBrowserIntegrationStatus() {
    try {
      const status = await getBrowserIntegrationStatus()
      if (this.isMountedComponent) {
        this.setState({
          browserIntegration: status,
          browserIntegrationError: null,
        })
      }
    } catch (error) {
      if (this.isMountedComponent) {
        this.setState({
          browserIntegrationError:
            error instanceof Error ? error.message : String(error),
        })
      }
    }
  }

  private onRegisterBrowserIntegration = async () => {
    this.setState({
      browserIntegrationBusy: true,
      browserIntegrationMessage: null,
      browserIntegrationError: null,
    })
    try {
      const status = await registerBrowserIntegration()
      if (this.isMountedComponent) {
        this.setState({
          browserIntegration: status,
          browserIntegrationBusy: false,
          browserIntegrationMessage:
            'Registered GitHub Desktop Lite for "Open with GitHub Desktop" browser links.',
        })
      }
    } catch (error) {
      if (this.isMountedComponent) {
        this.setState({
          browserIntegrationBusy: false,
          browserIntegrationError:
            error instanceof Error ? error.message : String(error),
        })
      }
    }
  }

  private onRestoreBrowserIntegration = async () => {
    this.setState({
      browserIntegrationBusy: true,
      browserIntegrationMessage: null,
      browserIntegrationError: null,
    })
    try {
      const status = await restoreBrowserIntegration()
      if (this.isMountedComponent) {
        this.setState({
          browserIntegration: status,
          browserIntegrationBusy: false,
          browserIntegrationMessage: 'Restored the previous protocol handler.',
        })
      }
    } catch (error) {
      if (this.isMountedComponent) {
        this.setState({
          browserIntegrationBusy: false,
          browserIntegrationError:
            error instanceof Error ? error.message : String(error),
        })
      }
    }
  }

  public componentDidUpdate(
    prevProps: IIntegrationsPreferencesProps,
    prevState: IIntegrationsPreferencesState
  ): void {
    // When the user switches to the custom editor or shell, we want to focus the
    // path input field.
    if (!prevState.useCustomEditor && this.state.useCustomEditor) {
      this.customEditorFormRef.current?.focus()
    }

    if (!prevState.useCustomShell && this.state.useCustomShell) {
      this.customShellFormRef.current?.focus()
    }
  }

  private onSelectedEditorChanged = (
    event: React.FormEvent<HTMLSelectElement>
  ) => {
    const value = event.currentTarget.value
    if (!value) {
      return
    }

    this.setSelectedEditor(value)
  }

  private setSelectedEditor = (editor: string) => {
    if (editor === CustomIntegrationValue) {
      this.setState({ useCustomEditor: true })
      this.props.onUseCustomEditorChanged(true)
    } else {
      this.setState({
        useCustomEditor: false,
        selectedExternalEditor: editor,
      })
      this.props.onUseCustomEditorChanged(false)
      this.props.onSelectedEditorChanged(editor)
    }
  }

  private onSelectedShellChanged = (
    event: React.FormEvent<HTMLSelectElement>
  ) => {
    const value = event.currentTarget.value
    if (!value) {
      return
    }

    this.setSelectedShell(value)
  }

  private setSelectedShell = (shell: string) => {
    if (shell === CustomIntegrationValue) {
      this.setState({ useCustomShell: true })
      this.props.onUseCustomShellChanged(true)
    } else {
      const parsedValue = parseShell(shell)
      this.setState({
        useCustomShell: false,
        selectedShell: parsedValue,
      })
      this.props.onSelectedShellChanged(parsedValue)
      this.props.onUseCustomShellChanged(false)
    }
  }

  private renderExternalEditor() {
    const options = this.props.availableEditors
    const { selectedExternalEditor, useCustomEditor } = this.state

    return (
      <Select
        aria-label="External editor"
        value={
          useCustomEditor
            ? CustomIntegrationValue
            : selectedExternalEditor ?? undefined
        }
        onChange={this.onSelectedEditorChanged}
      >
        {options.map(n => (
          <option key={n} value={n}>
            {n}
          </option>
        ))}
        <option key={CustomIntegrationValue} value={CustomIntegrationValue}>
          {__DARWIN__ ? 'Configure Custom Editor…' : 'Configure custom editor…'}
        </option>
      </Select>
    )
  }

  private renderNoExternalEditorHint() {
    const options = this.props.availableEditors
    if (options.length > 0) {
      return null
    }

    return (
      <Row>
        <div className="no-options-found">
          <span>
            No other editors found.{' '}
            <LinkButton uri={suggestedExternalEditor.url}>
              Install {suggestedExternalEditor.name}?
            </LinkButton>
          </span>
        </div>
      </Row>
    )
  }

  private renderCustomExternalEditor() {
    return (
      <Row>
        <CustomIntegrationForm
          id="custom-editor"
          ref={this.customEditorFormRef}
          path={this.state.customEditor.path ?? ''}
          arguments={this.state.customEditor.arguments}
          onPathChanged={this.onCustomEditorPathChanged}
          onArgumentsChanged={this.onCustomEditorArgumentsChanged}
        />
      </Row>
    )
  }

  private onCustomEditorPathChanged = (path: string, bundleID?: string) => {
    const customEditor: ICustomIntegration = {
      path,
      bundleID,
      arguments: this.state.customEditor.arguments ?? [],
    }

    this.setState({ customEditor })
    this.props.onCustomEditorChanged(customEditor)
  }

  private onCustomEditorArgumentsChanged = (args: string) => {
    const customEditor: ICustomIntegration = {
      path: this.state.customEditor.path,
      bundleID: this.state.customEditor.bundleID,
      arguments: args,
    }

    this.setState({ customEditor })
    this.props.onCustomEditorChanged(customEditor)
  }

  private renderSelectedShell() {
    const options = this.props.availableShells
    const { selectedShell, useCustomShell } = this.state

    return (
      <Select
        aria-label="Shell"
        value={useCustomShell ? CustomIntegrationValue : selectedShell}
        onChange={this.onSelectedShellChanged}
      >
        {options.map(n => (
          <option key={n} value={n}>
            {n}
          </option>
        ))}
        <option key={CustomIntegrationValue} value={CustomIntegrationValue}>
          {__DARWIN__ ? 'Configure Custom Shell…' : 'Configure custom shell…'}
        </option>
      </Select>
    )
  }

  private renderCustomShell() {
    return (
      <Row>
        <CustomIntegrationForm
          id="custom-shell"
          ref={this.customShellFormRef}
          path={this.state.customShell.path}
          arguments={this.state.customShell.arguments}
          onPathChanged={this.onCustomShellPathChanged}
          onArgumentsChanged={this.onCustomShellArgumentsChanged}
        />
      </Row>
    )
  }

  private onCustomShellPathChanged = (path: string, bundleID?: string) => {
    const customShell: ICustomIntegration = {
      path,
      bundleID,
      arguments: this.state.customShell.arguments ?? [],
    }

    this.setState({ customShell })
    this.props.onCustomShellChanged(customShell)
  }

  private onCustomShellArgumentsChanged = (args: string) => {
    const customShell: ICustomIntegration = {
      path: this.state.customShell.path ?? '',
      bundleID: this.state.customShell.bundleID,
      arguments: args,
    }

    this.setState({ customShell })
    this.props.onCustomShellChanged(customShell)
  }

  private onCopilotAppPathChanged = (path: string) => {
    this.setState({ copilotAppPath: path })
    this.props.onCopilotAppPathChanged(path)
  }

  private onChooseCopilotAppPath = async () => {
    const path = await showOpenDialog({
      title: 'Choose GitHub Copilot',
      properties: __DARWIN__ ? ['openFile', 'openDirectory'] : ['openFile'],
      filters: [
        { name: 'GitHub Copilot', extensions: [__DARWIN__ ? 'app' : 'exe'] },
      ],
    })

    if (path !== null) {
      this.onCopilotAppPathChanged(path)
    }
  }

  private renderCopilotApp() {
    return (
      <fieldset>
        <legend>
          <h2>GitHub Copilot</h2>
        </legend>
        <p>
          Experience agent-driven development built natively on GitHub.{' '}
          <LinkButton uri={copilotAppMarketingUrl}>
            Learn more about GitHub Copilot
          </LinkButton>
          .
        </p>
        <Row>
          <div className="custom-integration-form-container">
            <div className="custom-integration-form-path-container">
              <TextBox
                label="App location"
                value={this.state.copilotAppPath}
                placeholder={
                  __DARWIN__
                    ? 'path to GitHub Copilot.app'
                    : 'path to github.exe'
                }
                onValueChanged={this.onCopilotAppPathChanged}
                ariaDescribedBy={
                  this.props.copilotAppPathError === undefined
                    ? undefined
                    : 'copilot-app-path-error'
                }
              />
              <Button onClick={this.onChooseCopilotAppPath}>Choose…</Button>
            </div>
            {this.props.copilotAppPathError !== undefined && (
              <div className="custom-integration-form-error">
                <InputError
                  id="copilot-app-path-error"
                  trackedUserInput={this.state.copilotAppPath}
                  ariaLiveMessage={this.props.copilotAppPathError}
                >
                  {this.props.copilotAppPathError}
                </InputError>
              </div>
            )}
          </div>
        </Row>
      </fieldset>
    )
  }

  private renderBrowserIntegration() {
    const {
      browserIntegration,
      browserIntegrationBusy,
      browserIntegrationMessage,
      browserIntegrationError,
    } = this.state

    if (browserIntegration === null && browserIntegrationError === null) {
      return null
    }

    const owner = browserIntegration?.registeredBy ?? 'none'
    const statusLabel =
      owner === 'lite'
        ? 'Currently handled by GitHub Desktop Lite (this executable).'
        : owner === 'official'
        ? 'Currently handled by official GitHub Desktop.'
        : owner === 'other'
        ? 'Currently handled by another application or copy.'
        : 'Not currently registered.'

    const registerButtonLabel =
      owner === 'official'
        ? 'Switch to GitHub Desktop Lite'
        : owner === 'lite'
        ? 'Re-register GitHub Desktop Lite'
        : 'Register GitHub Desktop Lite'

    const backupIsOfficial =
      browserIntegration?.backupCommand
        ?.toLowerCase()
        .includes('githubdesktop') === true ||
      browserIntegration?.backupCommand
        ?.toLowerCase()
        .includes('github-desktop') === true

    const restoreButtonLabel = backupIsOfficial
      ? 'Restore official GitHub Desktop'
      : 'Restore previous handler'

    return (
      <fieldset className="browser-integration-fieldset">
        <legend>
          <h2>{__DARWIN__ ? 'Browser Integration' : 'Browser integration'}</h2>
        </legend>
        <p className="git-settings-description">
          Controls which application opens{' '}
          <strong>Open with GitHub Desktop</strong> (
          <code>x-github-client://</code>) links from your web browser.
        </p>
        {browserIntegration !== null && !browserIntegration.supported ? (
          <p className="git-settings-description">
            Protocol registration on macOS is controlled by the app bundle
            metadata.
          </p>
        ) : (
          <>
            <p className="git-settings-description">
              <strong>Status:</strong> {statusLabel}
            </p>
            {browserIntegration?.currentCommand ? (
              <p className="git-settings-description browser-integration-command">
                <code>{browserIntegration.currentCommand}</code>
              </p>
            ) : null}
            <Row className="browser-integration-actions">
              <Button
                onClick={this.onRegisterBrowserIntegration}
                disabled={browserIntegrationBusy}
              >
                {registerButtonLabel}
              </Button>
              {browserIntegration?.canRestore ? (
                <Button
                  onClick={this.onRestoreBrowserIntegration}
                  disabled={browserIntegrationBusy}
                >
                  {restoreButtonLabel}
                </Button>
              ) : null}
            </Row>
            {browserIntegrationMessage !== null ? (
              <p className="git-settings-description">
                {browserIntegrationMessage}
              </p>
            ) : null}
            {browserIntegrationError !== null ? (
              <InputError
                id="browser-integration-error"
                ariaLiveMessage={browserIntegrationError}
              >
                {browserIntegrationError}
              </InputError>
            ) : null}
          </>
        )}
      </fieldset>
    )
  }

  public render() {
    return (
      <DialogContent>
        <fieldset>
          <legend>
            <h2>{__DARWIN__ ? 'External Editor' : 'External editor'}</h2>
          </legend>
          <Row>{this.renderExternalEditor()}</Row>
          {this.state.useCustomEditor && this.renderCustomExternalEditor()}
          {this.renderNoExternalEditorHint()}
        </fieldset>
        <fieldset>
          <legend>
            <h2>Shell</h2>
          </legend>
          <Row>{this.renderSelectedShell()}</Row>
          {this.state.useCustomShell && this.renderCustomShell()}
        </fieldset>
        {this.renderBrowserIntegration()}
        {this.renderCopilotApp()}
      </DialogContent>
    )
  }
}
