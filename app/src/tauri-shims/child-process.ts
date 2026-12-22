import { EventEmitter } from 'events'
import { Buffer } from 'buffer'
import { Readable, Writable } from './stream'
import {
  base64ToBuffer,
  bufferToBase64,
  tauriInvoke,
  tauriListen,
  toErrnoError,
} from './tauri-core'

interface IProcChunkPayload {
  readonly id: number
  readonly stream: 'stdout' | 'stderr'
  readonly dataB64: string
}

interface IProcExitPayload {
  readonly id: number
  readonly exitCode: number | null
  readonly errorCode: string | null
  readonly errorMessage: string | null
}

interface IProcExecResult {
  readonly exitCode: number | null
  readonly stdoutB64: string
  readonly stderrB64: string
}

export interface ISpawnOptions {
  readonly cwd?: string
  readonly env?: Record<string, string | undefined>
  readonly encoding?: BufferEncoding | 'buffer'
  readonly maxBuffer?: number
  readonly isGit?: boolean
  readonly stdinData?: string | Buffer
  readonly nullStdin?: boolean
  readonly timeoutMs?: number
}

class StdinWritable extends Writable {
  public constructor(
    private readonly onSend: (
      dataB64: string | undefined,
      close: boolean
    ) => void
  ) {
    super()
  }

  public override _write(
    chunk: Buffer | Uint8Array | string,
    _enc: BufferEncoding | undefined,
    cb?: (err?: Error | null) => void
  ): void {
    this.onSend(bufferToBase64(chunk), false)
    cb?.(null)
  }

  public override _final(cb: () => void): void {
    this.onSend(undefined, true)
    cb()
  }
}

export class TauriChildProcess extends EventEmitter {
  public readonly stdout = new Readable()
  public readonly stderr = new Readable()
  public readonly stdin: Writable
  public pid = 0
  public exitCode: number | null = null
  public killed = false

  private procId: number | null = null
  private readonly pendingStdin: Array<{
    dataB64?: string
    close?: boolean
  }> = []

  public constructor() {
    super()
    this.stdin = new StdinWritable((dataB64, close) =>
      this.sendStdin(dataB64, close)
    )
  }

  public attachId(id: number): void {
    this.procId = id
    this.pid = id
    if (this.killed) {
      tauriInvoke('proc_kill', { id }).catch(() => {})
      return
    }
    for (const item of this.pendingStdin.splice(0)) {
      tauriInvoke('proc_stdin', {
        id,
        dataB64: item.dataB64 ?? null,
        close: item.close ?? false,
      }).catch(() => {})
    }
  }

  private sendStdin(dataB64: string | undefined, close: boolean): void {
    if (this.procId === null) {
      this.pendingStdin.push({ dataB64, close })
      return
    }
    tauriInvoke('proc_stdin', {
      id: this.procId,
      dataB64: dataB64 ?? null,
      close,
    }).catch(() => {})
  }

  public kill(_signal?: string | number): boolean {
    this.killed = true
    if (this.procId !== null) {
      tauriInvoke('proc_kill', { id: this.procId }).catch(() => {})
    }
    return true
  }

  public unref(): this {
    return this
  }
}

const activeProcesses = new Map<number, TauriChildProcess>()
const earlyChunks = new Map<number, IProcChunkPayload[]>()
const earlyExits = new Map<number, IProcExitPayload>()
let listenersInstalled = false

function deliverChunk(
  proc: TauriChildProcess,
  payload: IProcChunkPayload
): void {
  const buf = base64ToBuffer(payload.dataB64)
  try {
    if (payload.stream === 'stdout') {
      proc.stdout.push(buf)
    } else {
      proc.stderr.push(buf)
    }
  } catch (err) {
    console.error('[child-process] stream chunk listener failed:', err)
  }
}

function deliverExit(proc: TauriChildProcess, payload: IProcExitPayload): void {
  try {
    proc.stdout.push(null)
  } catch (err) {
    console.error('[child-process] stdout EOF listener failed:', err)
  }
  try {
    proc.stderr.push(null)
  } catch (err) {
    console.error('[child-process] stderr EOF listener failed:', err)
  }
  if (payload.errorMessage) {
    const err = new Error(payload.errorMessage) as NodeJS.ErrnoException
    err.code = payload.errorCode ?? 'EUNKNOWN'
    err.syscall = 'spawn'
    proc.emit('error', err)
  }
  proc.exitCode = payload.exitCode
  proc.emit('exit', payload.exitCode, null)
  proc.emit('close', payload.exitCode, null)
}

