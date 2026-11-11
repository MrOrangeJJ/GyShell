import assert from 'node:assert/strict'
import type { ModelCapabilityStates } from '@gyshell/shared'
import type { TargetIdentity } from './contracts'
import {
  MAX_SIDECAR_PAYLOAD_BYTES,
  SIDECAR_SCHEMA_VERSION,
  chatDialectRedactionOf,
  checkSidecarReplay,
  computeReplayKey,
  describeSidecarForLog,
  messageContentHash,
  isReplayableReasoningDetail,
  readableContentText,
  redactSidecarPayload,
  requiresPrefixBinding,
  validateSidecarDraft,
  validateSidecarRecord,
  type NativeSidecarDraft,
  type NativeSidecarRecord,
  type ReplayContext
} from './nativeSidecar'

const runCase = (name: string, fn: () => void): void => {
  fn()
  console.log(`PASS ${name}`)
}

// Sentinels: none of these may ever appear in a redacted/export/log projection.
const ENCRYPTED = 'ENC-SENTINEL-gAAAAABo'
const SIGNATURE = 'SIG-SENTINEL-EqQBCkgIBhAB'
const REDACTED_DATA = 'REDACTED-SENTINEL-EmwKAhgB'
const DETAILS_ENC = 'DETAILS-ENC-SENTINEL'

const capabilities = (replay: ModelCapabilityStates['nativeReasoningReplay']): ModelCapabilityStates => ({
  imageInput: 'unknown',
  midHistorySystem: 'forbidden',
  nativeReasoningReplay: replay
})

type ReplayTarget = ReplayContext['target']
const target: ReplayTarget = {
  apiType: 'anthropic-messages',
  provider: 'anthropic',
  model: 'claude-sonnet-4-5',
  baseUrl: 'https://api.anthropic.com',
  dialect: 'none',
  credentialRef: 'acct0001',
  capabilities: capabilities('allowed'),
  targetFingerprint: 'tfp'
}

const binding = (overrides: Partial<Pick<NativeSidecarDraft, 'replayKey' | 'prefixDigest' | 'contentHash'>> = {}) => ({
  targetFingerprint: 'tfp',
  replayKey: computeReplayKey(target),
  prefixDigest: 'prefix-1',
  contentHash: messageContentHash({ content: 'answer', tool_calls: [{ id: 'call_1', name: 'f', args: { a: 1 } }] }),
  ...overrides
})

const anthropicDraft = (): NativeSidecarDraft => ({
  kind: 'anthropic.thinking',
  redaction: 'opaque',
  ...binding(),
  payload: {
    blocks: [
      { type: 'thinking', thinking: 'readable thought', signature: SIGNATURE },
      { type: 'redacted_thinking', data: REDACTED_DATA }
    ],
    positions: [0, 1]
  }
})

/** A layout draft as the Anthropic adapter writes it: thinking, text, redacted thinking, tool_use. */
const anthropicLayoutDraft = (): NativeSidecarDraft => ({
  kind: 'anthropic.thinking',
  redaction: 'opaque',
  ...binding(),
  payload: {
    blocks: [
      // an empty thinking text with a valid signature is a real response shape (signature-only thinking)
      { type: 'thinking', thinking: '', signature: SIGNATURE },
      { type: 'redacted_thinking', data: REDACTED_DATA }
    ],
    positions: [0, 2],
    layout: [
      { type: 'text', textLength: 6 },
      { type: 'tool_use', id: 'call_1', name: 'f' }
    ]
  }
})

const responsesDraft = (): NativeSidecarDraft => ({
  kind: 'openai-responses.items',
  redaction: 'opaque',
  ...binding(),
  payload: {
    responseId: 'resp_1',
    items: [
      {
        type: 'reasoning',
        id: 'rs_1',
        summary: [{ type: 'summary_text', text: 'summary text' }],
        encrypted_content: ENCRYPTED,
        format: 'openai-responses-v1'
      },
      { type: 'message', id: 'msg_1', phase: 'final_answer', textLength: 5 },
      { type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'f' }
    ]
  }
})

