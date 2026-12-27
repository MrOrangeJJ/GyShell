import assert from 'node:assert/strict'
import type { PromptText } from '../output/PromptTracker'
import { describeTypedText, judgePrompt, type PromptBefore } from './promptDecision'
import { measurePromptDraft, NO_DRAFT, type PromptDraft, type PromptKeys } from './promptDraft'
import { PromptInputInspector } from './PromptInputInspector'

/** Every cell of the table at `judgePrompt`. In real shells: promptInput.real.extreme.spec.ts. */

const runCase = (name: string, fn: () => void): void => {
  fn()
  console.log(`PASS ${name}`)
}

type KnownPrompt = Extract<PromptText, { state: 'known' }>

const screen = (left: string, rightWithoutGrey = '', more: Partial<KnownPrompt> = {}): KnownPrompt => ({
  state: 'known',
  left,
  rightWithoutGrey,
  rightShown: '',
  startsWithText: false,
  below: '',
  drawn: { right: '', below: '' },
  isPrefilled: false,
  since: 0,
  ...more,
})
const CLOCK = `${' '.repeat(40)}right 1:05`
const draftOf = (keys: PromptKeys, length = keys === 'none' ? 0 : 1) => ({ keys, length, isAtEnd: true })

runCase('the table, cell by cell', () => {
  const nothing: PromptBefore = { left: '', since: 0 }
  const withClock = (right: string, more: Partial<KnownPrompt> = {}) =>
    screen('', right, { drawn: { right: CLOCK, below: '' }, ...more })
  // Characters stand there whatever the screen shows, so that column is the same everywhere.
  const rows: Array<[string, KnownPrompt, PromptBefore | undefined, string, string, string]> = [
    //                                                                    none  unsure  typed ahead
    ['as it was drawn', screen(''), nothing, 'no', 'echo', 'no'],
    ['nothing known of before', screen(''), undefined, 'no', 'echo', 'no'],
    ['a right prompt', withClock(CLOCK), nothing, 'no', 'echo', 'no'],
    ['its clock has gone on', withClock(CLOCK.replace('1:05', '1:06')), nothing, 'no', 'echo', 'no'],
    ['output of a background job', screen('built'), { left: 'built', since: 0 }, 'no', 'echo', 'yes'],
    ['the same words at another prompt', screen('built'), { left: 'built', since: -1 }, 'no', 'yes', 'yes'],
    ['output at the prompt before this one', screen(''), { left: 'built', since: -1 }, 'no', 'echo', 'no'],
    ['left of the cursor', screen('ls'), nothing, 'no', 'yes', 'yes'],
    ['blanks left of the cursor', screen('  '), nothing, 'no', 'yes', 'yes'],
    ['right of the cursor', screen('', 'ls', { startsWithText: true }), nothing, 'no', 'yes', 'yes'],
    ['right of it, blanks first', screen('', '   ls', { startsWithText: true }), nothing, 'no', 'yes', 'yes'],
    ['right of it, before a right prompt', withClock(`ls${CLOCK.slice(2)}`, { startsWithText: true }), nothing, 'no', 'yes', 'yes'],
    ['a right prompt that has changed', withClock(`${' '.repeat(20)}other`), nothing, 'no', 'yes', 'no'],
    ['grey, right of the cursor', screen('', ' '.repeat(10)), nothing, 'no', 'echo', 'no'],
    ['blanks here, text in the row below', screen('', '      ', { below: 'xxx' }), nothing, 'no', 'yes', 'no'],
    ['older rows below, as when it was drawn', screen('', '', { below: 'old', drawn: { right: '', below: 'old' } }), nothing, 'no', 'echo', 'no'],
    ['older rows below that are gone', screen('', '', { drawn: { right: '', below: 'old' } }), nothing, 'no', 'echo', 'no'],
  ]
  // The shell put it there: also behind a key that changes nothing.
  for (const keys of ['none', 'text', 'unsure'] as const) {
    const judge = (shown: KnownPrompt) =>
      judgePrompt({ draft: draftOf(keys), typedAhead: false, restLength: 0, before: { left: 'echo waiting', since: 0 }, screen: shown })
    assert.equal(judge(screen('echo waiting', '', { isPrefilled: true })), 'yes', `prefilled, ${keys}`)
    if (keys === 'unsure') assert.equal(judge(screen('', '', { isPrefilled: true })), 'echo', 'and it can be erased')
  }
  for (const [name, shown, before, ...expected] of rows) {
    const judge = (keys: PromptKeys, typedAhead = false) =>
      judgePrompt({ draft: draftOf(keys), typedAhead, restLength: 0, before, screen: shown })
    assert.deepEqual([judge('none'), judge('unsure'), judge('none', true)], expected, name)
    assert.equal(judge('text'), 'yes', name)
  }
  for (const [keys, length, typedAhead, expected] of [
    ['none', 0, false, 'no'],
    ['none', 0, true, 'no'],
    ['text', 3, false, 'yes'],
    ['unsure', 1, false, 'yes'],
    ['unsure', 0, false, 'no'],
  ] as const) {
    assert.equal(judgePrompt({ draft: draftOf(keys, length), typedAhead, restLength: 0, before: undefined, screen: { state: 'unknown' } }), expected, `not marked: ${keys} ${length}`)
  }
  assert.equal(judgePrompt({ draft: draftOf('none'), typedAhead: true, restLength: 4, before: undefined, screen: { state: 'unknown' } }), 'yes', 'the rest of a paste, not marked')
  assert.equal(judgePrompt({ draft: draftOf('none'), typedAhead: true, restLength: 4, before: undefined, screen: screen('') }), 'no', 'marked: the screen tells')
})

