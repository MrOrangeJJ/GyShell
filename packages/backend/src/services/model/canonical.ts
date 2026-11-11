import { createHash } from 'node:crypto'

/**
 * Deterministic JSON used for fingerprints, digests and idempotency keys.
 * - object keys are sorted; `undefined` members are dropped (like JSON.stringify)
 * - non-finite numbers become null; bigint becomes its decimal string
 * - cycles throw instead of producing an unstable digest
 */
export function canonicalJson(value: unknown): string {
  const seen = new Set<unknown>()
  const encode = (input: unknown): string | undefined => {
    if (input === null) return 'null'
    switch (typeof input) {
      case 'undefined':
      case 'function':
      case 'symbol':
        return undefined
      case 'boolean':
        return input ? 'true' : 'false'
      case 'number':
        return Number.isFinite(input) ? JSON.stringify(input) : 'null'
      case 'bigint':
        return JSON.stringify(input.toString())
      case 'string':
        return JSON.stringify(input)
      default:
        break
    }
    const objectValue = input as Record<string, unknown> & { toJSON?: () => unknown }
    if (typeof objectValue.toJSON === 'function' && !Array.isArray(objectValue)) {
      return encode(objectValue.toJSON())
    }
    if (seen.has(input)) {
      throw new Error('canonicalJson: cyclic structure')
    }
    seen.add(input)
    try {
      if (Array.isArray(input)) {
        return `[${input.map((item) => encode(item) ?? 'null').join(',')}]`
      }
      const parts: string[] = []
      for (const key of Object.keys(objectValue).sort()) {
        const encoded = encode(objectValue[key])
        if (encoded !== undefined) parts.push(`${JSON.stringify(key)}:${encoded}`)
      }
      return `{${parts.join(',')}}`
    } finally {
      seen.delete(input)
    }
  }
  return encode(value) ?? 'null'
}

export function sha256Hex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

/** sha256 over the canonical JSON form of `value`. */
export function digestOf(value: unknown): string {
  return sha256Hex(canonicalJson(value))
}

/** Short, non-reversible reference for secrets such as API keys (never log the input). */
export function secretRef(secret: string, length = 16): string {
  return sha256Hex(`gyshell-secret-ref:v1:${secret}`).slice(0, length)
}

/** Recursively freeze a plain value graph. Used for immutable identities and test mutation guards. */
export function deepFreeze<T>(value: T): T {
  if (value === null || typeof value !== 'object' || Object.isFrozen(value)) return value
  Object.freeze(value)
  for (const key of Object.keys(value as Record<string, unknown>)) {
    deepFreeze((value as Record<string, unknown>)[key])
  }
  return value
}
