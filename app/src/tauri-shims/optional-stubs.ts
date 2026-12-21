// Lightweight stubs for optional / platform-specific native modules in Tauri.
import { tauriInvoke } from './tauri-core'

// desktop-notifications (backed by Rust host_show_notification)
export function supportsNotifications(): boolean {
  return true
}
export function supportsNotificationsPermissionRequest(): boolean {
  return false
}
export async function getNotificationsPermission(): Promise<string> {
  return 'granted'
}
export async function requestNotificationsPermission(): Promise<boolean> {
  return true
}
export function getNotificationSettingsUrl(): string | null {
  return null
}

// desktop-trampoline
export function getDesktopAskpassTrampolineFilename(): string {
  return 'desktop-trampoline'
}
export function getDesktopTrampolinePath(): string {
  return ''
}

// registry-js
export const HKEY = {
  HKEY_CLASSES_ROOT: 'HKEY_CLASSES_ROOT',
  HKEY_CURRENT_CONFIG: 'HKEY_CURRENT_CONFIG',
  HKEY_CURRENT_USER: 'HKEY_CURRENT_USER',
  HKEY_LOCAL_MACHINE: 'HKEY_LOCAL_MACHINE',
  HKEY_USERS: 'HKEY_USERS',
} as const

export const RegistryValueType = {
  REG_SZ: 'REG_SZ',
  REG_EXPAND_SZ: 'REG_EXPAND_SZ',
  REG_BINARY: 'REG_BINARY',
  REG_DWORD: 'REG_DWORD',
  REG_MULTI_SZ: 'REG_MULTI_SZ',
} as const

export function enumerateValues(): any[] {
  return []
}
export function enumerateKeys(): string[] {
  return []
}

// app-path (backed by Rust host_app_path on macOS)
export async function appPath(bundleId: string): Promise<string> {
  if (__DARWIN__) {
    const resolved = await tauriInvoke<string | null>('host_app_path', {
      bundleId,
    })
    if (resolved && resolved.length > 0) {
      return resolved
    }
  }
  throw new Error("Couldn't find the app")
}

// fs-admin
export async function makeLink(): Promise<void> {}
export async function makeTree(): Promise<void> {}
export async function symlink(): Promise<void> {}
export async function unlink(): Promise<void> {}

// windows-argv-parser
export function parseCommandLineArgv(cmd: string): string[] {
  return (
    cmd.match(/(?:[^\s"]+|"[^"]*")+/g)?.map(s => s.replace(/^"|"$/g, '')) ?? []
  )
}

// @github/copilot-sdk
export class CopilotClient {
  public async start() {
    throw new Error('Copilot SDK is disabled in the lightweight Tauri build')
  }
  public async stop() {}
  public async createSession() {
    throw new Error('Copilot SDK is disabled in the lightweight Tauri build')
  }
}
export class RuntimeConnection {
  public readonly connected = false
}
export function approveAll() {
  return true
}

// source-map-support
export function install() {}
export function mapSourcePosition(pos: any) {
  return pos
}

// eslint-disable-next-line no-restricted-syntax
export default appPath