async function ensureListeners(): Promise<void> {
  if (listenersInstalled) {
    return
  }
  listenersInstalled = true

  await tauriListen<IProcChunkPayload>('proc-chunk', payload => {
    const proc = activeProcesses.get(payload.id)
    if (!proc) {
      const list = earlyChunks.get(payload.id) ?? []
      list.push(payload)
      earlyChunks.set(payload.id, list)
      return
    }
    deliverChunk(proc, payload)
  })

  await tauriListen<IProcExitPayload>('proc-exit', payload => {
    const proc = activeProcesses.get(payload.id)
    if (!proc) {
      earlyExits.set(payload.id, payload)
      return
    }
    activeProcesses.delete(payload.id)
    deliverExit(proc, payload)
  })
}

function serializeEnv(
  env?: Record<string, string | undefined>
): Record<string, string | null> | undefined {
  if (!env) {
    return undefined
  }
  const out: Record<string, string | null> = {}
  for (const [k, v] of Object.entries(env)) {
    out[k] = v === undefined ? null : String(v)
  }
  return out
}

export function spawn(
  command: string,
  args: ReadonlyArray<string> = [],
  options: ISpawnOptions = {}
): TauriChildProcess {
  const proc = new TauriChildProcess()

  ensureListeners()
    .then(() =>
      tauriInvoke<number>('proc_spawn', {
        req: {
          program: command,
          isGit: options.isGit ?? false,
          args: [...args],
          cwd: options.cwd ?? null,
          env: serializeEnv(options.env) ?? null,
          stdinB64:
            options.stdinData !== undefined
              ? bufferToBase64(options.stdinData)
              : null,
          nullStdin: options.nullStdin ?? false,
          maxBuffer: null,
          timeoutMs:
            typeof options.timeoutMs === 'number' && options.timeoutMs > 0
              ? Math.floor(options.timeoutMs)
              : null,
        },
      })
    )
    .then(id => {
      activeProcesses.set(id, proc)
      proc.attachId(id)
      const buffered = earlyChunks.get(id)
      if (buffered) {
        earlyChunks.delete(id)
        for (const chunk of buffered) {
          deliverChunk(proc, chunk)
        }
      }
      const earlyExit = earlyExits.get(id)
      if (earlyExit) {
        earlyExits.delete(id)
        activeProcesses.delete(id)
        deliverExit(proc, earlyExit)
      }
    })
    .catch(err => {
      proc.emit('error', toErrnoError(err, 'spawn'))
      proc.emit('close', 1, null)
    })

  return proc
}

export function execFile(
  file: string,
  argsOrOpts?: any,
  optsOrCb?: any,
  maybeCb?: any
): TauriChildProcess {
  let args: string[] = []
  let options: ISpawnOptions = {}
  let cb: ((err: any, stdout: any, stderr: any) => void) | undefined

  if (Array.isArray(argsOrOpts)) {
    args = argsOrOpts
    if (typeof optsOrCb === 'function') {
      cb = optsOrCb
    } else {
      options = optsOrCb ?? {}
      cb = maybeCb
    }
  } else if (typeof argsOrOpts === 'function') {
    cb = argsOrOpts
  } else {
    options = argsOrOpts ?? {}
    cb = optsOrCb
  }

  const proc = new TauriChildProcess()

  tauriInvoke<IProcExecResult>('proc_exec', {
    req: {
      program: file,
      isGit: options.isGit ?? false,
      args,
      cwd: options.cwd ?? null,
      env: serializeEnv(options.env) ?? null,
      stdinB64:
        options.stdinData !== undefined
          ? bufferToBase64(options.stdinData)
          : null,
      maxBuffer:
        typeof options.maxBuffer === 'number' &&
        Number.isFinite(options.maxBuffer)
          ? options.maxBuffer
          : null,
      timeoutMs:
        typeof options.timeoutMs === 'number' && options.timeoutMs > 0
          ? Math.floor(options.timeoutMs)
          : null,
    },
  })
    .then(res => {
      const stdoutBuf = base64ToBuffer(res.stdoutB64)
      const stderrBuf = base64ToBuffer(res.stderrB64)
      const enc = options.encoding ?? 'utf8'
      const stdout = enc === 'buffer' ? stdoutBuf : stdoutBuf.toString(enc)
      const stderr = enc === 'buffer' ? stderrBuf : stderrBuf.toString(enc)
      const exitCode = res.exitCode ?? 0
      proc.exitCode = exitCode
      if (exitCode !== 0) {
        const err = new Error(
          `Command failed: ${file} ${args.join(' ')}`
        ) as any
        err.code = exitCode
        cb?.(err, stdout, stderr)
      } else {
        cb?.(null, stdout, stderr)
      }
      proc.emit('exit', exitCode, null)
      proc.emit('close', exitCode, null)
    })
    .catch(err => {
      const errno = toErrnoError(err, 'spawn')
      cb?.(errno, '', '')
      proc.emit('error', errno)
      proc.emit('close', 1, null)
    })

  return proc
}

// eslint-disable-next-line no-restricted-syntax
export default {
  spawn,
  execFile,
}
