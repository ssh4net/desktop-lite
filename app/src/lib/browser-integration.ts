import { tauriInvoke } from '../tauri-shims/tauri-core'

export type BrowserIntegrationOwner = 'lite' | 'official' | 'other' | 'none'

export interface IBrowserIntegrationStatus {
  readonly registeredBy: BrowserIntegrationOwner
  readonly currentCommand: string | null
  readonly expectedCommand: string
  readonly canRestore: boolean
  readonly backupCommand: string | null
  readonly supported: boolean
}

export function getBrowserIntegrationStatus(): Promise<IBrowserIntegrationStatus> {
  return tauriInvoke<IBrowserIntegrationStatus>(
    'host_get_browser_integration_status'
  )
}

export function registerBrowserIntegration(): Promise<IBrowserIntegrationStatus> {
  return tauriInvoke<IBrowserIntegrationStatus>(
    'host_register_browser_integration'
  )
}

export function restoreBrowserIntegration(): Promise<IBrowserIntegrationStatus> {
  return tauriInvoke<IBrowserIntegrationStatus>(
    'host_restore_browser_integration'
  )
}