// strings are stored under `reasoning`, arrays under `reasoning_details`; the redaction class follows the material
const dialectDraft = (value: unknown = 'plain reasoning'): NativeSidecarDraft => ({
  kind: 'chat.dialect-reasoning',
  redaction: chatDialectRedactionOf(value),
  ...binding(),
  payload: { dialect: 'openrouter', field: Array.isArray(value) ? 'reasoning_details' : 'reasoning', value }
})

const record = (draft: NativeSidecarDraft): NativeSidecarRecord => ({
  ...draft,
  schema: SIDECAR_SCHEMA_VERSION,
  sidecarId: 'sc_1',
  sessionId: 's1',
  turnId: 't1',
  messageId: 'm1',
  createdAt: 1
})

const ctx = (overrides: Partial<ReplayContext> = {}): ReplayContext => ({
  target,
  prefixDigest: 'prefix-1',
  contentHash: binding().contentHash,
  ...overrides
})

const mutate = (draft: NativeSidecarDraft, fn: (copy: any) => void): NativeSidecarDraft => {
  const copy = JSON.parse(JSON.stringify(draft))
  fn(copy)
  return copy
}

runCase('valid drafts and records of every kind pass validation', () => {
  for (const draft of [
    anthropicDraft(),
    anthropicLayoutDraft(),
    mutate(anthropicLayoutDraft(), (d) => (d.payload.positions = [2, 3])),
    mutate(anthropicLayoutDraft(), (d) => ((d.payload.layout = []), (d.payload.positions = [0, 1]))),
    responsesDraft(),
    dialectDraft(),
    dialectDraft([{ type: 'reasoning.text', text: 'x' }]),
    dialectDraft([{ type: 'reasoning.text', text: '', signature: null, index: 0 }, { type: 'reasoning.summary', summary: 's' }]),
    dialectDraft([{ type: 'reasoning.text', text: 'x', signature: SIGNATURE }]),
    dialectDraft([{ type: 'reasoning.encrypted', data: DETAILS_ENC, id: 'r1', format: 'f' }]),
    mutate(dialectDraft('deep'), (d) => ((d.payload.dialect = 'deepseek'), (d.payload.field = 'reasoning_content')))
  ]) {
    assert.deepEqual(validateSidecarDraft(draft), { ok: true }, draft.kind)
    assert.deepEqual(validateSidecarRecord(record(draft)), { ok: true }, draft.kind)
  }
})

