import * as React from 'react'
import * as Path from 'path'
import { Dialog, DialogContent, DialogFooter } from '../dialog'
import { OkCancelButtonGroup } from '../dialog/ok-cancel-button-group'
import { Button } from '../lib/button'
import { TextBox } from '../lib/text-box'
import { Checkbox, CheckboxValue } from '../lib/checkbox'
import { Row } from '../lib/row'
import { Dispatcher } from '../dispatcher'
import { Repository } from '../../models/repository'
import { CloningRepository } from '../../models/cloning-repository'
import { FoldoutType } from '../../lib/app-state'
import { showOpenDialog } from '../main-process-proxy'
import {
  buildExistingRepoPathSet,
  IDiscoveredOfficialRepo,
  IImportOfficialReposProgress,
  IImportOfficialReposReport,
  normalizeLocalRepoPath,
  scanOfficialDesktopRepositories,
} from '../../lib/desktop-import'
import { InputError } from '../lib/input-description/input-error'

interface IImportDesktopRepositoriesDialogProps {
  readonly dispatcher: Dispatcher
  readonly existingRepositories: ReadonlyArray<Repository | CloningRepository>
  readonly onDismissed: () => void
}

type RepoImportStatus = 'ready' | 'already-added' | 'missing'

interface IClassifiedRepo {
  readonly repo: IDiscoveredOfficialRepo
  readonly normalizedPath: string
  readonly displayName: string
  readonly status: RepoImportStatus
}

interface IImportDesktopRepositoriesDialogState {
  readonly sourceDir: string
  readonly foundProfile: boolean
  readonly items: ReadonlyArray<IClassifiedRepo>
  readonly selectedPaths: ReadonlySet<string>
  readonly warnings: ReadonlyArray<string>
  readonly isScanning: boolean
  readonly isImporting: boolean
  readonly progress: IImportOfficialReposProgress | null
  readonly filterText: string
  readonly errorMessage: string | null
  readonly report: IImportOfficialReposReport | null
  readonly uncheckedMissingPaths: ReadonlyArray<string>
  readonly removedMissingIds: ReadonlySet<number>
  readonly isRemovingMissing: boolean
  readonly hadNoReposBeforeImport: boolean
}

interface IImportRepoRowProps {
  readonly item: IClassifiedRepo
  readonly checked: boolean
  readonly disabled: boolean
  readonly onToggle: (normalizedPath: string) => void
}

class ImportRepoRow extends React.Component<IImportRepoRowProps> {
  private onChange = () => {
    this.props.onToggle(this.props.item.normalizedPath)
  }

  public render() {
    const { item, checked, disabled } = this.props
    const badgeText =
      item.status === 'already-added'
        ? 'Already added'
        : item.status === 'missing'
        ? 'Deleted / missing on disk (as-is)'
        : item.repo.isTutorial
        ? 'Tutorial'
        : null

    const badgeClass =
      item.status === 'already-added'
        ? 'import-desktop-badge import-desktop-badge-existing'
        : item.status === 'missing'
        ? 'import-desktop-badge import-desktop-badge-missing'
        : 'import-desktop-badge import-desktop-badge-tutorial'

    return (
      <div className={`import-desktop-row import-desktop-row-${item.status}`}>
        <Checkbox
          value={checked ? CheckboxValue.On : CheckboxValue.Off}
          disabled={disabled}
          onChange={this.onChange}
        />
        <div className="import-desktop-row-info">
          <div className="import-desktop-row-header">
            <span className="import-desktop-row-name">{item.displayName}</span>
            {item.repo.alias !== null ? (
              <span className="import-desktop-row-alias">
                ({item.repo.alias})
              </span>
            ) : null}
            {badgeText !== null ? (
              <span className={badgeClass}>{badgeText}</span>
            ) : null}
          </div>
          <div className="import-desktop-row-path">{item.repo.path}</div>
        </div>
      </div>
    )
  }
}

interface IMissingReportRowProps {
  readonly repository: Repository
  readonly disabled: boolean
  readonly onRemove: (repository: Repository) => void
}

class MissingReportRow extends React.Component<IMissingReportRowProps> {
  private onRemoveClick = () => {
    this.props.onRemove(this.props.repository)
  }

