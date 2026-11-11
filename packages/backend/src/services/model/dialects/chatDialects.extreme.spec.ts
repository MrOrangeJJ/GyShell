import assert from 'node:assert/strict'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { AIMessage, AIMessageChunk, HumanMessage, SystemMessage, ToolMessage, type BaseMessage } from '@langchain/core/messages'
import { ChatOpenAICompletions } from '@langchain/openai'
import { z } from 'zod'
import {
  CHAT_DIALECT_REASONING,
  MODEL_DIALECT_IDS,
  type ModelCapabilityStates,
  type ModelDialectId,
  type ModelReasoning,
  type ReasoningEffort
} from '@gyshell/shared'
import type { ModelDefinition } from '../../../types'
import { ChatStreamDecoder, OPENAI_CHAT_ADAPTER_VERSION, OPENAI_CHAT_DESCRIPTOR, OPENAI_CHAT_REGISTRATION } from '../adapters/openaiChat'
import type { CallRunContext } from '../callGate'
import { resolveCallPolicy } from '../callPolicy'
import { deepFreeze, digestOf } from '../canonical'
import type {
  CallReasoning,
  NativeReplayEntry,
  PreparedRequest,
  ProviderRegistrationV1,
  TargetIdentity,
  TurnResult
} from '../contracts'
import {
  SIDECAR_SCHEMA_VERSION,
  computeReplayKey,
  messageContentHash,
  type ChatDialectSidecarPayloadV1,
  type NativeSidecarDraft,
  type NativeSidecarRecord
} from '../nativeSidecar'
import { computePrefixDigests, prepareForTarget } from '../prepareForTarget'
import { createSingleModelGate } from '../profileGate'
import { createProviderRegistrationRegistry } from '../registry'
import { createModelRequestFetch, createOpenAIClientConfiguration } from '../requestParameters'
import {
  CHAT_DIALECT_RULES,
  ChatReasoningCapture,
  buildChatWirePlan,
  chatDialectReplayFields,
  chatWireAlignmentIssue,
  chatWirePatchOfCurrentCall,
  mergeReasoningDetail,
  patchChatRequestBody,
  runWithChatWirePlan,
  type ChatWirePlan
} from './chatDialects'

const runCase = async (name: string, fn: () => Promise<void> | void): Promise<void> => {
  await fn()
  console.log(`PASS ${name}`)
}

const DIALECTS: readonly ModelDialectId[] = ['none', 'deepseek', 'kimi', 'glm', 'openrouter']

const target = (dialect: ModelDialectId, overrides: Partial<TargetIdentity> = {}, capabilities: Partial<ModelCapabilityStates> = {}): TargetIdentity => {
  const fields = {
    apiType: 'openai-chat' as const,
    provider: dialect === 'none' ? 'custom' : dialect,
    model: dialect === 'kimi' ? 'kimi-k2.6' : `${dialect}-model`,
    modelItemId: 'm',
    dialect,
    credentialRef: 'acct',
    capabilities: { ...OPENAI_CHAT_DESCRIPTOR.defaultCapabilities, nativeReasoningReplay: 'allowed' as const, ...capabilities },
    contextWindow: 128000,
    adapterVersion: OPENAI_CHAT_ADAPTER_VERSION,
    ...overrides
  }
  return deepFreeze({ ...fields, targetFingerprint: digestOf(fields) }) as TargetIdentity
}

const readTool = (name = 'read_file') => ({
  type: 'function' as const,
  function: { name, description: 'd', parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] } }
})

const ai = (id: string, content: string, calls: Array<{ id: string; name?: string; args?: Record<string, unknown> }> = []) =>
  new AIMessage({
    content,
    tool_calls: calls.map((call) => ({ id: call.id, name: call.name ?? 'read_file', args: call.args ?? { path: 'a' }, type: 'tool_call' as const })),
    additional_kwargs: { _gyshellMessageId: id }
  })

const toolResult = (callId: string, content = 'file body') => new ToolMessage({ tool_call_id: callId, content })

/** q, a0 (text), q2, a1 (tool call), result, q3 */
const transcript = (): BaseMessage[] => [
  new HumanMessage('q'),
  ai('a0', 'first answer'),
  new HumanMessage('q2'),
  ai('a1', 'reading', [{ id: 'call_1' }]),
  toolResult('call_1'),
  new HumanMessage('q3')
]

const prepare = (
  t: TargetIdentity,
  options: {
    messages?: BaseMessage[]
    tools?: number
    /** the call's reasoning (policy.reasoning); absent = the target's (none for these targets) */
    reasoning?: CallReasoning | null
    replay?: Array<[number, ChatDialectSidecarPayloadV1]>
  } = {}
): PreparedRequest => {
  const policy = resolveCallPolicy({ callSite: 'main_turn', role: 'main', backingRole: 'main', target: t })
  const prepared = prepareForTarget({
    target: t,
    policy: options.reasoning === undefined ? policy : { ...policy, reasoning: options.reasoning },
    messages: options.messages ?? transcript(),
    tools: Array.from({ length: options.tools ?? 0 }, (_, index) => readTool(index === 0 ? 'read_file' : `tool_${index}`))
  })
  const nativeReplay: NativeReplayEntry[] = (options.replay ?? []).map(([messageIndex, payload]) => ({
    messageIndex,
    sidecarId: `sc-${messageIndex}`,
    body: { kind: 'chat.dialect-reasoning', payload }
  }))
  return { ...prepared, nativeReplay }
}

const payload = (dialect: ModelDialectId, value: unknown = 'stored reasoning', field?: ChatDialectSidecarPayloadV1['field']): ChatDialectSidecarPayloadV1 => ({
  dialect,
  field: field ?? (Array.isArray(value) ? 'reasoning_details' : dialect === 'openrouter' ? 'reasoning' : 'reasoning_content'),
  value
})

const readableText = (content: unknown): string =>
  typeof content === 'string' ? content : Array.isArray(content) ? content.map((part: any) => (part?.type === 'text' ? part.text : '')).join('') : ''

/** assistant message fields of a plan, in order */
const messageFields = (plan: ChatWirePlan | null) => (plan ? plan.assistants.map((assistant) => assistant.fields) : null)

const OFF: CallReasoning = { effort: 'off', value: null }
const OFF_NONE: CallReasoning = { effort: 'off', value: 'none' }
const HIGH: CallReasoning = { effort: 'high', value: 'v-high' }

/** Request fields per dialect, written out independently of the rule table. */
const EXPECTED_EFFORT: Record<ModelDialectId, (value: string) => Record<string, unknown>> = {
  none: (value) => ({ reasoning_effort: value }),
  deepseek: (value) => ({ thinking: { type: 'enabled' }, reasoning_effort: value }),
  kimi: () => ({ thinking: { type: 'enabled' } }),
  glm: () => ({ thinking: { type: 'enabled' } }),
  openrouter: (value) => ({ reasoning: { effort: value } })
}
const EXPECTED_OFF: Record<ModelDialectId, (value: string | null) => Record<string, unknown>> = {
  none: (value) => (value === null ? {} : { reasoning_effort: value }),
  deepseek: () => ({ thinking: { type: 'disabled' } }),
  kimi: () => ({ thinking: { type: 'disabled' } }),
  glm: () => ({ thinking: { type: 'disabled' } }),
  openrouter: (value) => (value === null ? {} : { reasoning: { effort: value } })
}
/** effort fields with the replay fields merged one level into them (`thinking: {type}` + `thinking: {keep}`) */
const withReplayFields = (fields: Record<string, unknown>, replay: Record<string, unknown>): Record<string, unknown> => {
  const out: Record<string, unknown> = { ...fields }
  for (const [key, value] of Object.entries(replay)) {
    const current = out[key]
    out[key] = current && typeof current === 'object' && value && typeof value === 'object' ? { ...current, ...value } : value
  }
  return out
}