runCase('invalid drafts are rejected with a reason (fail closed)', () => {
  const cases: Array<[string, NativeSidecarDraft]> = [
    ['unknown kind', mutate(anthropicDraft(), (d) => (d.kind = 'gemini.thoughts'))],
    ['binding replayKey missing', mutate(anthropicDraft(), (d) => (d.replayKey = ''))],
    ['binding prefixDigest missing', mutate(anthropicDraft(), (d) => delete d.prefixDigest)],
    ['binding contentHash missing', mutate(anthropicDraft(), (d) => (d.contentHash = 5))],
    ['binding targetFingerprint missing', mutate(anthropicDraft(), (d) => delete d.targetFingerprint)],
    ['redaction class missing', mutate(anthropicDraft(), (d) => (d.redaction = 'public'))],
    ['anthropic: invalid signature', mutate(anthropicDraft(), (d) => (d.payload.blocks[0].signature = 'undefined'))],
    ['anthropic: invalid signature', mutate(anthropicDraft(), (d) => (d.payload.blocks[0].signature = ''))],
    ['anthropic: invalid signature', mutate(anthropicDraft(), (d) => delete d.payload.blocks[0].signature)],
    ['anthropic: thinking text missing', mutate(anthropicDraft(), (d) => delete d.payload.blocks[0].thinking)],
    ['anthropic: redacted data missing', mutate(anthropicDraft(), (d) => (d.payload.blocks[1].data = ''))],
    ['anthropic: redacted data missing', mutate(anthropicDraft(), (d) => (d.payload.blocks[1].data = 'undefined'))],
    // tool results address a call by id: one id for two tool_use blocks cannot be replayed
    [
      'anthropic: duplicate tool_use id',
      mutate(anthropicLayoutDraft(), (d) => d.payload.layout.push({ type: 'tool_use', id: 'call_1', name: 'g' }))
    ],
    ['anthropic: positions do not match blocks', mutate(anthropicDraft(), (d) => d.payload.positions.pop())],
    ['anthropic: blocks missing', mutate(anthropicDraft(), (d) => (d.payload.blocks = []))],
    ['anthropic: unsupported block type text', mutate(anthropicDraft(), (d) => (d.payload.blocks[0] = { type: 'text', text: 'x' }))],
    ['anthropic: positions not increasing', mutate(anthropicDraft(), (d) => (d.payload.positions = [1, 1]))],
    ['anthropic: positions not increasing', mutate(anthropicDraft(), (d) => (d.payload.positions = [1, 0]))],
    ['anthropic: positions not increasing', mutate(anthropicDraft(), (d) => (d.payload.positions = [-1, 0]))],
    ['anthropic: positions not increasing', mutate(anthropicDraft(), (d) => (d.payload.positions = [0, 1.5]))],
    ['anthropic: positions not increasing', mutate(anthropicDraft(), (d) => (d.payload.positions = [0, '1']))],
    ['anthropic: layout not an array', mutate(anthropicLayoutDraft(), (d) => (d.payload.layout = { type: 'text', textLength: 6 }))],
    ['anthropic: text length invalid', mutate(anthropicLayoutDraft(), (d) => (d.payload.layout[0].textLength = 0))],
    ['anthropic: text length invalid', mutate(anthropicLayoutDraft(), (d) => (d.payload.layout[0].textLength = 2.5))],
    ['anthropic: text length invalid', mutate(anthropicLayoutDraft(), (d) => delete d.payload.layout[0].textLength)],
    ['anthropic: tool_use ids missing', mutate(anthropicLayoutDraft(), (d) => (d.payload.layout[1].id = ''))],
    ['anthropic: tool_use ids missing', mutate(anthropicLayoutDraft(), (d) => delete d.payload.layout[1].name)],
    ['anthropic: unsupported layout type server_tool_use', mutate(anthropicLayoutDraft(), (d) => (d.payload.layout[1].type = 'server_tool_use'))],
    ['anthropic: unsupported layout type undefined', mutate(anthropicLayoutDraft(), (d) => (d.payload.layout[0] = null))],
    ['anthropic: position outside the layout', mutate(anthropicLayoutDraft(), (d) => (d.payload.positions = [0, 4]))],
    ['anthropic: position outside the layout', mutate(anthropicDraft(), (d) => ((d.payload.layout = []), (d.payload.positions = [0, 2])))],
    ['payload missing', mutate(anthropicDraft(), (d) => (d.payload = null))],
    ['responses: items missing', mutate(responsesDraft(), (d) => (d.payload.items = []))],
    ['responses: item id missing', mutate(responsesDraft(), (d) => delete d.payload.items[1].id)],
    ['responses: reasoning summary not an array', mutate(responsesDraft(), (d) => (d.payload.items[0].summary = 'x'))],
    ['responses: encrypted_content missing', mutate(responsesDraft(), (d) => (d.payload.items[0].encrypted_content = ''))],
    ['responses: encrypted_content missing', mutate(responsesDraft(), (d) => delete d.payload.items[0].encrypted_content)],
    ['responses: encrypted_content missing', mutate(responsesDraft(), (d) => (d.payload.items[0].encrypted_content = 'undefined'))],
    // a replay addresses items by id and call results by call id: neither may name two items
    ['responses: duplicate item id', mutate(responsesDraft(), (d) => (d.payload.items[1].id = 'rs_1'))],
    [
      'responses: duplicate call id',
      mutate(responsesDraft(), (d) => d.payload.items.push({ type: 'function_call', id: 'fc_2', call_id: 'call_1', name: 'g' }))
    ],
    ['responses: invalid summary part', mutate(responsesDraft(), (d) => (d.payload.items[0].summary = [{ type: 'summary_text' }]))],
    ['responses: invalid summary part', mutate(responsesDraft(), (d) => (d.payload.items[0].summary = [{ type: 'x', text: 'y' }]))],
    ['responses: invalid format', mutate(responsesDraft(), (d) => (d.payload.items[0].format = ''))],
    ['responses: message textLength invalid', mutate(responsesDraft(), (d) => delete d.payload.items[1].textLength)],
    ['responses: message textLength invalid', mutate(responsesDraft(), (d) => (d.payload.items[1].textLength = -1))],
    ['responses: message textLength invalid', mutate(responsesDraft(), (d) => (d.payload.items[1].textLength = 1.5))],
    ['responses: invalid phase', mutate(responsesDraft(), (d) => (d.payload.items[1].phase = 7))],
    ['responses: function_call ids missing', mutate(responsesDraft(), (d) => delete d.payload.items[2].call_id)],
    ['responses: unsupported item type web_search_call', mutate(responsesDraft(), (d) => (d.payload.items[1].type = 'web_search_call'))],
    ['dialect: unsupported field', mutate(dialectDraft(), (d) => (d.payload.field = 'thinking'))],
    ['dialect: unknown dialect', mutate(dialectDraft(), (d) => (d.payload.dialect = 'gemini'))],
    ['dialect: text missing', mutate(dialectDraft(), (d) => (d.payload.value = null))],
    ['dialect: text missing', mutate(dialectDraft(), (d) => (d.payload.value = ''))],
    ['dialect: text missing', mutate(dialectDraft(), (d) => (d.payload.value = [{ type: 'reasoning.text', text: 'x' }]))],
    ['dialect: details missing', mutate(dialectDraft([{ type: 'reasoning.text', text: 'x' }]), (d) => (d.payload.value = []))],
    ['dialect: details missing', mutate(dialectDraft([{ type: 'reasoning.text', text: 'x' }]), (d) => (d.payload.value = 'x'))],
    ['dialect: invalid detail', dialectDraft([{ type: 'reasoning.text', text: 'x' }, null])],
    ['dialect: invalid detail', dialectDraft([{ type: 'reasoning.thought', text: 'x' }])],
    ['dialect: invalid detail', dialectDraft([{ type: 'reasoning.text', text: 7 }])],
    ['dialect: invalid detail', dialectDraft([{ type: 'reasoning.text', text: 'x', signature: 3 }])],
    ['dialect: invalid detail', dialectDraft([{ type: 'reasoning.summary', text: 'summary under the wrong key' }])],
    ['dialect: invalid detail', dialectDraft([{ type: 'reasoning.encrypted', data: '' }])],
    // gateways stream this stand-in when they withhold the data; it can never be replayed
    ['dialect: invalid detail', dialectDraft([{ type: 'reasoning.encrypted', data: '[REDACTED]' }])],
    // LangChain writes a missing value as the text "undefined": a lost signature or data is not provider material
    ['dialect: invalid detail', dialectDraft([{ type: 'reasoning.text', text: 'secret', signature: 'undefined' }])],
    ['dialect: invalid detail', dialectDraft([{ type: 'reasoning.encrypted', data: 'undefined' }])],
    [
      'dialect: opaque material labelled readable',
      mutate(dialectDraft([{ type: 'reasoning.encrypted', data: DETAILS_ENC }]), (d) => (d.redaction = 'readable'))
    ],
    [
      'dialect: opaque material labelled readable',
      mutate(dialectDraft([{ type: 'reasoning.text', text: 'x', signature: SIGNATURE }]), (d) => (d.redaction = 'readable'))
    ]
  ]
  for (const [reason, draft] of cases) {
    assert.deepEqual(validateSidecarDraft(draft), { ok: false, reason }, reason)
    assert.deepEqual(checkSidecarReplay(draft, ctx()), { replay: false, reason: 'invalid' }, reason)
  }
})

