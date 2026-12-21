import * as React from 'react'
import { Disposable } from 'event-kit'
import { AppStore } from '../../lib/stores'
import { Dispatcher } from '../dispatcher'
import { PopupType } from '../../models/popup'
import { IActiveTaskEntry, ISyncLogEntry } from '../../lib/sync-activity-log'
import { ISyncQueueEntry } from '../../lib/stores/helpers/repository-sync-scheduler'
import { ISyncSettings } from '../../models/sync-settings'
import { Octicon } from '../octicons'
import * as octicons from '../octicons/octicons.generated'

interface ISyncStatusBarProps {
  readonly appStore: AppStore
  readonly dispatcher: Dispatcher
  readonly repositoryCount: number
  readonly syncSettings: ISyncSettings
}

interface ISyncStatusBarState {
  readonly active: ReadonlyArray<IActiveTaskEntry>
  readonly lastCompleted: ISyncLogEntry | null
  readonly queue: ReadonlyArray<ISyncQueueEntry>
  readonly batchTotal: number
  readonly now: number
}

function formatShortDuration(ms: number): string {
  const sec = Math.max(0, Math.round(ms / 1000))
  if (sec < 60) {
    return `${sec}s`
  }
  const min = Math.floor(sec / 60)
  if (min < 60) {
    return `${min}m`
  }
  const hr = Math.floor(min / 60)
  return `${hr}h ${min % 60}m`
}

/**
 * Slim bottom status bar displaying live background repository sync progress,
 * active repositories per storage lane (local vs network/SMB), and remaining
 * queued checks. Clicking opens the full Background Activity & Queue dialog.
 */
export class SyncStatusBar extends React.Component<
  ISyncStatusBarProps,
  ISyncStatusBarState
