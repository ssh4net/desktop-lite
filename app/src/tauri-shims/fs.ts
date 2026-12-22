import { Buffer } from 'buffer'
import * as promises from './fs-promises'
import { Readable, Writable } from './stream'
import { base64ToBuffer, tauriInvoke, toErrnoError } from './tauri-core'

export { promises }
export const constants = promises.constants

function cbify<T>(
  p: Promise<T>,
  cb: (err: NodeJS.ErrnoException | null, res?: T) => void
): void {
  p.then(
    res => cb(null, res),
    err => cb(err)
  )
}

export function readFile(path: string, ...rest: any[]): void {
  const cb = rest[rest.length - 1]
  const opts = rest.length > 1 ? rest[0] : undefined
  cbify(promises.readFile(path, opts), cb)
}

export function writeFile(path: string, data: any, ...rest: any[]): void {
  const cb = rest[rest.length - 1]
  const opts = rest.length > 1 ? rest[0] : undefined
  cbify(promises.writeFile(path, data, opts), cb)
}

export function stat(path: string, cb: any): void {
  cbify(promises.stat(path), cb)
}

export function lstat(path: string, cb: any): void {
  cbify(promises.lstat(path), cb)
}

export function readdir(path: string, ...rest: any[]): void {
  const cb = rest[rest.length - 1]
  const opts = rest.length > 1 ? rest[0] : undefined
  cbify(promises.readdir(path, opts), cb)
}

export function access(path: string, ...rest: any[]): void {
  const cb = rest[rest.length - 1]
  const mode = rest.length > 1 ? rest[0] : undefined
  cbify(promises.access(path, mode), cb)
}

export function unlink(path: string, cb: any): void {
  cbify(promises.unlink(path), cb)
}

export function mkdir(path: string, ...rest: any[]): void {
  const cb = rest[rest.length - 1]
  const opts = rest.length > 1 ? rest[0] : undefined
  cbify(promises.mkdir(path, opts), cb)
}

export function rmdir(path: string, ...rest: any[]): void {
  const cb = rest[rest.length - 1]
  const opts = rest.length > 1 ? rest[0] : undefined
  cbify(promises.rmdir(path, opts), cb)
}

export function createReadStream(
  path: string,
  options?: {
    start?: number
    end?: number
    highWaterMark?: number
    encoding?: BufferEncoding
  }
): Readable {
  const stream = new Readable()
  if (options?.encoding) {
    stream.setEncoding(options.encoding)
  }

  const start = options?.start ?? 0
  const end = options?.end
  const chunkSize = options?.highWaterMark ?? 64 * 1024

  Promise.resolve().then(async () => {
    try {
      let pos = start
      while (stream.readable) {
        let len = chunkSize
        if (end !== undefined) {
          const remaining = end - pos + 1
          if (remaining <= 0) {
            break
          }
          len = Math.min(len, remaining)
        }
        const b64 = await tauriInvoke<string>('fs_read_slice', {
          path,
          start: pos,
          length: len,
        })
        const chunk = base64ToBuffer(b64)
        if (chunk.length === 0) {
          break
        }
        pos += chunk.length
        stream.push(chunk)
        if (chunk.length < len) {
          break
        }
      }
      stream.push(null)
    } catch (err) {
      stream.emit('error', toErrnoError(err, 'read'))
    }
  })

  return stream
}

export function createWriteStream(path: string): Writable {
  const chunks: Buffer[] = []
  const stream = new (class extends Writable {
    public override _write(
      chunk: Buffer | Uint8Array | string,
      enc: BufferEncoding | undefined,
      cb?: (err?: Error | null) => void
    ): void {
      chunks.push(
        typeof chunk === 'string'
          ? Buffer.from(chunk, enc ?? 'utf8')
          : Buffer.from(chunk)
      )
      cb?.(null)
    }
    public override _final(cb: () => void): void {
      promises
        .writeFile(path, Buffer.concat(chunks))
        .then(() => cb())
        .catch(err => {
          this.emit('error', err)
          cb()
        })
    }
  })()
  return stream
}

export function watch() {
  return {
    close() {},
    on() {
      return this
    },
  }
}

// Sync stubs for non-core Electron helpers (`source-map-support`, `compute-bundle-hash`).
export function existsSync(_path: string): boolean {
  return false
}

export function readFileSync(_path: string, encoding?: string): any {
  return encoding ? '' : Buffer.alloc(0)
}

export function lstatSync(path: string): any {
  const err = new Error(
    `ENOENT: sync fs unavailable in WebView '${path}'`
  ) as NodeJS.ErrnoException
  err.code = 'ENOENT'
  err.syscall = 'lstat'
  throw err
}

// eslint-disable-next-line no-restricted-syntax
export default {
  promises,
  constants,
  readFile,
  writeFile,
  stat,
  lstat,
  readdir,
  access,
  unlink,
  mkdir,
  createReadStream,
  createWriteStream,
  watch,
  existsSync,
  readFileSync,
  lstatSync,
}
