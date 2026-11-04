import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { canonicalJson, deepFreeze, digestOf, secretRef, sha256Hex } from './canonical'

const runCase = (name: string, fn: () => void): void => {
  fn()
  console.log(`PASS ${name}`)
}

// Seeded PRNG (mulberry32) so property failures are reproducible from the printed seed.
const prng = (seed: number) => () => {
  seed = (seed + 0x6d2b79f5) | 0
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296
}

const randomJson = (rand: () => number, depth: number): unknown => {
  const pick = Math.floor(rand() * (depth > 3 ? 4 : 6))
  switch (pick) {
    case 0:
      return null
    case 1:
      return rand() < 0.5
    case 2:
      return Math.round((rand() - 0.5) * 1e6) / 100
    case 3:
      return ['', 'a', 'é', '"q"', '\\', '\u0000x', '工具', 'line\nbreak'][Math.floor(rand() * 8)]
    case 4:
      return Array.from({ length: Math.floor(rand() * 4) }, () => randomJson(rand, depth + 1))
    default: {
      const out: Record<string, unknown> = {}
      const keys = ['b', 'a', 'z', '10', '2', 'é', '_', 'A']
      for (let i = 0; i < Math.floor(rand() * 5); i += 1) {
        out[keys[Math.floor(rand() * keys.length)]] = randomJson(rand, depth + 1)
      }
      return out
    }
  }
}

const shuffleKeys = (value: unknown, rand: () => number): unknown => {
  if (Array.isArray(value)) return value.map((item) => shuffleKeys(item, rand))
  if (!value || typeof value !== 'object') return value
  const entries = Object.entries(value as Record<string, unknown>)
  for (let i = entries.length - 1; i > 0; i -= 1) {
    const j = Math.floor(rand() * (i + 1))
    ;[entries[i], entries[j]] = [entries[j], entries[i]]
  }
  const out: Record<string, unknown> = {}
  for (const [key, item] of entries) out[key] = shuffleKeys(item, rand)
  return out
}

runCase('key order does not change the canonical form (metamorphic, 500 seeded values)', () => {
  const seed = 20261019
  const rand = prng(seed)
  for (let i = 0; i < 500; i += 1) {
    const value = randomJson(rand, 0)
    const shuffled = shuffleKeys(value, rand)
    assert.equal(canonicalJson(shuffled), canonicalJson(value), `seed=${seed} case=${i}`)
    assert.equal(digestOf(shuffled), digestOf(value), `seed=${seed} case=${i}`)
  }
})

runCase('canonical form round-trips through JSON.parse for JSON-compatible values (differential)', () => {
  const rand = prng(7)
  for (let i = 0; i < 500; i += 1) {
    const value = randomJson(rand, 0)
    assert.deepEqual(JSON.parse(canonicalJson(value)), value, `case=${i}`)
  }
})

runCase('object keys are sorted by UTF-16 code unit order at every depth', () => {
  assert.equal(canonicalJson({ b: 1, a: { d: [{ z: 1, y: 2 }], c: 3 }, A: 0 }), '{"A":0,"a":{"c":3,"d":[{"y":2,"z":1}]},"b":1}')
  assert.equal(canonicalJson({ 10: 'x', 2: 'y', b: 'z' }), '{"10":"x","2":"y","b":"z"}')
})

runCase('undefined/function/symbol members are dropped; in arrays they become null', () => {
  assert.equal(canonicalJson({ a: undefined, b: () => 1, c: Symbol('s'), d: 1 }), '{"d":1}')
  assert.equal(canonicalJson([undefined, () => 1, 1]), '[null,null,1]')
  assert.equal(canonicalJson(undefined), 'null')
  // matches JSON.stringify for these shapes
  assert.equal(canonicalJson({ a: undefined, d: 1 }), JSON.stringify({ a: undefined, d: 1 }))
  assert.equal(canonicalJson([undefined, 1]), JSON.stringify([undefined, 1]))
})

runCase('non-finite numbers become null; -0 is 0; bigint becomes a decimal string', () => {
  assert.equal(canonicalJson([NaN, Infinity, -Infinity, -0, 1.5]), '[null,null,null,0,1.5]')
  assert.equal(canonicalJson({ n: 12345678901234567890n }), '{"n":"12345678901234567890"}')
})

runCase('toJSON is honoured (Date) and nested toJSON results are canonicalized', () => {
  const date = new Date('2026-10-19T00:00:00.000Z')
  assert.equal(canonicalJson({ at: date }), '{"at":"2026-10-19T00:00:00.000Z"}')
  assert.equal(canonicalJson({ x: { toJSON: () => ({ b: 1, a: 2 }) } }), '{"x":{"a":2,"b":1}}')
})

runCase('cycles throw; shared (acyclic) references are allowed', () => {
  const cyclic: Record<string, unknown> = { a: 1 }
  cyclic.self = cyclic
  assert.throws(() => canonicalJson(cyclic), /cyclic/)
  const arr: unknown[] = []
  arr.push(arr)
  assert.throws(() => canonicalJson(arr), /cyclic/)
  const shared = { k: 1 }
  assert.equal(canonicalJson({ a: shared, b: [shared, shared] }), '{"a":{"k":1},"b":[{"k":1},{"k":1}]}')
})

runCase('distinct values give distinct digests (no ambiguity between types/shapes)', () => {
  const values: unknown[] = [null, 0, '0', false, 'false', [], {}, [null], { a: null }, { a: '1' }, { a: 1 }, ['a', 'b'], ['ab'], '']
  const digests = new Set(values.map((value) => digestOf(value)))
  assert.equal(digests.size, values.length)
})

runCase('sha256Hex/digestOf agree with an independent node:crypto computation', () => {
  const independent = (text: string) => createHash('sha256').update(Buffer.from(text, 'utf8')).digest('hex')
  assert.equal(sha256Hex('工具 é'), independent('工具 é'))
  assert.equal(digestOf({ b: 1, a: 'x' }), independent('{"a":"x","b":1}'))
  // known vector
  assert.equal(sha256Hex('abc'), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad')
})

runCase('secretRef is deterministic, fixed-length, and does not expose the secret', () => {
  const secret = 'sk-or-v1-0123456789abcdef'
  const ref = secretRef(secret)
  assert.equal(ref, secretRef(secret))
  assert.equal(ref.length, 16)
  assert.match(ref, /^[0-9a-f]{16}$/)
  assert.ok(!ref.includes('0123'))
  assert.notEqual(secretRef(`${secret}x`), ref)
  assert.equal(secretRef(secret, 32).slice(0, 16), ref)
  // domain separated from a plain hash of the secret
  assert.notEqual(ref, sha256Hex(secret).slice(0, 16))
})

runCase('deepFreeze freezes nested objects and arrays and tolerates shared/frozen/primitive input', () => {
  const shared = { n: 1 }
  const value = deepFreeze({ a: { b: [1, { c: 2 }] }, s: shared, t: shared })
  assert.ok(Object.isFrozen(value))
  assert.ok(Object.isFrozen(value.a))
  assert.ok(Object.isFrozen(value.a.b))
  assert.ok(Object.isFrozen(value.a.b[1]))
  assert.ok(Object.isFrozen(shared))
  assert.throws(() => {
    ;(value.a.b as unknown[]).push(3)
  }, TypeError)
  assert.throws(() => {
    ;(value.a.b[1] as { c: number }).c = 3
  }, TypeError)
  assert.equal(deepFreeze(5), 5)
  assert.equal(deepFreeze(null), null)
  const cyclic: Record<string, unknown> = {}
  cyclic.self = cyclic
  assert.equal(deepFreeze(cyclic), cyclic)
})
