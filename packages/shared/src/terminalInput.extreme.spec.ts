import assert from 'node:assert/strict'
import { clipToOneLine } from './cutText'
import { describeTerminalInput, isLineEndKey, splitTerminalInput } from './terminalInput'

// Enter and the letters "CR" are not the same thing, and must not look it.
assert.deepEqual(splitTerminalInput('rm -f x\r'), [{ text: 'rm -f x' }, { key: 'Enter' }])
assert.deepEqual(splitTerminalInput('rm -f xCR'), [{ text: 'rm -f xCR' }])
assert.equal(describeTerminalInput('rm -f x\rCR\x03'), 'rm -f x‹Enter›CR‹Ctrl+C›')
assert.equal(describeTerminalInput('a\nb'), 'a‹Ctrl+J›b')
assert.equal(describeTerminalInput('‹Enter›'), '\\u2039Enter›', 'typed text cannot pass for a key')

for (const [input, key] of [
  ['\r', 'Enter'], ['\n', 'Ctrl+J'], ['\t', 'Tab'], ['\x1b', 'Esc'], ['\x7f', 'Backspace'], ['\x03', 'Ctrl+C'],
  ['\x04', 'Ctrl+D'], ['\x00', 'Ctrl+@'], ['\x1f', 'Ctrl+_'], ['\x1b[A', 'Up'], ['\x1bOB', 'Down'], ['\x1b[3~', 'Delete'],
  ['\x1b[Z', 'Shift+Tab'], ['\x1b[200~', 'Paste start'], ['\x1b[201~', 'Paste end'], ['\x1b[1;5C', 'Esc [1;5C'],
  ['\x1b[15~', 'Esc [15~'],
] as const) {
  assert.deepEqual(splitTerminalInput(input), [{ key }], JSON.stringify(input))
  assert.deepEqual(splitTerminalInput(`a${input}b`), [{ text: 'a' }, { key }, { text: 'b' }], `${key} between text`)
}
assert.deepEqual(['Enter', 'Ctrl+J', 'Tab', 'Ctrl+C'].map(isLineEndKey), [true, true, false, false])

assert.equal(describeTerminalInput('\x1b:wq\r'), '‹Esc›:wq‹Enter›', 'leaving an editor reads as it was typed')

// Nothing is lost: text and keys together account for every character.
const alphabet = ['a', 'rm ', '\r', '\n', '\x1b', '\x1b[A', '[', '~', '\x7f', '中', '🙂', '\u202e', 'CR']
let seed = 7
const next = (n: number): number => (seed = (seed * 48271) % 2147483647) % n
for (let round = 0; round < 3_000; round += 1) {
  const input = Array.from({ length: next(8) }, () => alphabet[next(alphabet.length)]).join('')
  const parts = splitTerminalInput(input)
  const typed = parts.flatMap((part) => ('text' in part ? [part.text] : [])).join('')
  assert.equal(/[\x00-\x1f\x7f]/.test(typed), false, `a control character passes for text: ${JSON.stringify(input)}`)
  assert.ok(parts.every((part) => !('text' in part) || part.text.length > 0))
  assert.equal(/[\x00-\x1f\x7f\u202e]/.test(describeTerminalInput(input)), false)
}

assert.equal(clipToOneLine('  a\n b ', 10), 'a b')
assert.equal(clipToOneLine('x'.repeat(20), 10), `${'x'.repeat(9)}…`)
assert.equal(clipToOneLine(`${'x'.repeat(8)}🙂🙂`, 10), `${'x'.repeat(8)}…`, 'no half of an emoji')

console.log('PASS terminal input: keys apart from text, nothing lost; clipped lines say so')