runCase('a message names the text without a right prompt', () => {
  const shown = (left: string, rightShown: string, right: string) =>
    describeTypedText(screen(left, '', { rightShown, drawn: { right, below: '' } }))
  assert.equal(shown('ls', '      branch main', '        branch main'), 'ls')
  assert.equal(shown('', 'git add  branch main', '     branch main'), 'git add')
  assert.equal(shown('ls', ' -l', ''), 'ls -l')
  assert.equal(shown('ls ', '', 'main'), 'ls ')
})

runCase('what keys tell, and what a terminal sends by itself', () => {
  const cases: Array<[string, PromptKeys, number]> = [
    ['', 'none', 0],
    ['rm -rf x', 'text', 8],
    ['ls\r', 'none', 0],
    ['ls\rnext', 'text', 4],
    ['abc\x03', 'none', 0],
    ['中😀', 'text', 2],
    // Erased: certain only from the end.
    ['ab\x7f\x7f', 'unsure', 0],
    ['ab\x7f', 'unsure', 1],
    ['中😀\x7f\x7f', 'unsure', 0],
    ['ab\x01\x7f\x7f', 'unsure', 2],
    ['ab\x1b[D\x7f\x7f', 'unsure', 2],
    ['ab\x01\x05\x7f\x7f', 'unsure', 0],
    ['abc\x15', 'unsure', 0],
    ['abc\x01\x15', 'unsure', 3],
    ['abc\x01\x1b[F\x15', 'unsure', 0],
    ['ab cd\x17', 'unsure', 5],
    ['ab\x01\x0b', 'unsure', 2],
    // The cursor moves, or completion adds something: the characters stand.
    ...['\x01', '\x02', '\x05', '\x06', '\x0c', '\t', '\x16', '\x19'].map((key): [string, PromptKeys, number] => [`ab${key}`, 'text', 2]),
    ...['[H', '[1~', '[7~', 'OH', '[F', '[4~', '[8~', 'OF', '[D', '[C', '[1;5D', 'b', 'f', '[I', '[O'].map((key): [string, PromptKeys, number] => [`ab\x1b${key}`, 'text', 2]),
    // Nothing is there to be erased, or to move in.
    ...['\x01', '\x05', '\x0c', '\x1b[D', '\x1b[1;5C', '\x1bOH', '\x1b[1~', '\x1bb'].map((key): [string, PromptKeys, number] => [key, 'none', 0]),
    ...['\x7f', '\x15', '\x17', '\x04', '\x0b', '\x0e', '\x1b[B', '\x1b[3~', '\x1bd', '\x1b\x7f'].map((key): [string, PromptKeys, number] => [key, 'unsure', 0]),
    // Something may stand there now.
    ...['\x1b[A', '\x1bOA', '\x10', '\x12', '\x19', '\t', '\x1b', '\x1bx', '\x1b[5~', '\x18'].map((key): [string, PromptKeys, number] => [key, 'unsure', 1]),
    ['\x1b[A\x15', 'unsure', 0],
    // What a terminal sends by itself.
    ['\x1b[1;1R\x1b[?1;2c\x1b[>0;276;0c\x1b[I\x1b[O\x1b[<0;3;4M\x1b[<0;3;4m\x1b[0n\x1b[?2026;2$y', 'none', 0],
    ['\x1b]11;rgb:0/0/0\x07\x1bP1$r0m\x1b\\', 'none', 0],
    ['\x1b[200~pasted\x1b[201~', 'text', 6],
    ['\x1b[200~one\ntwo\n\x1b[201~', 'text', 8],
    ['\x1b[200~one\ntwo\n\x1b[201~\r', 'none', 0],
  ]
  const measured = (draft: PromptDraft) => ({ keys: draft.keys, length: draft.length })
  for (const [input, keys, length] of cases) {
    assert.deepEqual(measured(measurePromptDraft(NO_DRAFT, input)), { keys, length }, JSON.stringify(input))
    if (input.includes('\x1b')) continue
    const oneByOne = [...input].reduce((draft, key) => measurePromptDraft(draft, key), NO_DRAFT)
    assert.deepEqual(measured(oneByOne), { keys, length }, `key by key ${JSON.stringify(input)}`)
  }
  assert.deepEqual(measured(measurePromptDraft(draftOf('text', 3), 'two\n\x1b[201~', true)), { keys: 'text', length: 7 }, 'a paste in parts')
  assert.deepEqual(measured(measurePromptDraft(draftOf('unsure', 0), 'x')), { keys: 'unsure', length: 1 }, 'it stays unsure')
})

