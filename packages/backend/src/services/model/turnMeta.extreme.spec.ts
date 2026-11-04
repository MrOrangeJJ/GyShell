import assert from 'node:assert/strict'
import {
  AIMessage,
  HumanMessage,
  ToolMessage,
  mapChatMessagesToStoredMessages,
  mapStoredMessagesToChatMessages
} from '@langchain/core/messages'
import {
  GY_TURN_META_KEY,
  buildCommittedTurnMeta,
  markTurnMetaNotReplayable,
  readTurnMeta,
  validateTurnMeta,
  withTurnMeta,
  type CommittedTurnInput,
  type GyTurnMetaV2
} from './turnMeta'

const runCase = (name: string, fn: () => void): void => {
  fn()
  console.log(`PASS ${name}`)
}

const meta = (): GyTurnMetaV2 => ({
  v: 2,
  turnId: 'turn-1',
  messageId: 'msg-1',
  provenance: { api: 'openai-responses', provider: 'openrouter', model: 'openai/gpt-5-nano', account: 'acct0001', dialect: 'openrouter' },
  nativeRefs: [{ sidecarId: 'sc_1', kind: 'openai-responses.items', contentHash: 'h1', replayKey: 'k1', redaction: 'opaque' }],
  targetFingerprint: 'tfp',
  requestFingerprint: 'rfp',
  stop: { reason: 'tool_calls' },
  usage: { inputTokens: 10, outputTokens: 5 },
  replayable: true
})

const mutated = (fn: (copy: any) => void): unknown => {
  const copy = JSON.parse(JSON.stringify(meta()))
  fn(copy)
  return copy
}

runCase('valid metadata (full and minimal) passes', () => {
  assert.equal(validateTurnMeta(meta()).ok, true)
  assert.equal(validateTurnMeta({ v: 2, turnId: 't', messageId: 'm', provenance: { api: 'unknown', provider: '', model: '' } }).ok, true)
  assert.equal(validateTurnMeta(mutated((m) => (m.legacy = { reasoning: 'historical' }))).ok, true)
})

runCase('invalid metadata is rejected with a reason', () => {
  const cases: Array<[string, unknown]> = [
    ['not an object', null],
    ['not an object', 'x'],
    ['unsupported version', mutated((m) => (m.v = 1))],
    ['ids missing', mutated((m) => (m.turnId = ''))],
    ['ids missing', mutated((m) => delete m.messageId)],
    ['provenance missing', mutated((m) => delete m.provenance)],
    ['provenance api invalid', mutated((m) => (m.provenance.api = 'gemini'))],
    ['provenance provider/model invalid', mutated((m) => (m.provenance.model = 5))],
    ['provenance dialect invalid', mutated((m) => (m.provenance.dialect = 'qwen'))],
    ['nativeRefs not an array', mutated((m) => (m.nativeRefs = {}))],
    ['nativeRef incomplete', mutated((m) => (m.nativeRefs[0].sidecarId = ''))],
    ['nativeRef incomplete', mutated((m) => delete m.nativeRefs[0].replayKey)],
    ['nativeRef incomplete', mutated((m) => (m.nativeRefs = [null]))],
    ['nativeRef kind invalid', mutated((m) => (m.nativeRefs[0].kind = 'other'))],
    ['nativeRef redaction invalid', mutated((m) => (m.nativeRefs[0].redaction = 'public'))],
    ['provenance account invalid', mutated((m) => (m.provenance.account = ''))],
    ['provenance account invalid', mutated((m) => (m.provenance.account = 7))],
    ['targetFingerprint invalid', mutated((m) => (m.targetFingerprint = ''))],
    ['requestFingerprint invalid', mutated((m) => (m.requestFingerprint = 3))],
    ['stop invalid', mutated((m) => (m.stop = null))],
    ['stop invalid', mutated((m) => (m.stop = { reason: 5 }))],
    ['usage invalid', mutated((m) => (m.usage = []))],
    ['usage invalid', mutated((m) => (m.usage = null))],
    ['usage invalid', mutated((m) => (m.usage.outputTokens = '5'))],
    ['usage invalid', mutated((m) => (m.usage.inputTokens = Number.POSITIVE_INFINITY))],
    ['usage invalid', mutated((m) => (m.usage.totalTokens = Number.NaN))],
    ['replayable invalid', mutated((m) => (m.replayable = 'yes'))]
  ]
  for (const [reason, value] of cases) assert.deepEqual(validateTurnMeta(value), { ok: false, reason }, reason)
})

