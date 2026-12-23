import { EventEmitter } from 'events'
import { getHostInfo, tauriInvoke, tauriListen } from './tauri-core'
import { showDomContextMenu } from './context-menu'
import { menuFromElectronMenu } from '../models/app-menu'
import { buildDefaultMenu } from '../main-process/menu/build-default-menu'
import { parseAppURL } from '../lib/parse-app-url'
import type { IMenuItemState } from '../lib/menu-update'
import type { MenuLabelsEvent } from '../models/menu-labels'

const ipcEmitter = new EventEmitter()
let hostEventListenersInstalled = false

function dispatchDeepLinkUrl(url: string): void {
  try {
    const action = parseAppURL(url)
    ipcEmitter.emit('url-action', {}, action)
  } catch (err) {
    console.error('[tauri-ipc] Failed to parse deep link URL:', err)
  }
}

function ensureHostEventListeners(): void {
  if (hostEventListenersInstalled) {
    return
  }
  hostEventListenersInstalled = true

  tauriListen<string>('app-deep-link', url => {
    dispatchDeepLinkUrl(url)
  }).catch(() => {})

  tauriListen<string>('native-menu-event', name => {
    ipcEmitter.emit('menu-event', {}, name)
  }).catch(() => {})

  tauriListen<boolean>('window-focus', focused => {
    ipcEmitter.emit(focused ? 'focus' : 'blur', {})
  }).catch(() => {})

  tauriInvoke<boolean>('host_window_action', { action: 'is_focused' })
    .then(focused => {
      if (focused) {
        ipcEmitter.emit('focus', {})
      }
    })
    .catch(() => {})
}

interface IVirtualMenuItem {
  id: string
  label: string
  type: 'normal' | 'separator' | 'submenu' | 'checkbox' | 'radio'
  enabled: boolean
  visible: boolean
  checked: boolean
  accelerator?: string
  role?: string
  submenu?: IVirtualMenu
  click?: (menuItem: IVirtualMenuItem, browserWindow: BrowserWindow) => void
}

interface IVirtualMenu {
  items: IVirtualMenuItem[]
}

export class BrowserWindow {
  public static getAllWindows(): BrowserWindow[] {
    return [virtualMainWindow]
  }

  public static getFocusedWindow(): BrowserWindow | null {
    return virtualMainWindow
  }

  public readonly webContents = {
    zoomFactor: 1,
    isDestroyed: () => false,
    send: (channel: string, ...args: any[]) => {
      ipcEmitter.emit(channel, {}, ...args)
    },
    isDevToolsOpened: () => false,
    toggleDevTools: () => {},
    reload: () => {
      if (typeof window !== 'undefined') {
        window.location.reload()
      }
    },
  }

  public isVisible(): boolean {
    return true
  }

  public show(): void {
    tauriInvoke('host_window_action', { action: 'focus' }).catch(() => {})
  }

  public isFullScreen(): boolean {
    return (
      typeof document !== 'undefined' && Boolean(document.fullscreenElement)
    )
  }

  public setFullScreen(flag: boolean): void {
    if (typeof document === 'undefined') {
      return
    }
    if (flag) {
      document.documentElement.requestFullscreen?.().catch(() => {})
    } else if (document.fullscreenElement) {
      document.exitFullscreen?.().catch(() => {})
    }
  }
}

const virtualMainWindow = new BrowserWindow()

const roleDefaultLabels: Record<string, string> = {
  undo: '&Undo',
  redo: '&Redo',
  cut: 'Cu&t',
  copy: '&Copy',
  paste: '&Paste',
  selectAll: 'Select &all',
  reload: '&Reload',
  toggleDevTools: '&Toggle Developer Tools',
  togglefullscreen: 'Toggle &Full Screen',
  quit: 'E&xit',
  close: '&Close',
  minimize: '&Minimize',
}

let autoMenuIdCounter = 0

function normalizeMenuItems(
  template: ReadonlyArray<any>,
  idMap: Map<string, IVirtualMenuItem>
): IVirtualMenu {
  const items: IVirtualMenuItem[] = []

  for (const raw of template) {
    const hasSubmenu = Array.isArray(raw.submenu)
    const type: IVirtualMenuItem['type'] =
      raw.type ?? (hasSubmenu ? 'submenu' : 'normal')
    const id: string =
      raw.id ??
      (raw.role ? `role-${raw.role}` : `auto-menu-item-${++autoMenuIdCounter}`)
    const label: string =
      raw.label ??
      (raw.role ? roleDefaultLabels[raw.role] ?? String(raw.role) : '')
    const submenu = hasSubmenu
      ? normalizeMenuItems(raw.submenu, idMap)
      : undefined

    const item: IVirtualMenuItem = {
      id,
      label,
      type,
      enabled: raw.enabled !== false,
      visible: raw.visible !== false,
      checked: Boolean(raw.checked),
      accelerator: raw.accelerator,
      role: raw.role,
      submenu,
      click: typeof raw.click === 'function' ? raw.click : undefined,
    }

    idMap.set(id, item)
    items.push(item)
  }

  return { items }
}

