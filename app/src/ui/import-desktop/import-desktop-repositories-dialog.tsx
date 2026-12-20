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
  readonly filterText: string
  readonly errorMessage: string | null
  readonly importSummary: string | null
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
        ? 'Missing on disk'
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

/**
 * Dialog for read-only scanning and importing repositories from an official
 * GitHub Desktop profile, merging with existing repositories using local path
 * deduplication.
 */
export class ImportDesktopRepositoriesDialog extends React.Component<
  IImportDesktopRepositoriesDialogProps,
  IImportDesktopRepositoriesDialogState
> {
  private isMountedComponent = false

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
      filterText: '',
      errorMessage: null,
      importSummary: null,
    }
  }

  public componentDidMount() {
    this.isMountedComponent = true
    void this.runScan()
  }

  public componentWillUnmount() {
    this.isMountedComponent = false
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

    // Show importable repositories first, then already-added, then missing.
    const statusOrder: Record<RepoImportStatus, number> = {
      ready: 0,
      'already-added': 1,
      missing: 2,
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
        importSummary: null,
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
    if (this.state.isImporting || this.state.isScanning) {
      return
    }

    const chosen = this.state.items.filter(
      item =>
        item.status === 'ready' &&
        this.state.selectedPaths.has(item.normalizedPath)
    )
    if (chosen.length === 0) {
      return
    }

    const hadNoReposBefore = this.props.existingRepositories.length === 0
    this.setState({
      isImporting: true,
      errorMessage: null,
      importSummary: null,
    })

    try {
      const pathsToAdd = chosen.map(c => c.repo.path)
      const aliasByNormPath = new Map<string, string>()
      for (const item of chosen) {
        if (item.repo.alias !== null) {
          aliasByNormPath.set(item.normalizedPath, item.repo.alias)
        }
      }

      const added = await this.props.dispatcher.addRepositories(pathsToAdd)

      for (const repo of added) {
        const alias = aliasByNormPath.get(normalizeLocalRepoPath(repo.path))
        if (alias !== undefined && repo.alias !== alias) {
          await this.props.dispatcher.changeRepositoryAlias(repo, alias)
        }
      }

      if (added.length > 0 && hadNoReposBefore) {
        this.props.dispatcher.closeFoldout(FoldoutType.Repository)
        await this.props.dispatcher.selectRepository(added[0])
      }

      const unsafeOrMissingCount = added.filter(r => r.missing).length
      const skippedCount = chosen.length - added.length

      if (skippedCount === 0 && unsafeOrMissingCount === 0) {
        this.props.onDismissed()
        return
      }

      if (this.isMountedComponent) {
        const parts: string[] = [
          `Imported ${added.length} of ${chosen.length} selected ${
            chosen.length === 1 ? 'repository' : 'repositories'
          }.`,
        ]
        if (unsafeOrMissingCount > 0) {
          parts.push(
            `${unsafeOrMissingCount} need a Git trust exception (e.g. NAS/SMB share) when opened.`
          )
        }
        if (skippedCount > 0) {
          parts.push(
            `${skippedCount} could not be added (not a valid Git repository or bare repository).`
          )
        }

        const addedNormSet = new Set(
          added.map(r => normalizeLocalRepoPath(r.path))
        )
        this.setState(prev => ({
          isImporting: false,
          importSummary: parts.join(' '),
          items: prev.items.map(item =>
            addedNormSet.has(item.normalizedPath)
              ? { ...item, status: 'already-added' }
              : item
          ),
          selectedPaths: new Set(
            Array.from(prev.selectedPaths).filter(p => !addedNormSet.has(p))
          ),
        }))
      }
    } catch (error) {
      if (this.isMountedComponent) {
        this.setState({
          isImporting: false,
          errorMessage: error instanceof Error ? error.message : String(error),
        })
      }
    }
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
      importSummary,
    } = this.state

    const isMergeMode = this.props.existingRepositories.length > 0
    const visibleItems = this.getFilteredItems()
    const readyItems = items.filter(i => i.status === 'ready')
    const alreadyAddedCount = items.filter(
      i => i.status === 'already-added'
    ).length
    const missingCount = items.filter(i => i.status === 'missing').length
    const selectedCount = readyItems.filter(i =>
      selectedPaths.has(i.normalizedPath)
    ).length

    const okButtonText = isImporting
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
          __DARWIN__
            ? 'Import Repositories from GitHub Desktop'
            : 'Import repositories from GitHub Desktop'
        }
        onSubmit={this.onImport}
        onDismissed={this.props.onDismissed}
        loading={isScanning || isImporting}
        disabled={isImporting}
      >
        <DialogContent>
          <p className="import-desktop-intro">
            Read-only import of local repository paths from official GitHub
            Desktop. Existing repositories in GitHub Desktop Lite are preserved
            and deduplicated by local folder path.
          </p>

          <Row className="import-desktop-source-row">
            <div className="import-desktop-source-path">
              <span className="import-desktop-source-label">
                Profile folder:
              </span>{' '}
              <code>{sourceDir || 'Detecting…'}</code>
            </div>
            <Button
              onClick={this.onChooseFolder}
              disabled={isScanning || isImporting}
            >
              Choose…
            </Button>
            <Button
              onClick={this.onRescan}
              disabled={isScanning || isImporting}
            >
              Rescan
            </Button>
          </Row>

          {errorMessage !== null ? (
            <InputError
              id="import-desktop-error"
              ariaLiveMessage={errorMessage}
            >
              {errorMessage}
            </InputError>
          ) : null}

          {importSummary !== null ? (
            <div className="import-desktop-summary-banner">{importSummary}</div>
          ) : null}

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
                  Found {items.length}: <strong>{readyItems.length} new</strong>
                  {alreadyAddedCount > 0
                    ? `, ${alreadyAddedCount} already added`
                    : ''}
                  {missingCount > 0 ? `, ${missingCount} missing on disk` : ''}
                </span>
                {readyItems.length > 0 ? (
                  <div className="import-desktop-select-buttons">
                    <Button
                      onClick={this.onSelectAllReady}
                      disabled={isImporting}
                    >
                      Select all
                    </Button>
                    <Button onClick={this.onDeselectAll} disabled={isImporting}>
                      Deselect all
                    </Button>
                  </div>
                ) : null}
              </div>

              <div className="import-desktop-filter">
                <TextBox
                  placeholder="Filter by repository name or path…"
                  value={this.state.filterText}
                  onValueChanged={this.onFilterTextChanged}
                  disabled={isImporting}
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
                      disabled={isImporting || item.status !== 'ready'}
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
        </DialogContent>

        <DialogFooter>
          <OkCancelButtonGroup
            okButtonText={okButtonText}
            okButtonDisabled={isScanning || isImporting || selectedCount === 0}
            cancelButtonText={importSummary !== null ? 'Close' : 'Cancel'}
          />
        </DialogFooter>
      </Dialog>
    )
  }
}