runCase('oversize payloads are rejected (boundary at MAX_SIDECAR_PAYLOAD_BYTES)', () => {
  const sized = (bytes: number) => {
    const overhead = Buffer.byteLength(JSON.stringify({ dialect: 'openrouter', field: 'reasoning', value: '' }), 'utf8')
    return dialectDraft('a'.repeat(bytes - overhead))
  }
  assert.deepEqual(validateSidecarDraft(sized(MAX_SIDECAR_PAYLOAD_BYTES)), { ok: true })
  assert.deepEqual(validateSidecarDraft(sized(MAX_SIDECAR_PAYLOAD_BYTES + 1)), { ok: false, reason: 'oversize' })
  // multi-byte characters are measured in UTF-8 bytes, not code units
  const cjk = dialectDraft('工'.repeat(Math.ceil(MAX_SIDECAR_PAYLOAD_BYTES / 3)))
  assert.deepEqual(validateSidecarDraft(cjk), { ok: false, reason: 'oversize' })
})

runCase('record validation requires schema version and ids', () => {
  const valid = record(anthropicDraft())
  assert.deepEqual(validateSidecarRecord({ ...valid, schema: 2 as any }), { ok: false, reason: 'schema version' })
  for (const key of ['sidecarId', 'sessionId', 'turnId', 'messageId'] as const) {
    assert.deepEqual(validateSidecarRecord({ ...valid, [key]: '' } as NativeSidecarRecord), { ok: false, reason: `${key} missing` })
  }
})

