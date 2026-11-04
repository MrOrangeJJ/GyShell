import assert from 'node:assert/strict'
import { AIMessage } from '@langchain/core/messages'
import type { ErrorClassification, NormalizedEvent, RunIdentity, StreamDeltaBody, TurnResult } from './contracts'
import { isTerminalEvent } from './contracts'
import {
  StreamIntegrityError,
  classifyStreamIntegrityError,
  TurnAssembler,
  projectDeltaBody,
  validateDeltaBody,
  type ProviderEventMeta
} from './turnAssembler'

const runCase = (name: string, fn: () => void): void => {
  fn()
  console.log(`PASS ${name}`)
}

const prng = (seed: number) => () => {
  seed = (seed + 0x6d2b79f5) | 0
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296
}

const RUN: RunIdentity = Object.freeze({
  sessionId: 's1',
  turnId: 't1',
  physicalRunId: 'r1',
  attemptId: 'a1',
  callId: 'c1',
  callSite: 'main_turn',
  targetFingerprint: 'fp'
})

/** any failure classification, for terminals that are not stream-integrity failures */
const SERVER_FAILURE: ErrorClassification = Object.freeze({ kind: 'server', retryable: true, safety: 'safe', stage: 'streaming' })

const integrityClassification = (code: 'conflict' | 'malformed'): ErrorClassification => ({
  kind: 'malformed_stream',
  retryable: true,
  safety: 'safe',
  stage: 'streaming',
  code
})

const makeClock = () => {
  let t = 1000
  return () => (t += 5)
}

const result = (text = 'done'): TurnResult => ({
  message: new AIMessage({ content: text }),
  reasoningText: '',
  sidecars: [],
  requestFingerprint: 'req',
  rawChunks: []
})

interface ScriptEvent {
  body: StreamDeltaBody
  meta: ProviderEventMeta
}

const randomScript = (rand: () => number, length: number): ScriptEvent[] =>
  Array.from({ length }, (_, i) => {
    const roll = rand()
    let body: StreamDeltaBody
    if (roll < 0.5) body = { type: 'text_delta', blockId: 'b0', delta: `t${i}${'x'.repeat(Math.floor(rand() * 3))}` }
    else if (roll < 0.75) body = { type: 'reasoning_delta', blockId: 'r0', delta: `r${i}` }
    else if (roll < 0.95) {
      body = { type: 'tool_call_delta', blockId: 'tc', toolCalls: [{ index: 0, ...(i % 3 === 0 ? { wireCallId: `call_${i}`, wireToolName: 'f' } : {}), argsDelta: `{"k${i}":` }] }
    } else body = { type: 'usage', usage: { inputTokens: i, outputTokens: i + 1 } }
    return { body, meta: { providerEventId: `e${i}`, providerSeq: i } }
  })

/** Invariants that must hold for every event list the assembler ever produces. */
const checkInvariants = (events: NormalizedEvent[], context: string): void => {
  assert.ok(events.length > 0, `${context}: no events`)
  assert.equal(events[0].type, 'started', `${context}: first event must be started`)
  events.forEach((event, index) => {
    assert.equal(event.seq, index, `${context}: seq must be contiguous from 0`)
    assert.equal(event.sessionId, RUN.sessionId)
    assert.equal(event.turnId, RUN.turnId)
    assert.equal(event.physicalRunId, RUN.physicalRunId)
    assert.equal(event.attemptId, RUN.attemptId)
    assert.equal(event.callId, RUN.callId)
    assert.equal(typeof event.at, 'number')
  })
  for (let i = 1; i < events.length; i += 1) assert.ok(events[i].at >= events[i - 1].at, `${context}: time regressed`)
  const terminals = events.filter(isTerminalEvent)
  assert.ok(terminals.length <= 1, `${context}: more than one terminal event`)
  if (terminals.length === 1) assert.equal(events[events.length - 1], terminals[0], `${context}: terminal must be last`)
  assert.equal(events.filter((event) => event.type === 'started').length, 1, `${context}: exactly one started`)
}

const play = (script: ScriptEvent[], finish: 'complete' | 'none' = 'complete') => {
  const assembler = new TurnAssembler(RUN, makeClock())
  const events: NormalizedEvent[] = []
  for (const step of script) events.push(...assembler.push(step.body, step.meta))
  if (finish === 'complete') events.push(...assembler.complete(result()))
  return { assembler, events }
}

