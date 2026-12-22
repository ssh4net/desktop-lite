import { Buffer } from 'buffer'
// Pure-JS error enum & parsers directly from dugite (zero Node/bundled-Git runtime).
export { GitError, ExecError } from '../../node_modules/dugite/build/lib/errors'
export { parseError } from '../../node_modules/dugite/build/lib/parse-error'
export { parseBadConfigValueErrorInfo } from '../../node_modules/dugite/build/lib/parse-bad-config-value-error-info'

import { ExecError } from '../../node_modules/dugite/build/lib/errors'
import { spawn as tauriSpawn, TauriChildProcess } from './child-process'
import {
  base64ToBuffer,
  bufferToBase64,
  getHostInfo,
  tauriInvoke,
  toErrnoError,
} from './tauri-core'

interface IProcExecResult {
  readonly exitCode: number | null
  readonly stdoutB64: string
  readonly stderrB64: string
}

export interface IGitExecutionOptions {
  readonly env?: Record<string, string | undefined>
  readonly stdin?: string | Buffer
  readonly stdinEncoding?: BufferEncoding
  readonly encoding?: BufferEncoding | 'buffer'
  readonly maxBuffer?: number
  readonly processCallback?: (process: any) => void
  readonly signal?: AbortSignal
  readonly timeoutMs?: number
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

export function resolveGitBinary(): string {
  return getHostInfo().gitPath
}

export function resolveGitExecPath(): string {
  return ''
}

export function setupEnvironment(env: Record<string, string | undefined> = {}) {
  return { env, gitLocation: resolveGitBinary() }
}

/**
 * Execute system `git` via Tauri's Rust process bridge.
 *
 * Uses streaming `proc_spawn` whenever a caller attaches `processCallback`
 * (for live progress/terminal output or AbortSignal), and falls back to fast
 * one-shot `proc_exec` otherwise.
 */
export async function exec(
  args: string[],
  path: string,
  options?: IGitExecutionOptions
): Promise<{
  stdout: string | Buffer
  stderr: string | Buffer
  exitCode: number
}> {
  const encoding = options?.encoding ?? 'utf8'
  const stdinB64 =
    options?.stdin !== undefined
      ? typeof options.stdin === 'string'
        ? Buffer.from(options.stdin, options.stdinEncoding ?? 'utf8').toString(
            'base64'
          )
        : bufferToBase64(options.stdin)
      : null

  const needsStreaming =
    typeof options?.processCallback === 'function' || Boolean(options?.signal)

  if (!needsStreaming) {
    try {
      const res = await tauriInvoke<IProcExecResult>('proc_exec', {
        req: {
          program: null,
          isGit: true,
          args,
          cwd: path,
          env: serializeEnv(options?.env) ?? null,
          stdinB64,
          maxBuffer:
            typeof options?.maxBuffer === 'number' &&
            Number.isFinite(options.maxBuffer)
              ? options.maxBuffer
              : null,
          timeoutMs:
            typeof options?.timeoutMs === 'number' && options.timeoutMs > 0
              ? Math.floor(options.timeoutMs)
              : null,
        },
      })
      const stdoutBuf = base64ToBuffer(res.stdoutB64)
      const stderrBuf = base64ToBuffer(res.stderrB64)
      return {
        stdout:
          encoding === 'buffer' ? stdoutBuf : stdoutBuf.toString(encoding),
        stderr:
          encoding === 'buffer' ? stderrBuf : stderrBuf.toString(encoding),
        exitCode: res.exitCode ?? 0,
      }
    } catch (err) {
      const errno = toErrnoError(err, 'spawn')
      throw new ExecError(errno.message, '', '', errno)
    }
  }

  return new Promise((resolve, reject) => {
    const proc: TauriChildProcess = tauriSpawn(resolveGitBinary(), args, {
      cwd: path,
      env: options?.env,
      isGit: true,
      stdinData: options?.stdin,
      nullStdin: options?.stdin === undefined,
      timeoutMs: options?.timeoutMs,
    })

    // Match upstream dugite / Node child_process behavior: when text encoding
    // is requested, configure stream encodings so downstream line parsers like
    // `byline(process.stderr)` emit strings instead of raw Buffers.
    if (encoding !== 'buffer') {
      proc.stdout.setEncoding(encoding)
      proc.stderr.setEncoding(encoding)
    }

    const stdoutChunks: Buffer[] = []
    const stderrChunks: Buffer[] = []

    proc.stdout.on('data', (chunk: Buffer | string) => {
      stdoutChunks.push(
        typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk
      )
    })
    proc.stderr.on('data', (chunk: Buffer | string) => {
      stderrChunks.push(
        typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk
      )
    })

    if (options?.signal) {
      if (options.signal.aborted) {
        proc.kill()
      } else {
        options.signal.addEventListener('abort', () => proc.kill(), {
          once: true,
        })
      }
    }

    let settled = false
    proc.on('error', (err: Error) => {
      if (settled) {
        return
      }
      settled = true
      reject(new ExecError(err.message, '', '', err))
    })

    proc.on('close', (code: number | null) => {
      if (settled) {
        return
      }
      settled = true
      const stdoutBuf = Buffer.concat(stdoutChunks)
      const stderrBuf = Buffer.concat(stderrChunks)
      resolve({
        stdout:
          encoding === 'buffer' ? stdoutBuf : stdoutBuf.toString(encoding),
        stderr:
          encoding === 'buffer' ? stderrBuf : stderrBuf.toString(encoding),
        exitCode: code ?? 0,
      })
    })

    options?.processCallback?.(proc)
  })
}

export function spawn(
  args: string[],
  path: string,
  options?: { env?: Record<string, string | undefined> }
): TauriChildProcess {
  return tauriSpawn(resolveGitBinary(), args, {
    cwd: path,
    env: options?.env,
    isGit: true,
  })
}