runCase('replay gate: matching target/prefix/content replays; each mismatch has its own reason', () => {
  const draft = anthropicDraft()
  assert.deepEqual(checkSidecarReplay(draft, ctx()), { replay: true })
  assert.deepEqual(checkSidecarReplay(draft, ctx({ target: { ...target, capabilities: capabilities('required') } })), { replay: true })
  // unknown capability still replays: the replay key binds the material to the exact target that produced it
  assert.deepEqual(checkSidecarReplay(draft, ctx({ target: { ...target, capabilities: capabilities('unknown') } })), { replay: true })
  assert.deepEqual(checkSidecarReplay(draft, ctx({ target: { ...target, capabilities: capabilities('forbidden') } })), {
    replay: false,
    reason: 'capability'
  })
  assert.deepEqual(checkSidecarReplay(draft, ctx({ prefixDigest: 'prefix-2' })), { replay: false, reason: 'prefix' })
  assert.deepEqual(checkSidecarReplay(draft, ctx({ contentHash: 'other' })), { replay: false, reason: 'content' })
})

runCase('replay gate: every kind is bound to the full target fingerprint, with replay key, prefix and content matching', () => {
  // only the fingerprint differs (a changed adapter version, capability, limit or request parameter), so neither the
  // replay key nor the readable-reasoning prefix exception can explain a replay
  const changed = ctx({ target: { ...target, targetFingerprint: 'tfp-after-settings-change' } })
  const missing = ctx({ target: { ...target, targetFingerprint: '' } })
  for (const draft of [anthropicDraft(), anthropicLayoutDraft(), responsesDraft(), dialectDraft(), dialectDraft([{ type: 'reasoning.text', text: 'x' }])]) {
    assert.deepEqual(checkSidecarReplay(draft, ctx()), { replay: true }, draft.kind)
    assert.deepEqual(checkSidecarReplay(draft, changed), { replay: false, reason: 'target' }, draft.kind)
    assert.deepEqual(checkSidecarReplay(draft, missing), { replay: false, reason: 'target' }, draft.kind)
  }
  // readable dialect reasoning keeps its prefix exception, not a target exception
  const moved = ctx({ target: changed.target, prefixDigest: 'prefix-after-tool-list-change' })
  assert.deepEqual(checkSidecarReplay(dialectDraft(), moved), { replay: false, reason: 'target' })
})

runCase('readable dialect reasoning is bound by replay key + content only; signed/encrypted material keeps the prefix', () => {
  const readable = dialectDraft('plain reasoning')
  const summary = dialectDraft([{ type: 'reasoning.summary', summary: 'visible' }])
  const encrypted = dialectDraft([{ type: 'reasoning.encrypted', data: DETAILS_ENC }])
  const signed = dialectDraft([{ type: 'reasoning.text', text: 'x', signature: SIGNATURE }])
  assert.deepEqual([readable, summary, encrypted, signed].map((d) => d.redaction), ['readable', 'readable', 'opaque', 'opaque'])
  assert.deepEqual([readable, summary, encrypted, signed].map(requiresPrefixBinding), [false, false, true, true])
  // every other kind is provider-verified material
  assert.equal(requiresPrefixBinding(anthropicDraft()), true)
  assert.equal(requiresPrefixBinding({ kind: 'openai-responses.items', redaction: 'readable' }), true)
  const moved = ctx({ prefixDigest: 'prefix-after-tool-list-change' })
  for (const draft of [readable, summary]) {
    assert.deepEqual(checkSidecarReplay(draft, moved), { replay: true })
    // content and replay key still bind it
    assert.deepEqual(checkSidecarReplay(draft, ctx({ contentHash: 'other' })), { replay: false, reason: 'content' })
    assert.deepEqual(checkSidecarReplay(draft, ctx({ target: { ...target, model: 'other' } })), { replay: false, reason: 'replay_key' })
  }
  for (const draft of [encrypted, signed]) assert.deepEqual(checkSidecarReplay(draft, moved), { replay: false, reason: 'prefix' })
  // relabelling opaque material as readable is invalid, so it cannot slip past the prefix check
  assert.deepEqual(checkSidecarReplay(mutate(encrypted, (d) => (d.redaction = 'readable')), moved), { replay: false, reason: 'invalid' })
  assert.equal(isReplayableReasoningDetail({ type: 'reasoning.encrypted', data: '[REDACTED]' }), false)
  assert.equal(isReplayableReasoningDetail([{ type: 'reasoning.text', text: 'x' }]), false)
})