const deltaBodies = (events: NormalizedEvent[]) =>
  events
    .filter((event) => event.type !== 'started' && !isTerminalEvent(event))
    .map((event) => projectDeltaBody(event as unknown as StreamDeltaBody))

const SEEDS = Array.from({ length: 200 }, (_, i) => 9001 + i)

runCase('clean streams: every delta emitted once in order, one terminal, invariants hold', () => {
  for (const seed of SEEDS) {
    const rand = prng(seed)
    const script = randomScript(rand, 1 + Math.floor(rand() * 30))
    const { assembler, events } = play(script)
    checkInvariants(events, `seed=${seed}`)
    assert.deepEqual(deltaBodies(events), script.map((step) => projectDeltaBody(step.body)), `seed=${seed}`)
    assert.equal(assembler.state, 'completed')
    assert.equal(assembler.metrics.accepted, script.length)
    assert.equal(assembler.metrics.gaps, 0)
    // provider event ids ride on the emitted event
    assert.deepEqual(
      events.filter((event) => event.providerEventId).map((event) => event.providerEventId),
      script.map((step) => step.meta.providerEventId)
    )
  }
})

runCase('duplicates (same id/seq and identical body) are dropped without changing the output', () => {
  for (const seed of SEEDS) {
    const rand = prng(seed)
    const script = randomScript(rand, 2 + Math.floor(rand() * 30))
    const baseline = play(script)
    const withDuplicates: ScriptEvent[] = []
    let injected = 0
    for (let i = 0; i < script.length; i += 1) {
      withDuplicates.push(script[i])
      // re-deliver the current event (SSE reconnect replay) — never an earlier one, which would be a regression
      if (rand() < 0.4) {
        withDuplicates.push({ body: JSON.parse(JSON.stringify(script[i].body)), meta: { ...script[i].meta } })
        injected += 1
      }
    }
    const { assembler, events } = play(withDuplicates)
    checkInvariants(events, `seed=${seed}`)
    assert.deepEqual(deltaBodies(events), deltaBodies(baseline.events), `seed=${seed}`)
    assert.equal(assembler.metrics.duplicates, injected, `seed=${seed}`)
    assert.equal(assembler.state, 'completed')
  }
})

runCase('re-delivery of an older event (identical body) is treated as a duplicate, not a regression', () => {
  const script = randomScript(prng(1), 5)
  const { assembler, events } = play([...script, script[1]])
  checkInvariants(events, 'old duplicate')
  assert.equal(assembler.state, 'completed')
  assert.equal(assembler.metrics.duplicates, 1)
})

runCase('reordered provider events fail the attempt as a conflict (fail closed)', () => {
  let checked = 0
  for (const seed of SEEDS) {
    const rand = prng(seed)
    const script = randomScript(rand, 3 + Math.floor(rand() * 20))
    const i = Math.floor(rand() * (script.length - 1))
    const j = i + 1 + Math.floor(rand() * (script.length - i - 1))
    const reordered = script.slice()
    ;[reordered[i], reordered[j]] = [reordered[j], reordered[i]]
    const { assembler, events } = play(reordered)
    checkInvariants(events, `seed=${seed}`)
    const terminal = events[events.length - 1] as any
    assert.equal(terminal.type, 'failed', `seed=${seed}`)
    assert.ok(terminal.error instanceof StreamIntegrityError)
    assert.equal(terminal.error.reason, 'conflict')
    assert.deepEqual(terminal.classification, integrityClassification('conflict'))
    assert.equal(assembler.metrics.conflicts, 1)
    // the completion attempted after the failure is ignored
    assert.equal(assembler.metrics.extraTerminals, 1)
    checked += 1
  }
  assert.equal(checked, SEEDS.length)
})

runCase('same provider id with a different body is a conflict (rewritten event)', () => {
  const assembler = new TurnAssembler(RUN, makeClock())
  const events = [
    ...assembler.push({ type: 'text_delta', blockId: 'b', delta: 'hello' }, { providerEventId: 'x' }),
    ...assembler.push({ type: 'text_delta', blockId: 'b', delta: 'HELLO' }, { providerEventId: 'x' })
  ]
  checkInvariants(events, 'rewrite')
  assert.equal(events[events.length - 1].type, 'failed')
  assert.equal(assembler.metrics.conflicts, 1)
  const seqOnly = new TurnAssembler(RUN, makeClock())
  seqOnly.push({ type: 'text_delta', blockId: 'b', delta: 'a' }, { providerSeq: 4 })
  seqOnly.push({ type: 'text_delta', blockId: 'b', delta: 'b' }, { providerSeq: 4 })
  assert.equal(seqOnly.state, 'failed')
})

