import * as React from 'react'
import { DialogContent } from '../dialog'
import { Checkbox, CheckboxValue } from '../lib/checkbox'
import { TextBox } from '../lib/text-box'
import { TextArea } from '../lib/text-area'
import { Button } from '../lib/button'
import { Select } from '../lib/select'
import { Repository } from '../../models/repository'
import {
  computeLogarithmicIntervalMs,
  DEFAULT_SYNC_SETTINGS,
  formatSyncInterval,
  ILaneSyncConfig,
  ISyncSettings,
  normalizePathForMatching,
  RepositoryStorageOverride,
} from '../../models/sync-settings'
import { resolveRepositoryStorageLane } from '../../lib/storage-classification'

interface ISyncPreferencesProps {
  readonly repositoryIndicatorsEnabled: boolean
  readonly syncSettings: ISyncSettings
  readonly repositories: ReadonlyArray<Repository>
  readonly onRepositoryIndicatorsEnabledChanged: (enabled: boolean) => void
  readonly onSyncSettingsChanged: (settings: ISyncSettings) => void
  readonly onRefreshAllRepositories: () => void
  readonly onOpenSyncActivity: () => void
  readonly onReclassifyAllRepositories: () => Promise<void>
}

interface ISyncPreferencesState {
  readonly networkPathsText: string
  readonly localPathsText: string
  readonly isReclassifying: boolean
}

const PreviewIdlePoints: ReadonlyArray<{
  readonly label: string
  readonly idleMs: number
}> = [
  { label: 'Active', idleMs: 0 },
  { label: '1h idle', idleMs: 60 * 60_000 },
  { label: '1d idle', idleMs: 24 * 60 * 60_000 },
  { label: '7d idle', idleMs: 7 * 24 * 60 * 60_000 },
  { label: '30d+', idleMs: 30 * 24 * 60 * 60_000 },
]

function parseLinesToPaths(text: string): ReadonlyArray<string> {
  return text
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(line => line.length > 0)
}

function parsePositiveInt(
  raw: string,
  fallback: number,
  min: number,
  max: number
): number {
  const n = parseInt(raw, 10)
  if (!Number.isFinite(n)) {
    return fallback
  }
  return Math.max(min, Math.min(max, n))
}

function parseMultiplier(raw: string, fallback: number): number {
  const n = parseFloat(raw)
  if (!Number.isFinite(n)) {
    return fallback
  }
  return Math.max(1, Math.min(5, Math.round(n * 10) / 10))
}

interface ILaneConfigCardProps {
  readonly title: string
  readonly subtitle: string
  readonly laneKey: 'localLane' | 'networkLane'
  readonly config: ILaneSyncConfig
  readonly onUpdateLane: (
    laneKey: 'localLane' | 'networkLane',
    patch: Partial<ILaneSyncConfig>
  ) => void
}

class LaneConfigCard extends React.Component<ILaneConfigCardProps> {
  private onMinIntervalChanged = (v: string) => {
    const { laneKey, config, onUpdateLane } = this.props
    onUpdateLane(laneKey, {
      minIntervalMinutes: parsePositiveInt(
        v,
        config.minIntervalMinutes,
        1,
        24 * 60
      ),
    })
  }

  private onMaxIntervalChanged = (v: string) => {
    const { laneKey, config, onUpdateLane } = this.props
    onUpdateLane(laneKey, {
      maxIntervalMinutes: parsePositiveInt(
        v,
        config.maxIntervalMinutes,
        1,
        7 * 24 * 60
      ),
    })
  }

  private onIdleScaleChanged = (v: string) => {
    const { laneKey, config, onUpdateLane } = this.props
    onUpdateLane(laneKey, {
      idleScaleMinutes: parsePositiveInt(
        v,
        config.idleScaleMinutes,
        5,
        7 * 24 * 60
      ),
    })
  }

  private onConcurrencyChanged = (v: string) => {
    const { laneKey, config, onUpdateLane } = this.props
    onUpdateLane(laneKey, {
      concurrency: parsePositiveInt(v, config.concurrency, 1, 8),
    })
  }

  private onStatusTimeoutChanged = (v: string) => {
    const { laneKey, config, onUpdateLane } = this.props
    onUpdateLane(laneKey, {
      statusTimeoutSeconds: parsePositiveInt(
        v,
        config.statusTimeoutSeconds,
        5,
        600
      ),
    })
  }

  private onFetchTimeoutChanged = (v: string) => {
    const { laneKey, config, onUpdateLane } = this.props
    onUpdateLane(laneKey, {
      fetchTimeoutSeconds: parsePositiveInt(
        v,
        config.fetchTimeoutSeconds,
        10,
        600
      ),
    })
  }