/** Replay request fields per dialect for the targets below (kimi-k2.6 opts in with keep: all). */
const EXPECTED_REPLAY: Record<ModelDialectId, Record<string, unknown>> = {
  none: {},
  deepseek: {},
  kimi: { thinking: { type: 'enabled', keep: 'all' } },
  glm: { thinking: { type: 'enabled', clear_thinking: false } },
  openrouter: {}
}

const main = async () => {
  await runCase('rule table: replay fields and request controls per dialect', () => {
    assert.deepEqual(Object.keys(CHAT_DIALECT_RULES).sort(), [...DIALECTS].sort())
    assert.deepEqual(chatDialectReplayFields('none'), ['reasoning_content', 'reasoning', 'reasoning_details'])
    for (const dialect of ['deepseek', 'kimi', 'glm'] as const) assert.deepEqual(chatDialectReplayFields(dialect), ['reasoning_content'])
    assert.deepEqual(chatDialectReplayFields('openrouter'), ['reasoning_details', 'reasoning'])
    assert.deepEqual(chatDialectReplayFields('gemini' as ModelDialectId), [])
    assert.ok(Object.isFrozen(CHAT_DIALECT_RULES) && Object.isFrozen(CHAT_DIALECT_RULES.deepseek))
    for (const dialect of DIALECTS) {
      const rule = CHAT_DIALECT_RULES[dialect]
      for (const value of ['low', 'ultra']) assert.deepEqual(rule.effortFields(value), EXPECTED_EFFORT[dialect](value), `${dialect} ${value}`)
      for (const value of [null, 'none', 'minimal']) assert.deepEqual(rule.offFields(value), EXPECTED_OFF[dialect](value), `${dialect} off ${value}`)
      // a fresh object per call: a plan never shares (or freezes) the table's fields
      assert.notEqual(rule.effortFields('low'), rule.effortFields('low'))
    }
    // Kimi: only k2.6 needs `keep: all` (k2.7-code treats keep as all, k3 always preserves)
    const kimi = CHAT_DIALECT_RULES.kimi.replayRequest!
    for (const model of ['kimi-k2.6', 'Kimi-K2.6', 'moonshotai/kimi-k2.6', 'kimi-k2.6-preview', ' kimi-k2.6 ']) {
      assert.deepEqual(kimi(model), { thinking: { type: 'enabled', keep: 'all' } }, model)
    }
    for (const model of ['kimi-k2.60', 'kimi-k2.7-code', 'kimi-k3', 'kimi-k2', 'k2.6', 'my-kimi-k2.6']) assert.equal(kimi(model), undefined, model)
  })

  await runCase('rule table: each dialect sends the reasoning fields the shared table names', () => {
    // the settings editor and the request merge read CHAT_DIALECT_REASONING; requests are built from CHAT_DIALECT_RULES
    assert.deepEqual(Object.keys(CHAT_DIALECT_REASONING).sort(), [...MODEL_DIALECT_IDS].sort())
    for (const dialect of MODEL_DIALECT_IDS) {
      const { thinking, effort } = CHAT_DIALECT_REASONING[dialect]
      const rule = CHAT_DIALECT_RULES[dialect]
      const atLevel = (value: string): Record<string, unknown> => ({
        ...(thinking ? { thinking: { type: 'enabled' } } : {}),
        ...(effort === 'reasoning_effort' ? { reasoning_effort: value } : {}),
        ...(effort === 'reasoning.effort' ? { reasoning: { effort: value } } : {})
      })
      assert.deepEqual(rule.effortFields('low'), atLevel('low'), dialect)
      for (const value of [null, 'none']) {
        const atOff = thinking ? { thinking: { type: 'disabled' } } : value === null ? {} : atLevel(value)
        assert.deepEqual(rule.offFields(value), atOff, `${dialect} off ${value}`)
      }
    }
  })

  await runCase('wire plan: dialect x reasoning x tools x replay (the whole matrix)', () => {
    const replayIndex = 3 // a1 in the prepared messages (no system message is added)
    for (const dialect of DIALECTS) {
      for (const reasoning of [null, OFF, OFF_NONE, HIGH]) {
        for (const tools of [0, 1]) {
          for (const replayed of [false, true]) {
            const label = `${dialect}/${JSON.stringify(reasoning)}/tools=${tools}/replay=${replayed}`
            const t = target(dialect)
            const stored = payload(dialect)
            const prepared = prepare(t, { reasoning, tools, replay: replayed ? [[replayIndex, stored]] : [] })
            assert.equal(prepared.messages[replayIndex].getType(), 'ai', label)
            const plan = buildChatWirePlan(prepared)
            const off = reasoning?.effort === 'off'
            const placeholder = dialect === 'deepseek' && !off && tools > 0
            const replayValue = replayed && !off
            const replayRequest = replayValue ? EXPECTED_REPLAY[dialect] : {}
            const expectedRequest =
              reasoning === null
                ? replayRequest
                : off
                  ? EXPECTED_OFF[dialect](reasoning.value as string | null)
                  : withReplayFields(EXPECTED_EFFORT[dialect](reasoning.value as string), replayRequest)
            const expectedA0 = placeholder ? { reasoning_content: '' } : {}
            const expectedA1 = replayValue ? { [stored.field]: stored.value } : placeholder ? { reasoning_content: '' } : {}
            const writes = Object.keys(expectedRequest).length > 0 || Object.keys(expectedA0).length + Object.keys(expectedA1).length > 0
            if (!writes) {
              assert.equal(plan, null, label)
              continue
            }
            assert.ok(plan, label)
            assert.deepEqual(plan.requestFields, expectedRequest, label)
            assert.deepEqual(messageFields(plan), [expectedA0, expectedA1], label)
            assert.deepEqual(plan.assistants.map((assistant) => [assistant.toolCallIds, assistant.text]), [[[], 'first answer'], [['call_1'], 'reading']], label)
            assert.equal(plan.model, t.model, label)
            assert.ok(Object.isFrozen(plan) && Object.isFrozen(plan.assistants[1].fields), label)
          }
        }
      }
    }
    // the documented controls, spelled out once
    assert.deepEqual(buildChatWirePlan(prepare(target('openrouter'), { reasoning: OFF_NONE }))?.requestFields, { reasoning: { effort: 'none' } })
    assert.equal(buildChatWirePlan(prepare(target('openrouter'), { reasoning: OFF })), null, 'off with null sends nothing')
    assert.deepEqual(buildChatWirePlan(prepare(target('kimi'), { reasoning: HIGH, replay: [[3, payload('kimi')]] }))?.requestFields, {
      thinking: { type: 'enabled', keep: 'all' }
    })
    assert.deepEqual(buildChatWirePlan(prepare(target('deepseek'), { reasoning: HIGH }))?.requestFields, {
      thinking: { type: 'enabled' },
      reasoning_effort: 'v-high'
    })
    assert.deepEqual(buildChatWirePlan(prepare(target('glm'), { replay: [[3, payload('glm')]] }))?.requestFields, {
      thinking: { type: 'enabled', clear_thinking: false }
    })
    assert.deepEqual(buildChatWirePlan(prepare(target('kimi', { model: 'kimi-k3' }), { replay: [[3, payload('kimi')]] }))?.requestFields, {})
    // other kinds of replay material are not dialect reasoning
    const foreign = { ...prepare(target('deepseek')), nativeReplay: [{ messageIndex: 3, sidecarId: 'x', body: { kind: 'anthropic.thinking', payload: {} } as any }] }
    assert.equal(buildChatWirePlan(foreign), null)
    // OpenRouter details are written exactly as stored, under their own field
    const details = [{ type: 'reasoning.text', text: 'step', signature: 'sig', index: 0, format: 'anthropic-claude-v1' }]
    assert.deepEqual(messageFields(buildChatWirePlan(prepare(target('openrouter'), { replay: [[3, payload('openrouter', details)]] }))), [
      {},
      { reasoning_details: details }
    ])
  })

  await runCase('wire plan: wire ids and text are what LangChain serializes (rewritten ids, array content, system)', () => {
    const t = target('deepseek')
    const messages = [
      new SystemMessage('sys'),
      new HumanMessage('q'),
      new AIMessage({
        content: [
          { type: 'text', text: 'part one ' },
          { type: 'thinking', thinking: 'native', signature: 's' },
          { type: 'text', text: 'part two' }
        ],
        tool_calls: [{ id: 'functions.read:0', name: 'mcp.read', args: {}, type: 'tool_call' }],
        additional_kwargs: { _gyshellMessageId: 'a1' }
      }),
      toolResult('functions.read:0')
    ]
    const prepared = prepare(t, { messages, tools: 1 })
    const plan = buildChatWirePlan(prepared)!
    const wireCall = (prepared.messages[2] as AIMessage).tool_calls![0]
    assert.notEqual(wireCall.id, 'functions.read:0', 'the projection rewrote the id')
    assert.deepEqual(plan.assistants, [{ toolCallIds: [wireCall.id], text: 'part one part two', fields: { reasoning_content: '' } }])
  })

  const planFor = (fields: Array<Record<string, unknown>>, requestFields: Record<string, unknown> = {}): ChatWirePlan =>
    deepFreeze({
      model: 'deepseek-model',
      dialect: 'deepseek' as const,
      requestFields,
      assistants: [
        { toolCallIds: [], text: 'first answer', fields: fields[0] ?? {} },
        { toolCallIds: ['call_1'], text: 'reading', fields: fields[1] ?? {} }
      ]
    })
  const wireBody = () =>
    deepFreeze({
      model: 'deepseek-model',
      stream: true,
      messages: [
        { role: 'user', content: 'q' },
        { role: 'assistant', content: 'first answer' },
        { role: 'user', content: 'q2' },
        { role: 'assistant', content: [{ type: 'text', text: 'read' }, { type: 'text', text: 'ing' }], tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'read_file', arguments: '{}' } }] },
        { role: 'tool', tool_call_id: 'call_1', content: 'file body' },
        { role: 'user', content: 'q3' }
      ]
    }) as Record<string, any>

  await runCase('body patch: aligned messages get their fields; request fields are set; the input is never mutated', () => {
    const warnings: string[] = []
    const body = wireBody()
    const patched = patchChatRequestBody(planFor([{ reasoning_content: '' }, { reasoning_content: 'why' }], { thinking: { type: 'disabled' } }), body, (m) => warnings.push(m)) as Record<string, any>
    assert.equal(warnings.length, 0)
    assert.notEqual(patched, body)
    assert.deepEqual(patched.thinking, { type: 'disabled' })
    assert.deepEqual(patched.messages[1], { role: 'assistant', content: 'first answer', reasoning_content: '' })
    assert.equal(patched.messages[3].reasoning_content, 'why')
    assert.deepEqual({ ...patched.messages[3], reasoning_content: undefined }, { ...body.messages[3], reasoning_content: undefined })
    for (const index of [0, 2, 4, 5]) assert.equal(patched.messages[index], body.messages[index], 'other messages are kept as they are')
    assert.equal(body.messages[1].reasoning_content, undefined)
    assert.equal(body.thinking, undefined)
    // a request field replaces the runtime value of the same key
    assert.deepEqual(patchChatRequestBody(planFor([], { thinking: { type: 'disabled' } }), { ...body, thinking: { type: 'enabled' } }).thinking, { type: 'disabled' })
    // a plan with request fields only never inspects the messages
    const onlyRequest = patchChatRequestBody(planFor([], { reasoning: { effort: 'none' } }), { ...body, messages: 'garbage' }, (m) => warnings.push(m))
    assert.deepEqual([onlyRequest.reasoning, onlyRequest.messages, warnings], [{ effort: 'none' }, 'garbage', []])
  })

  await runCase('body patch: every misalignment skips message fields (fail closed) with one payload-free warning', () => {
    const plan = planFor([{ reasoning_content: '' }, { reasoning_content: 'SECRET-REASONING' }], { thinking: { type: 'enabled', keep: 'all' } })
    const base = wireBody()
    const variants: Array<[string, Record<string, any>]> = [
      ['request has no messages', { ...base, messages: undefined }],
      ['assistant message count 1 differs from the prepared 2', { ...base, messages: base.messages.filter((_: unknown, i: number) => i !== 1) }],
      ['assistant message count 3 differs from the prepared 2', { ...base, messages: [...base.messages, { role: 'assistant', content: 'x' }] }],
      ['tool call ids of assistant message 1 differ', { ...base, messages: base.messages.map((m: any, i: number) => (i === 3 ? { ...m, tool_calls: [{ ...m.tool_calls[0], id: 'call_2' }] } : m)) }],
      ['tool call ids of assistant message 1 differ', { ...base, messages: base.messages.map((m: any, i: number) => (i === 3 ? { ...m, tool_calls: undefined } : m)) }],
      ['tool call ids of assistant message 0 differ', { ...base, messages: base.messages.map((m: any, i: number) => (i === 1 ? { ...m, tool_calls: [{ id: 'x' }] } : m)) }],
      ['text of assistant message 0 differs', { ...base, messages: base.messages.map((m: any, i: number) => (i === 1 ? { ...m, content: 'first answer!' } : m)) }],
      ['text of assistant message 1 differs', { ...base, messages: base.messages.map((m: any, i: number) => (i === 3 ? { ...m, content: null } : m)) }]
    ]
    for (const [reason, body] of variants) {
      const warnings: string[] = []
      const patched = patchChatRequestBody(plan, deepFreeze(body), (m) => warnings.push(m))
      assert.deepEqual(warnings, [reason], reason)
      assert.equal(patched.messages, body.messages, `${reason}: messages untouched`)
      assert.deepEqual(patched.thinking, { type: 'enabled', keep: 'all' }, `${reason}: request fields still apply`)
      assert.equal(chatWireAlignmentIssue(plan, body.messages), reason)
    }
    // a body for another model is not this plan's request at all
    const warnings: string[] = []
    const other = deepFreeze({ ...base, model: 'other-model' })
    assert.equal(patchChatRequestBody(plan, other, (m) => warnings.push(m)), other)
    assert.deepEqual(warnings, ['the request is not for the planned model'])
    for (const line of warnings) assert.ok(!line.includes('SECRET'), line)
    assert.equal(chatWireAlignmentIssue(plan, base.messages), null)
  })

  await runCase('fetch hook: no plan = the request passes untouched; inside a scope the plan applies before configured parameters', async () => {
    const seen: Array<{ input: unknown; init: any }> = []
    const delegate = (async (input: unknown, init: any) => {
      seen.push({ input, init })
      return new Response('{}')
    }) as unknown as typeof fetch
    const url = 'https://api.deepseek.com/chat/completions'
    const init = { method: 'POST', body: JSON.stringify(wireBody()), headers: { 'content-length': '10', 'x-a': '1' } }
    const plain = createModelRequestFetch(undefined, { delegate, runtimePatch: chatWirePatchOfCurrentCall })
    await plain(url, init)
    assert.equal(seen[0].init, init, 'outside a plan scope the original init is passed on')
    await runWithChatWirePlan(null, () => plain(url, init))
    assert.equal(seen[1].init, init, 'a null plan writes nothing')

    const plan = planFor([{}, { reasoning_content: 'why' }], { thinking: { type: 'disabled' } })
    await runWithChatWirePlan(plan, () => plain(url, init))
    const sent = JSON.parse(seen[2].init.body)
    assert.deepEqual([sent.thinking, sent.messages[3].reasoning_content, sent.messages[1].reasoning_content], [{ type: 'disabled' }, 'why', undefined])
    assert.equal(new Headers(seen[2].init.headers).get('content-length'), null)
    assert.equal(new Headers(seen[2].init.headers).get('x-a'), '1')
    // other endpoints of the same client are never patched
    await runWithChatWirePlan(plan, () => plain('https://api.deepseek.com/models', { method: 'POST', body: init.body }))
    assert.equal(seen[3].init.body, init.body)
    await runWithChatWirePlan(plan, () => plain(url, { method: 'GET' } as any))
    assert.equal(seen[4].init.method, 'GET')
    // a nested null scope shields its request from the enclosing plan
    await runWithChatWirePlan(plan, () => runWithChatWirePlan(null, () => plain(url, init)))
    assert.equal(seen[5].init, init)

    // configured parameters merge after the plan: configured members win one level deep, messages stay the runtime's
    const configured = createModelRequestFetch({ thinking: { keep: 'all' }, messages: [], top_k: 3 } as any, { delegate, runtimePatch: chatWirePatchOfCurrentCall })
    await runWithChatWirePlan(plan, () => configured(url, init))
    const merged = JSON.parse(seen[6].init.body)
    assert.deepEqual(merged.thinking, { type: 'disabled', keep: 'all' })
    assert.equal(merged.top_k, 3)
    assert.equal(merged.messages[3].reasoning_content, 'why', 'messages is protected: the patched runtime value is sent')
    const replaced = createModelRequestFetch({ thinking: 'raw' } as any, { delegate, runtimePatch: chatWirePatchOfCurrentCall })
    await runWithChatWirePlan(plan, () => replaced(url, init))
    assert.equal(JSON.parse(seen[7].init.body).thinking, 'raw', 'a configured non-object replaces the planned value')
    // the plan is a Chat Completions patch: a request to another model endpoint in the same scope is passed on as it was
    for (const other of ['https://api.deepseek.com/v1/responses', 'https://api.deepseek.com/v1/messages']) {
      const otherInit = { method: 'POST', body: init.body }
      await runWithChatWirePlan(plan, () => plain(other, otherInit))
      assert.equal(seen[seen.length - 1].init, otherInit, other)
    }
  })

  await runCase('fetch hook: concurrent calls on one client each send their own plan', async () => {
    const bodies = new Map<string, any>()
    let release!: () => void
    const gate = new Promise<void>((resolve) => (release = resolve))
    let arrived = 0
    const delegate = (async (_input: unknown, init: any) => {
      const body = JSON.parse(init.body)
      arrived += 1
      if (arrived === 2) release()
      await gate
      bodies.set(body.messages[5].content, body)
      return new Response('{}')
    }) as unknown as typeof fetch
    const shared = createModelRequestFetch(undefined, { delegate, runtimePatch: chatWirePatchOfCurrentCall })
    const send = (tag: string) => {
      const body = wireBody()
      return runWithChatWirePlan(planFor([{}, { reasoning_content: `why-${tag}` }]), async () => {
        await new Promise((resolve) => setTimeout(resolve, tag === 'a' ? 5 : 0))
        return shared('https://x/chat/completions', { method: 'POST', body: JSON.stringify({ ...body, messages: body.messages.map((m: any, i: number) => (i === 5 ? { ...m, content: tag } : m)) }) })
      })
    }
    await Promise.all([send('a'), send('b'), shared('https://x/chat/completions', { method: 'POST', body: JSON.stringify(wireBody()) })])
    assert.equal(bodies.get('a').messages[3].reasoning_content, 'why-a')
    assert.equal(bodies.get('b').messages[3].reasoning_content, 'why-b')
    assert.equal(bodies.get('q3').messages[3].reasoning_content, undefined, 'the unscoped request gets no plan')
  })

  await runCase('reasoning_details merge: same type+index continues an entry; anything else starts one', () => {
    const details: unknown[] = []
    mergeReasoningDetail(details, { type: 'reasoning.text', text: 'Let me', index: 0, format: 'anthropic-claude-v1', signature: null })
    mergeReasoningDetail(details, { type: 'reasoning.text', text: ' think', index: 0 })
    mergeReasoningDetail(details, { type: 'reasoning.text', text: '', index: 0, signature: 'SIG', id: 'r1', format: 'other' })
    mergeReasoningDetail(details, { type: 'reasoning.text', text: 'second block', index: 1 })
    mergeReasoningDetail(details, { type: 'reasoning.summary', summary: 'sum', index: 1 })
    mergeReasoningDetail(details, { type: 'reasoning.summary', summary: 'mary', index: 1 })
    mergeReasoningDetail(details, { type: 'reasoning.encrypted', data: 'E1', index: 2 })
    mergeReasoningDetail(details, { type: 'reasoning.encrypted', data: 'E2', index: 2 })
    mergeReasoningDetail(details, { type: 'reasoning.text', text: 'a' })
    mergeReasoningDetail(details, { type: 'reasoning.text', text: 'b' })
    mergeReasoningDetail(details, { type: 'reasoning.text', text: 7, index: undefined, signature: 'late' })
    assert.deepEqual(details, [
      // signature null counts as absent; format keeps its first value
      { type: 'reasoning.text', text: 'Let me think', index: 0, format: 'anthropic-claude-v1', signature: 'SIG', id: 'r1' },
      { type: 'reasoning.text', text: 'second block', index: 1 },
      { type: 'reasoning.summary', summary: 'summary', index: 1 },
      { type: 'reasoning.encrypted', data: 'E1', index: 2 },
      { type: 'reasoning.encrypted', data: 'E2', index: 2 },
      { type: 'reasoning.text', text: 'ab', signature: 'late' }
    ])
    const fragment = { type: 'reasoning.text', text: 'x', index: 9 }
    const fresh: unknown[] = []
    mergeReasoningDetail(fresh, fragment)
    mergeReasoningDetail(fresh, { type: 'reasoning.text', text: 'y', index: 9 })
    assert.equal(fragment.text, 'x', 'stored entries never alias a streamed fragment')
    // a non-object fragment is kept so the value fails validation instead of replaying with a gap
    const broken: unknown[] = []
    mergeReasoningDetail(broken, 'text')
    mergeReasoningDetail(broken, null)
    assert.deepEqual(broken, ['text', null])
  })

  await runCase('capture: raw deltas are accumulated per member and selected in each dialect\'s order', () => {
    const capture = (...deltas: Array<Record<string, unknown> | null>) => {
      const c = new ChatReasoningCapture()
      for (const delta of deltas) c.push(delta === null ? { choices: [] } : { choices: [{ index: 0, delta }] })
      c.push(null)
      c.push({ choices: 'x' })
      c.push({ choices: [{ delta: 'x' }] })
      return c
    }
    const details = [{ type: 'reasoning.text', text: 'D', index: 0 }]
    const all = capture({ reasoning_content: 'R' }, { reasoning_content: 'C', reasoning: 'r' }, null, { reasoning: 's', reasoning_details: details })
    assert.deepEqual(all.select('deepseek'), { dialect: 'deepseek', field: 'reasoning_content', value: 'RC' })
    assert.deepEqual(all.select('kimi'), { dialect: 'kimi', field: 'reasoning_content', value: 'RC' })
    assert.deepEqual(all.select('openrouter'), { dialect: 'openrouter', field: 'reasoning_details', value: details })
    assert.deepEqual(all.select('none'), { dialect: 'none', field: 'reasoning_content', value: 'RC' })
    const alias = capture({ reasoning: 'g1' }, { reasoning: 'g2', reasoning_content: 7 })
    assert.deepEqual(alias.select('glm'), { dialect: 'glm', field: 'reasoning_content', value: 'g1g2' }, 'a gateway alias replays in the dialect field')
    assert.deepEqual(alias.select('openrouter'), { dialect: 'openrouter', field: 'reasoning', value: 'g1g2' })
    assert.deepEqual(alias.select('none'), { dialect: 'none', field: 'reasoning', value: 'g1g2' })
    assert.deepEqual(capture({ reasoning_content: 'only' }).select('openrouter'), { dialect: 'openrouter', field: 'reasoning', value: 'only' })
    // DeepSeek, Kimi and GLM behind a gateway that streams `reasoning` (OpenRouter): replayed as reasoning_content
    for (const dialect of ['deepseek', 'kimi', 'glm'] as const) {
      assert.deepEqual(capture({ reasoning: 'via gateway' }).select(dialect), { dialect, field: 'reasoning_content', value: 'via gateway' }, dialect)
    }
    const onlyDetails = capture({ reasoning_details: details })
    assert.equal(onlyDetails.select('deepseek'), null)
    assert.deepEqual(onlyDetails.select('none'), { dialect: 'none', field: 'reasoning_details', value: details })
    for (const dialect of DIALECTS) assert.equal(capture({ content: 'text', reasoning_content: '' }).select(dialect), null, dialect)
    assert.equal(capture({}).select('gemini' as ModelDialectId), null)
    // the selected value is a copy: storing it cannot change what the capture holds
    const selected = onlyDetails.select('openrouter')!
    ;(selected.value as any[])[0].text = 'changed'
    assert.equal((onlyDetails.select('openrouter')!.value as any[])[0].text, 'D')
  })

  const sidecarRecord = (
    t: TargetIdentity,
    prepared: PreparedRequest,
    index: number,
    value: unknown,
    overrides: Partial<NativeSidecarRecord> & { payload?: ChatDialectSidecarPayloadV1 } = {}
  ): NativeSidecarRecord => {
    const message = prepared.messages[index] as AIMessage
    const messageId = prepared.messageIds[index] as string
    const body = overrides.payload ?? payload(t.dialect, value)
    const opaque = Array.isArray(value) && value.some((entry: any) => entry?.type === 'reasoning.encrypted' || entry?.signature)
    return {
      kind: 'chat.dialect-reasoning',
      payload: body,
      redaction: opaque ? 'opaque' : 'readable',
      targetFingerprint: t.targetFingerprint,
      replayKey: computeReplayKey(t),
      prefixDigest: computePrefixDigests(prepared)[index],
      contentHash: messageContentHash({ content: message.content, tool_calls: message.tool_calls }),
      schema: SIDECAR_SCHEMA_VERSION,
      sidecarId: `sc-${messageId}`,
      sessionId: 's',
      turnId: messageId,
      messageId,
      createdAt: 1,
      ...overrides
    } as NativeSidecarRecord
  }

  await runCase('projectReplay: binding, capability, duplicates and structure each have their reason', () => {
    const t = target('deepseek')
    const base = prepare(t, { tools: 1 })
    const project = (prepared: PreparedRequest, records: NativeSidecarRecord[]) => OPENAI_CHAT_REGISTRATION.projectReplay(prepared, records)
    const good = sidecarRecord(t, base, 3, 'why a1')
    const replayed = project(base, [good])
    assert.equal(replayed.injected, 1)
    assert.deepEqual(replayed.prepared.nativeReplay, [{ messageIndex: 3, sidecarId: good.sidecarId, body: { kind: good.kind, payload: good.payload } }])
    assert.deepEqual([replayed.prepared.messages, replayed.prepared.target, replayed.prepared.policy, replayed.prepared.tools], [base.messages, base.target, base.policy, base.tools])
    assert.deepEqual(messageFields(buildChatWirePlan(replayed.prepared)), [{ reasoning_content: '' }, { reasoning_content: 'why a1' }])

    const reasons = (prepared: PreparedRequest, records: NativeSidecarRecord[]) => project(prepared, records).skipped.map((item) => item.reason)
    assert.deepEqual(reasons(base, [{ ...good, kind: 'openai-responses.items' } as any]), ['kind'])
    assert.deepEqual(reasons(base, [{ ...good, messageId: 'gone' }]), ['unmatched'])
    assert.deepEqual(reasons(base, [{ ...good, messageId: base.messageIds[4] as string }]), ['unmatched'], 'a tool message is not an assistant message')
    // a persisted user message has an id too: it is still not an assistant message
    const userWithId = prepare(t, { tools: 1, messages: [new HumanMessage({ content: 'q', additional_kwargs: { _gyshellMessageId: 'u0' } }), ...transcript().slice(1)] })
    assert.equal(userWithId.messageIds[0], 'u0')
    assert.deepEqual(reasons(userWithId, [{ ...sidecarRecord(t, userWithId, 3, 'why a1'), messageId: 'u0' }]), ['unmatched'], 'a user message is not an assistant message')
    assert.deepEqual(reasons(base, [good, { ...good, sidecarId: 'sc-twin' }]), ['duplicate', 'duplicate'])
    for (const state of ['unknown', 'forbidden'] as const) {
      const gated = target('deepseek', {}, { nativeReasoningReplay: state })
      const prepared = prepare(gated, { tools: 1 })
      assert.deepEqual(reasons(prepared, [sidecarRecord(gated, prepared, 3, 'x')]), ['capability'], state)
    }
    assert.deepEqual(reasons({ ...base, policy: { ...base.policy, reasoning: OFF } }, [good]), ['capability'], 'thinking off replays nothing')
    // another effort is another request prefix: readable reasoning still replays (as for a changed tool list below)
    assert.equal(project({ ...base, policy: { ...base.policy, reasoning: HIGH } }, [good]).injected, 1, 'readable at another effort')
    assert.deepEqual(reasons(base, [{ ...good, replayKey: computeReplayKey({ ...t, model: 'deepseek-other' }) }]), ['replay_key'])
    assert.deepEqual(reasons(base, [{ ...good, contentHash: 'edited' }]), ['content'])
    assert.deepEqual(reasons(base, [{ ...good, payload: { ...good.payload, value: '' } } as any]), ['invalid'])
    const withPayload = (record: NativeSidecarRecord, body: ChatDialectSidecarPayloadV1) => ({ ...record, payload: body }) as NativeSidecarRecord
    assert.deepEqual(reasons(base, [withPayload(good, { dialect: 'kimi', field: 'reasoning_content', value: 'x' })]), ['structure'], 'another dialect\'s material')
    assert.deepEqual(reasons(base, [withPayload(good, { dialect: 'deepseek', field: 'reasoning', value: 'x' })]), ['structure'], 'a field DeepSeek does not replay')

    // readable reasoning survives a changed request prefix (tool list); signed details do not (they are bound to the
    // exact request prefix)
    const changed = prepare(t, { tools: 2 })
    assert.notEqual(computePrefixDigests(changed)[3], good.prefixDigest)
    assert.equal(project(changed, [good]).injected, 1)
    const router = target('openrouter')
    const routerBase = prepare(router, { tools: 1 })
    const signed = sidecarRecord(router, routerBase, 3, [{ type: 'reasoning.text', text: 'x', signature: 'SIG' }])
    assert.equal(signed.redaction, 'opaque')
    assert.equal(project(routerBase, [signed]).injected, 1)
    assert.deepEqual(reasons(prepare(router, { tools: 2 }), [signed]), ['prefix'])
    assert.deepEqual(reasons({ ...routerBase, policy: { ...routerBase.policy, reasoning: HIGH } }, [signed]), ['prefix'], 'signed at another effort')
    const plain = sidecarRecord(router, routerBase, 3, 'plain')
    assert.equal(project(prepare(router, { tools: 2 }), [plain]).injected, 1)
    assert.deepEqual(reasons(routerBase, [withPayload(plain, { dialect: 'openrouter', field: 'reasoning_content', value: 'x' })]), ['structure'])
  })

  await runCase('assembly: reasoning is stored only for a free-form, thinking-on, valid result of a replayable target', async () => {
    // the adapter contract on its own (the gate also never streams a decision): every exclusion next to a control
    const assemble = async (prepared: PreparedRequest, chunks: AIMessageChunk[]): Promise<TurnResult> => {
      const decoder = new ChatStreamDecoder(prepared)
      for (const chunk of chunks) decoder.decode(chunk)
      const outcome = await OPENAI_CHAT_REGISTRATION.assembleResponse({
        prepared,
        transport: {},
        request: { open: async () => [] as any },
        decoder,
        reprepare: () => prepared
      })
      assert.ok(outcome.ok, 'assembled')
      return outcome.result
    }
    const raw = (delta: Record<string, unknown>, finish: string | null = null) => ({ choices: [{ index: 0, delta, finish_reason: finish }] })
    const answer = () => [
      new AIMessageChunk({ content: '', additional_kwargs: { __raw_response: raw({ role: 'assistant', reasoning_content: 'why' }) } }),
      new AIMessageChunk({ content: 'done', additional_kwargs: { __raw_response: raw({ content: 'done' }, 'stop') } })
    ]
    const t = target('deepseek')
    const freeForm = prepare(t)
    const control = await assemble(freeForm, answer())
    assert.deepEqual(control.sidecars.map((draft) => draft.payload), [{ dialect: 'deepseek', field: 'reasoning_content', value: 'why' }], 'control')

    const decision = resolveCallPolicy({ callSite: 'guard_task_completion', role: 'thinking', backingRole: 'thinking', target: t })
    assert.equal(decision.tools, 'decision')
    assert.equal(decision.reasoning, null, 'replay capability alone does not turn thinking off')
    assert.deepEqual((await assemble({ ...freeForm, policy: decision }, answer())).sidecars, [], 'a decision')
    assert.deepEqual((await assemble(prepare(t, { reasoning: OFF }), answer())).sidecars, [], 'thinking off')
    assert.equal((await assemble(prepare(t, { reasoning: HIGH }), answer())).sidecars.length, 1, 'thinking at a level')
    assert.deepEqual((await assemble(prepare(target('deepseek', {}, { nativeReasoningReplay: 'unknown' })), answer())).sidecars, [], 'replay capability unknown')

    // a malformed call is kept with its identity (the agent commits it with an error result): its reasoning stays bound
    // to that message, which DeepSeek needs on the next tool request
    const calling = (args: string) => [
      new AIMessageChunk({
        content: 'calling',
        tool_call_chunks: [{ index: 0, id: 'call_1', name: 'read_file', args }],
        additional_kwargs: {
          __raw_response: raw({ role: 'assistant', reasoning_content: 'why', content: 'calling', tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: 'read_file', arguments: args } }] })
        }
      }),
      new AIMessageChunk({ content: '', additional_kwargs: { __raw_response: raw({}, 'tool_calls') } })
    ]
    for (const args of ['{"path":"a"}', '{"path":']) {
      const result = await assemble(prepare(t, { tools: 1 }), calling(args))
      const message = result.message as AIMessage
      assert.equal(result.integrity?.status === 'malformed_with_identity', args !== '{"path":"a"}', args)
      assert.deepEqual([message.tool_calls?.map((call) => call.id), message.invalid_tool_calls ?? []], [['call_1'], []], args)
      assert.equal(result.sidecars.length, 1, args)
      assert.equal(result.sidecars[0].contentHash, messageContentHash(message), args)
    }
  })

  // ---- real ChatOpenAICompletions through the gate, against a local Chat Completions server ----

  type Reply = { readonly sse: readonly unknown[] } | { readonly json: unknown }
  type Recorded = { readonly raw: string; readonly body: any }
  const withChatServer = async (
    reply: (body: any, index: number) => Reply | Promise<Reply>,
    fn: (baseUrl: string, requests: Recorded[]) => Promise<void>
  ): Promise<void> => {
    const requests: Recorded[] = []
    const server = http.createServer((req, res) => {
      let raw = ''
      req.on('data', (part) => (raw += part))
      req.on('end', () => {
        const body = JSON.parse(raw)
        requests.push({ raw, body })
        void Promise.resolve(reply(body, requests.length - 1)).then((answer) => {
          if ('sse' in answer) {
            res.writeHead(200, { 'content-type': 'text/event-stream' })
            for (const event of answer.sse) res.write(`data: ${JSON.stringify(event)}\n\n`)
            res.end('data: [DONE]\n\n')
          } else {
            res.writeHead(200, { 'content-type': 'application/json' })
            res.end(JSON.stringify(answer.json))
          }
        })
      })
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
    try {
      await fn(`http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`, requests)
    } finally {
      server.closeAllConnections()
      await new Promise((resolve) => server.close(resolve))
    }
  }
  const chunk = (delta: Record<string, unknown>, finish: string | null = null) => ({
    id: 'c',
    object: 'chat.completion.chunk',
    created: 1,
    model: 'm',
    choices: [{ index: 0, delta, finish_reason: finish }]
  })
  const toolCallStream = (reasoning: Record<string, unknown>, callId = 'call_1', name = 'read_file', args = '{"path":"a"}') => ({
    sse: [
      chunk({ role: 'assistant', ...reasoning }),
      chunk({ tool_calls: [{ index: 0, id: callId, type: 'function', function: { name, arguments: args } }] }),
      chunk({}, 'tool_calls')
    ]
  })
  const answerStream = (reasoning: Record<string, unknown>, text = 'done') => ({
    sse: [chunk({ role: 'assistant', ...reasoning }), chunk({ content: text }), chunk({}, 'stop')]
  })
  const definition = (baseUrl: string, overrides: Partial<ModelDefinition> = {}): ModelDefinition => ({
    id: 'm',
    name: 'm',
    model: 'deepseek-v4-flash',
    apiKey: 'sk-test',
    baseUrl,
    maxTokens: 64000,
    apiType: 'openai-chat',
    dialect: 'deepseek',
    ...overrides
  })
  const RUN: CallRunContext = { sessionId: 's', turnId: 't', physicalRunId: 'p', attemptId: 'a' }
  type Gate = ReturnType<typeof createSingleModelGate>['gate']
  const turn = async (gate: Gate, messages: BaseMessage[], nativeSidecars: NativeSidecarRecord[] = [], tools = [readTool()]): Promise<TurnResult> => {
    for await (const event of gate.stream({ role: 'main', callSite: 'main_turn', messages, tools, nativeSidecars, run: RUN })) {
      if (event.type === 'completed') return event.result
      if (event.type === 'failed') throw event.error
      if (event.type === 'cancelled') throw new Error('cancelled')
    }
    throw new Error('no terminal event')
  }
  /** what AgentService commits for a result, and the record the store keeps for its draft */
  const commit = (result: TurnResult, messageId: string) =>
    new AIMessage({
      content: result.message.content,
      tool_calls: (result.message as AIMessage).tool_calls,
      additional_kwargs: { _gyshellMessageId: messageId }
    })
  const stored = (draft: NativeSidecarDraft, messageId: string): NativeSidecarRecord =>
    ({ ...draft, schema: SIDECAR_SCHEMA_VERSION, sidecarId: `sc-${messageId}`, sessionId: 's', turnId: messageId, messageId, createdAt: 1 }) as NativeSidecarRecord
  const assistants = (body: any) => body.messages.filter((message: any) => message.role === 'assistant')
  const dialectWarnings: string[] = []
  const originalWarn = console.warn
  console.warn = (...args: unknown[]) => {
    const line = args.map(String).join(' ')
    if (line.includes('[openai-chat] dialect')) dialectWarnings.push(line)
    else originalWarn(...args)
  }

  await runCase('DeepSeek tool loop through the gate: capture -> sidecar -> replay, placeholders on every other turn', async () => {
    await withChatServer(
      (_body, index) => (index === 0 ? toolCallStream({ reasoning_content: 'think-' }) : answerStream({ reasoning_content: 'think-2' })),
      async (baseUrl, requests) => {
        // reasoning split over chunks is accumulated
        const { gate, target: t } = createSingleModelGate(definition(baseUrl))
        assert.deepEqual([t.dialect, t.capabilities.nativeReasoningReplay, t.adapterVersion], ['deepseek', 'allowed', 'openai-chat/5'])
        const history = [new HumanMessage('q0'), ai('a0', 'old answer'), new HumanMessage('q')]
        const first = await turn(gate, history)
        assert.deepEqual(assistants(requests[0].body), [{ role: 'assistant', content: 'old answer', reasoning_content: '' }])
        assert.equal('thinking' in requests[0].body, false, 'provider default: no thinking control')
        assert.equal(first.sidecars.length, 1)
        const draft = first.sidecars[0]
        assert.deepEqual([draft.kind, draft.redaction, draft.payload], ['chat.dialect-reasoning', 'readable', { dialect: 'deepseek', field: 'reasoning_content', value: 'think-' }])
        const committed = commit(first, 'a1')
        assert.equal(draft.contentHash, messageContentHash(committed), 'the committed message is the content the draft was made for')
        assert.equal(draft.replayKey, computeReplayKey(t))

        const second = await turn(gate, [...history, committed, toolResult('call_1')], [stored(draft, 'a1')])
        assert.deepEqual(
          assistants(requests[1].body).map((message: any) => [message.content, message.reasoning_content, message.tool_calls?.map((call: any) => call.id)]),
          [
            ['old answer', '', undefined],
            ['', 'think-', ['call_1']]
          ]
        )
        assert.deepEqual(second.sidecars.map((d) => d.payload), [{ dialect: 'deepseek', field: 'reasoning_content', value: 'think-2' }])
        assert.equal(requests.length, 2)
      }
    )
    assert.deepEqual(dialectWarnings, [])
  })

  await runCase('Kimi K2.6 tool loop: a native call id is rewritten on the wire and its reasoning still replays (keep: all)', async () => {
    await withChatServer(
      (_body, index) => (index === 0 ? toolCallStream({ reasoning_content: 'kimi-think' }, 'functions.read_file:0') : answerStream({ reasoning_content: 'kimi-2' })),
      async (baseUrl, requests) => {
        const { gate, target: t } = createSingleModelGate(definition(baseUrl, { dialect: 'kimi', model: 'kimi-k2.6' }))
        assert.deepEqual([t.dialect, t.capabilities.nativeReasoningReplay], ['kimi', 'allowed'])
        const history = [new HumanMessage('q')]
        const first = await turn(gate, history)
        assert.equal('thinking' in requests[0].body, false, 'nothing to replay yet: no request control')
        assert.equal(first.sidecars.length, 1)
        const committed = commit(first, 'a1')
        assert.deepEqual(committed.tool_calls?.map((call) => call.id), ['functions.read_file:0'], 'the transcript keeps the provider id')
        assert.equal(first.sidecars[0].contentHash, messageContentHash(committed))

        await turn(gate, [...history, committed, toolResult('functions.read_file:0')], [stored(first.sidecars[0], 'a1')])
        const [assistant] = assistants(requests[1].body)
        const wireId = assistant.tool_calls[0].id
        assert.notEqual(wireId, 'functions.read_file:0', 'the request carries a generic wire-safe id')
        assert.equal(requests[1].body.messages.find((message: any) => message.role === 'tool').tool_call_id, wireId)
        assert.equal(assistant.reasoning_content, 'kimi-think', 'the binding is over application identities')
        assert.deepEqual(requests[1].body.thinking, { type: 'enabled', keep: 'all' })
      }
    )
    assert.deepEqual(dialectWarnings, [])
  })

  await runCase('generic Chat target: no plan, no temperature, and the request bytes equal a client without the hook', async () => {
    await withChatServer(
      () => answerStream({ reasoning_content: 'not stored' }),
      async (baseUrl, requests) => {
        const item = definition(baseUrl, { dialect: undefined, model: 'gpt-4o' })
        const { gate, target: t } = createSingleModelGate(item)
        assert.deepEqual([t.dialect, t.capabilities.nativeReasoningReplay], ['none', 'unknown'])
        const history = [new HumanMessage('q0'), ai('a1', 'old answer', [{ id: 'call_1' }]), toolResult('call_1'), new HumanMessage('q')]
        // stored material of this very target is not replayed while its capability is unknown
        const prepared = prepareForTarget({ target: t, policy: gate.policy('main', 'main_turn'), messages: history, tools: [readTool()] })
        const own = sidecarRecord(t, prepared, 1, 'old reasoning', { payload: { dialect: 'none', field: 'reasoning_content', value: 'old reasoning' } })
        const result = await turn(gate, history, [own])
        assert.deepEqual(result.sidecars, [], 'unknown replay capability: nothing is captured')
        assert.ok(!requests[0].raw.includes('reasoning_content') && !requests[0].raw.includes('"thinking"'))
        assert.equal('temperature' in requests[0].body, false, 'no temperature of GyShell\'s own')
        // the same request from a client built without the dialect hook (and without a temperature)
        const baseline = new ChatOpenAICompletions({
          model: item.model,
          apiKey: item.apiKey,
          configuration: createOpenAIClientConfiguration(item),
          __includeRawResponse: true,
          maxRetries: 0,
          modelKwargs: {}
        })
        const stream = await baseline.bindTools(JSON.parse(JSON.stringify(prepared.tools))).stream([...prepared.messages])
        for await (const _ of stream) void _
        assert.equal(requests[1].raw, requests[0].raw, 'byte-identical request')
      }
    )
    assert.deepEqual(dialectWarnings, [])
  })

  await runCase('one shared client serves concurrent calls, each with its own plan', async () => {
    let releaseAll!: () => void
    const bothArrived = new Promise<void>((resolve) => (releaseAll = resolve))
    await withChatServer(
      async (_body, index) => {
        if (index === 1) releaseAll()
        await bothArrived
        return answerStream({ reasoning_content: `r${index}` })
      },
      async (baseUrl, requests) => {
        let transports = 0
        const counting = createProviderRegistrationRegistry([
          {
            ...OPENAI_CHAT_REGISTRATION,
            createTransport: (item: Readonly<ModelDefinition>) => {
              transports += 1
              return OPENAI_CHAT_REGISTRATION.createTransport(item)
            }
          } as ProviderRegistrationV1
        ])
        const { gate, target: t } = createSingleModelGate(definition(baseUrl), { registry: counting })
        const history = (tag: string) => [new HumanMessage(`q-${tag}`), ai(`a-${tag}`, `answer ${tag}`, [{ id: `call_${tag}` }]), toolResult(`call_${tag}`)]
        const recordFor = (tag: string) => {
          const prepared = prepareForTarget({ target: t, policy: gate.policy('main', 'main_turn'), messages: history(tag), tools: [readTool()] })
          return sidecarRecord(t, prepared, 1, `why ${tag}`)
        }
        await Promise.all(['x', 'y'].map((tag) => turn(gate, history(tag), [recordFor(tag)])))
        assert.equal(transports, 1, 'both calls used the one cached client')
        const byTag = new Map(requests.map((request) => [request.body.messages[0].content, assistants(request.body)[0]]))
        assert.equal(byTag.get('q-x').reasoning_content, 'why x')
        assert.equal(byTag.get('q-y').reasoning_content, 'why y')
      }
    )
    assert.deepEqual(dialectWarnings, [])
  })

  await runCase('non-stream recovery runs in its own plan; its reasoning is never stored', async () => {
    await withChatServer(
      (body, index) =>
        index === 0
          ? { sse: [chunk({ role: 'assistant', reasoning_content: 'lost' }), chunk({}, 'tool_calls')] }
          : {
              json: {
                id: 'c2',
                object: 'chat.completion',
                created: 1,
                model: body.model,
                choices: [{ index: 0, message: { role: 'assistant', content: 'recovered', reasoning_content: 'other request' }, finish_reason: 'stop' }],
                usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 }
              }
            },
      async (baseUrl, requests) => {
        const { gate, target: t } = createSingleModelGate(definition(baseUrl))
        const history = [new HumanMessage('q0'), ai('a0', 'old answer'), new HumanMessage('q1'), ai('a1', 'reading', [{ id: 'call_1' }]), toolResult('call_1')]
        const prepared = prepareForTarget({ target: t, policy: gate.policy('main', 'main_turn'), messages: history, tools: [readTool()] })
        const result = await turn(gate, history, [sidecarRecord(t, prepared, 3, 'why a1')])
        assert.equal(requests.length, 2)
        assert.notEqual(requests[1].body.stream, true, 'the recovery is a non-streaming request')
        for (const request of requests) {
          assert.deepEqual(assistants(request.body).map((message: any) => message.reasoning_content), ['', 'why a1'])
        }
        assert.equal(result.fallback?.reason, 'non_stream_fallback')
        assert.equal(readableText(result.message.content), 'recovered')
        assert.deepEqual(result.sidecars, [], 'the streamed reasoning belongs to the replaced message')
      }
    )
    assert.deepEqual(dialectWarnings, [])
  })

  await runCase('decisions run at the role effort: off sends the disable field and no placeholders; no section sends nothing', async () => {
    await withChatServer(
      (body) => toolCallStream({ reasoning_content: 'decision reasoning' }, 'call_d', body.tools[0].function.name, '{"done":true}'),
      async (baseUrl, requests) => {
        const decide = async (overrides: Partial<ModelDefinition>, effort?: ReasoningEffort) => {
          const { gate } = createSingleModelGate(definition(baseUrl, overrides), { effort })
          return await gate.invokeDecision({
            role: 'thinking',
            callSite: 'guard_task_completion',
            decisionName: 'task_completion',
            schema: z.object({ done: z.boolean() }),
            messages: [new HumanMessage('q0'), ai('a0', 'old answer'), new HumanMessage('done?')],
            run: RUN
          })
        }
        const section = (off: string | null): ModelReasoning => ({ efforts: { off, high: 'high' }, defaultEffort: 'high' })
        // the role is set to off and the model offers off: thinking is disabled and no placeholders are sent
        assert.deepEqual(await decide({ reasoning: section(null) }, 'off'), { done: true })
        assert.deepEqual(requests[0].body.thinking, { type: 'disabled' })
        assert.equal('reasoning_effort' in requests[0].body, false)
        assert.deepEqual(assistants(requests[0].body), [{ role: 'assistant', content: 'old answer' }])
        assert.equal(requests[0].body.tools.length, 1, 'plain-tool decision')
        // no reasoning section: nothing is sent and the provider decides (placeholders kept)
        assert.deepEqual(await decide({}), { done: true })
        assert.equal('thinking' in requests[1].body, false)
        assert.equal('reasoning_effort' in requests[1].body, false)
        assert.deepEqual(assistants(requests[1].body), [{ role: 'assistant', content: 'old answer', reasoning_content: '' }])
        // a role without an effort runs at the model default, so the decision thinks
        assert.deepEqual(await decide({ reasoning: section(null) }), { done: true })
        assert.deepEqual([requests[2].body.thinking, requests[2].body.reasoning_effort], [{ type: 'enabled' }, 'high'])
        assert.deepEqual(assistants(requests[2].body), [{ role: 'assistant', content: 'old answer', reasoning_content: '' }])
        // OpenRouter's documented control: off with a value sends it, off without one sends nothing
        assert.deepEqual(await decide({ dialect: 'openrouter', reasoning: section('none') }, 'off'), { done: true })
        assert.deepEqual(requests[3].body.reasoning, { effort: 'none' })
        assert.deepEqual(await decide({ dialect: 'openrouter', reasoning: section(null) }, 'off'), { done: true })
        assert.equal('reasoning' in requests[4].body, false)
        assert.deepEqual(await decide({ dialect: 'openrouter', reasoning: section(null) }, 'medium'), { done: true })
        assert.deepEqual(requests[5].body.reasoning, { effort: 'high' }, 'clamped up to an offered level')
      }
    )
    assert.deepEqual(dialectWarnings, [])
  })

  await runCase('OpenRouter: streamed details are stored exactly, replayed while the prefix holds, dropped when it changes', async () => {
    const spans: any[] = []
    await withChatServer(
      (_body, index) =>
        index === 0
          ? {
              sse: [
                chunk({ role: 'assistant', reasoning: 'Let me', reasoning_details: [{ type: 'reasoning.text', text: 'Let me', index: 0, format: 'anthropic-claude-v1' }] }),
                chunk({ reasoning: ' think', reasoning_details: [{ type: 'reasoning.text', text: ' think', index: 0, format: 'anthropic-claude-v1' }] }),
                chunk({ reasoning_details: [{ type: 'reasoning.text', text: '', signature: 'SIG-1', index: 0, format: 'anthropic-claude-v1' }] }),
                chunk({ content: 'answer' }),
                chunk({}, 'stop')
              ]
            }
          : answerStream({}),
      async (baseUrl, requests) => {
        const { gate } = createSingleModelGate(definition(baseUrl, { dialect: 'openrouter', model: 'anthropic/claude-haiku-4.5' }), {
          onSpan: (span) => spans.push(span)
        })
        const history = [new HumanMessage('q')]
        const first = await turn(gate, history)
        assert.equal(first.sidecars.length, 1, 'the signed details are stored')
        const draft = first.sidecars[0]
        const expected = [{ type: 'reasoning.text', text: 'Let me think', index: 0, format: 'anthropic-claude-v1', signature: 'SIG-1' }]
        assert.deepEqual([draft.redaction, draft.payload], ['opaque', { dialect: 'openrouter', field: 'reasoning_details', value: expected }])
        assert.equal(first.reasoningText, 'Let me think', 'display reasoning is unchanged')
        const next = [...history, commit(first, 'a1'), new HumanMessage('more')]
        await turn(gate, next, [stored(draft, 'a1')])
        assert.deepEqual(assistants(requests[1].body), [{ role: 'assistant', content: 'answer', reasoning_details: expected }])
        assert.equal('reasoning' in requests[1].body, false, 'OpenRouter replays without a request control')
        // a different tool list changes the request prefix: signed material is not sent
        await turn(gate, next, [stored(draft, 'a1')], [readTool(), readTool('list_dir')])
        assert.deepEqual(assistants(requests[2].body), [{ role: 'assistant', content: 'answer' }])
        assert.deepEqual(spans[spans.length - 1].replay, { injected: 0, skipped: { prefix: 1 } })
        assert.deepEqual(spans[spans.length - 2].replay, { injected: 1, skipped: {} })
      }
    )
    assert.deepEqual(dialectWarnings, [])
  })

  console.warn = originalWarn
}

main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