runCase('gaps in provider sequence are counted but do not fail the stream', () => {
  for (const seed of SEEDS) {
    const rand = prng(seed)
    const script = randomScript(rand, 4 + Math.floor(rand() * 20))
    const kept = script.filter((_, index) => index === 0 || rand() > 0.3)
    let expectedGaps = 0
    for (let i = 1; i < kept.length; i += 1) {
      if ((kept[i].meta.providerSeq as number) > (kept[i - 1].meta.providerSeq as number) + 1) expectedGaps += 1
    }
    const { assembler, events } = play(kept)
    checkInvariants(events, `seed=${seed}`)
    assert.equal(assembler.state, 'completed')
    assert.equal(assembler.metrics.gaps, expectedGaps, `seed=${seed}`)
  }
})

runCase('truncated stream: caller fails the attempt with the partial; nothing completes', () => {
  for (const seed of SEEDS.slice(0, 50)) {
    const rand = prng(seed)
    const script = randomScript(rand, 5 + Math.floor(rand() * 10))
    const cut = Math.floor(rand() * script.length)
    const { assembler, events } = play(script.slice(0, cut), 'none')
    const partial = { message: null, rawChunks: [], partialText: 'p', reasoningText: '' }
    const network = Object.freeze({ kind: 'network' as const, retryable: true, safety: 'safe' as const, stage: 'streaming' as const })
    events.push(...assembler.fail(new Error('socket hang up'), network, partial))
    events.push(...assembler.complete(result()))
    checkInvariants(events, `seed=${seed}`)
    const terminal = events[events.length - 1] as any
    assert.equal(terminal.type, 'failed')
    assert.equal(terminal.partial, partial)
    assert.equal(assembler.state, 'failed')
    assert.equal(assembler.metrics.extraTerminals, 1)
  }
})

runCase('cancel mid-stream: later deltas are late, later terminals are extra', () => {
  const assembler = new TurnAssembler(RUN, makeClock())
  const events = [
    ...assembler.push({ type: 'text_delta', blockId: 'b', delta: 'a' }),
    ...assembler.cancel('caller_abort', { message: null, rawChunks: [], partialText: 'a', reasoningText: '' }),
    ...assembler.push({ type: 'text_delta', blockId: 'b', delta: 'b' }),
    ...assembler.start(),
    ...assembler.complete(result()),
    ...assembler.fail(new Error('x'), SERVER_FAILURE),
    ...assembler.cancel('timeout')
  ]
  checkInvariants(events, 'cancel')
  assert.deepEqual(
    events.map((event) => event.type),
    ['started', 'text_delta', 'cancelled']
  )
  assert.equal((events[2] as any).reason, 'caller_abort')
  assert.equal(assembler.state, 'cancelled')
  assert.equal(assembler.metrics.late, 2)
  assert.equal(assembler.metrics.extraTerminals, 3)
  assert.equal(assembler.terminalEvent, events[2])
})

runCase('terminal before any delta emits started first (idle -> terminal)', () => {
  for (const finish of ['complete', 'fail', 'cancel'] as const) {
    const assembler = new TurnAssembler(RUN, makeClock())
    const events =
      finish === 'complete'
        ? assembler.complete(result())
        : finish === 'fail'
          ? assembler.fail(new Error('pre-header'), { kind: 'auth', retryable: false, safety: 'safe', stage: 'pre-header', status: 401 })
          : assembler.cancel('caller_abort')
    checkInvariants(events, finish)
    assert.equal(events.length, 2)
  }
})