runCase('readTurnMeta: absent or invalid metadata reads as null (no native material)', () => {
  assert.equal(readTurnMeta(new AIMessage({ content: 'x' })), null)
  assert.equal(readTurnMeta(null), null)
  assert.equal(readTurnMeta(undefined), null)
  assert.equal(readTurnMeta(new AIMessage({ content: 'x', additional_kwargs: { [GY_TURN_META_KEY]: { v: 1 } } })), null)
  const valid = new AIMessage({ content: 'x', additional_kwargs: { [GY_TURN_META_KEY]: meta() } })
  assert.deepEqual(readTurnMeta(valid), meta())
})

runCase('withTurnMeta returns a new message and never mutates the input', () => {
  const original = new AIMessage({
    id: 'msg-1',
    content: 'answer',
    tool_calls: [{ id: 'call_1', name: 'exec_command', args: { cmd: 'ls' }, type: 'tool_call' }],
    additional_kwargs: { other: { keep: true } }
  })
  const before = JSON.stringify(mapChatMessagesToStoredMessages([original]))
  const next = withTurnMeta(original, meta())
  assert.notEqual(next, original)
  assert.equal(JSON.stringify(mapChatMessagesToStoredMessages([original])), before)
  assert.equal((original.additional_kwargs as any)[GY_TURN_META_KEY], undefined)
  assert.equal(next.getType(), 'ai')
  assert.equal(next.id, 'msg-1')
  assert.equal(next.content, 'answer')
  assert.deepEqual((next as AIMessage).tool_calls?.map((call) => [call.id, call.name, call.args]), [['call_1', 'exec_command', { cmd: 'ls' }]])
  assert.deepEqual((next.additional_kwargs as any).other, { keep: true })
  assert.deepEqual(readTurnMeta(next), meta())
})

runCase('metadata does not alias the caller object (later caller mutations do not leak into the message)', () => {
  const source = meta() as any
  const next = withTurnMeta(new AIMessage({ content: 'x' }), source)
  source.turnId = 'mutated'
  source.nativeRefs[0].sidecarId = 'mutated'
  const stored = readTurnMeta(next)
  assert.equal(stored?.turnId, 'turn-1')
  assert.equal(stored?.nativeRefs?.[0].sidecarId, 'sc_1')
})

runCase('withTurnMeta works for human and tool messages and replaces previous metadata', () => {
  const human = withTurnMeta(new HumanMessage({ id: 'h1', content: 'hi' }), { ...meta(), messageId: 'h1', nativeRefs: undefined })
  assert.equal(human.getType(), 'human')
  assert.equal(readTurnMeta(human)?.messageId, 'h1')
  const tool = withTurnMeta(new ToolMessage({ content: 'out', tool_call_id: 'call_1' }), meta())
  assert.equal((tool as ToolMessage).tool_call_id, 'call_1')
  const replaced = withTurnMeta(withTurnMeta(new AIMessage({ content: 'x' }), meta()), { ...meta(), turnId: 'turn-2' })
  assert.equal(readTurnMeta(replaced)?.turnId, 'turn-2')
})

runCase('metadata survives the stored-message round trip used by history persistence', () => {
  const next = withTurnMeta(new AIMessage({ id: 'msg-1', content: 'x' }), meta())
  const stored = JSON.parse(JSON.stringify(mapChatMessagesToStoredMessages([next])))
  const [restored] = mapStoredMessagesToChatMessages(stored)
  assert.deepEqual(readTurnMeta(restored), meta())
})

runCase('withTurnMeta rejects invalid metadata', () => {
  assert.throws(() => withTurnMeta(new AIMessage({ content: 'x' }), { ...meta(), v: 1 } as any), /Invalid gyshell_turn metadata: unsupported version/)
})

runCase('markTurnMetaNotReplayable returns a copy with replayable=false and keeps references', () => {
  const input = meta()
  const output = markTurnMetaNotReplayable(input)
  assert.equal(output.replayable, false)
  assert.equal(input.replayable, true)
  assert.deepEqual(output.nativeRefs, input.nativeRefs)
  assert.equal(validateTurnMeta(output).ok, true)
})