  public render() {
    const { title, subtitle, config } = this.props
    return (
      <div className="sync-lane-card">
        <h3>{title}</h3>
        <p className="settings-description">{subtitle}</p>
        <div className="sync-lane-grid">
          <TextBox
            label="Min interval (min)"
            value={String(config.minIntervalMinutes)}
            onValueChanged={this.onMinIntervalChanged}
          />
          <TextBox
            label="Max idle cap (min)"
            value={String(config.maxIntervalMinutes)}
            onValueChanged={this.onMaxIntervalChanged}
          />
          <TextBox
            label="Idle ramp scale (min)"
            value={String(config.idleScaleMinutes)}
            onValueChanged={this.onIdleScaleChanged}
          />
          <TextBox
            label="Concurrency"
            value={String(config.concurrency)}
            onValueChanged={this.onConcurrencyChanged}
          />
          <TextBox
            label="Status timeout (sec)"
            value={String(config.statusTimeoutSeconds)}
            onValueChanged={this.onStatusTimeoutChanged}
          />
          <TextBox
            label="Fetch timeout (sec)"
            value={String(config.fetchTimeoutSeconds)}
            onValueChanged={this.onFetchTimeoutChanged}
          />
        </div>
        <div className="sync-curve-preview">
          <span className="sync-curve-label">Logarithmic cadence:</span>
          {PreviewIdlePoints.map(pt => (
            <span key={pt.label} className="sync-curve-chip">
              {pt.label}:{' '}
              <strong>
                {formatSyncInterval(
                  computeLogarithmicIntervalMs(config, pt.idleMs)
                )}
              </strong>
            </span>
          ))}
        </div>
      </div>
    )
  }
}

interface IRepoLaneRowProps {
  readonly repository: Repository
  readonly syncSettings: ISyncSettings
  readonly onOverrideChanged: (
    repoPath: string,
    override: RepositoryStorageOverride
  ) => void
}

class RepoLaneRow extends React.Component<IRepoLaneRowProps> {
  private onSelectChanged = (event: React.FormEvent<HTMLSelectElement>) => {
    this.props.onOverrideChanged(
      this.props.repository.path,
      event.currentTarget.value as RepositoryStorageOverride
    )
  }

  public render() {
    const { repository, syncSettings } = this.props
    const resolved = resolveRepositoryStorageLane(repository.path, syncSettings)
    const key = normalizePathForMatching(repository.path)
    const override = syncSettings.repositoryOverrides[key] ?? 'auto'

    return (
      <div className="sync-repo-row">
        <div className="sync-repo-info">
          <div className="sync-repo-name">
            <strong>{repository.alias ?? repository.name}</strong>
            <span
              className={`sync-lane-badge sync-lane-badge-${resolved.lane}`}
            >
              {override === 'manual'
                ? 'Manual only'
                : resolved.lane === 'network'
                ? 'Network'
                : 'Local'}
            </span>
          </div>
          <div className="sync-repo-path">
            {repository.path} ·{' '}
            {override === 'manual'
              ? 'Background sync disabled'
              : resolved.detail}
          </div>
        </div>
        <Select value={override} onChange={this.onSelectChanged}>
          <option value="auto">Auto ({resolved.lane})</option>
          <option value="local">Force Local</option>
          <option value="local-normal">Force Local (untracked=normal)</option>
          <option value="network">Force Network</option>
          <option value="manual">Manual only (skip bg sync)</option>
        </Select>
      </div>
    )
  }
}

export class SyncPreferences extends React.Component<
  ISyncPreferencesProps,
  ISyncPreferencesState