runCase('malformed bodies fail closed with a typed error', () => {
  const malformed: unknown[] = [
    null,
    'text',
    { type: 'text_delta', blockId: 'b' },
    { type: 'text_delta', blockId: '', delta: 'x' },
    { type: 'text_delta', blockId: 'b', delta: 5 },
    { type: 'reasoning_delta', delta: 'x' },
    { type: 'tool_call_delta', blockId: 'b', toolCalls: {} },
    { type: 'tool_call_delta', blockId: 'b', toolCalls: [{ index: -1 }] },
    { type: 'tool_call_delta', blockId: 'b', toolCalls: [{ index: 1.5 }] },
    { type: 'tool_call_delta', blockId: 'b', toolCalls: [{ index: null, argsDelta: '{' }] },
    { type: 'tool_call_delta', blockId: 'b', toolCalls: [{ index: '0', argsDelta: '{' }] },
    { type: 'tool_call_delta', blockId: 'b', toolCalls: [{ index: Infinity, argsDelta: '{' }] },
    { type: 'tool_call_delta', blockId: 'b', toolCalls: [{ index: 0, argsDelta: {} }] },
    { type: 'tool_call_delta', blockId: 'b', toolCalls: [null] },
    { type: 'usage' },
    { type: 'usage', usage: { inputTokens: -1 } },
    { type: 'usage', usage: { outputTokens: NaN } },
    { type: 'usage', usage: { totalTokens: '5' } },
    { type: 'image_delta', blockId: 'b' }
  ]
  for (const body of malformed) {
    assert.ok(validateDeltaBody(body as StreamDeltaBody), `validate should reject ${JSON.stringify(body)}`)
    const assembler = new TurnAssembler(RUN, makeClock())
    const events = [
      ...assembler.push({ type: 'text_delta', blockId: 'b', delta: 'ok' }),
      ...assembler.push(body as StreamDeltaBody),
      ...assembler.push({ type: 'text_delta', blockId: 'b', delta: 'late' })
    ]
    checkInvariants(events, JSON.stringify(body))
    const terminal = events[events.length - 1] as any
    assert.equal(terminal.type, 'failed')
    assert.equal(terminal.error.reason, 'malformed')
    assert.deepEqual(terminal.classification, integrityClassification('malformed'))
    assert.equal(assembler.metrics.malformed, 1)
    assert.equal(assembler.metrics.late, 1)
  }
})

runCase('empty deltas are dropped (not emitted) but still start the stream', () => {
  const assembler = new TurnAssembler(RUN, makeClock())
  const events = [
    ...assembler.push({ type: 'text_delta', blockId: 'b', delta: '' }),
    ...assembler.push({ type: 'reasoning_delta', blockId: 'r', delta: '' }),
    ...assembler.push({ type: 'tool_call_delta', blockId: 't', toolCalls: [] }),
    ...assembler.complete(result())
  ]
  checkInvariants(events, 'empty')
  assert.deepEqual(events.map((event) => event.type), ['started', 'completed'])
  assert.equal(assembler.metrics.emptyDropped, 3)
  assert.equal(assembler.firstDeltaLatencyMs, null)
})

runCase('stray keys on a delta can neither overwrite the envelope nor leak into the event', () => {
  const assembler = new TurnAssembler(RUN, makeClock())
  const hostile = { type: 'text_delta', blockId: 'b', delta: 'x', seq: 999, callId: 'evil', sessionId: 'evil', at: -1, raw: { secret: 1 } }
  const events = assembler.push(hostile as unknown as StreamDeltaBody, { providerEventId: 'p1' })
  checkInvariants(events, 'hostile')
  const delta = events[1] as any
  assert.equal(delta.seq, 1)
  assert.equal(delta.callId, RUN.callId)
  assert.equal(delta.sessionId, RUN.sessionId)
  assert.ok(delta.at > 0)
  assert.equal('raw' in delta, false)
  // stray keys do not affect duplicate detection
  const again = assembler.push({ type: 'text_delta', blockId: 'b', delta: 'x', other: 2 } as unknown as StreamDeltaBody, { providerEventId: 'p1' })
  assert.deepEqual(again, [])
  assert.equal(assembler.metrics.duplicates, 1)
  // emitted tool calls do not alias the provider object
  const providerCalls = [{ index: 0, argsDelta: '{' }]
  const toolEvents = assembler.push({ type: 'tool_call_delta', blockId: 't', toolCalls: providerCalls })
  providerCalls[0].argsDelta = 'MUTATED'
  assert.equal((toolEvents[0] as any).toolCalls[0].argsDelta, '{')
})