const committedInput = (): CommittedTurnInput => ({
  messageId: 'msg-7',
  turnId: 'msg-7',
  target: {
    apiType: 'openai-chat',
    provider: 'openrouter',
    model: 'openai/gpt-4.1-nano',
    dialect: 'openrouter',
    credentialRef: 'a1b2c3d4e5f60718',
    targetFingerprint: 'tfp-1'
  },
  result: { requestFingerprint: 'rfp-1', stop: { reason: 'stop' }, usage: { inputTokens: 12, outputTokens: 3, totalTokens: 15 } }
})

runCase('buildCommittedTurnMeta: provenance is the serving target, account is the credential reference', () => {
  const built = buildCommittedTurnMeta(committedInput())
  assert.deepEqual(built, {
    ok: true,
    meta: {
      v: 2,
      turnId: 'msg-7',
      messageId: 'msg-7',
      provenance: {
        api: 'openai-chat',
        provider: 'openrouter',
        model: 'openai/gpt-4.1-nano',
        account: 'a1b2c3d4e5f60718',
        dialect: 'openrouter'
      },
      targetFingerprint: 'tfp-1',
      requestFingerprint: 'rfp-1',
      stop: { reason: 'stop' },
      usage: { inputTokens: 12, outputTokens: 3, totalTokens: 15 }
    }
  })
})

runCase('buildCommittedTurnMeta: optional parts are omitted, not stored as empty/undefined fields', () => {
  const input = committedInput()
  const built = buildCommittedTurnMeta({ ...input, nativeRefs: [], result: { requestFingerprint: 'rfp-1' } })
  assert.equal(built.ok, true)
  const metaOut = (built as { meta: GyTurnMetaV2 }).meta as any
  for (const key of ['nativeRefs', 'stop', 'usage', 'replayable', 'legacy']) {
    assert.equal(Object.prototype.hasOwnProperty.call(metaOut, key), false, key)
  }
  const withRefs = buildCommittedTurnMeta({
    ...input,
    nativeRefs: [{ sidecarId: 'sc', kind: 'openai-responses.items', contentHash: 'h', replayKey: 'k', redaction: 'opaque' }]
  })
  assert.equal(withRefs.ok && withRefs.meta.nativeRefs?.length, 1)
  // a stop without a string reason is dropped instead of failing the metadata
  const oddStop = buildCommittedTurnMeta({ ...input, result: { requestFingerprint: 'rfp-1', stop: { reason: 5 } as any } })
  assert.equal(oddStop.ok, true)
  assert.equal(oddStop.ok && Object.prototype.hasOwnProperty.call(oddStop.meta, 'stop'), false)
})

runCase('buildCommittedTurnMeta: the result is detached from every input object', () => {
  const input = committedInput() as any
  const built = buildCommittedTurnMeta(input)
  assert.equal(built.ok, true)
  input.result.usage.inputTokens = 999
  input.result.stop.reason = 'mutated'
  input.target.provider = 'mutated'
  const metaOut = (built as { meta: GyTurnMetaV2 }).meta
  assert.equal(metaOut.usage?.inputTokens, 12)
  assert.equal(metaOut.stop?.reason, 'stop')
  assert.equal(metaOut.provenance.provider, 'openrouter')
})

runCase('buildCommittedTurnMeta: invalid input is reported, never thrown', () => {
  const input = committedInput()
  const cases: Array<[string, CommittedTurnInput]> = [
    ['ids missing', { ...input, messageId: '' }],
    ['ids missing', { ...input, turnId: '' }],
    ['provenance api invalid', { ...input, target: { ...input.target, apiType: 'gemini' as any } }],
    ['provenance account invalid', { ...input, target: { ...input.target, credentialRef: '' } }],
    ['targetFingerprint invalid', { ...input, target: { ...input.target, targetFingerprint: '' } }],
    ['requestFingerprint invalid', { ...input, result: { requestFingerprint: '' } }],
    ['usage invalid', { ...input, result: { requestFingerprint: 'r', usage: { inputTokens: Number.NaN } } }],
    ['usage invalid', { ...input, result: { requestFingerprint: 'r', usage: { inputTokens: Number.POSITIVE_INFINITY } } }]
  ]
  for (const [reason, value] of cases) assert.deepEqual(buildCommittedTurnMeta(value), { ok: false, reason }, reason)
  const unserializable = buildCommittedTurnMeta({ ...input, result: { requestFingerprint: 'r', usage: { inputTokens: BigInt(1) as any } } })
  assert.equal(unserializable.ok, false)
  assert.match((unserializable as { reason: string }).reason, /^not serializable: /)
})
