import { Buffer } from 'buffer'

export interface IHostBootstrapInfo {
  readonly platform: 'linux' | 'darwin' | 'win32'
  readonly arch: string
  readonly release: string
  readonly eol: string
  readonly homedir: string
  readonly tmpdir: string
  readonly userDataDir: string
  readonly appDir: string
  readonly cwd: string
  readonly gitPath: string
  readonly env: Record<string, string>
  readonly argv: ReadonlyArray<string>
}

interface ITauriEvent<T> {
  readonly payload: T
}

interface ITauriGlobal {
  readonly core: {
    invoke<T = unknown>(cmd: string, args?: Record<string, unknown>): Promise<T>
  }
  readonly event: {
    listen<T = unknown>(
      event: string,
      handler: (ev: ITauriEvent<T>) => void
    ): Promise<() => void>
  }
}

function getTauriGlobal(): ITauriGlobal | undefined {
  return typeof window !== 'undefined'
    ? (window as unknown as { __TAURI__?: ITauriGlobal }).__TAURI__
    : undefined
}

const fallbackHostInfo: IHostBootstrapInfo = {
  platform: 'linux',
  arch: 'x64',
  release: '0.0.0',
  eol: '\n',
  homedir: '/tmp',
  tmpdir: '/tmp',
  userDataDir: '/tmp/github-desktop',
  appDir: '/__app__',
  cwd: '/',
  gitPath: 'git',
  env: {},
  argv: ['github-desktop'],
}

export function getHostInfo(): IHostBootstrapInfo {
  if (typeof window !== 'undefined') {
    const info = (
      window as unknown as { __TAURI_HOST_INFO__?: IHostBootstrapInfo }
    ).__TAURI_HOST_INFO__
    if (info) {
      return info
    }
  }
  return fallbackHostInfo
}

export function tauriInvoke<T = unknown>(
  cmd: string,
  args?: Record<string, unknown>
): Promise<T> {
  const tauri = getTauriGlobal()
  if (!tauri) {
    return Promise.reject(new Error(`Tauri bridge unavailable for '${cmd}'`))
  }
  return tauri.core.invoke<T>(cmd, args)
}

export function tauriListen<T = unknown>(
  event: string,
  handler: (payload: T) => void
): Promise<() => void> {
  const tauri = getTauriGlobal()
  if (!tauri) {
    return Promise.resolve(() => {})
  }
  return tauri.event.listen<T>(event, ev => handler(ev.payload))
}

export function base64ToBuffer(b64: string): Buffer {
  return Buffer.from(b64, 'base64')
}

export function bufferToBase64(data: Buffer | Uint8Array | string): string {
  if (typeof data === 'string') {
    return Buffer.from(data, 'utf8').toString('base64')
  }
  return Buffer.from(data).toString('base64')
}

export function toErrnoError(
  err: unknown,
  syscall = 'io'
): NodeJS.ErrnoException {
  if (err && typeof err === 'object' && 'code' in err && 'message' in err) {
    const raw = err as { code: string; message: string; syscall?: string }
    const e = new Error(raw.message) as NodeJS.ErrnoException
    e.code = raw.code
    e.syscall = typeof raw.syscall === 'string' ? raw.syscall : syscall
    return e
  }
  if (err instanceof Error) {
    const e = err as NodeJS.ErrnoException
    if (typeof e.code === 'string' && typeof e.syscall !== 'string') {
      e.syscall = syscall
    }
    return e
  }
  return new Error(String(err)) as NodeJS.ErrnoException
}