> {
  private logDisposable: Disposable | null = null
  private timerId: number | null = null
  private currentTimerMs = 0

  public constructor(props: ISyncStatusBarProps) {
    super(props)
    const snap = props.appStore.syncActivityLog.getSnapshot()
    const queue = props.appStore.getSyncQueueSnapshot()
    this.state = {
      active: snap.active,
      lastCompleted: snap.history[0] ?? null,
      queue,
      batchTotal: 0,
      now: Date.now(),
    }
  }

  public componentDidMount() {
    this.logDisposable = this.props.appStore.syncActivityLog.onDidChange(
      this.refreshState
    )
    this.scheduleTimer(this.state.active.length > 0 ? 1000 : 15000)
  }

  public componentWillUnmount() {
    if (this.logDisposable !== null) {
      this.logDisposable.dispose()
      this.logDisposable = null
    }
    if (this.timerId !== null) {
      window.clearInterval(this.timerId)
      this.timerId = null
    }
  }

  private scheduleTimer(intervalMs: number) {
    if (this.currentTimerMs === intervalMs && this.timerId !== null) {
      return
    }
    if (this.timerId !== null) {
      window.clearInterval(this.timerId)
    }
    this.currentTimerMs = intervalMs
    this.timerId = window.setInterval(this.refreshState, intervalMs)
  }

  private refreshState = () => {
    const now = Date.now()
    const snap = this.props.appStore.syncActivityLog.getSnapshot()
    const queue = this.props.appStore.getSyncQueueSnapshot()
    const dueAndActiveCount =
      snap.active.length +
      queue.filter(
        e => !e.repository.missing && !e.isSyncing && e.nextDueAt <= now
      ).length

    this.scheduleTimer(snap.active.length > 0 ? 1000 : 15000)

    this.setState(prev => {
      const batchTotal =
        dueAndActiveCount === 0
          ? 0
          : Math.max(prev.batchTotal, dueAndActiveCount)
      return {
        active: snap.active,
        lastCompleted: snap.history[0] ?? null,
        queue,
        batchTotal,
        now,
      }
    })
  }

  private onOpenActivityDialog = () => {
    this.props.dispatcher.showPopup({ type: PopupType.SyncActivity })
  }

  public render() {
    if (this.props.repositoryCount === 0) {
      return null
    }

    const { active, lastCompleted, queue, batchTotal, now } = this.state
    const { syncSettings } = this.props
    const isPaused = this.props.appStore.isBackgroundUpdatingPaused()

    const activeLocal = active.filter(t => t.lane === 'local').length
    const activeNetwork = active.filter(t => t.lane === 'network').length
    const dueWaiting = queue.filter(
      e => !e.repository.missing && !e.isSyncing && e.nextDueAt <= now
    ).length
    const remaining = active.length + dueWaiting

    let progressPercent: number | null = null
    if (remaining > 0 && batchTotal > 1) {
      const done = Math.max(0, batchTotal - remaining)
      progressPercent = Math.min(
        99,
        Math.max(4, Math.round((done / batchTotal) * 100))
      )
    }

    let statusContent: React.ReactNode
    if (isPaused) {
      statusContent = (
        <span className="sync-status-bar-text">Background sync paused</span>
      )
    } else if (active.length > 0) {
      const repoSummary = active
        .slice(0, 3)
        .map(t => `${t.repositoryName} (${t.label})`)
        .join(' · ')
      const extraCount = active.length > 3 ? ` +${active.length - 3}` : ''
      const queueSuffix = dueWaiting > 0 ? ` — ${dueWaiting} queued` : ''

      statusContent = (
        <span className="sync-status-bar-text">
          <strong>Checking:</strong> {repoSummary}
          {extraCount}
          {queueSuffix}
        </span>
      )
    } else {
      const nextDueEntry = queue.find(
        e =>
          !e.repository.missing &&
          e.nextDueAt > now &&
          e.nextDueAt < Number.MAX_SAFE_INTEGER
      )
      const nextLabel =
        nextDueEntry !== undefined
          ? `next check in ${formatShortDuration(nextDueEntry.nextDueAt - now)}`
          : null
      const lastLabel =
        lastCompleted !== null
          ? `Last: ${lastCompleted.repositoryName} (${formatShortDuration(
              now - lastCompleted.timestamp
            )} ago)`
          : null

      const parts = [
        `${this.props.repositoryCount} ${
          this.props.repositoryCount === 1 ? 'repo' : 'repos'
        }`,
        lastLabel,
        nextLabel,
      ].filter((p): p is string => p !== null)

      statusContent = (
        <span className="sync-status-bar-text sync-status-bar-idle">
          {parts.join(' · ')}
        </span>
      )
    }

    const laneText = `Local ${activeLocal}/${syncSettings.localLane.concurrency} · Network ${activeNetwork}/${syncSettings.networkLane.concurrency}`

    return (
      <div
        id="sync-status-bar"
        className={active.length > 0 ? 'is-active' : 'is-idle'}
      >
        {active.length > 0 ? (
          <div className="sync-status-bar-progress-track">
            <div
              className={
                progressPercent !== null
                  ? 'sync-status-bar-progress-fill'
                  : 'sync-status-bar-progress-fill indeterminate'
              }
              style={
                progressPercent !== null
                  ? { width: `${progressPercent}%` }
                  : undefined
              }
            />
          </div>
        ) : null}

        <button
          type="button"
          className="sync-status-bar-button"
          onClick={this.onOpenActivityDialog}
        >
          <span className="sync-status-bar-left">
            <Octicon
              symbol={octicons.sync}
              className={
                active.length > 0
                  ? 'sync-status-bar-icon sync-activity-spin'
                  : 'sync-status-bar-icon'
              }
            />
            {statusContent}
          </span>
          <span className="sync-status-bar-right">
            {progressPercent !== null ? (
              <span className="sync-status-bar-pct">{progressPercent}%</span>
            ) : null}
            <span className="sync-status-bar-lanes">{laneText}</span>
          </span>
        </button>
      </div>
    )
  }
}
