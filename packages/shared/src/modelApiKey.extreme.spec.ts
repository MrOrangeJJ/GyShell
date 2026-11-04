import assert from 'node:assert/strict'
import { modelApiKeyState, normalizeModelApiKey } from './modelApiKey'
import * as shared from './index'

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

/** characters String.prototype.trim removes (ECMAScript WhiteSpace and LineTerminator) */
const TRIMMED = [
  0x09, 0x0a, 0x0b, 0x0c, 0x0d, 0x20, 0xa0, 0x1680, 0x2000, 0x2001, 0x2002, 0x2003, 0x2004, 0x2005, 0x2006, 0x2007,
  0x2008, 0x2009, 0x200a, 0x2028, 0x2029, 0x202f, 0x205f, 0x3000, 0xfeff
]

runCase('the package exports the one definition', () => {
  assert.equal(shared.modelApiKeyState, modelApiKeyState)
  assert.equal(shared.normalizeModelApiKey, normalizeModelApiKey)
})

runCase('no text, only whitespace, or not text at all is no key', () => {
  for (const value of ['', ' ', '\t\r\n', '\u00a0\ufeff', String.fromCharCode(...TRIMMED), undefined, null, 42, {}, ['k']]) {
    assert.equal(modelApiKeyState(value), 'missing', JSON.stringify(value))
  }
})

runCase('every single character: printable ASCII is usable anywhere; whitespace is removed at the ends; anything else cannot be sent', () => {
  for (let code = 0; code <= 0xffff; code += 1) {
    const char = String.fromCharCode(code)
    const printable = code >= 0x20 && code <= 0x7e
    const trimmed = TRIMMED.includes(code)
    const label = `U+${code.toString(16).padStart(4, '0')}`
    // inside a key: only printable ASCII (a space included) can be sent
    assert.equal(modelApiKeyState(`sk${char}x`), printable ? 'usable' : 'invalid', `${label} inside`)
    assert.equal(normalizeModelApiKey(`sk${char}x`), `sk${char}x`, `${label} inside is kept`)
    // at either end: whitespace is not part of the key; any other character is
    for (const placed of [`${char}sk`, `sk${char}`]) {
      assert.equal(normalizeModelApiKey(placed), trimmed ? 'sk' : placed, `${label} at an end`)
      assert.equal(modelApiKeyState(placed), trimmed || printable ? 'usable' : 'invalid', `${label} at an end`)
    }
    // alone
    assert.equal(modelApiKeyState(char), trimmed ? 'missing' : printable ? 'usable' : 'invalid', `${label} alone`)
  }
  // characters outside the basic plane (surrogate pairs) cannot be sent
  assert.equal(modelApiKeyState('sk-\u{1f511}'), 'invalid')
})

runCase('property: the stored form is canonical, and the state of a key is the state of its stored form (20000 keys)', () => {
  const seed = 0x6b657973
  const random = prng(seed)
  const alphabet = [
    ...Array.from({ length: 95 }, (_, index) => String.fromCharCode(0x20 + index)),
    ...TRIMMED.map((code) => String.fromCharCode(code)),
    '\u0000', '\u001b', '\u007f', '\u0085', '\u00e9', '\u0436', '\u200b', '\u{1f511}'
  ]
  for (let iteration = 0; iteration < 20000; iteration += 1) {
    const length = Math.floor(random() * 12)
    let key = ''
    for (let index = 0; index < length; index += 1) key += alphabet[Math.floor(random() * alphabet.length)]
    const stored = normalizeModelApiKey(key)
    const label = `seed=${seed} iteration=${iteration} key=${JSON.stringify(key)}`
    assert.equal(normalizeModelApiKey(stored), stored, `idempotent: ${label}`)
    assert.equal(modelApiKeyState(stored), modelApiKeyState(key), `same state: ${label}`)
    assert.equal(stored, key.trim(), label)
    const expected = stored.length === 0 ? 'missing' : /^[\x20-\x7e]+$/.test(stored) ? 'usable' : 'invalid'
    assert.equal(modelApiKeyState(key), expected, label)
    // a usable key never carries anything a header cannot hold
    if (expected === 'usable') assert.equal(/[\r\n\0]/.test(stored), false, label)
  }
})

console.log('All model API key extreme tests passed.')