runCase('what may still come is waited for, and not for ever', () => {
  const state = { keys: 'none' as PromptKeys, ahead: false, left: '', since: Date.now(), at: Date.now(), offset: 9, caughtUp: true }
  const inspector = new PromptInputInspector(
    { readPromptText: () => screen(state.left, '', { since: state.since }), getCurrentOffset: () => 9 } as never,
    {
      getDraft: () => draftOf(state.keys),
      getLastInput: () => ({ at: state.at, visibleOffset: state.offset }),
      getPromptBefore: () => ({ left: '', since: 0 }),
      wasTypedAhead: () => state.ahead,
      getRestLength: () => 0,
    } as never,
    { isScreenCaughtUp: () => state.caughtUp } as never
  )
  const now = (change: Partial<typeof state>): string => {
    Object.assign(state, { keys: 'none', ahead: false, left: '', since: Date.now(), at: Date.now(), offset: 9, caughtUp: true }, change)
    const { state: result, text } = inspector.read('t')
    return text ? `${result} ${text}` : result
  }
  const longAgo = Date.now() - 5_000
  assert.equal(now({}), 'empty', 'nothing was typed: no wait, not even for a new prompt')
  assert.equal(now({ left: 'built' }), 'empty', 'output')
  assert.equal(now({ keys: 'text', offset: 5, at: longAgo }), 'typed', 'characters stand there, shown or not')
  assert.equal(now({ keys: 'unsure' }), 'typed', 'no echo yet')
  assert.equal(now({ keys: 'unsure', offset: 5 }), 'empty', 'the shell has answered, and shows nothing')
  assert.equal(now({ keys: 'unsure', at: longAgo }), 'empty')
  assert.equal(now({ keys: 'text', left: 'ls', at: longAgo }), 'typed ls')
  assert.equal(now({ ahead: true }), 'drawing', 'the prompt is there, what was typed ahead not yet')
  assert.equal(now({ ahead: true, left: 'ls' }), 'typed ls')
  assert.equal(now({ ahead: true, since: longAgo }), 'empty', 'a program has read it')
  assert.equal(now({ caughtUp: false }), 'drawing')
  assert.equal(now({ caughtUp: false, keys: 'text' }), 'typed')
})
console.log('All prompt decision tests passed.')