> {
  public constructor(props: ISyncPreferencesProps) {
    super(props)

    this.state = {
      networkPathsText: props.syncSettings.networkMountPaths.join('\n'),
      localPathsText: props.syncSettings.localDiskPaths.join('\n'),
      isReclassifying: false,
    }
  }

  private updateSettings(patch: Partial<ISyncSettings>) {
    this.props.onSyncSettingsChanged({
      ...this.props.syncSettings,
      ...patch,
    })
  }

  private updateLane = (
    laneKey: 'localLane' | 'networkLane',
    patch: Partial<ILaneSyncConfig>
  ) => {
    const current = this.props.syncSettings[laneKey]
    const next: ILaneSyncConfig = {
      ...current,
      ...patch,
    }
    const fixedMax = Math.max(next.minIntervalMinutes, next.maxIntervalMinutes)
    this.updateSettings({
      [laneKey]: {
        ...next,
        maxIntervalMinutes: fixedMax,
      },
    })
  }

  private onRepositoryIndicatorsEnabledChanged = (
    event: React.FormEvent<HTMLInputElement>
  ) => {
    this.props.onRepositoryIndicatorsEnabledChanged(event.currentTarget.checked)
  }

  private onSyncWhenUnfocusedChanged = (
    event: React.FormEvent<HTMLInputElement>
  ) => {
    this.updateSettings({ syncWhenUnfocused: event.currentTarget.checked })
  }

  private onUnfocusedMultiplierChanged = (value: string) => {
    this.updateSettings({
      unfocusedMultiplier: parseMultiplier(
        value,
        this.props.syncSettings.unfocusedMultiplier
      ),
    })
  }

  private onUseLsRemotePreCheckChanged = (
    event: React.FormEvent<HTMLInputElement>
  ) => {
    this.updateSettings({
      useLsRemotePreCheckOnNetwork: event.currentTarget.checked,
    })
  }

  private onUseNormalUntrackedChanged = (
    event: React.FormEvent<HTMLInputElement>
  ) => {
    this.updateSettings({
      useNormalUntrackedOnNetwork: event.currentTarget.checked,
    })
  }

  private onRefreshIndexCacheChanged = (
    event: React.FormEvent<HTMLInputElement>
  ) => {
    this.updateSettings({
      refreshIndexCacheOnForeground: event.currentTarget.checked,
    })
  }

  private onSkipSubmoduleFetchChanged = (
    event: React.FormEvent<HTMLInputElement>
  ) => {
    this.updateSettings({
      skipSubmoduleFetchInBackground: event.currentTarget.checked,
    })
  }

  private onNetworkPathsChanged = (value: string) => {
    this.setState({ networkPathsText: value })
    this.updateSettings({
      networkMountPaths: parseLinesToPaths(value),
    })
  }

  private onLocalPathsChanged = (value: string) => {
    this.setState({ localPathsText: value })
    this.updateSettings({
      localDiskPaths: parseLinesToPaths(value),
    })
  }

  private onRepoOverrideChanged = (
    repoPath: string,
    override: RepositoryStorageOverride
  ) => {
    const key = normalizePathForMatching(repoPath)
    const nextOverrides: Record<string, RepositoryStorageOverride> = {
      ...this.props.syncSettings.repositoryOverrides,
    }
    if (override === 'auto') {
      delete nextOverrides[key]
    } else {
      nextOverrides[key] = override
    }
    this.updateSettings({ repositoryOverrides: nextOverrides })
  }

  private onResetDefaults = () => {
    this.props.onSyncSettingsChanged({
      ...DEFAULT_SYNC_SETTINGS,
      networkMountPaths: this.props.syncSettings.networkMountPaths,
      localDiskPaths: this.props.syncSettings.localDiskPaths,
      repositoryOverrides: this.props.syncSettings.repositoryOverrides,
    })
  }

  private onReclassifyClick = async () => {
    this.setState({ isReclassifying: true })
    try {
      await this.props.onReclassifyAllRepositories()
    } finally {
      this.setState({ isReclassifying: false })
    }
  }

  private renderRepositoryLaneList() {
    const { repositories, syncSettings } = this.props
    if (repositories.length === 0) {
      return null
    }

    return (
      <div className="sync-section">
        <h3>Tracked repositories ({repositories.length})</h3>
        <p className="settings-description">
          Effective lane after applying per-repository overrides, path rules,
          and OS mount detection.
        </p>
        <div className="sync-repo-list">
          {repositories.map(repo => (
            <RepoLaneRow
              key={repo.id}
              repository={repo}
              syncSettings={syncSettings}
              onOverrideChanged={this.onRepoOverrideChanged}
            />
          ))}
        </div>
      </div>
    )
  }

  public render() {
    const { syncSettings, repositoryIndicatorsEnabled } = this.props

    return (
      <DialogContent className="sync-preferences">
        <div className="sync-section">
          <h2>Background sync queue</h2>
          <Checkbox
            label="Track status and remote commits for all added repositories"
            value={
              repositoryIndicatorsEnabled ? CheckboxValue.On : CheckboxValue.Off
            }
            onChange={this.onRepositoryIndicatorsEnabledChanged}
          />
          <Checkbox
            label="Keep updating in the background when window is unfocused"
            value={
              syncSettings.syncWhenUnfocused
                ? CheckboxValue.On
                : CheckboxValue.Off
            }
            onChange={this.onSyncWhenUnfocusedChanged}
          />
          {syncSettings.syncWhenUnfocused && (
            <div className="sync-inline-field">
              <TextBox
                label="Unfocused interval multiplier (1.0 – 5.0×)"
                value={String(syncSettings.unfocusedMultiplier)}
                onValueChanged={this.onUnfocusedMultiplierChanged}
              />
            </div>
          )}
          <div className="sync-actions-row">
            <Button onClick={this.props.onRefreshAllRepositories}>
              Refresh All Repositories Now
            </Button>
            <Button onClick={this.props.onOpenSyncActivity}>
              Activity &amp; Queue…
            </Button>
            <Button onClick={this.onResetDefaults}>Reset Timings</Button>
          </div>
        </div>

        <div className="sync-section">
          <h2>Two-lane logarithmic schedule</h2>
          <p className="settings-description">
            Local and network repositories run on independent queues with
            per-repo timeouts so a slow or offline share can never block other
            repositories. Idle repositories ramp logarithmically up to the max
            cap and are never dropped.
          </p>
          <LaneConfigCard
            title="Local disks lane"
            subtitle="Fast local SSD/HDD repositories."
            laneKey="localLane"
            config={syncSettings.localLane}
            onUpdateLane={this.updateLane}
          />
          <LaneConfigCard
            title="Network / SMB mounts lane"
            subtitle="Serialized SMB/NFS/remote shares; yields to active foreground refreshes."
            laneKey="networkLane"
            config={syncSettings.networkLane}
            onUpdateLane={this.updateLane}
          />
        </div>

        <div className="sync-section">
          <h2>Performance &amp; SMB optimizations</h2>
          <Checkbox
            label="Use lightweight git ls-remote pre-check before git fetch on Network mounts"
            value={
              syncSettings.useLsRemotePreCheckOnNetwork
                ? CheckboxValue.On
                : CheckboxValue.Off
            }
            onChange={this.onUseLsRemotePreCheckChanged}
          />
          <Checkbox
            label="Use --untracked-files=normal instead of --untracked-files=all on Network mounts"
            value={
              syncSettings.useNormalUntrackedOnNetwork
                ? CheckboxValue.On
                : CheckboxValue.Off
            }
            onChange={this.onUseNormalUntrackedChanged}
          />
          <p className="settings-description">
            Disabled by default to match standard GitHub Desktop. Enable if
            repositories on SMB shares contain large untracked directories. For
            individual large local repos (e.g. Blender), select &ldquo;Force
            Local (untracked=normal)&rdquo; below.
          </p>
          <Checkbox
            label="Allow foreground refreshes to update .git/index stat cache"
            value={
              syncSettings.refreshIndexCacheOnForeground
                ? CheckboxValue.On
                : CheckboxValue.Off
            }
            onChange={this.onRefreshIndexCacheChanged}
          />
          <p className="settings-description">
            Prevents Git from re-hashing unchanged files over SMB and large
            local repos on every status check.
          </p>
          <Checkbox
            label="Skip recursive submodule fetch (--recurse-submodules=on-demand) during background sync"
            value={
              syncSettings.skipSubmoduleFetchInBackground
                ? CheckboxValue.On
                : CheckboxValue.Off
            }
            onChange={this.onSkipSubmoduleFetchChanged}
          />
          <p className="settings-description">
            Avoids probing multi-GB precompiled submodules during background
            syncs while preserving recursive fetch on manual user Fetch.
          </p>
        </div>

        <div className="sync-section">
          <h2>Mount &amp; disk path rules</h2>
          <p className="settings-description">
            Define explicit drive letters or mount prefixes (one per line). User
            rules override OS auto-detection (longest prefix wins).
          </p>
          <div className="sync-paths-grid">
            <TextArea
              label="Network / Slow mounts"
              placeholder={'W:\\\n\\\\nas\\projects\n/mnt/nas'}
              rows={4}
              value={this.state.networkPathsText}
              onValueChanged={this.onNetworkPathsChanged}
            />
            <TextArea
              label="Local disks (overrides auto-detect)"
              placeholder={'C:\\\nE:\\\n/home/user/src'}
              rows={4}
              value={this.state.localPathsText}
              onValueChanged={this.onLocalPathsChanged}
            />
          </div>
          <div className="sync-actions-row">
            <Button
              disabled={this.state.isReclassifying}
              onClick={this.onReclassifyClick}
            >
              {this.state.isReclassifying
                ? 'Detecting…'
                : 'Re-detect OS Mounts'}
            </Button>
          </div>
        </div>

        {this.renderRepositoryLaneList()}
      </DialogContent>
    )
  }
}