let activeMenu: IVirtualMenu | null = null
let activeMenuItems = new Map<string, IVirtualMenuItem>()
let currentMenuLabels: MenuLabelsEvent = {
  selectedShell: null,
  selectedExternalEditor: null,
  askForConfirmationOnRepositoryRemoval: true,
  askForConfirmationOnForcePush: true,
  askForConfirmationWhenStashingAllChanges: true,
  isChangesFilterVisible: true,
}
const menuStateOverrides = new Map<string, IMenuItemState>()

export const Menu = {
  buildFromTemplate: (template: ReadonlyArray<any>): IVirtualMenu => {
    const idMap = new Map<string, IVirtualMenuItem>()
    return normalizeMenuItems(template, idMap)
  },
  setApplicationMenu: (menu: IVirtualMenu | null) => {
    activeMenu = menu
  },
  getApplicationMenu: () => activeMenu,
}

function applyMenuStateOverrides(): void {
  for (const [id, state] of menuStateOverrides.entries()) {
    const item = activeMenuItems.get(id)
    if (!item) {
      continue
    }
    if (state.enabled !== undefined) {
      item.enabled = state.enabled
    }
  }
}

function rebuildAppMenu(): void {
  try {
    autoMenuIdCounter = 0
    const built = buildDefaultMenu(currentMenuLabels) as unknown as IVirtualMenu
    const idMap = new Map<string, IVirtualMenuItem>()
    const indexItems = (menu: IVirtualMenu) => {
      for (const item of menu.items) {
        idMap.set(item.id, item)
        if (item.submenu) {
          indexItems(item.submenu)
        }
      }
    }
    indexItems(built)
    activeMenu = built
    activeMenuItems = idMap
    applyMenuStateOverrides()
  } catch (err) {
    console.error('[tauri-menu] Failed to build default menu:', err)
  }
}

function emitAppMenu(): void {
  if (!activeMenu) {
    rebuildAppMenu()
  }
  if (!activeMenu) {
    ipcEmitter.emit('app-menu', {}, { items: [] })
    return
  }
  try {
    const serialized = menuFromElectronMenu(
      activeMenu as unknown as Electron.Menu
    )
    ipcEmitter.emit('app-menu', {}, serialized)
  } catch (err) {
    console.error('[tauri-menu] Failed to serialize app menu:', err)
    ipcEmitter.emit('app-menu', {}, { items: [] })
  }
}

function executeMenuItemById(id: string): void {
  const item = activeMenuItems.get(id)
  if (!item || !item.enabled) {
    return
  }
  if (item.click) {
    item.click(item, virtualMainWindow)
    return
  }
  switch (item.role) {
    case 'quit':
    case 'close':
      tauriInvoke('host_window_action', { action: 'close' }).catch(() => {})
      break
    case 'minimize':
      tauriInvoke('host_window_action', { action: 'minimize' }).catch(() => {})
      break
    case 'reload':
      virtualMainWindow.webContents.reload()
      break
    case 'togglefullscreen':
      virtualMainWindow.setFullScreen(!virtualMainWindow.isFullScreen())
      break
    case 'undo':
    case 'redo':
    case 'cut':
    case 'copy':
    case 'paste':
    case 'selectAll':
      try {
        document.execCommand(item.role)
      } catch {
        // Ignore unsupported execCommand calls.
      }
      break
    default:
      break
  }
}