runCase('replay key changes with every target field (R4: never replay to a different model/account/endpoint)', () => {
  const variants: Array<[string, ReplayTarget]> = [
    ['apiType', { ...target, apiType: 'openai-chat' }],
    ['provider', { ...target, provider: 'openrouter' }],
    ['model', { ...target, model: 'claude-opus-4-1' }],
    ['baseUrl', { ...target, baseUrl: 'https://openrouter.ai/api/v1' }],
    ['baseUrl default', { ...target, baseUrl: undefined }],
    ['dialect', { ...target, dialect: 'openrouter' }],
    ['credentialRef', { ...target, credentialRef: 'acct0002' }]
  ]
  const keys = new Set<string>([computeReplayKey(target)])
  for (const [field, variant] of variants) {
    const key = computeReplayKey(variant)
    assert.ok(!keys.has(key), `${field} must change the replay key`)
    keys.add(key)
    assert.deepEqual(checkSidecarReplay(anthropicDraft(), ctx({ target: variant })), { replay: false, reason: 'replay_key' }, field)
  }
  // capability changes do not change the key (they gate separately)
  assert.equal(computeReplayKey({ ...target, capabilities: capabilities('forbidden') } as TargetIdentity), computeReplayKey(target))
})

runCase('content hash: readable text and tool calls count; native blocks and part boundaries do not', () => {
  const base = messageContentHash({ content: 'answer', tool_calls: [{ id: 'call_1', name: 'f', args: { a: 1 } }] })
  assert.equal(base, binding().contentHash)
  assert.equal(
    messageContentHash({
      content: [
        { type: 'thinking', thinking: 'x', signature: SIGNATURE },
        { type: 'text', text: 'ans' },
        { type: 'text', text: 'wer' }
      ],
      tool_calls: [{ id: 'call_1', name: 'f', args: { a: 1 }, type: 'tool_call' }]
    }),
    base
  )
  // tool call arg key order is irrelevant (canonical)
  assert.equal(messageContentHash({ content: 'answer', tool_calls: [{ args: { a: 1 }, name: 'f', id: 'call_1' }] }), base)
  const patched = [
    messageContentHash({ content: 'answer!', tool_calls: [{ id: 'call_1', name: 'f', args: { a: 1 } }] }),
    messageContentHash({ content: 'answer', tool_calls: [{ id: 'call_2', name: 'f', args: { a: 1 } }] }),
    messageContentHash({ content: 'answer', tool_calls: [{ id: 'call_1', name: 'g', args: { a: 1 } }] }),
    messageContentHash({ content: 'answer', tool_calls: [{ id: 'call_1', name: 'f', args: { a: 2 } }] }),
    messageContentHash({ content: 'answer', tool_calls: [] }),
    messageContentHash({ content: 'answer' })
  ]
  for (const hash of patched.slice(0, 5)) assert.notEqual(hash, base)
  // no tool_calls and empty tool_calls are the same readable content
  assert.equal(patched[4], patched[5])
  assert.equal(readableContentText([{ type: 'image_url', image_url: 'x' }, null, { type: 'text', text: 7 }]), '')
  assert.equal(readableContentText(undefined), '')
})

