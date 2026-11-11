import assert from 'node:assert/strict'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { AIMessage, HumanMessage, SystemMessage, ToolMessage, type BaseMessage } from '@langchain/core/messages'
import { ChatOpenAIResponses } from '@langchain/openai'
import { z } from 'zod'
import type { ModelCapabilityStates, ModelReasoning, ModelRole, ReasoningEffort } from '@gyshell/shared'
import type { ModelDefinition } from '../../../types'
import { resolveCallPolicy } from '../callPolicy'
import { digestOf } from '../canonical'
import type { CallSite, PreparedRequest, StreamDecoder, TargetIdentity, TurnResult } from '../contracts'
import { ModelGateError, classifyModelError } from '../errors'
import { messageContentHash, validateSidecarDraft, type NativeSidecarRecord } from '../nativeSidecar'
import { TargetProjectionError, computePrefixDigests, prepareForTarget, withNativeReplay } from '../prepareForTarget'
import { StreamIntegrityError } from '../turnAssembler'
import {
  OPENAI_RESPONSES_ADAPTER_VERSION,
  OPENAI_RESPONSES_DESCRIPTOR,
  OPENAI_RESPONSES_REGISTRATION,
  RESPONSES_MIN_OUTPUT_TOKENS,
  ResponsesStreamDecoder,
  ResponsesStreamError,
  buildResponsesBody,
  createOpenAIResponsesTransport,
  normalizeResponsesUsage,
  projectInput
} from './openaiResponses'

const runCase = async (name: string, fn: () => Promise<void> | void): Promise<void> => {
  await fn()
  console.log(`PASS ${name}`)
}

const REASONING: Partial<ModelCapabilityStates> = { nativeReasoningReplay: 'allowed' }

/** Reasoning section of a test reasoning model: off is sent as none; medium is the default. */
const SECTION: ModelReasoning = { efforts: { off: 'none', low: 'low', medium: 'medium', high: 'high' }, defaultEffort: 'medium' }

/** A Responses target; `reasoning: null` is a model without a reasoning section (no reasoning field is sent). */
const target = (
  capabilities: Partial<ModelCapabilityStates> = REASONING,
  overrides: Partial<TargetIdentity> = {},
  reasoning: ModelReasoning | null = SECTION
): TargetIdentity => {
  const fields = {
    ...(reasoning ? { reasoning } : {}),
    apiType: 'openai-responses' as const,
    provider: 'openai',
    model: 'gpt-5-nano',
    modelItemId: 'm',
    dialect: 'none' as const,
    credentialRef: 'ref',
    capabilities: { ...OPENAI_RESPONSES_DESCRIPTOR.defaultCapabilities, ...capabilities },
    contextWindow: 128000,
    adapterVersion: OPENAI_RESPONSES_ADAPTER_VERSION,
    ...overrides
  }
  return { ...fields, targetFingerprint: digestOf(fields) } as TargetIdentity
}

const WEATHER = {
  type: 'function' as const,
  function: {
    name: 'get_weather',
    description: 'Get the weather for a city.',
    parameters: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'], additionalProperties: false }
  }
}
const toolNamed = (name: string): typeof WEATHER => ({ ...WEATHER, function: { ...WEATHER.function, name } })

interface PrepareOptions {
  readonly t?: TargetIdentity
  readonly tools?: ReadonlyArray<typeof WEATHER>
  readonly callSite?: CallSite
  readonly role?: ModelRole
  readonly effort?: ReasoningEffort
}

const prepare = (messages: BaseMessage[], options: PrepareOptions = {}): PreparedRequest => {
  const t = options.t ?? target()
  const role = options.role ?? 'main'
  return prepareForTarget({
    target: t,
    policy: resolveCallPolicy({ callSite: options.callSite ?? 'main_turn', role, backingRole: role, target: t, effort: options.effort }),
    messages,
    tools: [...(options.tools ?? [WEATHER])]
  })
}

const withId = <T extends BaseMessage>(message: T, id: string): T => {
  message.additional_kwargs = { ...message.additional_kwargs, _gyshellMessageId: id }
  return message
}

const history = (question = 'Weather in Paris?'): BaseMessage[] => [
  withId(new SystemMessage('You are GyShell.'), 's0'),
  withId(new HumanMessage(question), 'u1')
]

const ENCRYPTED = `gAAAAABencrypted-reasoning-${'Q'.repeat(48)}`
const USAGE = {
  input_tokens: 61,
  input_tokens_details: { cached_tokens: 0 },
  output_tokens: 206,
  output_tokens_details: { reasoning_tokens: 128 },
  total_tokens: 267,
  cost: 8.5e-5
}
const SUMMARY = '**Checking** the weather for Paris.'
const TEXT = 'Let me check the weather.'

interface CallSpec {
  readonly id: string
  readonly name: string
  readonly args: readonly string[]
}

interface TurnSpec {
  readonly reasoning?: boolean
  readonly summary?: readonly string[]
  readonly encrypted?: string | null
  readonly text?: readonly string[]
  readonly calls?: readonly CallSpec[]
  readonly terminal?: 'completed' | 'incomplete' | null
  /** item id suffix (distinct turns get distinct item ids) */
  readonly ids?: string
}

const WEATHER_CALL: CallSpec = { id: 'call_1', name: 'get_weather', args: ['{"city":', '"Paris"}'] }

/** One Responses stream in the shape OpenAI/OpenRouter send (fixture S00): added -> parts -> deltas -> done -> terminal. */
function turnEvents(spec: TurnSpec = {}): Array<Record<string, any>> {
  const summary = spec.summary ?? ['**Checking** the weather', ' for Paris.']
  const text = spec.text ?? ['Let me check', ' the weather.']
  const calls = spec.calls ?? [WEATHER_CALL]
  const encrypted = spec.encrypted === undefined ? ENCRYPTED : spec.encrypted
  const suffix = spec.ids ?? '1'
  const events: Array<Record<string, any>> = []
  const output: Array<Record<string, any>> = []
  const response = (status: string, out: unknown[]) => ({
    id: `resp_${suffix}`,
    object: 'response',
    model: 'gpt-5-nano',
    status,
    output: out,
    error: null,
    incomplete_details: null,
    usage: null
  })
  events.push({ type: 'response.created', response: response('in_progress', []) })
  events.push({ type: 'response.in_progress', response: response('in_progress', []) })
  let index = 0
  if (spec.reasoning !== false) {
    const id = `rs_${suffix}`
    const full = summary.join('')
    const oi = index++
    const item = {
      id,
      type: 'reasoning',
      summary: full ? [{ type: 'summary_text', text: full }] : [],
      ...(encrypted !== null ? { encrypted_content: encrypted } : {}),
      format: 'openai-responses-v1',
      status: 'completed'
    }
    events.push({ type: 'response.output_item.added', output_index: oi, item: { id, type: 'reasoning', summary: [], status: 'in_progress' } })
    if (full) {
      const at = { item_id: id, output_index: oi, summary_index: 0 }
      events.push({ type: 'response.reasoning_summary_part.added', ...at, part: { type: 'summary_text', text: '' } })
      for (const delta of summary) events.push({ type: 'response.reasoning_summary_text.delta', ...at, delta })
      events.push({ type: 'response.reasoning_summary_text.done', ...at, text: full })
      events.push({ type: 'response.reasoning_summary_part.done', ...at, part: { type: 'summary_text', text: full } })
    }
    events.push({ type: 'response.output_item.done', output_index: oi, item })
    output.push(item)
  }
  if (text.length > 0) {
    const id = `msg_${suffix}`
    const full = text.join('')
    const oi = index++
    const at = { item_id: id, output_index: oi, content_index: 0 }
    const item = { id, type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: full, annotations: [] }] }
    events.push({ type: 'response.output_item.added', output_index: oi, item: { ...item, status: 'in_progress', content: [] } })
    events.push({ type: 'response.content_part.added', ...at, part: { type: 'output_text', text: '', annotations: [] } })
    for (const delta of text) events.push({ type: 'response.output_text.delta', ...at, delta })
    events.push({ type: 'response.output_text.done', ...at, text: full })
    events.push({ type: 'response.content_part.done', ...at, part: { type: 'output_text', text: full, annotations: [] } })
    events.push({ type: 'response.output_item.done', output_index: oi, item })
    output.push(item)
  }
  calls.forEach((call, position) => {
    const id = `fc_${suffix}${position === 0 ? '' : `_${position}`}`
    const full = call.args.join('')
    const oi = index++
    const item = { id, type: 'function_call', call_id: call.id, name: call.name, arguments: full, status: 'completed' }
    events.push({ type: 'response.output_item.added', output_index: oi, item: { ...item, arguments: '', status: 'in_progress' } })
    for (const delta of call.args) events.push({ type: 'response.function_call_arguments.delta', item_id: id, output_index: oi, delta })
    events.push({ type: 'response.function_call_arguments.done', item_id: id, output_index: oi, arguments: full })
    events.push({ type: 'response.output_item.done', output_index: oi, item })
    output.push(item)
  })
  const terminal = spec.terminal === undefined ? 'completed' : spec.terminal
  if (terminal === 'completed') {
    events.push({ type: 'response.completed', response: { ...response('completed', output), usage: USAGE } })
  } else if (terminal === 'incomplete') {
    events.push({
      type: 'response.incomplete',
      response: { ...response('incomplete', output), incomplete_details: { reason: 'max_output_tokens' }, usage: USAGE }
    })
  }
  return events.map((event, sequence) => ({ ...event, sequence_number: sequence }))
}

