/**
 * API keys as GyShell stores, fingerprints and sends them. One definition for the
 * settings editor, the stored settings, the capability probe and target resolution, so a key that is tested is the
 * key that is stored and sent.
 *
 * Stored form: the text with leading and trailing whitespace removed (String.prototype.trim: spaces, tabs, line
 * breaks, no-break spaces, BOM). A key pasted with a stray space or line break is the same key as the clean one.
 *
 * A key is usable when its stored form is not empty and every character is printable ASCII (U+0020..U+007E). A space
 * inside the key is kept: some self-hosted servers accept any text as a key. A line break or another control
 * character cannot be sent in an HTTP header, a character above U+00FF cannot be put in one at all, and no provider
 * issues keys outside printable ASCII; such a key is refused where it is entered and where a model is bound, and is
 * never sent.
 */

export type ModelApiKeyState = 'missing' | 'invalid' | 'usable'

const SENDABLE_API_KEY = /^[\x20-\x7e]+$/

/** Stored form of an API key: the text without leading and trailing whitespace. */
export function normalizeModelApiKey(value: string): string {
  return value.trim()
}

/** missing: no text, or only whitespace; invalid: a character that cannot be sent; usable otherwise. */
export function modelApiKeyState(value: unknown): ModelApiKeyState {
  if (typeof value !== 'string') return 'missing'
  const key = normalizeModelApiKey(value)
  if (key.length === 0) return 'missing'
  return SENDABLE_API_KEY.test(key) ? 'usable' : 'invalid'
}