async function handleInvoke(channel: string, args: any[]): Promise<any> {
  switch (channel) {
    case 'get-path':
      return tauriInvoke<string>('host_get_path', { kind: args[0] })
    case 'get-app-path':
      return '/__app__'
    case 'get-exec-path':
      return getHostInfo().argv[0] ?? 'github-desktop-lite'
    case 'get-app-architecture':
      return getHostInfo().arch
    case 'is-running-under-arm64-translation':
      return false
    case 'move-to-trash':
      return tauriInvoke<void>('host_move_to_trash', { path: args[0] })
    case 'show-item-in-folder':
      return tauriInvoke<void>('host_show_item_in_folder', { path: args[0] })
    case 'write-clipboard-text':
      if (navigator.clipboard?.writeText) {
        try {
          await navigator.clipboard.writeText(args[0])
          return
        } catch {
          // Fall back to Rust clipboard helper.
        }
      }
      return tauriInvoke<void>('host_clipboard_write', { text: args[0] })
    case 'confirm-reveal-directory':
      return true
    case 'show-contextual-menu':
      return showDomContextMenu(args[0] ?? [])
    case 'is-window-focused':
      return tauriInvoke<boolean>('host_window_action', {
        action: 'is_focused',
      })
    case 'is-window-maximized':
      return tauriInvoke<boolean>('host_window_action', {
        action: 'is_maximized',
      })
    case 'get-current-window-state':
      return tauriInvoke<string>('host_window_action', {
        action: 'get_state',
      })
    case 'get-current-window-zoom-factor':
      return virtualMainWindow.webContents.zoomFactor
    case 'open-external': {
      const url = String(args[0] ?? '')
      if (url.includes('/login/oauth/authorize')) {
        await tauriInvoke('host_register_oauth_protocol').catch(() => {})
      }
      return tauriInvoke<boolean>('host_open_external', { url })
    }
    case 'is-in-application-folder':
      return true
    case 'move-to-applications-folder':
      return undefined
    case 'check-for-updates':
      return undefined
    case 'resolve-proxy':
      return 'DIRECT'
    case 'show-open-dialog': {
      const opts = args[0] ?? {}
      const props: string[] = opts.properties ?? []
      return tauriInvoke<string | null>('host_open_dialog', {
        req: {
          title: opts.title ?? null,
          defaultPath: opts.defaultPath ?? null,
          directory: props.includes('openDirectory'),
        },
      })
    }
    case 'show-save-dialog': {
      const opts = args[0] ?? {}
      return tauriInvoke<string | null>('host_save_dialog', {
        req: {
          title: opts.title ?? null,
          defaultPath: opts.defaultPath ?? null,
        },
      })
    }
    case 'get-apple-action-on-double-click':
      return 'Maximize'
    case 'should-use-dark-colors':
      return (
        typeof window !== 'undefined' &&
        Boolean(window.matchMedia?.('(prefers-color-scheme: dark)').matches)
      )
    case 'save-guid':
      return tauriInvoke<void>('host_guid_save', { guid: args[0] })
    case 'get-guid':
      return tauriInvoke<string>('host_guid_get')
    case 'show-notification':
      return tauriInvoke<string | null>('host_show_notification', {
        title: String(args[0] ?? ''),
        body: String(args[1] ?? ''),
      })
    case 'get-notifications-permission':
      return 'granted'
    case 'request-notifications-permission':
      return true
    default:
      console.warn(`[tauri-ipc] Unhandled invoke channel: ${channel}`)
      return undefined
  }
}

function handleSend(channel: string, args: any[]): void {
  switch (channel) {
    case 'log':
      tauriInvoke('host_log', {
        level: String(args[0] ?? 'info'),
        message: String(args[1] ?? ''),
      }).catch(() => {})
      break
    case 'minimize-window':
      tauriInvoke('host_window_action', { action: 'minimize' }).catch(() => {})
      break
    case 'maximize-window':
      tauriInvoke('host_window_action', { action: 'maximize' }).catch(() => {})
      break
    case 'unmaximize-window':
      tauriInvoke('host_window_action', { action: 'unmaximize' }).catch(
        () => {}
      )
      break
    case 'close-window':
    case 'quit-app':
      tauriInvoke('host_window_action', { action: 'close' }).catch(() => {})
      break
    case 'focus-window':
      tauriInvoke('host_window_action', { action: 'focus' }).catch(() => {})
      break
    case 'unsafe-open-directory':
      tauriInvoke('host_show_item_in_folder', { path: args[0] }).catch(() => {})
      break
    case 'get-app-menu':
      Promise.resolve().then(() => emitAppMenu())
      break
    case 'update-preferred-app-menu-item-labels':
      currentMenuLabels = { ...currentMenuLabels, ...(args[0] ?? {}) }
      rebuildAppMenu()
      Promise.resolve().then(() => emitAppMenu())
      break
    case 'update-menu-state': {
      const updates: ReadonlyArray<{ id: string; state: IMenuItemState }> =
        args[0] ?? []
      for (const entry of updates) {
        const prev = menuStateOverrides.get(entry.id) ?? {}
        menuStateOverrides.set(entry.id, { ...prev, ...entry.state })
      }
      if (!activeMenu) {
        rebuildAppMenu()
      } else {
        applyMenuStateOverrides()
      }
      Promise.resolve().then(() => emitAppMenu())
      break
    }
    case 'execute-menu-item-by-id':
      executeMenuItemById(String(args[0] ?? ''))
      break
    case 'renderer-ready': {
      ensureHostEventListeners()
      const argv = getHostInfo().argv
      let repoPath: string | null = null
      let startupUrl: string | null = null
      for (let i = 1; i < argv.length; i++) {
        const arg = argv[i]
        const lower = arg.toLowerCase()
        if (
          lower.startsWith('x-github-desktop-dev-auth://') ||
          lower.startsWith('x-github-client://') ||
          lower.startsWith('x-github-desktop-auth://')
        ) {
          startupUrl = arg
        }
        if (arg === '--path' && argv[i + 1]) {
          repoPath = argv[i + 1]
          break
        }
        if (arg.startsWith('--path=')) {
          repoPath = arg.slice('--path='.length)
          break
        }
      }
      if (repoPath) {
        try {
          localStorage.setItem('has-shown-welcome-flow', '1')
        } catch {}
        setTimeout(() => {
          ipcEmitter.emit(
            'cli-action',
            {},
            { kind: 'open-repository', path: repoPath }
          )
        }, 100)
      }
      if (startupUrl) {
        const urlToDispatch = startupUrl
        setTimeout(() => dispatchDeepLinkUrl(urlToDispatch), 150)
      }
      break
    }
    case 'set-window-zoom-factor':
      virtualMainWindow.webContents.zoomFactor = Number(args[0] ?? 1)
      break
    case 'select-all-window-contents':
      try {
        document.execCommand('selectAll')
      } catch {}
      break
    case 'update-accounts':
    case 'set-native-theme-source':
    case 'update-window-background-color':
    case 'dialog-did-open':
    case 'uncaught-exception':
    case 'send-error-report':
    case 'resolved-image-token':
    case 'will-quit':
    case 'will-quit-even-if-updating':
    case 'cancel-quitting':
    case 'quit-and-install-updates':
      break
    default:
      break
  }
}

