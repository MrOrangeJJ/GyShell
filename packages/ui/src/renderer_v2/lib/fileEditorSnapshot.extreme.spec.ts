import assert from 'node:assert/strict'
import {
  normalizeFileEditorSnapshot,
  parseStrictFileEditorSnapshot,
} from './fileEditorSnapshot'

const runCase = (name: string, fn: () => void): void => {
  fn()
  console.log(`PASS ${name}`)
}

const loading = {
  terminalId: 'local-1',
  filePath: '/tmp/a.ts',
  mode: 'loading',
  content: '',
  dirty: false,
  errorMessage: null,
  statusMessage: null,
}

runCase('a snapshot without a reveal line parses as before', () => {
  assert.deepEqual(parseStrictFileEditorSnapshot(loading), loading)
  assert.deepEqual(normalizeFileEditorSnapshot(loading), loading)
})

runCase('a valid reveal line is kept', () => {
  assert.deepEqual(parseStrictFileEditorSnapshot({ ...loading, revealLine: 12 }), { ...loading, revealLine: 12 })
  assert.deepEqual(normalizeFileEditorSnapshot({ ...loading, revealLine: 12 }), { ...loading, revealLine: 12 })
})

runCase('the strict parser rejects a malformed reveal line; normalize drops it', () => {
  for (const revealLine of [0, -1, 1.5, '3', null]) {
    assert.equal(parseStrictFileEditorSnapshot({ ...loading, revealLine }), null, JSON.stringify(revealLine))
    assert.deepEqual(normalizeFileEditorSnapshot({ ...loading, revealLine }), loading, JSON.stringify(revealLine))
  }
})

runCase('an idle snapshot never carries a reveal line', () => {
  const idle = { ...loading, terminalId: null, filePath: null, mode: 'idle' }
  assert.deepEqual(parseStrictFileEditorSnapshot({ ...idle, revealLine: 3 }), idle)
})

runCase('unknown keys are still rejected', () => {
  assert.equal(parseStrictFileEditorSnapshot({ ...loading, extra: 1 }), null)
})
