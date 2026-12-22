import { Buffer } from 'buffer'
import {
  base64ToBuffer,
  bufferToBase64,
  tauriInvoke,
  toErrnoError,
} from './tauri-core'

export const constants = {
  F_OK: 0,
  X_OK: 1,
  W_OK: 2,
  R_OK: 4,
  COPYFILE_EXCL: 1,
  COPYFILE_FICLONE: 2,
  COPYFILE_FICLONE_FORCE: 4,
}

interface IRawStat {
  readonly size: number
  readonly mtimeMs: number
  readonly ctimeMs: number
  readonly birthtimeMs: number
  readonly mode: number
  readonly isFile: boolean
  readonly isDirectory: boolean
  readonly isSymbolicLink: boolean
}

interface IRawDirEntry {
  readonly name: string
  readonly isFile: boolean
  readonly isDirectory: boolean
  readonly isSymbolicLink: boolean
}

export interface IStats {
  readonly size: number
  readonly mode: number
  readonly mtimeMs: number
  readonly ctimeMs: number
  readonly birthtimeMs: number
  readonly mtime: Date
  readonly ctime: Date
  readonly birthtime: Date
  isFile(): boolean
  isDirectory(): boolean
  isSymbolicLink(): boolean
  isBlockDevice(): boolean
  isCharacterDevice(): boolean
  isFIFO(): boolean
  isSocket(): boolean
}

function wrapStat(raw: IRawStat): IStats {
  return {
    size: raw.size,
    mode: raw.mode,
    mtimeMs: raw.mtimeMs,
    ctimeMs: raw.ctimeMs,
    birthtimeMs: raw.birthtimeMs,
    mtime: new Date(raw.mtimeMs),
    ctime: new Date(raw.ctimeMs),
    birthtime: new Date(raw.birthtimeMs),
    isFile: () => raw.isFile,
    isDirectory: () => raw.isDirectory,
    isSymbolicLink: () => raw.isSymbolicLink,
    isBlockDevice: () => false,
    isCharacterDevice: () => false,
    isFIFO: () => false,
    isSocket: () => false,
  }
}

async function callFs<T>(
  cmd: string,
  args: Record<string, unknown>
): Promise<T> {
  try {
    return await tauriInvoke<T>(cmd, args)
  } catch (err) {
    throw toErrnoError(err, cmd.replace(/^fs_/, ''))
  }
}

export async function readFile(
  path: string,
  options?: BufferEncoding | { encoding?: BufferEncoding | null; flag?: string }
): Promise<string | Buffer> {
  const encoding =
    typeof options === 'string' ? options : options?.encoding ?? null
  if (encoding === 'utf8' || encoding === 'utf-8') {
    return callFs<string>('fs_read_file', { path, encoding: 'utf8' })
  }
  const b64 = await callFs<string>('fs_read_file', {
    path,
    encoding: 'base64',
  })
  const buf = base64ToBuffer(b64)
  return encoding ? buf.toString(encoding) : buf
}

export async function writeFile(
  path: string,
  data: string | Buffer | Uint8Array,
  options?: BufferEncoding | { encoding?: BufferEncoding | null; mode?: number }
): Promise<void> {
  if (typeof data === 'string') {
    await callFs<void>('fs_write_file', {
      path,
      content: data,
      encoding: 'utf8',
      append: false,
    })
  } else {
    await callFs<void>('fs_write_file', {
      path,
      content: bufferToBase64(data),
      encoding: 'base64',
      append: false,
    })
  }
  if (typeof options === 'object' && options?.mode !== undefined) {
    await chmod(path, options.mode).catch(() => {})
  }
}

export async function appendFile(
  path: string,
  data: string | Buffer | Uint8Array
): Promise<void> {
  if (typeof data === 'string') {
    await callFs<void>('fs_write_file', {
      path,
      content: data,
      encoding: 'utf8',
      append: true,
    })
  } else {
    await callFs<void>('fs_write_file', {
      path,
      content: bufferToBase64(data),
      encoding: 'base64',
      append: true,
    })
  }
}

export async function readdir(
  path: string,
  options?: { withFileTypes?: boolean } | BufferEncoding
): Promise<any[]> {
  const entries = await callFs<IRawDirEntry[]>('fs_readdir', { path })
  if (typeof options === 'object' && options?.withFileTypes) {
    return entries.map(e => ({
      name: e.name,
      isFile: () => e.isFile,
      isDirectory: () => e.isDirectory,
      isSymbolicLink: () => e.isSymbolicLink,
      isBlockDevice: () => false,
      isCharacterDevice: () => false,
      isFIFO: () => false,
      isSocket: () => false,
    }))
  }
  return entries.map(e => e.name)
}

export async function stat(path: string): Promise<IStats> {
  const raw = await callFs<IRawStat>('fs_stat', {
    path,
    followSymlinks: true,
  })
  return wrapStat(raw)
}