let initialDeepLinkConsumed = false

function consumeInitialDeepLink(): void {
  if (initialDeepLinkConsumed) {
    return
  }
  initialDeepLinkConsumed = true
  tauriInvoke<string | null>('host_take_initial_deep_link')
    .then(url => {
      if (url && url.length > 0) {
        window.setTimeout(() => dispatchDeepLinkUrl(url), 0)
      }
    })
    .catch(() => {})
}

export const ipcRenderer = {
  invoke: (channel: string, ...args: any[]) => handleInvoke(channel, args),
  send: (channel: string, ...args: any[]) => handleSend(channel, args),
  sendSync: (channel: string, ...args: any[]) => {
    handleSend(channel, args)
    return undefined
  },
  on: (channel: string, listener: (...args: any[]) => void) => {
    ipcEmitter.on(channel, listener)
    if (channel === 'url-action') {
      ensureHostEventListeners()
      consumeInitialDeepLink()
    }
    return ipcRenderer
  },
  once: (channel: string, listener: (...args: any[]) => void) => {
    ipcEmitter.once(channel, listener)
    return ipcRenderer
  },
  removeListener: (channel: string, listener: (...args: any[]) => void) => {
    ipcEmitter.removeListener(channel, listener)
    return ipcRenderer
  },
  removeAllListeners: (channel?: string) => {
    ipcEmitter.removeAllListeners(channel)
    return ipcRenderer
  },
}

export const shell = {
  beep: () => {},
  openExternal: async (url: string) => {
    if (url.includes('/login/oauth/authorize')) {
      await tauriInvoke('host_register_oauth_protocol').catch(() => {})
    }
    return tauriInvoke<boolean>('host_open_external', { url })
  },
  openPath: (path: string) => tauriInvoke<string>('host_open_path', { path }),
  showItemInFolder: (path: string) => {
    tauriInvoke('host_show_item_in_folder', { path }).catch(() => {})
  },
  trashItem: (path: string) =>
    tauriInvoke<void>('host_move_to_trash', { path }),
  readShortcutLink: () => ({ target: '' }),
}

export const webUtils = {
  getPathForFile: (file: File & { path?: string }) => file.path ?? '',
}

export const clipboard = {
  writeText: (text: string) => {
    if (navigator.clipboard?.writeText) {
      navigator.clipboard.writeText(text).catch(() => {
        tauriInvoke('host_clipboard_write', { text }).catch(() => {})
      })
    } else {
      tauriInvoke('host_clipboard_write', { text }).catch(() => {})
    }
  },
  readText: () => '',
}

export const app = {
  getPath: (kind: string) =>
    kind === 'userData' ? getHostInfo().userDataDir : getHostInfo().homedir,
  getVersion: () => '0.1.0',
  getName: () => 'GitHub Desktop Lite',
}

// eslint-disable-next-line no-restricted-syntax
export default {
  ipcRenderer,
  shell,
  webUtils,
  clipboard,
  app,
  Menu,
  BrowserWindow,
}
