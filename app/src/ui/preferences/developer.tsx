import * as React from 'react'
import { DialogContent } from '../dialog'
import { Checkbox, CheckboxValue } from '../lib/checkbox'
import { Button } from '../lib/button'
import { Row } from '../lib/row'
import { ISyncSettings } from '../../models/sync-settings'
import {
  clearPerfLog,
  getPerfLogInfo,
  IPerfLogInfo,
  isPerfProfilingEnabled,
  setPerfProfilingEnabled,
} from '../../lib/perf-profiler'
import { showItemInFolder } from '../main-process-proxy'
import { shell } from '../../lib/app-shell'
import { InputError } from '../lib/input-description/input-error'

interface IDeveloperPreferencesProps {
  readonly repositoryCount: number
  readonly syncSettings: ISyncSettings
  readonly onOpenSyncActivity: () => void
}

interface IDeveloperPreferencesState {
  readonly profilingEnabled: boolean
  readonly logInfo: IPerfLogInfo | null
  readonly isBusy: boolean
  readonly message: string | null
  readonly errorMessage: string | null
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) {
    return `${bytes} B`
  }
  if (bytes < 1024 * 1024) {
    return `${(bytes / 1024).toFixed(1)} KB`
  }
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`
}

export class DeveloperPreferences extends React.Component<
  IDeveloperPreferencesProps,
  IDeveloperPreferencesState
> {
  private isMountedComponent = false

  public constructor(props: IDeveloperPreferencesProps) {
    super(props)
    this.state = {
      profilingEnabled: isPerfProfilingEnabled(),
      logInfo: null,
      isBusy: false,
      message: null,
      errorMessage: null,
    }
  }

  public componentDidMount() {
    this.isMountedComponent = true
    void this.refreshLogInfo()
  }

  public componentWillUnmount() {
    this.isMountedComponent = false
  }

  private refreshLogInfo = async () => {
    try {
      const logInfo = await getPerfLogInfo()
      if (this.isMountedComponent) {
        this.setState({ logInfo, errorMessage: null })
      }
    } catch (err) {
      if (this.isMountedComponent) {
        this.setState({
          errorMessage: err instanceof Error ? err.message : String(err),
        })
      }
    }
  }

  private onProfilingEnabledChanged = (
    event: React.FormEvent<HTMLInputElement>
  ) => {
    const enabled = event.currentTarget.checked
    setPerfProfilingEnabled(enabled, {
      repositoryCount: this.props.repositoryCount,
      syncSettings: this.props.syncSettings,
    })
    this.setState({
      profilingEnabled: enabled,
      message: enabled
        ? 'Performance profiling log enabled. Let the app run normally, then inspect perf-profile.jsonl.'
        : 'Performance profiling log disabled and flushed.',
      errorMessage: null,
    })
    window.setTimeout(() => {
      void this.refreshLogInfo()
    }, 250)
  }

  private onOpenLogFolder = () => {
    const { logInfo } = this.state
    if (logInfo === null) {
      return
    }
    if (logInfo.sizeBytes > 0) {
      showItemInFolder(logInfo.logPath)
    } else {
      void shell.openPath(logInfo.logDir)
    }
  }

  private onClearLog = async () => {
    this.setState({ isBusy: true, message: null, errorMessage: null })
    try {
      await clearPerfLog()
      const logInfo = await getPerfLogInfo()
      if (this.isMountedComponent) {
        this.setState({
          isBusy: false,
          logInfo,
          message: 'Performance log cleared.',
        })
      }
    } catch (err) {
      if (this.isMountedComponent) {
        this.setState({
          isBusy: false,
          errorMessage: err instanceof Error ? err.message : String(err),
        })
      }
    }
  }

  public render() {
    const { profilingEnabled, logInfo, isBusy, message, errorMessage } =
      this.state

    const totalSize =
      logInfo !== null ? logInfo.sizeBytes + logInfo.rotatedSizeBytes : 0

    return (
      <DialogContent>
        <div className="advanced-section developer-profiling-section">
          <h2>Performance &amp; sync profiling</h2>
          <Checkbox
            label="Enable local performance profiling log (JSONL)"
            value={profilingEnabled ? CheckboxValue.On : CheckboxValue.Off}
            onChange={this.onProfilingEnabledChanged}
            ariaDescribedBy="developer-perf-profiling-description"
          />
          <div
            id="developer-perf-profiling-description"
            className="settings-description"
          >
            <p>
              Records per-command Git timings (<code>git status</code>,{' '}
              <code>ls-remote</code>, <code>fetch</code>, etc.), background sync
              phase breakdowns, and foreground repository switch durations to a
              local JSONL file (auto-rotated at 8 MB; never leaves your
              computer).
            </p>
            <p>
              Takes effect immediately. Disable when finished profiling for zero
              overhead.
            </p>
          </div>

          {logInfo !== null ? (
            <div className="developer-log-info-box">
              <div className="developer-log-path">
                <strong>Log file:</strong> <code>{logInfo.logPath}</code>
              </div>
              <div className="developer-log-stats">
                <span>
                  <strong>Active log:</strong> {formatBytes(logInfo.sizeBytes)}{' '}
                  ({logInfo.lineCount} events)
                </span>
                {logInfo.rotatedSizeBytes > 0 ? (
                  <span>
                    {' · '}
                    <strong>Previous rotation:</strong>{' '}
                    {formatBytes(logInfo.rotatedSizeBytes)} (total{' '}
                    {formatBytes(totalSize)})
                  </span>
                ) : null}
              </div>
            </div>
          ) : null}

          <Row className="developer-log-actions">
            <Button
              onClick={this.onOpenLogFolder}
              disabled={logInfo === null || isBusy}
            >
              Open log folder
            </Button>
            <Button onClick={this.refreshLogInfo} disabled={isBusy}>
              Refresh stats
            </Button>
            <Button
              onClick={this.onClearLog}
              disabled={isBusy || totalSize === 0}
            >
              Clear log
            </Button>
            <Button onClick={this.props.onOpenSyncActivity}>
              Background Activity &amp; Queue…
            </Button>
          </Row>

          {message !== null ? (
            <p className="settings-description">{message}</p>
          ) : null}
          {errorMessage !== null ? (
            <InputError
              id="developer-perf-log-error"
              ariaLiveMessage={errorMessage}
            >
              {errorMessage}
            </InputError>
          ) : null}
        </div>
      </DialogContent>
    )
  }
}