runCase('first-delta latency uses the first non-empty, non-usage delta', () => {
  let now = 100
  const assembler = new TurnAssembler(RUN, () => now)
  now = 150
  assembler.push({ type: 'usage', usage: { inputTokens: 3 } })
  now = 170
  assembler.push({ type: 'text_delta', blockId: 'b', delta: '' })
  assert.equal(assembler.firstDeltaLatencyMs, null)
  now = 210
  assembler.push({ type: 'reasoning_delta', blockId: 'r', delta: 'think' })
  now = 400
  assembler.push({ type: 'text_delta', blockId: 'b', delta: 'x' })
  assert.equal(assembler.firstDeltaLatencyMs, 110)
})

runCase('tool-call fragments without an index are accepted and emitted without an index key', () => {
  const assembler = new TurnAssembler(RUN, makeClock())
  const noIndex = { type: 'tool_call_delta', blockId: 't', toolCalls: [{ wireCallId: 'call_1', wireToolName: 'f', argsDelta: '{' }] } as const
  const explicitUndefined = { type: 'tool_call_delta', blockId: 't', toolCalls: [{ index: undefined, argsDelta: '}' }] }
  assert.equal(validateDeltaBody(noIndex), null)
  assert.equal(validateDeltaBody(explicitUndefined as StreamDeltaBody), null)
  const events = [...assembler.push(noIndex), ...assembler.push(explicitUndefined as StreamDeltaBody)]
  checkInvariants(events, 'no-index')
  const first = (events[1] as any).toolCalls[0]
  const second = (events[2] as any).toolCalls[0]
  assert.deepEqual(first, { wireCallId: 'call_1', wireToolName: 'f', argsDelta: '{' })
  assert.equal('index' in first, false)
  assert.deepEqual(second, { argsDelta: '}' })
  assert.equal('index' in second, false)
  // index 0 is kept (falsy but present)
  const zero = projectDeltaBody({ type: 'tool_call_delta', blockId: 't', toolCalls: [{ index: 0 }] }) as any
  assert.deepEqual(zero.toolCalls, [{ index: 0 }])
})

runCase('terminal options appear on the terminal only when set', () => {
  const plainFail = new TurnAssembler(RUN, makeClock()).fail(new Error('x'), SERVER_FAILURE)
  const failTerminal = plainFail[plainFail.length - 1] as any
  assert.equal('afterStream' in failTerminal, false)

  const afterFail = new TurnAssembler(RUN, makeClock()).fail(new Error('x'), SERVER_FAILURE, undefined, { afterStream: true })
  assert.equal((afterFail[afterFail.length - 1] as any).afterStream, true)
  const falseFail = new TurnAssembler(RUN, makeClock()).fail(new Error('x'), SERVER_FAILURE, undefined, { afterStream: false })
  assert.equal('afterStream' in (falseFail[falseFail.length - 1] as any), false)

  const plainCancel = new TurnAssembler(RUN, makeClock()).cancel('caller_abort')
  const cancelTerminal = plainCancel[plainCancel.length - 1] as any
  for (const key of ['error', 'stage', 'afterStream']) assert.equal(key in cancelTerminal, false, key)

  const abortError = new Error('aborted')
  const assembler = new TurnAssembler(RUN, makeClock())
  const events = [
    ...assembler.push({ type: 'text_delta', blockId: 'b', delta: 'x' }),
    ...assembler.cancel('caller_abort', undefined, { error: abortError, stage: 'streaming', afterStream: true })
  ]
  checkInvariants(events, 'cancel-options')
  const cancelled = events[events.length - 1] as any
  assert.equal(cancelled.error, abortError)
  assert.equal(cancelled.stage, 'streaming')
  assert.equal(cancelled.afterStream, true)
  // envelope still wins over option-carried keys
  assert.equal(cancelled.callId, RUN.callId)
})

runCase('complete() requires a message', () => {
  const assembler = new TurnAssembler(RUN, makeClock())
  assert.throws(() => assembler.complete({ ...result(), message: undefined as any }), /requires a result/)
  assert.equal(assembler.isTerminal, false)
})

runCase('stream-integrity failures have one classification, shared with classifyModelError', () => {
  for (const code of ['conflict', 'malformed'] as const) {
    const error = new StreamIntegrityError('x', code)
    assert.deepEqual(classifyStreamIntegrityError(error), integrityClassification(code))
    assert.deepEqual(classifyStreamIntegrityError(error, 'pre-header'), { ...integrityClassification(code), stage: 'pre-header' })
  }
})