export async function lstat(path: string): Promise<IStats> {
  const raw = await callFs<IRawStat>('fs_stat', {
    path,
    followSymlinks: false,
  })
  return wrapStat(raw)
}

export async function access(path: string, mode?: number): Promise<void> {
  await callFs<void>('fs_access', { path, mode })
}

export async function mkdir(
  path: string,
  options?: number | { recursive?: boolean; mode?: number }
): Promise<string | undefined> {
  const recursive =
    typeof options === 'object' ? Boolean(options?.recursive) : false
  await callFs<void>('fs_mkdir', { path, recursive })
  return undefined
}

export async function mkdtemp(prefix: string): Promise<string> {
  return callFs<string>('fs_mkdtemp', { prefix })
}

export async function rm(
  path: string,
  options?: { recursive?: boolean; force?: boolean }
): Promise<void> {
  await callFs<void>('fs_rm', {
    path,
    recursive: Boolean(options?.recursive),
    force: Boolean(options?.force),
  })
}

export async function rmdir(
  path: string,
  options?: { recursive?: boolean }
): Promise<void> {
  await callFs<void>('fs_rmdir', {
    path,
    recursive: Boolean(options?.recursive),
  })
}

export async function unlink(path: string): Promise<void> {
  await callFs<void>('fs_unlink', { path })
}

export async function rename(from: string, to: string): Promise<void> {
  await callFs<void>('fs_rename', { from, to })
}

export async function copyFile(from: string, to: string): Promise<void> {
  await callFs<void>('fs_copy_file', { from, to })
}

export async function cp(
  from: string,
  to: string,
  options?: { recursive?: boolean }
): Promise<void> {
  await callFs<void>('fs_cp', {
    from,
    to,
    recursive: Boolean(options?.recursive),
  })
}

export async function chmod(path: string, mode: number): Promise<void> {
  await callFs<void>('fs_chmod', { path, mode })
}

export async function readlink(path: string): Promise<string> {
  return callFs<string>('fs_readlink', { path })
}

export async function symlink(target: string, path: string): Promise<void> {
  await callFs<void>('fs_symlink', { target, path })
}

export async function realpath(path: string): Promise<string> {
  return callFs<string>('fs_realpath', { path })
}

export async function utimes(
  path: string,
  atime: number | Date,
  mtime: number | Date
): Promise<void> {
  const toMs = (v: number | Date) =>
    v instanceof Date ? v.getTime() : v * 1000
  await callFs<void>('fs_utimes', {
    path,
    atimeMs: toMs(atime),
    mtimeMs: toMs(mtime),
  })
}

export interface IFileHandle {
  readonly fd: number
  read(
    buffer: Buffer,
    offset?: number,
    length?: number,
    position?: number | null
  ): Promise<{ bytesRead: number; buffer: Buffer }>
  readFile(
    options?: BufferEncoding | { encoding?: BufferEncoding }
  ): Promise<string | Buffer>
  writeFile(data: string | Buffer | Uint8Array): Promise<void>
  stat(): Promise<IStats>
  close(): Promise<void>
}

export type FileHandle = IFileHandle

export async function open(
  path: string,
  flags?: string | number
): Promise<FileHandle> {
  const flagStr = typeof flags === 'string' ? flags : 'r'
  if (flagStr.includes('x')) {
    // Exclusive create: fail with EEXIST if already exists.
    try {
      await lstat(path)
      const err = new Error(
        `EEXIST: file already exists, open '${path}'`
      ) as NodeJS.ErrnoException
      err.code = 'EEXIST'
      err.syscall = 'open'
      throw err
    } catch (e: any) {
      if (e?.code !== 'ENOENT') {
        throw e
      }
      await writeFile(path, '')
    }
  } else if (flagStr.includes('w')) {
    await writeFile(path, '')
  } else if (!flagStr.includes('a')) {
    await stat(path)
  }

  let cursor = 0
  return {
    fd: 1,
    async read(
      buffer,
      offset = 0,
      length = buffer.length - offset,
      position = null
    ) {
      const start = position !== null ? position : cursor
      const b64 = await callFs<string>('fs_read_slice', { path, start, length })
      const chunk = base64ToBuffer(b64)
      chunk.copy(buffer, offset, 0, Math.min(chunk.length, length))
      if (position === null) {
        cursor += chunk.length
      }
      return { bytesRead: chunk.length, buffer }
    },
    readFile: opts => readFile(path, opts),
    writeFile: data => writeFile(path, data),
    stat: () => stat(path),
    close: async () => {},
  }
}

// eslint-disable-next-line no-restricted-syntax
export default {
  constants,
  readFile,
  writeFile,
  appendFile,
  readdir,
  stat,
  lstat,
  access,
  mkdir,
  mkdtemp,
  rm,
  rmdir,
  unlink,
  rename,
  copyFile,
  cp,
  chmod,
  readlink,
  symlink,
  realpath,
  utimes,
  open,
}