  public render() {
    const { repository, disabled } = this.props
    return (
      <div className="import-desktop-report-row">
        <div className="import-desktop-row-info">
          <div className="import-desktop-row-name">{repository.name}</div>
          <div className="import-desktop-row-path">{repository.path}</div>
        </div>
        <Button onClick={this.onRemoveClick} disabled={disabled}>
          Remove
        </Button>
      </div>
    )
  }
}

/**
 * Dialog for read-only scanning and bulk-importing repositories from an
 * official GitHub Desktop profile.
 *
 * Background synchronization is paused during the import and report review
 * phases so bulk imports complete quickly and only trigger standard background
 * sync once the user finishes reviewing the import report.
 */
export class ImportDesktopRepositoriesDialog extends React.Component<
  IImportDesktopRepositoriesDialogProps,
  IImportDesktopRepositoriesDialogState
> {
  private isMountedComponent = false
  private holdingBackgroundPause = false

  public constructor(props: IImportDesktopRepositoriesDialogProps) {
    super(props)
    this.state = {
      sourceDir: '',
      foundProfile: false,
      items: [],
      selectedPaths: new Set<string>(),
      warnings: [],
      isScanning: true,
      isImporting: false,
      progress: null,
      filterText: '',
      errorMessage: null,
      report: null,
      uncheckedMissingPaths: [],
      removedMissingIds: new Set<number>(),
      isRemovingMissing: false,
      hadNoReposBeforeImport: props.existingRepositories.length === 0,
    }
  }

  public componentDidMount() {
    this.isMountedComponent = true
    void this.runScan()
  }

  public componentWillUnmount() {
    this.isMountedComponent = false
    this.releaseBackgroundPause()
  }

  private acquireBackgroundPause() {
    if (!this.holdingBackgroundPause) {
      this.holdingBackgroundPause = true
      this.props.dispatcher.pauseBackgroundUpdates()
    }
  }

  private releaseBackgroundPause() {
    if (this.holdingBackgroundPause) {
      this.holdingBackgroundPause = false
      this.props.dispatcher.resumeBackgroundUpdates()
    }
  }

  private classifyRepositories(
    discovered: ReadonlyArray<IDiscoveredOfficialRepo>
  ): {
    items: ReadonlyArray<IClassifiedRepo>
    defaultSelected: Set<string>
  } {
    const existingSet = buildExistingRepoPathSet(
      this.props.existingRepositories
    )
    const items: IClassifiedRepo[] = []
    const defaultSelected = new Set<string>()

    for (const repo of discovered) {
      const normalizedPath = normalizeLocalRepoPath(repo.path)
      const status: RepoImportStatus = existingSet.has(normalizedPath)
        ? 'already-added'
        : repo.existsOnDisk
        ? 'ready'
        : 'missing'
      const displayName =
        Path.basename(repo.path.replace(/[\\/]+$/, '')) || repo.path

      items.push({
        repo,
        normalizedPath,
        displayName,
        status,
      })

      if (status === 'ready' && !repo.isTutorial) {
        defaultSelected.add(normalizedPath)
      }
    }

    // Show importable on-disk repos first, then missing/deleted, then already-added.
    const statusOrder: Record<RepoImportStatus, number> = {
      ready: 0,
      missing: 1,
      'already-added': 2,
    }
    items.sort(
      (a, b) =>
        statusOrder[a.status] - statusOrder[b.status] ||
        a.displayName.localeCompare(b.displayName)
    )

    return { items, defaultSelected }
  }

  private async runScan(customDir?: string) {
    if (this.isMountedComponent) {
      this.setState({
        isScanning: true,
        errorMessage: null,
        report: null,
        progress: null,
      })
    }

    try {
      const result = await scanOfficialDesktopRepositories(customDir)
      if (!this.isMountedComponent) {
        return
      }

      const { items, defaultSelected } = this.classifyRepositories(
        result.repositories
      )

      this.setState({
        sourceDir: result.sourceDir,
        foundProfile: result.foundProfile,
        items,
        selectedPaths: defaultSelected,
        warnings: result.warnings,
        isScanning: false,
      })
    } catch (error) {
      if (!this.isMountedComponent) {
        return
      }
      this.setState({
        isScanning: false,
        errorMessage: error instanceof Error ? error.message : String(error),
      })
    }
  }

  private onRescan = () => {
    void this.runScan(this.state.sourceDir || undefined)
  }

  private onChooseFolder = async () => {
    const picked = await showOpenDialog({
      properties: ['openDirectory'],
    })
    if (picked !== null) {
      void this.runScan(picked)
    }
  }

  private onToggleItem = (normalizedPath: string) => {
    this.setState(prev => {
      const next = new Set(prev.selectedPaths)
      if (next.has(normalizedPath)) {
        next.delete(normalizedPath)
      } else {
        next.add(normalizedPath)
      }
      return { selectedPaths: next }
    })
  }

  private onFilterTextChanged = (filterText: string) => {
    this.setState({ filterText })
  }

  private getFilteredItems(): ReadonlyArray<IClassifiedRepo> {
    const query = this.state.filterText.trim().toLowerCase()
    if (query.length === 0) {
      return this.state.items
    }
    return this.state.items.filter(
      item =>
        item.displayName.toLowerCase().includes(query) ||
        item.repo.path.toLowerCase().includes(query) ||
        (item.repo.alias !== null &&
          item.repo.alias.toLowerCase().includes(query))
    )
  }

  private onSelectAllReady = () => {
    const visible = this.getFilteredItems()
    this.setState(prev => {
      const next = new Set(prev.selectedPaths)
      for (const item of visible) {
        if (item.status === 'ready') {
          next.add(item.normalizedPath)
        }
      }
      return { selectedPaths: next }
    })
  }

  private onToggleMissingAsIs = () => {
    const visibleMissing = this.getFilteredItems().filter(
      item => item.status === 'missing'
    )
    if (visibleMissing.length === 0) {
      return
    }
    this.setState(prev => {
      const allSelected = visibleMissing.every(item =>
        prev.selectedPaths.has(item.normalizedPath)
      )
      const next = new Set(prev.selectedPaths)
      for (const item of visibleMissing) {
        if (allSelected) {
          next.delete(item.normalizedPath)
        } else {
          next.add(item.normalizedPath)
        }
      }
      return { selectedPaths: next }
    })
  }

  private onDeselectAll = () => {
    const visible = this.getFilteredItems()
    this.setState(prev => {
      const next = new Set(prev.selectedPaths)
      for (const item of visible) {
        next.delete(item.normalizedPath)
      }
      return { selectedPaths: next }
    })
  }

  private onImport = async () => {
    if (this.state.report !== null) {
      await this.onFinishReport()
      return
    }

    if (this.state.isImporting || this.state.isScanning) {
      return
    }

    const chosen = this.state.items.filter(
      item =>
        item.status !== 'already-added' &&
        this.state.selectedPaths.has(item.normalizedPath)
    )
    if (chosen.length === 0) {
      return
    }

    const uncheckedMissingPaths = this.state.items
      .filter(
        item =>
          item.status === 'missing' &&
          !this.state.selectedPaths.has(item.normalizedPath)
      )
      .map(item => item.repo.path)

    const hadNoReposBeforeImport = this.props.existingRepositories.length === 0

    // Pause background sync across the entire bulk import AND report review.
    this.acquireBackgroundPause()
    this.setState({
      isImporting: true,
      progress: {
        completed: 0,
        total: chosen.length,
        currentPath: chosen[0].repo.path,
      },
      errorMessage: null,
      hadNoReposBeforeImport,
    })

    try {
      const report =
        await this.props.dispatcher.importOfficialDesktopRepositories(
          chosen.map(c => ({
            path: c.repo.path,
            alias: c.repo.alias,
            existsOnDisk: c.repo.existsOnDisk,
          })),
          progress => {
            if (this.isMountedComponent) {
              this.setState({ progress })
            }
          }
        )

      if (this.isMountedComponent) {
        this.setState({
          isImporting: false,
          progress: null,
          report,
          uncheckedMissingPaths,
          removedMissingIds: new Set<number>(),
        })
      }
    } catch (error) {
      this.releaseBackgroundPause()
      if (this.isMountedComponent) {
        this.setState({
          isImporting: false,
          progress: null,
          errorMessage: error instanceof Error ? error.message : String(error),
        })
      }
    }
  }

  private onRemoveMissingRepo = async (repository: Repository) => {
    if (this.state.isRemovingMissing) {
      return
    }
    this.setState({ isRemovingMissing: true })
    try {
      await this.props.dispatcher.removeRepository(repository, false)
      if (this.isMountedComponent) {
        this.setState(prev => {
          const next = new Set(prev.removedMissingIds)
          next.add(repository.id)
          return { removedMissingIds: next, isRemovingMissing: false }
        })
      }
    } catch (error) {
      if (this.isMountedComponent) {
        this.setState({
          isRemovingMissing: false,
          errorMessage: error instanceof Error ? error.message : String(error),
        })
      }
    }
  }

  private onRemoveAllMissingRepos = async () => {
    const { report, removedMissingIds, isRemovingMissing } = this.state
    if (report === null || isRemovingMissing) {
      return
    }
    const remaining = report.importedMissing.filter(
      r => !removedMissingIds.has(r.id)
    )
    if (remaining.length === 0) {
      return
    }
    this.setState({ isRemovingMissing: true })
    try {
      const removed = new Set(removedMissingIds)
      for (const repo of remaining) {
        await this.props.dispatcher.removeRepository(repo, false)
        removed.add(repo.id)
      }
      if (this.isMountedComponent) {
        this.setState({
          removedMissingIds: removed,
          isRemovingMissing: false,
        })
      }
    } catch (error) {
      if (this.isMountedComponent) {
        this.setState({
          isRemovingMissing: false,
          errorMessage: error instanceof Error ? error.message : String(error),
        })
      }
    }
  }

  private onFinishReport = async () => {
    const { report, hadNoReposBeforeImport } = this.state
    this.releaseBackgroundPause()
    this.props.onDismissed()

    if (
      report !== null &&
      hadNoReposBeforeImport &&
      report.imported.length > 0
    ) {
      this.props.dispatcher.closeFoldout(FoldoutType.Repository)
      await this.props.dispatcher.selectRepository(report.imported[0])
    }
  }

  private onDismissed = () => {
    if (this.state.isImporting) {
      return
    }
    if (this.state.report !== null) {
      void this.onFinishReport()
      return
    }
    this.releaseBackgroundPause()
    this.props.onDismissed()
  }

  private renderImportingProgress() {
    const { progress } = this.state
    const completed = progress?.completed ?? 0
    const total = Math.max(1, progress?.total ?? 1)
    const pct = Math.min(100, Math.round((completed / total) * 100))

    return (
      <div className="import-desktop-progress-panel">
        <div className="import-desktop-progress-header">
          <span>
            Importing repositories ({completed} of {total})…
          </span>
          <span>{pct}%</span>
        </div>
        <progress
          className="import-desktop-progress-bar"
          value={completed}
          max={total}
        />
        {progress?.currentPath ? (
          <div className="import-desktop-row-path">{progress.currentPath}</div>
        ) : null}
        <p className="import-desktop-progress-note">
          Background synchronization is paused while importing and will begin
          only after you review the import report.
        </p>
      </div>
    )
  }

  private renderReport(report: IImportOfficialReposReport) {
    const { removedMissingIds, isRemovingMissing, uncheckedMissingPaths } =
      this.state
    const remainingMissing = report.importedMissing.filter(
      r => !removedMissingIds.has(r.id)
    )
    const skippedItems: Array<{
      readonly path: string
      readonly reason: string
    }> = [
      ...report.skippedBare.map(path => ({
        path,
        reason: 'Bare repository (not supported)',
      })),
      ...report.skippedNotGit.map(path => ({
        path,
        reason: 'Not a Git repository',
      })),
      ...report.errors.map(err => ({
        path: err.path,
        reason: `Error: ${err.message}`,
      })),
      ...uncheckedMissingPaths.map(path => ({
        path,
        reason: 'Deleted / missing on disk (not selected)',
      })),
    ]

    return (
      <div className="import-desktop-report">
        <div className="import-desktop-summary-banner">
          <strong>Import complete.</strong> Background synchronization is still
          paused and will start when you click{' '}
          <strong>Done &amp; start sync</strong>.
        </div>

        <div className="import-desktop-report-stats">
          <div className="import-desktop-stat">
            <span className="import-desktop-stat-num">
              {report.imported.length}
            </span>
            <span className="import-desktop-stat-label">Imported</span>
          </div>
          <div className="import-desktop-stat">
            <span className="import-desktop-stat-num">
              {remainingMissing.length}
            </span>
            <span className="import-desktop-stat-label">Missing (as-is)</span>
          </div>
          <div className="import-desktop-stat">
            <span className="import-desktop-stat-num">
              {report.importedUnsafe.length}
            </span>
            <span className="import-desktop-stat-label">Needs trust</span>
          </div>
          <div className="import-desktop-stat">
            <span className="import-desktop-stat-num">
              {skippedItems.length}
            </span>
            <span className="import-desktop-stat-label">Not imported</span>
          </div>
        </div>

        {remainingMissing.length > 0 ? (
          <div className="import-desktop-report-section">
            <div className="import-desktop-report-section-header">
              <strong>
                Imported as deleted / missing on disk ({remainingMissing.length}
                )
              </strong>
              <Button
                onClick={this.onRemoveAllMissingRepos}
                disabled={isRemovingMissing}
              >
                Remove all missing
              </Button>
            </div>
            <p className="import-desktop-section-note">
              Added as-is without cloning or fetching. Remove any entries you no
              longer want in your repository list:
            </p>
            <div className="import-desktop-report-list">
              {remainingMissing.map(repo => (
                <MissingReportRow
                  key={repo.id}
                  repository={repo}
                  disabled={isRemovingMissing}
                  onRemove={this.onRemoveMissingRepo}
                />
              ))}
            </div>
          </div>
        ) : null}

        {report.importedUnsafe.length > 0 ? (
          <div className="import-desktop-report-section">
            <div className="import-desktop-report-section-header">
              <strong>
                Imported — needs Git trust exception (
                {report.importedUnsafe.length})
              </strong>
            </div>
            <p className="import-desktop-section-note">
              Flagged by Git as untrusted (e.g. NAS/SMB share or different
              owner). Selecting one will open the explicit trust dialog.
            </p>
            <div className="import-desktop-report-list">
              {report.importedUnsafe.map(entry => (
                <div
                  key={entry.repository.id}
                  className="import-desktop-report-row"
                >
                  <div className="import-desktop-row-info">
                    <div className="import-desktop-row-name">
                      {entry.repository.name}
                    </div>
                    <div className="import-desktop-row-path">
                      {entry.unsafePath}
                    </div>
                  </div>
                </div>
              ))}
            </div>
          </div>
        ) : null}

        {skippedItems.length > 0 ? (
          <div className="import-desktop-report-section">
            <div className="import-desktop-report-section-header">
              <strong>Not imported ({skippedItems.length})</strong>
            </div>
            <div className="import-desktop-report-list">
              {skippedItems.map((item, idx) => (
                <div key={idx} className="import-desktop-report-row">
                  <div className="import-desktop-row-info">
                    <div className="import-desktop-row-path">{item.path}</div>
                    <div className="import-desktop-skip-reason">
                      {item.reason}
                    </div>
                  </div>
                </div>
              ))}
            </div>
          </div>
        ) : null}
      </div>
    )
  }

  public render() {
    const {
      sourceDir,
      foundProfile,
      items,
      selectedPaths,
      warnings,
      isScanning,
      isImporting,
      errorMessage,
      report,
    } = this.state

    const isMergeMode = this.props.existingRepositories.length > 0
    const visibleItems = this.getFilteredItems()
    const readyItems = items.filter(i => i.status === 'ready')
    const missingItems = items.filter(i => i.status === 'missing')
    const alreadyAddedCount = items.filter(
      i => i.status === 'already-added'
    ).length
    const selectedItems = items.filter(
      i => i.status !== 'already-added' && selectedPaths.has(i.normalizedPath)
    )
    const selectedCount = selectedItems.length
    const selectedMissingCount = selectedItems.filter(
      i => i.status === 'missing'
    ).length
    const visibleMissing = visibleItems.filter(i => i.status === 'missing')
    const allVisibleMissingSelected =
      visibleMissing.length > 0 &&
      visibleMissing.every(i => selectedPaths.has(i.normalizedPath))

    const okButtonText =
      report !== null
        ? __DARWIN__
          ? 'Done & Start Sync'
          : 'Done & start sync'
        : isImporting
        ? 'Importing…'
        : selectedCount > 0
        ? `${isMergeMode ? 'Merge' : 'Import'} ${selectedCount} ${
            selectedCount === 1 ? 'repository' : 'repositories'
          }`
        : isMergeMode
        ? 'Merge repositories'
        : 'Import repositories'

    return (
      <Dialog
        id="import-desktop-repositories-dialog"
        title={
          report !== null
            ? __DARWIN__
              ? 'GitHub Desktop Import Report'
              : 'GitHub Desktop import report'
            : __DARWIN__
            ? 'Import Repositories from GitHub Desktop'
            : 'Import repositories from GitHub Desktop'
        }
        onSubmit={this.onImport}
        onDismissed={this.onDismissed}
        loading={isScanning || isImporting}
        disabled={isImporting}
      >
        <DialogContent>
          {errorMessage !== null ? (
            <InputError
              id="import-desktop-error"
              ariaLiveMessage={errorMessage}
            >
              {errorMessage}
            </InputError>
          ) : null}

          {isImporting ? (
            this.renderImportingProgress()
          ) : report !== null ? (
            this.renderReport(report)
          ) : (
            <>
              <p className="import-desktop-intro">
                Read-only import of local repository paths from official GitHub
                Desktop (deduplicated by local folder path). Background
                synchronization stays paused until after you review the import
                report.
              </p>

              <Row className="import-desktop-source-row">
                <div className="import-desktop-source-path">
                  <span className="import-desktop-source-label">
                    Profile folder:
                  </span>{' '}
                  <code>{sourceDir || 'Detecting…'}</code>
                </div>
                <Button onClick={this.onChooseFolder} disabled={isScanning}>
                  Choose…
                </Button>
                <Button onClick={this.onRescan} disabled={isScanning}>
                  Rescan
                </Button>
              </Row>

              {isScanning ? (
                <div className="import-desktop-empty">
                  Scanning official GitHub Desktop profile…
                </div>
              ) : !foundProfile ? (
                <div className="import-desktop-empty">
                  Official GitHub Desktop profile folder was not found at this
                  location. Use <strong>Choose…</strong> to select your official
                  GitHub Desktop data folder (or its{' '}
                  <code>file__0.indexeddb.leveldb</code> folder).
                </div>
              ) : items.length === 0 ? (
                <div className="import-desktop-empty">
                  No repositories were found in this official GitHub Desktop
                  profile.
                </div>
              ) : (
                <>
                  <div className="import-desktop-toolbar">
                    <span className="import-desktop-counts">
                      Found {items.length}:{' '}
                      <strong>{readyItems.length} on disk</strong>
                      {alreadyAddedCount > 0
                        ? `, ${alreadyAddedCount} already added`
                        : ''}
                      {missingItems.length > 0
                        ? `, ${missingItems.length} deleted/missing`
                        : ''}
                      {selectedMissingCount > 0
                        ? ` (${selectedMissingCount} selected as-is)`
                        : ''}
                    </span>
                    <div className="import-desktop-select-buttons">
                      {readyItems.length > 0 ? (
                        <Button onClick={this.onSelectAllReady}>
                          Select on disk
                        </Button>
                      ) : null}
                      {visibleMissing.length > 0 ? (
                        <Button onClick={this.onToggleMissingAsIs}>
                          {allVisibleMissingSelected
                            ? 'Exclude missing'
                            : 'Include missing as-is'}
                        </Button>
                      ) : null}
                      <Button onClick={this.onDeselectAll}>Deselect all</Button>
                    </div>
                  </div>

                  <div className="import-desktop-filter">
                    <TextBox
                      placeholder="Filter by repository name or path…"
                      value={this.state.filterText}
                      onValueChanged={this.onFilterTextChanged}
                    />
                  </div>

                  <div className="import-desktop-list">
                    {visibleItems.length === 0 ? (
                      <div className="import-desktop-empty">
                        No repositories match "{this.state.filterText}".
                      </div>
                    ) : (
                      visibleItems.map(item => (
                        <ImportRepoRow
                          key={item.normalizedPath}
                          item={item}
                          checked={selectedPaths.has(item.normalizedPath)}
                          disabled={item.status === 'already-added'}
                          onToggle={this.onToggleItem}
                        />
                      ))
                    )}
                  </div>
                </>
              )}

              {warnings.length > 0 ? (
                <div className="import-desktop-warnings">
                  {warnings.map((w, idx) => (
                    <div key={idx}>{w}</div>
                  ))}
                </div>
              ) : null}
            </>
          )}
        </DialogContent>

        <DialogFooter>
          <OkCancelButtonGroup
            okButtonText={okButtonText}
            okButtonDisabled={
              report === null &&
              (isScanning || isImporting || selectedCount === 0)
            }
            cancelButtonVisible={report === null}
            cancelButtonDisabled={isImporting}
          />
        </DialogFooter>
      </Dialog>
    )
  }
}