const decodeAll = (prepared: PreparedRequest, events: readonly unknown[]) => {
  const decoder = new ResponsesStreamDecoder(prepared)
  const deltas = events.flatMap((event) => [...decoder.decode(event)])
  return { decoder, deltas }
}

const assemble = (prepared: PreparedRequest, decoder: StreamDecoder) =>
  OPENAI_RESPONSES_REGISTRATION.assembleResponse({
    prepared,
    transport: {},
    request: { open: async () => [] as unknown as AsyncIterable<unknown> },
    decoder,
    reprepare: () => prepared
  })

const resultOf = async (prepared: PreparedRequest, events: readonly unknown[]): Promise<TurnResult> => {
  const outcome = await assemble(prepared, decodeAll(prepared, events).decoder)
  if (!outcome.ok) throw outcome.error
  return outcome.result
}

const recordOf = (result: TurnResult, messageId: string, sidecarId = 'sc1'): NativeSidecarRecord => {
  assert.equal(result.sidecars.length, 1, 'the turn produced one sidecar')
  return { ...result.sidecars[0], schema: 1, sidecarId, sessionId: 'sess', turnId: messageId, messageId, createdAt: 1 } as NativeSidecarRecord
}

/** The assistant message as history stores it (content + calls in application identities). */
const committed = (result: TurnResult, id: string): AIMessage =>
  withId(new AIMessage({ content: result.message.content, tool_calls: result.message.tool_calls ?? [] }), id)

const followUp = (result: TurnResult, question?: string): BaseMessage[] => [
  ...history(question),
  committed(result, 'a1'),
  withId(new ToolMessage({ content: 'Sunny, 21 C', tool_call_id: 'call_1' }), 't1')
]

const isGateError = (code: string) => (error: unknown) => error instanceof ModelGateError && error.code === code
const isIntegrity = (reason: 'conflict' | 'malformed', pattern?: RegExp) => (error: unknown) =>
  error instanceof StreamIntegrityError && error.reason === reason && (!pattern || pattern.test(error.message))
const STREAMING = { stage: 'streaming' as const, aborted: false }

const fakeTransport = (events: readonly unknown[], bodies: Array<Record<string, unknown>> = [], signals: unknown[] = []) => ({
  completionWithRetry: async (body: Record<string, unknown>, options: { signal?: AbortSignal }) => {
    bodies.push(body)
    signals.push(options.signal)
    return (async function* () {
      yield* events
    })()
  }
})

interface Captured {
  readonly path: string
  readonly body: any
}

type Responder = (body: any, res: http.ServerResponse) => void

const sse = (events: readonly unknown[], named = true): Responder => (_body, res) => {
  res.writeHead(200, { 'content-type': 'text/event-stream' })
  for (const event of events) {
    const type = (event as { type?: string }).type
    res.write(`${named && type ? `event: ${type}\n` : ''}data: ${JSON.stringify(event)}\n\n`)
  }
  res.end()
}

const json = (status: number, payload: unknown): Responder => (_body, res) => {
  res.writeHead(status, { 'content-type': 'application/json' })
  res.end(JSON.stringify(payload))
}