runCase('redaction removes encrypted content, signatures, redacted data and encrypted details; keeps readable text', () => {
  const secrets = [ENCRYPTED, SIGNATURE, REDACTED_DATA, DETAILS_ENC]
  const projections = [
    redactSidecarPayload(anthropicDraft()),
    redactSidecarPayload(responsesDraft()),
    redactSidecarPayload(
      dialectDraft([
        { type: 'reasoning.text', text: 'visible step', signature: SIGNATURE },
        { type: 'reasoning.summary', summary: 'visible summary' },
        { type: 'reasoning.encrypted', data: DETAILS_ENC }
      ])
    ),
    redactSidecarPayload(dialectDraft({ nested: DETAILS_ENC }))
  ]
  for (const projection of projections) {
    const json = JSON.stringify(projection) ?? ''
    for (const secret of secrets) assert.ok(!json.includes(secret), `${secret} leaked: ${json}`)
  }
  assert.deepEqual(projections[0], { blocks: [{ type: 'thinking', thinking: 'readable thought' }, { type: 'redacted_thinking' }] })
  assert.deepEqual(projections[1], {
    items: [
      { type: 'reasoning', id: 'rs_1', summary: [{ type: 'summary_text', text: 'summary text' }] },
      { type: 'message', id: 'msg_1', phase: 'final_answer', textLength: 5 },
      { type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'f' }
    ]
  })
  assert.deepEqual(projections[2], {
    dialect: 'openrouter',
    field: 'reasoning_details',
    value: [
      { type: 'reasoning.text', text: 'visible step' },
      { type: 'reasoning.summary', text: 'visible summary' }
    ]
  })
  assert.equal((projections[3] as any).value, undefined)
  // the projection never aliases the stored payload
  const draft = responsesDraft()
  const projected = redactSidecarPayload(draft) as any
  projected.items[1].id = 'changed'
  assert.equal((draft.payload as any).items[1].id, 'msg_1')
})

runCase('log description carries no payload material', () => {
  for (const draft of [anthropicDraft(), responsesDraft(), dialectDraft([{ type: 'reasoning.encrypted', data: DETAILS_ENC }])]) {
    const json = JSON.stringify(describeSidecarForLog({ ...draft, sidecarId: 'sc_9' }))
    for (const secret of [ENCRYPTED, SIGNATURE, REDACTED_DATA, DETAILS_ENC, 'readable thought', 'summary text']) {
      assert.ok(!json.includes(secret), `${secret} in log`)
    }
    const described = describeSidecarForLog(draft)
    assert.equal(described.kind, draft.kind)
    assert.ok(described.bytes > 0)
    assert.equal(described.replayKey.length, 12)
  }
})

runCase('a malformed draft is rejected and described without throwing', () => {
  const cyclic: any = { dialect: 'openrouter', field: 'reasoning_content', value: 'x' }
  cyclic.self = cyclic
  const unserializable = [
    { ...dialectDraft('x'), payload: cyclic },
    { ...dialectDraft('x'), payload: { dialect: 'openrouter', field: 'reasoning', value: 'x', big: BigInt(1) } }
  ] as NativeSidecarDraft[]
  const safely = <T>(fn: () => T): T => {
    let value: T | undefined
    assert.doesNotThrow(() => {
      value = fn()
    })
    return value as T
  }
  for (const draft of unserializable) {
    assert.deepEqual(safely(() => validateSidecarDraft(draft)), { ok: false, reason: 'payload not serializable' })
    assert.equal(safely(() => describeSidecarForLog(draft)).bytes, -1)
  }
  const unbound = { kind: 'anthropic.thinking', redaction: 'opaque', payload: anthropicDraft().payload } as any
  assert.deepEqual(validateSidecarDraft(unbound), { ok: false, reason: 'binding targetFingerprint missing' })
  const described = safely(() => describeSidecarForLog(unbound))
  assert.equal(described.contentHash, '')
  assert.equal(described.replayKey, '')
  assert.ok(described.bytes > 0)
  for (const value of [null, undefined, 7, 'text']) {
    assert.doesNotThrow(() => describeSidecarForLog(value as any))
    assert.equal(validateSidecarDraft(value as any).ok, false)
  }
})
