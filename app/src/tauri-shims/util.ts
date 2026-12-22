export function promisify<T extends (...args: any[]) => any>(fn: T) {
  return (...args: any[]): Promise<any> =>
    new Promise((resolve, reject) => {
      fn(...args, (err: any, ...results: any[]) => {
        if (err) {
          reject(err)
        } else {
          resolve(results.length <= 1 ? results[0] : results)
        }
      })
    })
}

export function format(f: any, ...args: any[]): string {
  if (typeof f !== 'string') {
    return [f, ...args].map(String).join(' ')
  }
  let i = 0
  let out = f.replace(/%[sdjif%]/g, token => {
    if (token === '%%') {
      return '%'
    }
    if (i >= args.length) {
      return token
    }
    const val = args[i++]
    if (token === '%j') {
      try {
        return JSON.stringify(val)
      } catch {
        return '[Circular]'
      }
    }
    return String(val)
  })
  while (i < args.length) {
    out += ' ' + String(args[i++])
  }
  return out
}

export function inspect(value: unknown): string {
  try {
    return typeof value === 'string' ? value : JSON.stringify(value)
  } catch {
    return String(value)
  }
}

export function inherits(ctor: any, superCtor: any): void {
  if (superCtor) {
    ctor.super_ = superCtor
    Object.setPrototypeOf(ctor.prototype, superCtor.prototype)
  }
}

export function deprecate<T extends (...args: any[]) => any>(fn: T): T {
  return fn
}

export function stripVTControlCharacters(str: string): string {
  const text = typeof str === 'string' ? str : String(str ?? '')
  // eslint-disable-next-line no-control-regex
  return text.replace(/\x1b\[[0-9;]*[a-zA-Z]/g, '')
}

export const types = {
  isUint8Array: (v: unknown): v is Uint8Array => v instanceof Uint8Array,
  isDate: (v: unknown): v is Date => v instanceof Date,
  isRegExp: (v: unknown): v is RegExp => v instanceof RegExp,
}

// eslint-disable-next-line no-restricted-syntax
export default {
  promisify,
  format,
  inspect,
  inherits,
  deprecate,
  stripVTControlCharacters,
  types,
}