/** A local Responses endpoint: records every request and answers with the next responder (the last one repeats). */
async function withServer(responders: Responder[], fn: (baseUrl: string, requests: Captured[]) => Promise<void>): Promise<void> {
  const requests: Captured[] = []
  const server = http.createServer((req, res) => {
    let raw = ''
    req.on('data', (chunk) => (raw += chunk))
    req.on('end', () => {
      const body = raw ? JSON.parse(raw) : null
      requests.push({ path: req.url ?? '', body })
      const responder = responders[Math.min(requests.length - 1, responders.length - 1)]
      responder(body, res)
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  try {
    await fn(`http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`, requests)
  } finally {
    // drop requests a responder never answered: a failed case must not keep the process alive
    server.closeAllConnections()
    server.close()
  }
}

const definitionFor = (baseUrl: string, overrides: Partial<ModelDefinition> = {}): ModelDefinition => ({
  id: 'm',
  name: 'm',
  model: 'gpt-5-nano',
  apiKey: 'sk-test',
  baseUrl,
  maxTokens: 128000,
  apiType: 'openai-responses',
  ...overrides
})

const drain = async (iterable: AsyncIterable<unknown>): Promise<unknown[]> => {
  const out: unknown[] = []
  for await (const item of iterable) out.push(item)
  return out
}

/** An aborted call must settle: fails the case (instead of hanging) when it does not within 5 s. */
const within = <T>(promise: Promise<T>, what: string): Promise<T> =>
  Promise.race([
    promise,
    new Promise<T>((_resolve, reject) => {
      setTimeout(() => reject(new assert.AssertionError({ message: `${what} did not settle within 5 s of the abort` })), 5000).unref()
    })
  ])

const until = async (condition: () => boolean, what: string): Promise<void> => {
  const deadline = Date.now() + 5000
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`)
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

const main = async () => {
  await runCase('registration: frozen descriptor + behaviour, stateless defaults, own transport', () => {
    assert.ok(Object.isFrozen(OPENAI_RESPONSES_REGISTRATION))
    assert.equal(OPENAI_RESPONSES_REGISTRATION.apiType, 'openai-responses')
    assert.equal(OPENAI_RESPONSES_REGISTRATION.adapterVersion, OPENAI_RESPONSES_ADAPTER_VERSION)
    assert.equal(OPENAI_RESPONSES_REGISTRATION.createTransport, createOpenAIResponsesTransport)
    assert.deepEqual(OPENAI_RESPONSES_REGISTRATION.defaultCapabilities, OPENAI_RESPONSES_DESCRIPTOR.defaultCapabilities)
    assert.equal(OPENAI_RESPONSES_DESCRIPTOR.defaultCapabilities.midHistorySystem, 'allowed')
    for (const name of ['imageInput', 'nativeReasoningReplay'] as const) {
      assert.equal(OPENAI_RESPONSES_DESCRIPTOR.defaultCapabilities[name], 'unknown', name)
    }
    // no summary capability: the adapter asks for summaries (a summary in the request parameters is sent instead)
    assert.deepEqual(Object.keys(OPENAI_RESPONSES_DESCRIPTOR.defaultCapabilities).sort(), [
      'imageInput',
      'midHistorySystem',
      'nativeReasoningReplay'
    ])
    assert.equal(OPENAI_RESPONSES_ADAPTER_VERSION, 'openai-responses/4')
    assert.equal('probeEvidence' in OPENAI_RESPONSES_REGISTRATION, false, 'no model probe')
  })

  await runCase('body: a free-form reasoning call is stateless and asks for encrypted reasoning', () => {
    const p = prepare(history())
    const body = buildResponsesBody(p)
    assert.deepEqual(Object.keys(body).sort(), ['include', 'input', 'model', 'reasoning', 'store', 'stream', 'tools'])
    assert.equal(body.model, 'gpt-5-nano')
    assert.equal(body.store, false)
    assert.equal(body.stream, true)
    assert.deepEqual(body.include, ['reasoning.encrypted_content'])
    assert.deepEqual(body.reasoning, { effort: 'medium', summary: 'auto' })
    assert.deepEqual(body.tools, [
      { type: 'function', name: 'get_weather', description: 'Get the weather for a city.', parameters: WEATHER.function.parameters, strict: false }
    ])
    assert.notEqual((body.tools as any)[0].parameters, p.tools[0].function.parameters, 'the body never aliases the prepared tools')
    assert.deepEqual(body.input, [
      { type: 'message', role: 'system', content: 'You are GyShell.' },
      { type: 'message', role: 'user', content: 'Weather in Paris?' }
    ])
  })

  await runCase('body: output cap and reasoning controls follow the target; no call sends a temperature', () => {
    const capped = (maxOutputTokens: number) => buildResponsesBody(prepare(history(), { t: target(REASONING, { maxOutputTokens }) }))
    assert.equal(capped(5).max_output_tokens, RESPONSES_MIN_OUTPUT_TOKENS, 'raised to the API minimum')
    assert.equal(capped(16).max_output_tokens, 16)
    assert.equal(capped(4000).max_output_tokens, 4000)
    assert.equal('max_output_tokens' in buildResponsesBody(prepare(history())), false, 'no cap: the provider decides')

    // GyShell sends no temperature of its own (one set in the request parameters is added by the client's fetch)
    const calls = {
      main: prepare(history()),
      thinkingPass: prepare(history(), { role: 'thinking' }),
      decision: prepare(history(), { callSite: 'guard_task_completion', role: 'thinking', tools: [toolNamed('decide')] })
    }
    for (const [name, p] of Object.entries(calls)) assert.equal('temperature' in buildResponsesBody(p), false, name)

    const plainModel = buildResponsesBody(prepare(history(), { t: target({}, {}, null) }))
    assert.equal('reasoning' in plainModel, false)
    assert.equal('include' in plainModel, false)
    const noReplay = buildResponsesBody(prepare(history(), { t: target({}) }))
    assert.deepEqual(noReplay.reasoning, { effort: 'medium', summary: 'auto' }, 'a summary whatever the replay switch')
    assert.equal('include' in noReplay, false, 'no encrypted reasoning without replay capability')
    // a summary state left in stored capabilities (normalization drops it) changes nothing
    const legacyOff = buildResponsesBody(prepare(history(), { t: target({ ...REASONING, reasoningSummary: 'forbidden' } as unknown as Partial<ModelCapabilityStates>) }))
    assert.deepEqual(legacyOff.reasoning, { effort: 'medium', summary: 'auto' })
    assert.deepEqual(legacyOff.include, ['reasoning.encrypted_content'])
    const thinkingPass = buildResponsesBody(calls.thinkingPass)
    assert.deepEqual(thinkingPass.reasoning, { effort: 'medium', summary: 'auto' }, 'every free-form call that reasons')
    const offCall = buildResponsesBody(prepare(history(), { effort: 'off' }))
    assert.deepEqual(offCall.reasoning, { effort: 'none' }, 'no summary at off')
    const forbidden = buildResponsesBody(prepare(history(), { t: target({ ...REASONING, nativeReasoningReplay: 'forbidden' }) }))
    assert.equal('include' in forbidden, false)
    for (const body of [plainModel, noReplay, legacyOff, forbidden]) {
      for (const key of ['previous_response_id', 'conversation', 'prompt_cache_key', 'parallel_tool_calls', 'instructions', 'background', 'tool_choice', 'text']) {
        assert.equal(key in body, false, key)
      }
      assert.equal(body.store, false)
    }
  })

  await runCase('body: a decision sends its one tool without tool_choice or text format, the role effort without a summary, no include', () => {
    const decide = toolNamed('decision_task_completion')
    const p = prepare(history(), { callSite: 'guard_task_completion', role: 'thinking', tools: [decide] })
    assert.equal(p.policy.tools, 'decision')
    assert.deepEqual(p.policy.reasoning, { effort: 'medium', value: 'medium' }, 'the model default: the role has no effort')
    const body = buildResponsesBody(p)
    assert.deepEqual(Object.keys(body).sort(), ['input', 'model', 'reasoning', 'store', 'stream', 'tools'])
    assert.deepEqual(body.reasoning, { effort: 'medium' })
    assert.deepEqual(body.tools, [
      { type: 'function', name: 'decision_task_completion', description: 'Get the weather for a city.', parameters: WEATHER.function.parameters, strict: false }
    ])
    const offBody = buildResponsesBody(prepare(history(), { callSite: 'guard_task_completion', role: 'thinking', tools: [decide], effort: 'off' }))
    assert.deepEqual(offBody.reasoning, { effort: 'none' }, 'a role at off')
    const compaction = prepare(history(), { callSite: 'compaction', role: 'compaction', tools: [toolNamed('decision_compaction')] })
    const compactionBody = buildResponsesBody(compaction)
    assert.deepEqual(compactionBody.reasoning, { effort: 'medium' }, 'decisions never ask for a summary')
    for (const decisionBody of [body, offBody, compactionBody]) {
      for (const key of ['tool_choice', 'text', 'include', 'parallel_tool_calls', 'previous_response_id']) {
        assert.equal(key in decisionBody, false, key)
      }
      assert.equal(decisionBody.store, false)
      assert.equal(decisionBody.stream, true)
    }
    assert.throws(
      () => prepare(history(), { callSite: 'guard_task_completion', role: 'thinking', tools: [decide, toolNamed('other')] }),
      (error: unknown) => error instanceof TargetProjectionError && error.code === 'tool_policy_violation',
      'a decision sends exactly one tool'
    )
  })

  await runCase('input projection: every message kind in transcript order; unsupported content is refused', () => {
    const messages: BaseMessage[] = [
      new SystemMessage('sys'),
      new HumanMessage({
        content: [
          { type: 'text', text: 'look' },
          { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA', detail: 'high' } },
          { type: 'image_url', image_url: 'https://example.com/y.png' }
        ]
      }),
      new AIMessage({ content: 'Reading.', tool_calls: [{ id: 'c1', name: 'get_weather', args: { city: 'Paris' }, type: 'tool_call' }] }),
      new ToolMessage({ content: [{ type: 'text', text: 'sunny' }], tool_call_id: 'c1' }),
      new SystemMessage('mid-history note'),
      new AIMessage({ content: [{ type: 'text', text: 'Done' }, { type: 'output_text', text: '.' }] as any }),
      new AIMessage({ content: '', tool_calls: [{ id: 'c2', name: 'get_weather', args: {}, type: 'tool_call' }] })
    ]
    assert.deepEqual(projectInput({ messages, nativeReplay: [] }), [
      { type: 'message', role: 'system', content: 'sys' },
      {
        type: 'message',
        role: 'user',
        content: [
          { type: 'input_text', text: 'look' },
          { type: 'input_image', image_url: 'data:image/png;base64,AAAA', detail: 'high' },
          { type: 'input_image', image_url: 'https://example.com/y.png', detail: 'auto' }
        ]
      },
      { type: 'message', role: 'assistant', content: 'Reading.' },
      { type: 'function_call', call_id: 'c1', name: 'get_weather', arguments: '{"city":"Paris"}' },
      { type: 'function_call_output', call_id: 'c1', output: 'sunny' },
      { type: 'message', role: 'system', content: 'mid-history note' },
      { type: 'message', role: 'assistant', content: 'Done.' },
      { type: 'function_call', call_id: 'c2', name: 'get_weather', arguments: '{}' }
    ])
    const refuses = (message: BaseMessage, pattern: RegExp) =>
      assert.throws(
        () => projectInput({ messages: [message], nativeReplay: [] }),
        (error: unknown) => error instanceof TargetProjectionError && error.code === 'unsupported_content' && pattern.test(error.message)
      )
    refuses(new SystemMessage({ content: [{ type: 'image_url', image_url: { url: 'x' } }] }), /system message has a image_url block/)
    refuses(new HumanMessage({ content: [{ type: 'image_url', image_url: { url: '' } }] }), /image block has no url/)
    refuses(new HumanMessage({ content: [{ type: 'file', data: 'x' }] as any }), /user message has a file block/)
    refuses(new AIMessage({ content: [{ type: 'image_url', image_url: { url: 'x' } }] as any }), /assistant message has a image_url block/)
    refuses(new ToolMessage({ content: [{ type: 'image_url', image_url: { url: 'x' } }] as any, tool_call_id: 'c' }), /tool message has a image_url block/)
    refuses(new ToolMessage({ content: 'x', tool_call_id: '' }), /tool result without a call id/)
  })

  await runCase('decoder: a reasoning tool turn streams reasoning, text, call identity, arguments, then usage', () => {
    const events = turnEvents()
    const { decoder, deltas } = decodeAll(prepare(history()), events)
    assert.deepEqual(
      deltas.map((delta) => delta.body.type),
      ['reasoning_delta', 'reasoning_delta', 'text_delta', 'text_delta', 'tool_call_delta', 'tool_call_delta', 'tool_call_delta', 'usage']
    )
    assert.deepEqual(
      deltas.slice(4, 7).map((delta) => (delta.body as any).toolCalls),
      [[{ index: 0, wireCallId: 'call_1', wireToolName: 'get_weather' }], [{ index: 0, argsDelta: '{"city":' }], [{ index: 0, argsDelta: '"Paris"}' }]]
    )
    assert.deepEqual((deltas[7].body as any).usage, { inputTokens: 61, outputTokens: 206, totalTokens: 267, reasoningTokens: 128, cachedInputTokens: 0 })
    assert.equal(decoder.reasoningText, SUMMARY)
    assert.equal(decoder.partialText, TEXT)
    assert.equal(decoder.modelName, 'gpt-5-nano')
    assert.equal(decoder.rawChunks.length, events.length)
    assert.equal(JSON.stringify(decoder.rawChunks).includes(ENCRYPTED), false, 'raw chunks never hold encrypted reasoning')
    assert.ok(JSON.stringify(decoder.rawChunks).includes('[omitted]'))
    assert.equal(decoder.ignoredEvents + decoder.duplicateEvents + decoder.lateEvents, 0)
    assert.deepEqual(decoder.flush(), [])
  })

  await runCase('decoder: deltas, done values only, or the terminal output alone yield the same turn (metamorphic)', async () => {
    const p = prepare(history())
    const full = turnEvents()
    const doneOnly = full.filter((event) => !String(event.type).endsWith('.delta'))
    const terminalOnly = full.filter((event) => event.type === 'response.created' || event.type === 'response.completed')
    const results = await Promise.all([full, doneOnly, terminalOnly].map((events) => resultOf(p, events)))
    for (const result of results) {
      assert.equal(result.message.content, TEXT)
      assert.deepEqual(result.message.tool_calls, [{ type: 'tool_call', id: 'call_1', name: 'get_weather', args: { city: 'Paris' } }])
      assert.equal(result.reasoningText, SUMMARY)
      assert.deepEqual(result.sidecars, results[0].sidecars)
    }
    assert.deepEqual(
      decodeAll(p, doneOnly).deltas.map((delta) => delta.body.type),
      ['reasoning_delta', 'text_delta', 'tool_call_delta', 'tool_call_delta', 'usage']
    )
    // a reasoning text item (content parts, not a summary) is readable reasoning too
    const contentEvents = [
      { type: 'response.output_item.added', output_index: 0, item: { id: 'rs_1', type: 'reasoning', summary: [] } },
      { type: 'response.reasoning_text.delta', item_id: 'rs_1', output_index: 0, content_index: 0, delta: 'step one' },
      { type: 'response.reasoning_text.done', item_id: 'rs_1', output_index: 0, content_index: 0, text: 'step one, two' }
    ]
    const decoded = decodeAll(p, contentEvents)
    assert.equal(decoded.decoder.reasoningText, 'step one, two')
    // separate summary parts read as paragraphs
    const parts = decodeAll(p, [
      { type: 'response.output_item.added', output_index: 0, item: { id: 'rs_1', type: 'reasoning', summary: [] } },
      { type: 'response.reasoning_summary_text.delta', item_id: 'rs_1', output_index: 0, summary_index: 0, delta: 'A' },
      { type: 'response.reasoning_summary_text.delta', item_id: 'rs_1', output_index: 0, summary_index: 1, delta: 'B' }
    ])
    assert.equal(parts.decoder.reasoningText, 'A\n\nB')
  })

  await runCase('decoder: rewritten values and changed item identities fail as stream conflicts', () => {
    const p = prepare(history())
    const mutate = (type: string, change: (event: Record<string, any>) => Record<string, any>) =>
      turnEvents().map((event) => (event.type === type ? change(event) : event))
    const conflicts = (events: unknown[]) => assert.throws(() => decodeAll(p, events), isIntegrity('conflict'))
    conflicts(mutate('response.output_text.done', (event) => ({ ...event, text: 'Something else' })))
    conflicts(mutate('response.function_call_arguments.done', (event) => ({ ...event, arguments: '{"city":"Rome"}' })))
    conflicts(mutate('response.reasoning_summary_text.done', (event) => ({ ...event, text: 'other' })))
    const done = turnEvents().filter((event) => event.type === 'response.output_item.done')
    const events = turnEvents()
    const at = events.indexOf(events.find((event) => event.type === 'response.output_item.done' && event.item.type === 'function_call') as any)
    conflicts([...events.slice(0, at), { ...done[2], item: { ...done[2].item, call_id: 'call_2' } }])
    conflicts([...events.slice(0, at), { ...done[2], item: { ...done[2].item, name: 'other_tool' } }])
    conflicts([...events.slice(0, at), { ...done[2], item: { ...done[2].item, type: 'message', content: [] } }])
  })

  await runCase('decoder: an item id names one output item and a call id one call; duplicates fail as conflicts', async () => {
    const p = prepare(history())
    const fails = (events: unknown[], pattern: RegExp) => assert.throws(() => decodeAll(p, events), isIntegrity('conflict', pattern), String(pattern))
    /** the events with every occurrence of the JSON string `from` replaced by `to` */
    const renamed = (events: unknown[], from: string, to: string) => JSON.parse(JSON.stringify(events).split(JSON.stringify(from)).join(JSON.stringify(to)))
    const ROME: CallSpec = { id: 'call_2', name: 'get_weather', args: ['{"city":"Rome"}'] }
    const two = turnEvents({ calls: [WEATHER_CALL, ROME] })
    // control: distinct item ids and call ids decode and assemble into two calls
    const result = await resultOf(p, two)
    assert.deepEqual(result.message.tool_calls?.map((call) => [call.id, call.args]), [['call_1', { city: 'Paris' }], ['call_2', { city: 'Rome' }]])
    // the second call item reuses the first call's item id (the reviewer's repro persisted both into one replay)
    fails(renamed(two, 'fc_1_1', 'fc_1'), /output items 2 and 3 share id fc_1/)
    // a message item reusing the reasoning item's id
    fails(renamed(turnEvents(), 'msg_1', 'rs_1'), /output items 0 and 1 share id rs_1/)
    // two calls under one call id: a function_call_output answers one call
    fails(turnEvents({ calls: [WEATHER_CALL, { ...ROME, id: 'call_1' }] }), /output items 2 and 3 share call id call_1/)
    fails(turnEvents({ calls: [WEATHER_CALL, { ...ROME, id: 'call_1', name: 'get_time' }] }), /share call id call_1/)
    // an item that repeats its own id and call id (added, then done) is the same item, not a duplicate
    assert.equal(two.filter((event) => event.item?.id === 'fc_1').length, 2)
  })

  await runCase('decoder: sequence numbers drop exact duplicates and refuse rewrites and regressions', () => {
    const p = prepare(history())
    const events = turnEvents()
    const reference = decodeAll(p, events)
    let duplicated = reference
    assert.doesNotThrow(() => {
      duplicated = decodeAll(p, [...events.slice(0, 6), events[5], events[3], ...events.slice(6)])
    }, 'an exact duplicate is not a rewrite')
    assert.equal(duplicated.decoder.duplicateEvents, 2)
    assert.deepEqual(duplicated.deltas, reference.deltas)
    assert.throws(() => decodeAll(p, [...events.slice(0, 6), { ...events[5], delta: 'changed' }]), isIntegrity('conflict'))
    assert.throws(() => decodeAll(p, [...events.slice(0, 5), events[6], events[5]]), isIntegrity('conflict'))
    for (const seq of [-1, 1.5, '3']) {
      assert.throws(() => decodeAll(p, [{ ...events[0], sequence_number: seq }]), isIntegrity('malformed'), String(seq))
    }
    const unnumbered = decodeAll(
      p,
      events.map(({ sequence_number: _seq, ...event }) => event)
    )
    assert.deepEqual(unnumbered.deltas, reference.deltas, 'gateways without sequence numbers decode the same')
    for (const chunk of [null, 'x', 3, {}, { type: 7 }]) {
      assert.throws(() => new ResponsesStreamDecoder(p).decode(chunk), isIntegrity('malformed'))
    }
    const late = decodeAll(p, [...events, { type: 'response.output_text.delta', output_index: 1, content_index: 0, delta: 'late' }])
    assert.equal(late.decoder.lateEvents, 1)
    assert.equal(late.decoder.partialText, TEXT)
    const ignored = decodeAll(p, [
      ...events.slice(0, -1),
      { type: 'response.output_text.annotation.added', output_index: 1, content_index: 0, annotation: {} },
      events[events.length - 1]
    ])
    assert.equal(ignored.decoder.ignoredEvents, 1)
    assert.throws(
      () => decodeAll(p, [{ type: 'response.output_text.delta', content_index: 0, delta: 'x' }]),
      isIntegrity('malformed'),
      'an event that names no output item'
    )
  })

  await runCase('decoder: provider failures inside the stream carry the provider code and its HTTP-equivalent status', () => {
    const p = prepare(history())
    const head = turnEvents().slice(0, 3)
    const failedWith = (error: unknown) => ({ type: 'response.failed', response: { id: 'r', status: 'failed', error } })
    const thrown = (event: unknown): ResponsesStreamError => {
      try {
        decodeAll(p, [...head, event])
      } catch (error) {
        assert.ok(error instanceof ResponsesStreamError)
        return error
      }
      assert.fail('the stream failure was not raised')
    }
    const server = thrown(failedWith({ code: 'server_error', message: 'The server had an error' }))
    assert.equal(server.status, 500)
    assert.equal(server.code, 'server_error')
    assert.equal(server.message, 'The server had an error')
    assert.equal(thrown({ type: 'error', code: 'rate_limit_exceeded', message: 'Slow down', param: null }).status, 429)
    assert.equal(thrown(failedWith({ code: 503, message: 'x' })).status, 503)
    const unknown = thrown(failedWith({ code: 'weird_code', message: 'x' }))
    assert.equal(unknown.status, undefined)
    assert.equal(unknown.code, 'weird_code')
    const unsafe = thrown(failedWith({ code: 'has space', message: 'x' }))
    assert.equal(unsafe.code, undefined, 'only safe tokens become codes')
    assert.equal(unsafe.error.code, 'has space')
    assert.equal(thrown(failedWith({ code: 'constructor', message: 'x' })).status, undefined, 'no prototype lookups')
    assert.equal(thrown(failedWith(null)).message, 'The provider reported that the response failed.')
    assert.equal(thrown({ type: 'error' }).message, 'The provider reported an error in the response stream.')

    const kind = (code: string) => OPENAI_RESPONSES_REGISTRATION.classifyError(thrown(failedWith({ code, message: 'm' })), STREAMING)
    assert.deepEqual([kind('server_error').kind, kind('server_error').retryable], ['server', true])
    assert.deepEqual([kind('rate_limit_exceeded').kind, kind('rate_limit_exceeded').retryable], ['rate_limit', true])
    assert.deepEqual([kind('insufficient_quota').kind, kind('insufficient_quota').retryable], ['rate_limit', false])
    assert.deepEqual([kind('invalid_prompt').kind, kind('invalid_prompt').retryable], ['invalid_request', false])
    assert.equal(kind('context_length_exceeded').kind, 'context_window')
  })

  await runCase('classification: a status-less SDK error with an in-stream code classifies like the decoded event', () => {
    for (const code of ['server_error', 'rate_limit_exceeded', 'insufficient_quota', 'invalid_prompt', 'context_length_exceeded', 'server_is_overloaded']) {
      // the openai SDK's APIError for an `event: error` frame: no status, the frame as `error`, its code as `code`
      const sdk = Object.assign(new Error('m'), { status: undefined, code, error: { type: 'error', code, message: 'm' } })
      const decoded = new ResponsesStreamError({ code, message: 'm' }, 'm')
      assert.deepEqual(
        OPENAI_RESPONSES_REGISTRATION.classifyError(sdk, STREAMING),
        OPENAI_RESPONSES_REGISTRATION.classifyError(decoded, STREAMING),
        code
      )
    }
    // everything else is the shared classification
    const http500 = Object.assign(new Error('x'), { status: 500, code: 'insufficient_quota' })
    assert.deepEqual(OPENAI_RESPONSES_REGISTRATION.classifyError(http500, STREAMING), classifyModelError(http500, STREAMING))
    const plain = Object.assign(new Error('x'), { code: 'weird_code' })
    assert.deepEqual(OPENAI_RESPONSES_REGISTRATION.classifyError(plain, STREAMING), classifyModelError(plain, STREAMING))
    const aborted = Object.assign(new Error('x'), { code: 'insufficient_quota' })
    assert.equal(OPENAI_RESPONSES_REGISTRATION.classifyError(aborted, { stage: 'streaming', aborted: true }).kind, 'abort')
  })

  await runCase('usage normalization reads Responses usage and drops garbage', () => {
    assert.deepEqual(normalizeResponsesUsage(USAGE), { inputTokens: 61, outputTokens: 206, totalTokens: 267, reasoningTokens: 128, cachedInputTokens: 0 })
    assert.deepEqual(normalizeResponsesUsage({ input_tokens: 3 }), { inputTokens: 3 })
    assert.equal(normalizeResponsesUsage({ input_tokens: -1, output_tokens: Number.NaN, total_tokens: '9' }), undefined)
    for (const garbage of [undefined, null, 3, 'x', [1]]) assert.equal(normalizeResponsesUsage(garbage), undefined)
  })

  await runCase('assembly: a completed reasoning tool turn -> app-identity message, usage, one bound opaque sidecar', async () => {
    const p = prepare(history())
    const result = await resultOf(p, turnEvents())
    const message = result.message as AIMessage
    assert.equal(message.content, TEXT)
    assert.deepEqual(message.tool_calls, [{ type: 'tool_call', id: 'call_1', name: 'get_weather', args: { city: 'Paris' } }])
    assert.deepEqual(message.invalid_tool_calls, [])
    assert.deepEqual(message.usage_metadata, {
      input_tokens: 61,
      output_tokens: 206,
      total_tokens: 267,
      input_token_details: { cache_read: 0 },
      output_token_details: { reasoning: 128 }
    })
    assert.equal(message.response_metadata.model_name, 'gpt-5-nano')
    assert.equal(message.response_metadata.status, 'completed')
    assert.equal(result.reasoningText, SUMMARY)
    assert.deepEqual(result.stop, { reason: 'tool_calls' })
    assert.deepEqual(result.usage, { inputTokens: 61, outputTokens: 206, totalTokens: 267, reasoningTokens: 128, cachedInputTokens: 0 })
    assert.equal(result.requestFingerprint, p.requestFingerprint)

    const [draft] = result.sidecars
    assert.equal(result.sidecars.length, 1)
    assert.equal(draft.kind, 'openai-responses.items')
    assert.equal(draft.redaction, 'opaque')
    assert.equal(draft.targetFingerprint, p.target.targetFingerprint)
    assert.equal(draft.replayKey, p.replayKey)
    assert.equal(draft.prefixDigest, computePrefixDigests(p)[p.messages.length], 'bound to the whole request it answered')
    assert.equal(draft.contentHash, messageContentHash(message))
    assert.deepEqual(draft.payload, {
      items: [
        { type: 'reasoning', id: 'rs_1', summary: [{ type: 'summary_text', text: SUMMARY }], encrypted_content: ENCRYPTED, format: 'openai-responses-v1' },
        { type: 'message', id: 'msg_1', textLength: TEXT.length },
        { type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'get_weather' }
      ]
    })
    assert.ok(validateSidecarDraft(draft).ok)
    assert.equal(JSON.stringify(result.rawChunks).includes(ENCRYPTED), false)
    assert.equal(JSON.stringify(message).includes(ENCRYPTED), false, 'the message never carries opaque material')

    const textOnly = await resultOf(p, turnEvents({ reasoning: false, calls: [] }))
    assert.deepEqual(textOnly.stop, { reason: 'stop' })
    assert.deepEqual(textOnly.sidecars, [], 'nothing to replay without reasoning')
  })

  await runCase('assembly: no sidecar when the turn could not be replayed exactly', async () => {
    const p = prepare(history())
    const none = async (events: unknown[], prepared = p) => assert.deepEqual((await resultOf(prepared, events)).sidecars, [])
    await none(turnEvents(), prepare(history(), { t: target({}) }))
    await none(turnEvents({ encrypted: null }))
    const incomplete = await resultOf(p, turnEvents({ terminal: 'incomplete' }))
    assert.deepEqual(incomplete.stop, { reason: 'max_output_tokens' })
    assert.equal(incomplete.message.response_metadata.incomplete_reason, 'max_output_tokens')
    assert.deepEqual(incomplete.sidecars, [])

    const broken = await resultOf(p, turnEvents({ calls: [{ id: 'call_1', name: 'get_weather', args: ['{"city":'] }] }))
    assert.deepEqual(broken.message.tool_calls, [])
    assert.equal((broken.message as AIMessage).invalid_tool_calls?.length, 1)
    assert.match(String((broken.message as AIMessage).invalid_tool_calls?.[0].error), /not valid JSON/)
    assert.deepEqual(broken.stop, { reason: 'tool_calls' })
    assert.deepEqual(broken.sidecars, [])
    const arrayArgs = await resultOf(p, turnEvents({ calls: [{ id: 'call_1', name: 'get_weather', args: ['[1]'] }] }))
    assert.match(String((arrayArgs.message as AIMessage).invalid_tool_calls?.[0].error), /not a JSON object/)

    const events = turnEvents()
    const last = events.length - 1
    const builtIn = { type: 'response.output_item.added', output_index: 9, item: { id: 'ws_1', type: 'web_search_call', status: 'completed' } }
    await none([...events.slice(0, last), builtIn, events[last]])
    const refusal = { type: 'response.refusal.delta', item_id: 'msg_1', output_index: 1, content_index: 1, delta: 'no' }
    await none([...events.slice(0, last), refusal, events[last]])
    await none(
      events.map((event) =>
        event.type === 'response.output_item.done' && event.item.type === 'message' ? { ...event, item: { ...event.item, id: 'msg_2' } } : event
      )
    )
    const terminal = events[last]
    const anonymous = {
      ...terminal,
      response: { ...terminal.response, output: terminal.response.output.map((item: any) => (item.type === 'message' ? { ...item, id: undefined } : item)) }
    }
    await none([events[0], anonymous])
  })

  await runCase('assembly failures: no terminal, empty output, foreign decoder', async () => {
    const p = prepare(history())
    const cut = await assemble(p, decodeAll(p, turnEvents({ terminal: null })).decoder)
    assert.equal(cut.ok, false)
    assert.ok(!cut.ok && isIntegrity('malformed')(cut.error))
    assert.equal(!cut.ok && (cut.partial?.message as AIMessage).content, TEXT)
    assert.deepEqual(!cut.ok && cut.partial?.message?.tool_calls?.map((call) => call.id), ['call_1'], 'a finished call survives')

    const events = turnEvents()
    const firstArgs = events.findIndex((event) => event.type === 'response.function_call_arguments.delta')
    const allArgs = events.findIndex((event) => event.type === 'response.function_call_arguments.done')
    for (const end of [firstArgs + 1, allArgs]) {
      const interrupted = decodeAll(p, events.slice(0, end)).decoder.partial()
      assert.equal(interrupted.partialText, TEXT)
      assert.deepEqual(interrupted.message?.tool_calls, [], 'an unfinished call is never kept, even with complete JSON so far')
      assert.deepEqual((interrupted.message as AIMessage).invalid_tool_calls, [], 'nor reported as invalid: it may still have finished')
      assert.equal(interrupted.reasoningText, SUMMARY)
    }
    assert.equal(new ResponsesStreamDecoder(p).partial().message, null)

    const empty = await assemble(p, decodeAll(p, turnEvents({ text: [], calls: [] })).decoder)
    assert.ok(!empty.ok && isGateError('empty_response')(empty.error))
    assert.match(String(!empty.ok && (empty.error as Error).message), /status=completed\)/)
    const emptyIncomplete = await assemble(p, decodeAll(p, turnEvents({ text: [], calls: [], terminal: 'incomplete' })).decoder)
    assert.match(String(!emptyIncomplete.ok && (emptyIncomplete.error as Error).message), /status=incomplete, reason=max_output_tokens/)

    const foreign: StreamDecoder = { decode: () => [], flush: () => [], partial: () => ({ message: null, rawChunks: [], partialText: '', reasoningText: '' }) }
    const outcome = await assemble(p, foreign)
    assert.ok(!outcome.ok && isGateError('invalid_transport')(outcome.error))
  })

  await runCase('replay: the same target gets its stored items back, with the current text and arguments', async () => {
    const r1 = await resultOf(prepare(history()), turnEvents())
    const record = recordOf(r1, 'a1')
    const p2 = prepare(followUp(r1))
    assert.deepEqual(p2.messageIds, ['s0', 'u1', 'a1', 't1'])
    const projection = OPENAI_RESPONSES_REGISTRATION.projectReplay(p2, [record])
    assert.equal(projection.injected, 1)
    assert.deepEqual(projection.skipped, [])
    for (const key of ['target', 'policy', 'messages', 'tools'] as const) assert.equal(projection.prepared[key], p2[key], key)
    assert.deepEqual(projection.prepared.nativeReplay.map((entry) => [entry.messageIndex, entry.sidecarId]), [[2, 'sc1']])
    const replayed = withNativeReplay(p2, projection.prepared.nativeReplay)
    assert.notEqual(replayed.requestFingerprint, p2.requestFingerprint)
    assert.deepEqual(buildResponsesBody(replayed).input, [
      { type: 'message', role: 'system', content: 'You are GyShell.' },
      { type: 'message', role: 'user', content: 'Weather in Paris?' },
      { type: 'reasoning', id: 'rs_1', summary: [{ type: 'summary_text', text: SUMMARY }], encrypted_content: ENCRYPTED, format: 'openai-responses-v1' },
      {
        type: 'message',
        role: 'assistant',
        id: 'msg_1',
        status: 'completed',
        content: [{ type: 'output_text', text: TEXT, annotations: [] }]
      },
      { type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'get_weather', arguments: '{"city":"Paris"}', status: 'completed' },
      { type: 'function_call_output', call_id: 'call_1', output: 'Sunny, 21 C' }
    ])
    assert.deepEqual((buildResponsesBody(p2).input as unknown[]).slice(2, 4), [
      { type: 'message', role: 'assistant', content: TEXT },
      { type: 'function_call', call_id: 'call_1', name: 'get_weather', arguments: '{"city":"Paris"}' }
    ])

    // the reply to the replayed request binds to the same prefix chain, so both turns replay on the next request
    const r2 = await resultOf(replayed, turnEvents({ calls: [], text: ['It is sunny.'], ids: '2' }))
    const p3 = prepare([...followUp(r1), committed(r2, 'a2'), withId(new HumanMessage('Thanks'), 'u2')])
    const both = OPENAI_RESPONSES_REGISTRATION.projectReplay(p3, [recordOf(r2, 'a2', 'sc2'), record])
    assert.equal(both.injected, 2)
    assert.deepEqual(both.prepared.nativeReplay.map((entry) => [entry.messageIndex, entry.sidecarId]).sort(), [[2, 'sc1'], [4, 'sc2']])
    const input = buildResponsesBody(withNativeReplay(p3, both.prepared.nativeReplay)).input as Array<Record<string, unknown>>
    assert.deepEqual(input.map((item) => item.id ?? item.type), ['message', 'message', 'rs_1', 'msg_1', 'fc_1', 'function_call_output', 'rs_2', 'msg_2', 'message'])
  })

  await runCase('replay: several message items keep their own text slice and phase; the full encrypted item wins', async () => {
    const reasoning = { id: 'rs_9', type: 'reasoning', summary: [], encrypted_content: ENCRYPTED }
    const commentary = { id: 'msg_a', type: 'message', role: 'assistant', status: 'completed', phase: 'commentary', content: [{ type: 'output_text', text: 'Part one. ', annotations: [] }] }
    const answer = { id: 'msg_b', type: 'message', role: 'assistant', status: 'completed', phase: 'final_answer', content: [{ type: 'output_text', text: 'Part two.', annotations: [] }] }
    const events = [
      { type: 'response.output_item.added', output_index: 0, item: { ...reasoning, encrypted_content: 'gAAAA-partial' } },
      { type: 'response.output_item.done', output_index: 0, item: reasoning },
      { type: 'response.completed', response: { status: 'completed', model: 'gpt-5-nano', output: [reasoning, commentary, answer], usage: USAGE } }
    ]
    const r1 = await resultOf(prepare(history()), events)
    assert.equal(r1.message.content, 'Part one. Part two.')
    assert.deepEqual((r1.sidecars[0].payload as any).items, [
      { type: 'reasoning', id: 'rs_9', summary: [], encrypted_content: ENCRYPTED },
      { type: 'message', id: 'msg_a', phase: 'commentary', textLength: 10 },
      { type: 'message', id: 'msg_b', phase: 'final_answer', textLength: 9 }
    ])
    const p2 = prepare([...history(), committed(r1, 'a1'), withId(new HumanMessage('More?'), 'u2')])
    const projection = OPENAI_RESPONSES_REGISTRATION.projectReplay(p2, [recordOf(r1, 'a1')])
    assert.equal(projection.injected, 1)
    const input = buildResponsesBody(withNativeReplay(p2, projection.prepared.nativeReplay)).input as unknown[]
    assert.deepEqual(input.slice(2, 5), [
      { type: 'reasoning', id: 'rs_9', summary: [], encrypted_content: ENCRYPTED },
      { type: 'message', role: 'assistant', id: 'msg_a', status: 'completed', content: [{ type: 'output_text', text: 'Part one. ', annotations: [] }], phase: 'commentary' },
      { type: 'message', role: 'assistant', id: 'msg_b', status: 'completed', content: [{ type: 'output_text', text: 'Part two.', annotations: [] }], phase: 'final_answer' }
    ])
  })

  await runCase('replay gate: every binding mismatch is skipped with its reason and the message goes out plain', async () => {
    const r1 = await resultOf(prepare(history()), turnEvents())
    const record = recordOf(r1, 'a1')
    const check = (p: PreparedRequest, records: NativeSidecarRecord[], expected: string[]) => {
      const projection = OPENAI_RESPONSES_REGISTRATION.projectReplay(p, records)
      assert.equal(projection.injected, 0)
      assert.deepEqual(projection.skipped.map((item) => item.reason), expected)
      assert.equal(JSON.stringify(buildResponsesBody(withNativeReplay(p, projection.prepared.nativeReplay))).includes(ENCRYPTED), false)
    }
    const withTarget = (overrides: Partial<TargetIdentity>, capabilities: Partial<ModelCapabilityStates> = REASONING) =>
      prepare(followUp(r1), { t: target(capabilities, overrides) })
    check(withTarget({ model: 'gpt-4.1-nano' }), [record], ['replay_key'])
    check(withTarget({ credentialRef: 'other-account' }), [record], ['replay_key'])
    check(withTarget({ baseUrl: 'https://proxy.example/v1' }), [record], ['replay_key'])
    check(withTarget({ provider: 'openrouter' }), [record], ['replay_key'])
    // a changed adapter version or capability keeps the replay key but is another target (its fingerprint differs)
    check(withTarget({ adapterVersion: 'openai-responses/0' }), [record], ['target'])
    check(withTarget({}, { ...REASONING, imageInput: 'allowed' }), [record], ['target'])
    check(withTarget({}, { ...REASONING, nativeReasoningReplay: 'forbidden' }), [record], ['capability'])
    check(prepare(followUp(r1, 'Weather in Rome?')), [record], ['prefix'])
    check(prepare(followUp(r1), { tools: [WEATHER, toolNamed('read_file')] }), [record], ['prefix'])

    const edited = (message: AIMessage) => {
      const messages = followUp(r1)
      messages[2] = withId(message, 'a1')
      return prepare(messages)
    }
    check(edited(new AIMessage({ content: 'Edited.', tool_calls: r1.message.tool_calls })), [record], ['content'])
    check(edited(new AIMessage({ content: TEXT, tool_calls: [{ ...r1.message.tool_calls![0], args: { city: 'Rome' } }] })), [record], ['content'])

    const p2 = prepare(followUp(r1))
    check(p2, [record, { ...record, sidecarId: 'sc2' }], ['duplicate', 'duplicate'])
    check(p2, [{ ...record, messageId: 'zz' }], ['unmatched'])
    check(p2, [{ ...record, messageId: 'u1' }], ['unmatched'])
    check(p2, [{ ...record, kind: 'anthropic.thinking' } as unknown as NativeSidecarRecord], ['kind'])
    const items = (record.payload as any).items
    const withItems = (next: unknown[]) => ({ ...record, payload: { items: next } }) as NativeSidecarRecord
    check(p2, [withItems([{ ...items[0], encrypted_content: '' }, items[1], items[2]])], ['invalid'])
    check(p2, [withItems([items[0], { ...items[1], textLength: TEXT.length - 1 }, items[2]])], ['structure'])
    check(p2, [withItems([items[0], items[1]])], ['structure'])
    check(p2, [withItems([items[0], items[1], { ...items[2], call_id: 'call_9' }])], ['structure'])
    const garbage = [null, { kind: 'openai-responses.items', messageId: 'a1' }] as unknown as NativeSidecarRecord[]
    check(p2, garbage, ['kind', 'invalid'])
  })

  await runCase('replay: tool names rewritten for the wire still bind (content is compared in application identities)', async () => {
    const appName = 'mcp.weather/get'
    const tools = [toolNamed(appName)]
    const p1 = prepare(history(), { tools })
    const wireName = p1.tools[0].function.name
    assert.notEqual(wireName, appName)
    const r1 = await resultOf(p1, turnEvents({ calls: [{ id: 'call_1', name: wireName, args: ['{"city":"Paris"}'] }] }))
    assert.equal(r1.message.tool_calls?.[0].name, appName)
    const p2 = prepare(followUp(r1), { tools })
    const projection = OPENAI_RESPONSES_REGISTRATION.projectReplay(p2, [recordOf(r1, 'a1')])
    assert.equal(projection.injected, 1)
    const input = buildResponsesBody(withNativeReplay(p2, projection.prepared.nativeReplay)).input as Array<Record<string, unknown>>
    assert.deepEqual(
      input.filter((item) => item.type === 'function_call').map((item) => [item.id, item.name]),
      [['fc_1', wireName]]
    )
  })

  await runCase('decisions: one plain tool call on the streamed wire; every unusable answer is a typed failure', async () => {
    const schema = z.object({ done: z.boolean() })
    const decision = prepare(history(), { callSite: 'guard_task_completion', role: 'thinking', tools: [toolNamed('decide')] })
    assert.equal(decision.policy.tools, 'decision')
    const invocation = { schema, decisionName: 'task_completion', toolName: 'decide' }
    const controller = new AbortController()
    const decide = (events: unknown[], inv: any = invocation, bodies: Array<Record<string, unknown>> = [], signals: unknown[] = []) =>
      OPENAI_RESPONSES_REGISTRATION.invokeDecision({ prepared: decision, transport: fakeTransport(events, bodies, signals), signal: controller.signal }, inv)
    const textTurn = (text: string[]) => turnEvents({ reasoning: false, calls: [], text })
    const callOf = (args: string[], name = 'decide') => turnEvents({ text: [], calls: [{ id: 'call_x', name, args }] })

    const bodies: Array<Record<string, unknown>> = []
    const signals: unknown[] = []
    assert.deepEqual(await decide(callOf(['{"done":', 'false}']), invocation, bodies, signals), { done: false })
    assert.deepEqual(bodies[0], buildResponsesBody(decision), 'the request is the decision body')
    assert.equal('tool_choice' in bodies[0], false)
    assert.deepEqual(bodies[0].reasoning, { effort: 'medium' }, 'a decision runs at the role effort')
    assert.equal(signals[0], controller.signal)

    const two = turnEvents({
      text: [],
      calls: [
        { id: 'call_a', name: 'other', args: ['{"done":false}'] },
        { id: 'call_b', name: 'decide', args: ['{"done":true}'] }
      ]
    })
    assert.deepEqual(await decide(two), { done: true }, 'the decision tool call wins')
    assert.deepEqual(await decide(two, { ...invocation, toolName: 'missing' }), { done: false }, 'else the first call')

    await assert.rejects(decide(callOf(['{"done":'])), (error: unknown) => isGateError('invalid_output')(error) && /unusable/.test(String(error)))
    await assert.rejects(decide(textTurn(['I think yes'])), (error: unknown) => {
      assert.ok(isGateError('invalid_output')(error) && /No tool call/.test(String(error)))
      const details = (error as ModelGateError).details as Record<string, unknown>
      assert.equal(details.responseText, 'I think yes')
      assert.equal(details.modelToolName, 'decide')
      assert.equal(details.strategy, 'plain_tool_call_without_tool_choice_stream')
      return true
    })
    const refusal = [
      ...textTurn([]).slice(0, 2),
      { type: 'response.output_item.added', output_index: 0, item: { id: 'msg_1', type: 'message', content: [] } },
      { type: 'response.refusal.delta', item_id: 'msg_1', output_index: 0, content_index: 0, delta: 'I cannot.' },
      { type: 'response.completed', response: { status: 'completed', output: [] } }
    ]
    await assert.rejects(decide(refusal), (error: unknown) => isGateError('invalid_output')(error) && /No tool call/.test(String(error)), 'a refusal')
    await assert.rejects(decide(callOf(['{"done":"yes"}'])), z.ZodError, 'the schema decides')
    await assert.rejects(decide(turnEvents({ calls: [], text: [] })), isGateError('empty_response'))
    await assert.rejects(decide(turnEvents({ terminal: null, calls: [{ id: 'call_x', name: 'decide', args: ['{"done":true}'] }] })), isIntegrity('malformed'))

    await assert.rejects(OPENAI_RESPONSES_REGISTRATION.invokeDecision({ prepared: decision, transport: {} }, invocation), isGateError('invalid_transport'))
    await assert.rejects(
      decide(callOf(['{"done":true}']), { ...invocation, schema: {} }),
      (error: unknown) => isGateError('invalid_output')(error) && /cannot parse/.test(String(error))
    )
  })

  await runCase('validateCapabilities: consistent policies pass; every inconsistency is named', () => {
    const t = target()
    const policy = resolveCallPolicy({ callSite: 'guard_task_completion', role: 'thinking', backingRole: 'thinking', target: t })
    assert.equal(policy.tools, 'decision')
    assert.deepEqual(OPENAI_RESPONSES_REGISTRATION.validateCapabilities(t, policy), [])
    const names = (tt: TargetIdentity, pp: typeof policy) => OPENAI_RESPONSES_REGISTRATION.validateCapabilities(tt, pp).map((item) => item.capability)
    const chat = target({}, { apiType: 'openai-chat' }, null)
    assert.deepEqual(names(chat, { ...policy, targetFingerprint: chat.targetFingerprint }), ['policy'])
    const bare = target({}, {}, null)
    assert.deepEqual(names(bare, policy), ['policy'])
    // a decision is one plain tool call: no capability state of the target refuses the target's own policy
    assert.deepEqual(names(bare, { ...policy, targetFingerprint: bare.targetFingerprint }), [])
    // temperature is not a capability: a sampling state left in stored capabilities (normalization drops it) refuses nothing
    const legacy = target({ sampling: 'forbidden' } as unknown as Partial<ModelCapabilityStates>)
    assert.deepEqual(names(legacy, { ...policy, targetFingerprint: legacy.targetFingerprint }), [])
  })

  await runCase('transport shape checks fail as invalid_transport before any request; the signal reaches the transport', async () => {
    const p = prepare(history())
    for (const transport of [null, {}, { stream() {} }, { completionWithRetry: 'x' }]) {
      assert.throws(() => OPENAI_RESPONSES_REGISTRATION.buildRequest({ prepared: p, transport }), isGateError('invalid_transport'))
    }
    const bodies: Array<Record<string, unknown>> = []
    const signals: unknown[] = []
    const controller = new AbortController()
    const request = OPENAI_RESPONSES_REGISTRATION.buildRequest({ prepared: p, transport: fakeTransport(turnEvents(), bodies, signals), signal: controller.signal })
    assert.equal(request.invoke, undefined, 'no non-stream recovery request')
    assert.equal(bodies.length, 0, 'nothing is sent before open()')
    const events = await drain(await request.open())
    assert.equal(events.length, turnEvents().length)
    assert.deepEqual(bodies, [buildResponsesBody(p)])
    assert.equal(signals[0], controller.signal)
  })

  await runCase('real ChatOpenAIResponses: POST /responses with the adapter body, SSE decoded end to end, a configured temperature is sent, merge keeps state keys', async () => {
    const events = turnEvents()
    await withServer([sse(events)], async (baseUrl, requests) => {
      const definition = definitionFor(baseUrl, {
        model: 'gpt-4o',
        requestParameters: {
          reasoning: { effort: 'low' },
          metadata: { app: 'gyshell' },
          temperature: 0.4,
          store: true,
          previous_response_id: 'resp_old',
          include: ['file_search_call.results']
        }
      })
      const transport = createOpenAIResponsesTransport(definition)
      assert.ok(transport instanceof ChatOpenAIResponses)
      const p = prepare(history())
      const request = OPENAI_RESPONSES_REGISTRATION.buildRequest({ prepared: p, transport })
      const decoder = OPENAI_RESPONSES_REGISTRATION.decodeStream(p)
      for (const event of await drain(await request.open())) decoder.decode(event)
      const outcome = await OPENAI_RESPONSES_REGISTRATION.assembleResponse({ prepared: p, transport, request, decoder, reprepare: () => p })
      if (!outcome.ok) throw outcome.error
      assert.equal(outcome.result.message.content, TEXT)
      assert.equal(outcome.result.sidecars.length, 1)
      assert.deepEqual(outcome.result.sidecars, (await resultOf(p, events)).sidecars, 'the SDK stream decodes like the fixture')

      assert.equal(requests.length, 1)
      assert.equal(requests[0].path, '/v1/responses', 'gpt-4o goes to Responses on this API type')
      const sent = requests[0].body
      assert.deepEqual(sent, { ...buildResponsesBody(p), reasoning: { summary: 'auto', effort: 'low' }, metadata: { app: 'gyshell' }, temperature: 0.4 })
      assert.equal(requests[0].body.store, false, 'a configured store cannot turn server state on')
      assert.equal('previous_response_id' in requests[0].body, false)
      assert.deepEqual(requests[0].body.include, ['reasoning.encrypted_content'])
    })
  })

  await runCase('real ChatOpenAIResponses: a refused summary fails the call like any 400 (one request, nothing remembered); a summary in the request parameters is sent instead, null included', async () => {
    const VERIFY_MESSAGE =
      'Your organization must be verified to generate reasoning summaries. Please go to: https://platform.openai.com/settings/organization/general and click on Verify Organization. If you just verified, it can take up to 15 minutes for access to propagate.'
    const refused = { error: { message: VERIFY_MESSAGE, type: 'invalid_request_error', param: 'reasoning.summary', code: 'unsupported_value' } }
    await withServer([json(400, refused), sse(turnEvents())], async (baseUrl, requests) => {
      const transport = createOpenAIResponsesTransport(definitionFor(baseUrl, { reasoning: SECTION }))
      const p = prepare(history())
      const error = await OPENAI_RESPONSES_REGISTRATION.buildRequest({ prepared: p, transport })
        .open()
        .then(() => null, (caught: unknown) => caught)
      assert.ok(error, 'the 400 rejects open()')
      assert.equal(requests.length, 1, 'not sent again without the summary')
      assert.deepEqual(requests[0].body.reasoning, { effort: 'medium', summary: 'auto' })
      const classification = OPENAI_RESPONSES_REGISTRATION.classifyError(error, { stage: 'pre-header', aborted: false })
      assert.deepEqual([classification.kind, classification.status, classification.retryable], ['invalid_request', 400, false])
      // the next call of the same target asks for a summary again
      await drain(await OPENAI_RESPONSES_REGISTRATION.buildRequest({ prepared: prepare(history()), transport }).open())
      assert.equal(requests.length, 2)
      assert.deepEqual(requests[1].body.reasoning, { effort: 'medium', summary: 'auto' })
    })

    // the manual way out: `reasoning.summary` in the request parameters (the effort stays the reasoning section's)
    for (const summary of ['detailed', null] as const) {
      await withServer([sse(turnEvents())], async (baseUrl, requests) => {
        const definition = definitionFor(baseUrl, { reasoning: SECTION, requestParameters: { reasoning: { effort: 'low', summary } } })
        const transport = createOpenAIResponsesTransport(definition)
        const chat = prepare(history())
        const decision = prepare(history(), { callSite: 'guard_task_completion', role: 'thinking', tools: [toolNamed('decide')] })
        for (const p of [chat, decision]) await drain(await OPENAI_RESPONSES_REGISTRATION.buildRequest({ prepared: p, transport }).open())
        assert.equal(requests.length, 2, String(summary))
        assert.deepEqual(requests[0].body, { ...buildResponsesBody(chat), reasoning: { effort: 'medium', summary } }, String(summary))
        assert.equal(JSON.stringify(requests[0].body).includes('"summary":"auto"'), false, `${summary}: GyShell's summary is not sent`)
        // a decision asks for no summary of its own; a configured one goes on every call of the model
        assert.deepEqual(buildResponsesBody(decision).reasoning, { effort: 'medium' })
        assert.deepEqual(requests[1].body.reasoning, { effort: 'medium', summary }, `${summary}: decision`)
      })
    }
  })

  await runCase('real ChatOpenAIResponses: one request per call; status-less in-stream error frames classify by code', async () => {
    await withServer([json(500, { error: { message: 'boom', type: 'server_error' } })], async (baseUrl, requests) => {
      const transport = createOpenAIResponsesTransport(definitionFor(baseUrl))
      const p = prepare(history())
      const error = await OPENAI_RESPONSES_REGISTRATION.buildRequest({ prepared: p, transport })
        .open()
        .then(() => null, (caught: unknown) => caught)
      assert.ok(error, 'a 500 rejects open()')
      assert.equal(requests.length, 1, 'a 500 is not retried (retries belong to call sites)')
      const classification = OPENAI_RESPONSES_REGISTRATION.classifyError(error, { stage: 'pre-header', aborted: false })
      assert.deepEqual([classification.kind, classification.status, classification.retryable], ['server', 500, true])
    })

    for (const [code, kind, retryable] of [
      ['insufficient_quota', 'rate_limit', false],
      ['invalid_prompt', 'invalid_request', false],
      ['context_length_exceeded', 'context_window', false],
      ['server_error', 'server', true]
    ] as const) {
      const frames = [...turnEvents().slice(0, 3), { type: 'error', code, message: 'stream failed', param: null, sequence_number: 3 }]
      await withServer([sse(frames, true)], async (baseUrl) => {
        const transport = createOpenAIResponsesTransport(definitionFor(baseUrl))
        const p = prepare(history())
        const decoder = new ResponsesStreamDecoder(p)
        let caught: unknown
        try {
          for await (const event of await OPENAI_RESPONSES_REGISTRATION.buildRequest({ prepared: p, transport }).open()) decoder.decode(event)
        } catch (error) {
          caught = error
        }
        assert.ok(caught && !(caught instanceof ResponsesStreamError), `${code}: the SDK throws the named error frame itself`)
        const classification = OPENAI_RESPONSES_REGISTRATION.classifyError(caught, STREAMING)
        assert.deepEqual([classification.kind, classification.retryable], [kind, retryable], code)
      })
      // the same frame without an event name (OpenRouter) reaches the decoder and classifies identically
      await withServer([sse(frames, false)], async (baseUrl) => {
        const transport = createOpenAIResponsesTransport(definitionFor(baseUrl))
        const p = prepare(history())
        const decoder = new ResponsesStreamDecoder(p)
        let caught: unknown
        try {
          for await (const event of await OPENAI_RESPONSES_REGISTRATION.buildRequest({ prepared: p, transport }).open()) decoder.decode(event)
        } catch (error) {
          caught = error
        }
        assert.ok(caught instanceof ResponsesStreamError, `${code}: data-only frames are decoded`)
        const classification = OPENAI_RESPONSES_REGISTRATION.classifyError(caught, STREAMING)
        assert.deepEqual([classification.kind, classification.retryable], [kind, retryable], code)
      })
    }
  })

  await runCase('real ChatOpenAIResponses: a non-stream call is stateless too, with the output cap floor', async () => {
    await withServer([json(500, { error: { message: 'boom' } })], async (baseUrl, requests) => {
      const transport = createOpenAIResponsesTransport(definitionFor(baseUrl, { maxOutputTokens: 8 }))
      await assert.rejects(transport.invoke([new HumanMessage('hi')]))
      assert.equal(requests.length, 1)
      assert.equal(requests[0].path, '/v1/responses')
      assert.equal(requests[0].body.store, false)
      assert.equal(requests[0].body.max_output_tokens, RESPONSES_MIN_OUTPUT_TOKENS)
      assert.equal('temperature' in requests[0].body, false)
      assert.equal('previous_response_id' in requests[0].body, false)
    })
  })

  await runCase('real ChatOpenAIResponses: the call signal reaches the HTTP request; an abort ends it before headers and mid-stream', async () => {
    // before headers: the server reads the request and never answers
    const closedBeforeHeaders: boolean[] = []
    const silent: Responder = (_body, res) => {
      res.on('close', () => closedBeforeHeaders.push(res.headersSent))
    }
    await withServer([silent], async (baseUrl, requests) => {
      const transport = createOpenAIResponsesTransport(definitionFor(baseUrl))
      const p = prepare(history())
      const controller = new AbortController()
      const request = OPENAI_RESPONSES_REGISTRATION.buildRequest({ prepared: p, transport, signal: controller.signal })
      let settled = false
      const opened = request
        .open()
        .then(() => null, (error: unknown) => error)
        .finally(() => (settled = true))
      await until(() => requests.length === 1, 'the request to reach the server')
      await pause(100)
      assert.equal(settled, false, 'open() waits for the unanswered request until the abort')
      controller.abort()
      const error = await within(opened, 'open()')
      assert.ok(error, 'open() rejects when the call is aborted before headers')
      const classification = OPENAI_RESPONSES_REGISTRATION.classifyError(error, { stage: 'pre-header', aborted: false })
      assert.deepEqual([classification.kind, classification.retryable], ['abort', false], 'the error itself is an abort')
      await until(() => closedBeforeHeaders.length === 1, 'the server to see the request close')
      assert.deepEqual(closedBeforeHeaders, [false], 'the connection closed before any header was sent')
      assert.equal(requests.length, 1, 'an abort is not retried')
    })

    // mid-stream: the server sends the first events and holds the response open
    const events = turnEvents()
    const closedMidStream: boolean[] = []
    const holdOpen: Responder = (_body, res) => {
      res.on('close', () => closedMidStream.push(res.writableEnded))
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      for (const event of events.slice(0, 3)) {
        res.write(`event: ${(event as { type: string }).type}\ndata: ${JSON.stringify(event)}\n\n`)
      }
    }
    await withServer([holdOpen], async (baseUrl, requests) => {
      const transport = createOpenAIResponsesTransport(definitionFor(baseUrl))
      const p = prepare(history())
      const controller = new AbortController()
      const request = OPENAI_RESPONSES_REGISTRATION.buildRequest({ prepared: p, transport, signal: controller.signal })
      const decoder = new ResponsesStreamDecoder(p)
      let seen = 0
      let settled = false
      const loop = (async () => {
        for await (const event of await request.open()) {
          decoder.decode(event)
          seen += 1
        }
        return 'ended quietly'
      })()
        .then(
          (value) => value,
          (error: unknown) => error
        )
        .finally(() => (settled = true))
      await until(() => seen === 3, 'the first three events')
      await pause(100)
      assert.equal(settled, false, 'the held-open stream keeps waiting until the abort')
      controller.abort()
      const outcome = await within(loop, 'the stream')
      // openai 7.x ends an aborted stream without an error; the gate turns a quiet end under an aborted signal
      // into a cancellation. An error, if a later SDK throws one, must still classify as an abort.
      if (outcome !== 'ended quietly') {
        assert.equal(OPENAI_RESPONSES_REGISTRATION.classifyError(outcome, { stage: 'streaming', aborted: true }).kind, 'abort')
      }
      assert.equal(seen, 3, 'no event is invented after the abort')
      await until(() => closedMidStream.length === 1, 'the server to see the response close')
      assert.deepEqual(closedMidStream, [false], 'the client dropped the response before it ended')
      assert.equal(requests.length, 1, 'an abort is not retried')
    })
  })
}

main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
