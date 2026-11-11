import assert from 'node:assert/strict'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { APIUserAbortError, Anthropic } from '@anthropic-ai/sdk'
import { ContextOverflowError } from '@langchain/core/errors'
import { AIMessage, ChatMessage, HumanMessage, SystemMessage, ToolMessage, type BaseMessage } from '@langchain/core/messages'
import { z } from 'zod'
import type { ModelCapabilityStates, ModelReasoning, ModelRole, ReasoningEffort } from '@gyshell/shared'
import type { ModelDefinition } from '../../../types'
import { callThinks, resolveCallPolicy } from '../callPolicy'
import { digestOf } from '../canonical'
import type { CallSite, PreparedRequest, StreamDecoder, TargetIdentity, TurnResult } from '../contracts'
import { ModelGateError, classifyModelError } from '../errors'
import { messageContentHash, validateSidecarDraft, type NativeSidecarRecord } from '../nativeSidecar'
import { TargetProjectionError, computePrefixDigests, prepareForTarget, withNativeReplay } from '../prepareForTarget'
import { StreamIntegrityError } from '../turnAssembler'
import {
  ANTHROPIC_DEFAULT_BASE_URL,
  ANTHROPIC_MESSAGES_ADAPTER_VERSION,
  ANTHROPIC_MESSAGES_DESCRIPTOR,
  ANTHROPIC_MESSAGES_REGISTRATION,
  AnthropicStreamDecoder,
  AnthropicStreamError,
  anthropicDefaultHeaders,
  anthropicMaxTokens,
  anthropicSdkBaseUrl,
  anthropicThinkingBudget,
  buildAnthropicBody,
  createAnthropicClient,
  normalizeAnthropicUsage,
  projectAnthropicMessages
} from './anthropicMessages'
import { BUILTIN_PROVIDER_REGISTRATIONS } from './index'

const runCase = async (name: string, fn: () => Promise<void> | void): Promise<void> => {
  await fn()
  console.log(`PASS ${name}`)
}

const REG = ANTHROPIC_MESSAGES_REGISTRATION
/** reasoning sections (TargetIdentity.reasoning): effort values, a token budget, and one that cannot turn thinking off */
const ADAPTIVE: ModelReasoning = { efforts: { off: null, low: 'low', high: 'high' }, defaultEffort: 'high' }
const BUDGET: ModelReasoning = { efforts: { off: null, high: 8000 }, defaultEffort: 'high' }
const ALWAYS_THINKS: ModelReasoning = { efforts: { low: 'low', high: 'high' }, defaultEffort: 'high' }

const target = (capabilities: Partial<ModelCapabilityStates> = {}, overrides: Partial<TargetIdentity> = {}): TargetIdentity => {
  const fields = {
    apiType: 'anthropic-messages' as const,
    provider: 'anthropic',
    model: 'claude-haiku-4-5',
    modelItemId: 'm',
    dialect: 'none' as const,
    credentialRef: 'acct0001',
    capabilities: { ...ANTHROPIC_MESSAGES_DESCRIPTOR.defaultCapabilities, ...capabilities },
    contextWindow: 200000,
    adapterVersion: ANTHROPIC_MESSAGES_ADAPTER_VERSION,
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

/** A decision request (guard_task_completion on the thinking role). */
const decision = (t: TargetIdentity, tools: ReadonlyArray<typeof WEATHER> = []) =>
  prepare(history(), { t, callSite: 'guard_task_completion', role: 'thinking', tools })

const withId = <T extends BaseMessage>(message: T, id: string): T => {
  message.additional_kwargs = { ...message.additional_kwargs, _gyshellMessageId: id }
  return message
}

const history = (question = 'Weather in Paris?'): BaseMessage[] => [
  withId(new SystemMessage('You are GyShell.'), 's0'),
  withId(new HumanMessage(question), 'u1')
]

const SIGNATURE = `EqQBCkgIBhABGAIiQL${'s'.repeat(48)}`
const REDACTED = `EmwKAhgBEgyRedacted${'r'.repeat(40)}`
const THOUGHT = 'Checking the weather.'
const TEXT = 'Let me check the weather.'
const START_USAGE = { input_tokens: 50, cache_creation_input_tokens: 0, cache_read_input_tokens: 40, output_tokens: 1 }
const FINAL_USAGE = { inputTokens: 90, outputTokens: 120, totalTokens: 210, cachedInputTokens: 40 }

type Block =
  | { readonly kind: 'thinking'; readonly deltas: readonly string[]; readonly signature: string | null }
  | { readonly kind: 'redacted'; readonly data: string }
  | { readonly kind: 'text'; readonly deltas: readonly string[] }
  | { readonly kind: 'tool'; readonly id: string; readonly name: string; readonly args: readonly string[]; readonly input?: Record<string, unknown> }

const thinkingBlock = (signature: string | null = SIGNATURE, deltas: readonly string[] = ['Checking the', ' weather.']): Block => ({
  kind: 'thinking',
  deltas,
  signature
})
const redactedBlock = (data = REDACTED): Block => ({ kind: 'redacted', data })
const textBlock = (...deltas: string[]): Block => ({ kind: 'text', deltas })
const toolBlock = (args: readonly string[] = ['{"city":', '"Paris"}'], id = 'toolu_01', name = 'get_weather'): Block => ({
  kind: 'tool',
  id,
  name,
  args
})
const DEFAULT_BLOCKS: readonly Block[] = [thinkingBlock(), textBlock('Let me check', ' the weather.'), toolBlock()]

interface TurnSpec {
  readonly blocks?: readonly Block[]
  /** stop_reason (default: tool_use with a tool block, else end_turn) */
  readonly stop?: string
  /** false = the stream ends without message_stop */
  readonly terminal?: boolean
  readonly id?: string
}

/** One Messages stream in the shape Anthropic/OpenRouter send (wire capture resp-025): start, blocks, delta, stop. */
function turnEvents(spec: TurnSpec = {}): Array<Record<string, any>> {
  const blocks = spec.blocks ?? DEFAULT_BLOCKS
  const events: Array<Record<string, any>> = [
    {
      type: 'message_start',
      message: {
        id: `msg_${spec.id ?? '1'}`,
        type: 'message',
        role: 'assistant',
        model: 'claude-haiku-4-5',
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: START_USAGE
      }
    }
  ]
  blocks.forEach((block, index) => {
    const delta = (body: Record<string, unknown>) => events.push({ type: 'content_block_delta', index, delta: body })
    if (block.kind === 'thinking') {
      events.push({ type: 'content_block_start', index, content_block: { type: 'thinking', thinking: '', signature: '' } })
      for (const thinking of block.deltas) delta({ type: 'thinking_delta', thinking })
      if (block.signature !== null) delta({ type: 'signature_delta', signature: block.signature })
    } else if (block.kind === 'redacted') {
      events.push({ type: 'content_block_start', index, content_block: { type: 'redacted_thinking', data: block.data } })
    } else if (block.kind === 'text') {
      events.push({ type: 'content_block_start', index, content_block: { type: 'text', text: '' } })
      for (const text of block.deltas) delta({ type: 'text_delta', text })
    } else {
      const content_block = { type: 'tool_use', id: block.id, name: block.name, input: block.input ?? {} }
      events.push({ type: 'content_block_start', index, content_block })
      for (const partial_json of block.args) delta({ type: 'input_json_delta', partial_json })
    }
    events.push({ type: 'content_block_stop', index })
  })
  const stop = spec.stop ?? (blocks.some((block) => block.kind === 'tool') ? 'tool_use' : 'end_turn')
  events.push({ type: 'message_delta', delta: { stop_reason: stop, stop_sequence: null }, usage: { output_tokens: 120 } })
  if (spec.terminal !== false) events.push({ type: 'message_stop' })
  return events
}

/** The events of `events` with `extra` inserted before message_delta (the last two events). */
const beforeEnd = (events: Array<Record<string, any>>, ...extra: Array<Record<string, any>>) => [
  ...events.slice(0, events.length - 2),
  ...extra,
  ...events.slice(events.length - 2)
]

const decodeAll = (prepared: Pick<PreparedRequest, 'toolMap'>, events: readonly unknown[]) => {
  const decoder = new AnthropicStreamDecoder(prepared)
  const deltas = events.flatMap((event) => [...decoder.decode(event)])
  return { decoder, deltas }
}

const assemble = (prepared: PreparedRequest, decoder: StreamDecoder) =>
  REG.assembleResponse({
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
  withId(new ToolMessage({ content: 'Sunny, 21 C', tool_call_id: 'toolu_01' }), 't1')
]

const isGateError = (code: string) => (error: unknown) => error instanceof ModelGateError && error.code === code
const isIntegrity = (reason: 'conflict' | 'malformed', pattern?: RegExp) => (error: unknown) =>
  error instanceof StreamIntegrityError && error.reason === reason && (!pattern || pattern.test(error.message))
const isUnsupported = (pattern: RegExp) => (error: unknown) =>
  error instanceof TargetProjectionError && error.code === 'unsupported_content' && pattern.test(error.message)
const STREAMING = { stage: 'streaming' as const, aborted: false }

const fakeTransport = (events: readonly unknown[], bodies: Array<Record<string, unknown>> = [], signals: unknown[] = []) => ({
  messages: {
    create: async (body: Record<string, unknown>, options: { signal?: AbortSignal }) => {
      bodies.push(body)
      signals.push(options.signal)
      return (async function* () {
        yield* events
      })()
    }
  }
})

interface Captured {
  readonly path: string
  readonly headers: http.IncomingHttpHeaders
  readonly body: any
}

type Responder = (body: any, res: http.ServerResponse) => void

/** Named SSE frames (the SDK drops frames without an event name); `ping` frames are sent as the API does. */
const writeFrames = (res: http.ServerResponse, events: readonly unknown[]) => {
  res.writeHead(200, { 'content-type': 'text/event-stream' })
  res.write('event: ping\ndata: {"type": "ping"}\n\n')
  for (const event of events) res.write(`event: ${(event as { type: string }).type}\ndata: ${JSON.stringify(event)}\n\n`)
}
const sse = (events: readonly unknown[]): Responder => (_body, res) => {
  writeFrames(res, events)
  res.end()
}
/** Sends `events` and keeps the stream open (a model still generating); withServer drops the connection at the end. */
const hold = (events: readonly unknown[]): Responder => (_body, res) => writeFrames(res, events)
/** Never answers (a request still waiting for its response headers). */
const silent: Responder = () => undefined

/** Sends a recorded SSE body unchanged. */
const rawBody = (raw: string): Responder => (_body, res) => {
  res.writeHead(200, { 'content-type': 'text/event-stream' })
  res.end(raw)
}

/** Sends a recorded SSE body in seeded 1-40 byte chunks with short pauses: frames, lines and JSON split anywhere. */
const chunked = (raw: string, seed: number): Responder => (_body, res) => {
  res.writeHead(200, { 'content-type': 'text/event-stream' })
  const bytes = Buffer.from(raw)
  let state = seed
  const next = () => (state = (state * 48271) % 2147483647) / 2147483647
  const write = (at: number): void => {
    if (res.destroyed) return
    if (at >= bytes.length) return void res.end()
    const size = 1 + Math.floor(next() * 40)
    res.write(bytes.subarray(at, at + size))
    if (next() < 0.2) setTimeout(() => write(at + size), 1)
    else setImmediate(() => write(at + size))
  }
  write(0)
}

/** The data frames of a recorded SSE body, read without the SDK (the oracle for the decoded turn). */
const framesOf = (raw: string): Array<Record<string, any>> =>
  raw
    .split('\n')
    .filter((line) => line.startsWith('data: '))
    .map((line) => JSON.parse(line.slice('data: '.length)))

const deltaText = (frames: ReadonlyArray<Record<string, any>>, type: string, field: string): string =>
  frames
    .filter((frame) => frame.type === 'content_block_delta' && frame.delta.type === type)
    .map((frame) => frame.delta[field])
    .join('')

/**
 * Streams recorded from OpenRouter POST /api/v1/messages (2026-10-24, tool get_weather, prompt "Think about which tool
 * to use, then call get_weather for Paris. Before the call, say one short sentence."), byte for byte except the
 * thinking signature (replaced by SIGNATURE). They carry what the synthetic turns leave out: `citations: []` on text
 * blocks, `caller` on tool_use, stop_details/container, a null output_tokens_details at start, the routed `provider`,
 * and OpenRouter cost fields inside usage. claude-haiku-5.5 without a thinking parameter (text + tool_use):
 */
const RECORDED_PLAIN_TURN = String.raw`event: message_start
data: {"type":"message_start","message":{"id":"msg_011CgMMxprd2bkvn3zJ7x6rQ","type":"message","role":"assistant","container":null,"content":[],"model":"anthropic/claude-haiku-5.5","stop_reason":null,"stop_details":null,"stop_sequence":null,"usage":{"input_tokens":413,"output_tokens":2,"output_tokens_details":null,"cache_creation_input_tokens":0,"cache_read_input_tokens":0,"cache_creation":{"ephemeral_5m_input_tokens":0,"ephemeral_1h_input_tokens":0},"inference_geo":"global","server_tool_use":null,"service_tier":"standard","speed":"standard"},"provider":"Claude Platform on AWS"}}

event: content_block_start
data: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":"","citations":[]}}

event: content_block_delta
data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Cal"}}

event: content_block_delta
data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"ling get_weather for Pa"}}

event: content_block_delta
data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"ris now"}}

event: content_block_delta
data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"."}}

event: content_block_stop
data: {"type":"content_block_stop","index":0}

event: content_block_start
data: {"type":"content_block_start","index":1,"content_block":{"type":"tool_use","id":"toolu_01296FQz24MMuAvPZ5ffVHWD","caller":{"type":"direct"},"name":"get_weather","input":{}}}

event: content_block_delta
data: {"type":"content_block_delta","index":1,"delta":{"type":"input_json_delta","partial_json":"{\"city\": \"Pa"}}

event: content_block_delta
data: {"type":"content_block_delta","index":1,"delta":{"type":"input_json_delta","partial_json":"ris"}}

event: content_block_delta
data: {"type":"content_block_delta","index":1,"delta":{"type":"input_json_delta","partial_json":"\"}"}}

event: content_block_stop
data: {"type":"content_block_stop","index":1}

event: message_delta
data: {"type":"message_delta","delta":{"container":null,"stop_details":null,"stop_reason":"tool_use","stop_sequence":null},"usage":{"input_tokens":413,"output_tokens":64,"output_tokens_details":{"thinking_tokens":0},"cache_creation_input_tokens":0,"cache_read_input_tokens":0,"cache_creation":{"ephemeral_5m_input_tokens":0,"ephemeral_1h_input_tokens":0},"server_tool_use":null,"service_tier":"standard","speed":"standard","cost":0.0000733,"is_byok":false,"cost_details":{"upstream_inference_cost":0.0000733,"upstream_inference_prompt_cost":0.0000413,"upstream_inference_completions_cost":0.000032}},"context_management":null}

event: message_stop
data: {"type":"message_stop"}

`

/** claude-haiku-4.5 with thinking {type: enabled, budget_tokens: 1024} (thinking, text, tool_use; Bedrock-routed ids): */
const RECORDED_THINKING_TURN = String.raw`event: message_start
data: {"type":"message_start","message":{"id":"msg_bdrk_xp5csknigjwpuekaizqnb7r3nldlvps2s43stvfsphmfxl2asjyq","type":"message","role":"assistant","container":null,"content":[],"model":"anthropic/claude-haiku-4.5","stop_reason":null,"stop_details":null,"stop_sequence":null,"usage":{"input_tokens":624,"output_tokens":3,"output_tokens_details":null,"cache_creation_input_tokens":0,"cache_read_input_tokens":0,"cache_creation":{"ephemeral_5m_input_tokens":0,"ephemeral_1h_input_tokens":0},"inference_geo":null,"server_tool_use":null,"service_tier":"standard","speed":"standard"},"provider":"Amazon Bedrock"}}

event: content_block_start
data: {"type":"content_block_start","index":0,"content_block":{"type":"thinking","thinking":"","signature":""}}

event: content_block_delta
data: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"The user is"}}

event: content_block_delta
data: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":" asking me to:\n1. Think"}}

event: content_block_delta
data: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":" about which tool to use\n2."}}

event: content_block_delta
data: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":" Say"}}

event: content_block_delta
data: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":" one short sentence before calling"}}

event: content_block_delta
data: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"\n3. Call get_weather for Paris"}}

event: content_block_delta
data: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"\n\nThe"}}

event: content_block_delta
data: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":" appropriate"}}

event: content_block_delta
data: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":" tool here"}}

event: content_block_delta
data: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":" is clearly"}}

event: content_block_delta
data: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":" get"}}

event: content_block_delta
data: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"_weather, and"}}

event: content_block_delta
data: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":" the city"}}

event: content_block_delta
data: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":" is \""}}

event: content_block_delta
data: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"Paris\". This"}}

event: content_block_delta
data: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":" is straight"}}

event: content_block_delta
data: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"forward - I need to get"}}

event: content_block_delta
data: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":" the weather for Paris.\n\nLet"}}

event: content_block_delta
data: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":" me say"}}

event: content_block_delta
data: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":" a"}}

event: content_block_delta
data: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":" short sentence first, then make"}}

event: content_block_delta
data: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":" the call."}}

event: content_block_delta
data: {"type":"content_block_delta","index":0,"delta":{"type":"signature_delta","signature":"${SIGNATURE}"}}

event: content_block_stop
data: {"type":"content_block_stop","index":0}

event: content_block_start
data: {"type":"content_block_start","index":1,"content_block":{"type":"text","text":"","citations":[]}}

event: content_block_delta
data: {"type":"content_block_delta","index":1,"delta":{"type":"text_delta","text":"I'll use"}}

event: content_block_delta
data: {"type":"content_block_delta","index":1,"delta":{"type":"text_delta","text":" the get_weather tool to retrieve"}}

event: content_block_delta
data: {"type":"content_block_delta","index":1,"delta":{"type":"text_delta","text":" the current"}}

event: content_block_delta
data: {"type":"content_block_delta","index":1,"delta":{"type":"text_delta","text":" weather conditions"}}

event: content_block_delta
data: {"type":"content_block_delta","index":1,"delta":{"type":"text_delta","text":" for Paris."}}

event: content_block_stop
data: {"type":"content_block_stop","index":1}

event: content_block_start
data: {"type":"content_block_start","index":2,"content_block":{"type":"tool_use","id":"toolu_bdrk_01BEsTzGQqqgMxx4x6GQ1Avn","caller":{"type":"direct"},"name":"get_weather","input":{}}}

event: content_block_delta
data: {"type":"content_block_delta","index":2,"delta":{"type":"input_json_delta","partial_json":"{\"city\": \"Paris"}}

event: content_block_delta
data: {"type":"content_block_delta","index":2,"delta":{"type":"input_json_delta","partial_json":"\"}"}}

event: content_block_stop
data: {"type":"content_block_stop","index":2}

event: message_delta
data: {"type":"message_delta","delta":{"container":null,"stop_details":null,"stop_reason":"tool_use","stop_sequence":null},"usage":{"input_tokens":624,"output_tokens":159,"output_tokens_details":{"thinking_tokens":85},"cache_creation_input_tokens":0,"cache_read_input_tokens":0,"cache_creation":{"ephemeral_5m_input_tokens":0,"ephemeral_1h_input_tokens":0},"server_tool_use":null,"service_tier":"standard","speed":"standard","cost":0.001419,"is_byok":false,"cost_details":{"upstream_inference_cost":0.001419,"upstream_inference_prompt_cost":0.000624,"upstream_inference_completions_cost":0.000795}},"context_management":null}

event: message_stop
data: {"type":"message_stop"}

`

const json = (status: number, payload: unknown, headers: Record<string, string> = {}): Responder => (_body, res) => {
  res.writeHead(status, { 'content-type': 'application/json', ...headers })
  res.end(JSON.stringify(payload))
}

const apiError = (type: string, message: string) => ({ type: 'error', error: { type, message } })

/** A local Messages endpoint: records every request and answers with the next responder (the last one repeats). */
async function withServer(responders: Responder[], fn: (root: string, requests: Captured[]) => Promise<void>): Promise<void> {
  const requests: Captured[] = []
  const server = http.createServer((req, res) => {
    let raw = ''
    req.on('data', (chunk) => (raw += chunk))
    req.on('end', () => {
      const body = raw ? JSON.parse(raw) : null
      requests.push({ path: req.url ?? '', headers: req.headers, body })
      responders[Math.min(requests.length - 1, responders.length - 1)](body, res)
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  try {
    await fn(`http://127.0.0.1:${(server.address() as AddressInfo).port}`, requests)
  } finally {
    // drop requests a responder never answered: a failed case must not keep the process alive
    server.closeAllConnections()
    server.close()
  }
}

const definitionFor = (baseUrl: string | undefined, overrides: Partial<ModelDefinition> = {}): ModelDefinition => ({
  id: 'm',
  name: 'm',
  model: 'claude-haiku-4-5',
  apiKey: 'sk-ant-test',
  baseUrl,
  maxTokens: 200000,
  apiType: 'anthropic-messages',
  ...overrides
})

/** Environment a shell may export; none of it may reach a GyShell request (base URL, credentials, headers). */
const HOSTILE_ENV: Record<string, string> = {
  ANTHROPIC_API_KEY: 'sk-env-key',
  ANTHROPIC_AUTH_TOKEN: 'env-bearer-token',
  ANTHROPIC_BASE_URL: 'http://127.0.0.1:9/env-base',
  ANTHROPIC_API_URL: 'http://127.0.0.1:9/env-api',
  ANTHROPIC_CUSTOM_HEADERS: 'X-Leak: 1\nAuthorization: Bearer env-custom\nX-Api-Key: sk-env-custom\nanthropic-version: 1999-01-01',
  ANTHROPIC_LOG: 'debug',
  ANTHROPIC_WEBHOOK_SIGNING_KEY: 'env-webhook-secret'
}

async function withEnv<T>(vars: Record<string, string>, fn: () => Promise<T>): Promise<T> {
  const saved = new Map(Object.keys(vars).map((key) => [key, process.env[key]] as const))
  Object.assign(process.env, vars)
  try {
    return await fn()
  } finally {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
}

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
  await runCase('registration: frozen descriptor + behaviour, API-level defaults, served by the builtin registry', () => {
    assert.ok(Object.isFrozen(REG))
    assert.equal(REG.apiType, 'anthropic-messages')
    assert.equal(REG.adapterVersion, ANTHROPIC_MESSAGES_ADAPTER_VERSION)
    assert.equal(REG.createTransport, createAnthropicClient)
    assert.deepEqual(REG.defaultCapabilities, {
      imageInput: 'unknown',
      midHistorySystem: 'unknown',
      nativeReasoningReplay: 'allowed'
    })
    assert.equal('probeEvidence' in REG, false, 'no model probe')
    assert.deepEqual(
      BUILTIN_PROVIDER_REGISTRATIONS.filter((registration) => registration.apiType === 'anthropic-messages'),
      [REG]
    )
    assert.equal(ANTHROPIC_DEFAULT_BASE_URL, 'https://api.anthropic.com')
  })

  await runCase('body: a free-form main turn is system, turns, tools, max_tokens, automatic caching and stream, nothing else', () => {
    const p = prepare(history())
    const body = buildAnthropicBody(p)
    assert.deepEqual(Object.keys(body).sort(), ['cache_control', 'max_tokens', 'messages', 'model', 'stream', 'system', 'tools'])
    assert.equal(body.model, 'claude-haiku-4-5')
    assert.equal(body.max_tokens, 16384, 'the model default: Anthropic requires max_tokens')
    assert.deepEqual(body.system, [{ type: 'text', text: 'You are GyShell.' }])
    assert.deepEqual(body.messages, [{ role: 'user', content: [{ type: 'text', text: 'Weather in Paris?' }] }])
    assert.deepEqual(body.tools, [{ name: 'get_weather', description: 'Get the weather for a city.', input_schema: WEATHER.function.parameters }])
    assert.notEqual((body.tools as any)[0].input_schema, p.tools[0].function.parameters, 'the body never aliases the prepared tools')
    assert.deepEqual(body.cache_control, { type: 'ephemeral' })
    assert.equal(body.stream, true)
    const bare = buildAnthropicBody(prepare([new HumanMessage('hi')], { tools: [] }))
    assert.deepEqual(Object.keys(bare).sort(), ['cache_control', 'max_tokens', 'messages', 'model', 'stream'], 'no empty system or tools')
    const undescribed = { ...WEATHER, function: { ...WEATHER.function, description: '' } }
    assert.deepEqual((buildAnthropicBody(prepare(history(), { tools: [undescribed] })).tools as any)[0], {
      name: 'get_weather',
      input_schema: WEATHER.function.parameters
    })
  })

  await runCase('body: max_tokens, thinking and caching follow the target and the call site; no call sends a temperature', () => {
    const body = (t: TargetIdentity, options: PrepareOptions = {}) => buildAnthropicBody(prepare(history(), { t, ...options }))
    const decisionBody = (capabilities: Partial<ModelCapabilityStates>, reasoning?: ModelReasoning) =>
      buildAnthropicBody(decision(target(capabilities, reasoning ? { reasoning } : {}), [toolNamed('decide')]))
    const reasoned = (reasoning: ModelReasoning, overrides: Partial<TargetIdentity> = {}) => target({}, { reasoning, ...overrides })
    assert.equal(body(target({}, { maxOutputTokens: 4000 })).max_tokens, 4000, 'the definition cap wins')
    assert.equal(body(target({}, { model: 'claude-3-5-haiku-20241022' })).max_tokens, 8192)

    // no reasoning section: no thinking field, on a main turn and on a decision (the provider default applies)
    assert.equal('thinking' in body(target()), false, 'a main turn leaves thinking to the provider')
    assert.equal('thinking' in decisionBody({}), false, 'and so does a decision')
    // a string value: adaptive thinking with output_config.effort and a summary, at the role's effort (else the default)
    const adaptive = body(reasoned(ADAPTIVE))
    assert.deepEqual(adaptive.thinking, { type: 'adaptive', display: 'summarized' })
    assert.deepEqual(adaptive.output_config, { effort: 'high' })
    assert.deepEqual(body(reasoned(ADAPTIVE), { effort: 'low' }).output_config, { effort: 'low' })
    assert.deepEqual(body(reasoned(ADAPTIVE), { effort: 'medium' }).output_config, { effort: 'high' }, 'clamped up to an offered level')
    // off: thinking disabled (the model lists off, called at off)
    const off = body(reasoned(ADAPTIVE), { effort: 'off' })
    assert.deepEqual(off.thinking, { type: 'disabled' })
    assert.equal('output_config' in off, false)
    // a model that cannot turn thinking off thinks even when off is asked
    const always = body(reasoned(ALWAYS_THINKS), { effort: 'off' })
    assert.deepEqual([always.thinking, always.output_config], [{ type: 'adaptive', display: 'summarized' }, { effort: 'low' }])
    // a number: a token budget clamped below max_tokens (min(v, max_tokens - 1024), 1024 when that leaves none)
    assert.deepEqual(body(reasoned(BUDGET, { maxOutputTokens: 4000 })).thinking, { type: 'enabled', budget_tokens: 2976, display: 'summarized' })
    assert.deepEqual(body(reasoned(BUDGET, { maxOutputTokens: 16384 })).thinking, { type: 'enabled', budget_tokens: 8000, display: 'summarized' })
    assert.deepEqual(body(reasoned(BUDGET, { maxOutputTokens: 1024 })).thinking, { type: 'enabled', budget_tokens: 1024, display: 'summarized' })
    const budget = body(reasoned(BUDGET))
    assert.equal('output_config' in budget, false, 'a budget sends no effort')
    assert.deepEqual(body(reasoned(BUDGET), { effort: 'off' }).thinking, { type: 'disabled' })
    assert.deepEqual(
      [anthropicThinkingBudget(8000, 4000), anthropicThinkingBudget(500, 4000), anthropicThinkingBudget(9000, 1500), anthropicThinkingBudget(9000, 1024), anthropicThinkingBudget(9000, 900)],
      [2976, 500, 476, 1024, 1024]
    )
    // decisions follow the role's effort: thinking stays on next to the decision tool (it is offered, never forced)
    const thinkingDecision = decisionBody({}, ADAPTIVE)
    assert.deepEqual(thinkingDecision.thinking, { type: 'adaptive', display: 'summarized' })
    assert.deepEqual(thinkingDecision.output_config, { effort: 'high' })
    assert.equal('tool_choice' in thinkingDecision, false)
    // GyShell sends no temperature of its own, thinking or not (one set in the request parameters is added by the client's fetch)
    const calls = {
      main: body(target()),
      thinkingPass: body(target(), { role: 'thinking' }),
      decision: decisionBody({}),
      adaptive,
      off,
      always,
      budget,
      thinkingDecision
    }
    for (const [name, sent] of Object.entries(calls)) assert.equal('temperature' in sent, false, name)

    assert.deepEqual(body(target({}, { provider: 'openrouter' })).cache_control, { type: 'ephemeral' })
    assert.deepEqual(body(target(), { role: 'thinking' }).cache_control, { type: 'ephemeral' }, 'the thinking pass is a main turn too')
    for (const provider of ['minimax', 'custom', 'deepseek']) {
      assert.equal('cache_control' in body(target({}, { provider })), false, provider)
    }
    assert.equal('cache_control' in decisionBody({}), false, 'decisions never write a cache they cannot read')
    const compaction = prepare(history(), { t: target(), callSite: 'compaction', role: 'compaction', tools: [toolNamed('decision_compaction')] })
    const compactionBody = buildAnthropicBody(compaction)
    assert.equal('cache_control' in compactionBody, false, 'only main turns write the prompt cache')
    assert.equal('thinking' in compactionBody, false, 'compaction keeps the provider default')
    for (const key of ['top_p', 'top_k', 'metadata', 'stop_sequences', 'tool_choice', 'output_config', 'service_tier', 'container']) {
      assert.equal(key in body(target()), false, key)
    }
  })

  await runCase('body: a decision offers its one decision tool, never forced, with no output format', () => {
    const p = decision(target(), [toolNamed('decide')])
    assert.equal(p.policy.tools, 'decision')
    const body = buildAnthropicBody(p)
    assert.deepEqual(Object.keys(body).sort(), ['max_tokens', 'messages', 'model', 'stream', 'system', 'tools'])
    assert.deepEqual((body.tools as any[]).map((tool) => tool.name), ['decide'])
    for (const key of ['tool_choice', 'output_config', 'thinking', 'cache_control']) assert.equal(key in body, false, key)
    // a model that always thinks keeps thinking on: Anthropic refuses a forced tool while thinking, an offered one is fine
    const thinks = buildAnthropicBody(decision(target({}, { reasoning: ALWAYS_THINKS }), [toolNamed('decide')]))
    assert.deepEqual(thinks.thinking, { type: 'adaptive', display: 'summarized' })
    assert.deepEqual(thinks.output_config, { effort: 'high' })
    assert.equal('tool_choice' in thinks, false)
    const toolPolicy = (error: unknown) => error instanceof TargetProjectionError && error.code === 'tool_policy_violation'
    assert.throws(() => decision(target()), toolPolicy, 'a decision without its tool')
    assert.throws(() => decision(target(), [toolNamed('a'), toolNamed('b')]), toolPolicy, 'a decision with two tools')
  })

  await runCase('max_tokens: the definition cap, else the model default by normalized id prefix, else 4096', () => {
    const table: Array<[string, number]> = [
      ['claude-opus-5', 16384],
      ['claude-sonnet-5-5', 16384],
      ['claude-haiku-5-5-20260101', 16384],
      ['claude-fable-5', 16384],
      ['claude-mythos-5', 16384],
      ['claude-mythos-preview', 16384],
      ['claude-opus-4-1-20250805', 16384],
      ['claude-sonnet-4-5', 16384],
      ['claude-haiku-4-5', 16384],
      ['claude-3-7-sonnet-latest', 8192],
      ['claude-3-5-sonnet-20241022', 8192],
      ['claude-3-5-haiku-latest', 8192],
      ['claude-3-opus-20240229', 4096],
      ['claude-3-sonnet-20240229', 4096],
      ['claude-3-haiku-20240307', 4096],
      ['anthropic/claude-sonnet-4.5', 16384],
      ['  Anthropic/Claude-3.5-Haiku ', 8192],
      ['claude-2.1', 4096],
      ['mystery-model', 4096],
      ['', 4096]
    ]
    for (const [model, tokens] of table) assert.equal(anthropicMaxTokens({ model }), tokens, model)
    assert.equal(anthropicMaxTokens({ model: 'claude-3-haiku', maxOutputTokens: 64000 }), 64000)
    for (const invalid of [0, -1, 1.5, Number.NaN]) {
      assert.equal(anthropicMaxTokens({ model: 'claude-3-haiku', maxOutputTokens: invalid }), 4096, String(invalid))
    }
  })

  await runCase('client: SDK base URL without one trailing /v1; shell custom headers overridden; explicit options only', async () => {
    const urls: Array<[unknown, string]> = [
      [undefined, ANTHROPIC_DEFAULT_BASE_URL],
      ['', ANTHROPIC_DEFAULT_BASE_URL],
      ['   ', ANTHROPIC_DEFAULT_BASE_URL],
      [42, ANTHROPIC_DEFAULT_BASE_URL],
      ['https://api.anthropic.com', 'https://api.anthropic.com'],
      ['https://api.anthropic.com/', 'https://api.anthropic.com'],
      ['https://api.anthropic.com/v1', 'https://api.anthropic.com'],
      ['https://openrouter.ai/api/v1/', 'https://openrouter.ai/api'],
      ['https://openrouter.ai/api', 'https://openrouter.ai/api'],
      ['https://proxy.example/V1', 'https://proxy.example'],
      ['https://proxy.example/v1/v1', 'https://proxy.example/v1'],
      ['https://proxy.example/v10', 'https://proxy.example/v10']
    ]
    for (const [input, expected] of urls) assert.equal(anthropicSdkBaseUrl(input), expected, String(input))

    assert.deepEqual(anthropicDefaultHeaders('k', {}), {})
    assert.deepEqual(anthropicDefaultHeaders(undefined, {}), { 'x-api-key': null }, 'no key: no credential header at all')
    const custom = {
      ANTHROPIC_CUSTOM_HEADERS: 'X-Leak: 1\nAuthorization: Bearer t\nX-Api-Key: other\nAnthropic-Version: 1999-01-01\n: nameless\nno colon\n   \n X-Spaced : v'
    }
    assert.deepEqual(anthropicDefaultHeaders('k', custom), {
      'X-Leak': null,
      Authorization: null,
      'X-Api-Key': 'k',
      'Anthropic-Version': '2023-06-01',
      'X-Spaced': null
    })
    assert.deepEqual(anthropicDefaultHeaders(undefined, custom), {
      'X-Leak': null,
      Authorization: null,
      'X-Api-Key': null,
      'Anthropic-Version': '2023-06-01',
      'X-Spaced': null,
      'x-api-key': null
    })
    await withEnv({ ANTHROPIC_CUSTOM_HEADERS: 'X-From-Env: 1' }, async () => {
      assert.deepEqual(anthropicDefaultHeaders('k'), { 'X-From-Env': null }, 'the process environment by default')
    })

    const client = createAnthropicClient({ apiKey: 'sk-ant-test', baseUrl: 'https://openrouter.ai/api/v1' })
    assert.equal(client.baseURL, 'https://openrouter.ai/api')
    assert.equal(client.apiKey, 'sk-ant-test')
    assert.equal(client.authToken, null)
    assert.equal(client.maxRetries, 0, 'the gate retries, never the SDK')
    await withEnv(HOSTILE_ENV, async () => {
      const keyless = createAnthropicClient({ apiKey: '', baseUrl: undefined })
      assert.equal(keyless.baseURL, ANTHROPIC_DEFAULT_BASE_URL, 'ANTHROPIC_BASE_URL is never read')
      assert.equal(keyless.apiKey, '', 'ANTHROPIC_API_KEY is never read')
      assert.equal(keyless.authToken, null, 'ANTHROPIC_AUTH_TOKEN is never read')
      assert.equal(keyless.webhookKey, null, 'ANTHROPIC_WEBHOOK_SIGNING_KEY is never read')
      assert.equal(keyless.logLevel, 'warn', 'ANTHROPIC_LOG is never read (debug logging prints request headers)')
      const transport = REG.createTransport(definitionFor(undefined, { apiKey: undefined }))
      assert.ok(transport instanceof Anthropic, 'the transport is the SDK client itself')
      assert.deepEqual([transport.baseURL, transport.apiKey, transport.authToken, transport.maxRetries], [ANTHROPIC_DEFAULT_BASE_URL, '', null, 0])
    })
  })

  await runCase('projection: leading system, user runs with tool results first, merged assistants, wrapped or native mid-history system', () => {
    const call = (id: string, args: Record<string, unknown>) => ({ id, name: 'get_weather', args, type: 'tool_call' as const })
    const messages: BaseMessage[] = [
      new SystemMessage('sys one'),
      new SystemMessage('   '),
      new SystemMessage({ content: [{ type: 'text', text: 'sys two' }] }),
      new HumanMessage({
        content: [
          { type: 'text', text: 'look' },
          { type: 'text', text: '  ' },
          { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } },
          { type: 'image_url', image_url: 'data:IMAGE/JPG;base64,BBBB' },
          { type: 'image_url', image_url: { url: 'https://example.com/y.png' } }
        ]
      }),
      new AIMessage({ content: 'Reading.', tool_calls: [call('c1', { city: 'Paris' }), call('c2', { city: 'Rome' })] }),
      new ToolMessage({ content: [{ type: 'text', text: 'sun' }, { type: 'text', text: 'ny' }], tool_call_id: 'c1' }),
      new HumanMessage('also this'),
      new ToolMessage({ content: '  ', tool_call_id: 'c2' }),
      new SystemMessage('mid-history note'),
      new SystemMessage(' '),
      new AIMessage({ content: [{ type: 'text', text: 'Done' }, { type: 'output_text', text: '.' }] as any }),
      new AIMessage({ content: '  ' }),
      new AIMessage({ content: '', tool_calls: [call('c3', {})] }),
      new ToolMessage({ content: 'cloudy', tool_call_id: 'c3' })
    ]
    const project = (midHistorySystem: ModelCapabilityStates['midHistorySystem']) =>
      projectAnthropicMessages({ messages, nativeReplay: [], target: target({ midHistorySystem }) })
    const before = JSON.stringify(messages)
    const wrapped = project('unknown')
    assert.deepEqual(wrapped.system, [
      { type: 'text', text: 'sys one' },
      { type: 'text', text: 'sys two' }
    ])
    const firstTurns = [
      {
        role: 'user',
        content: [
          { type: 'text', text: 'look' },
          { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } },
          { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: 'BBBB' } },
          { type: 'image', source: { type: 'url', url: 'https://example.com/y.png' } }
        ]
      },
      {
        role: 'assistant',
        content: [
          { type: 'text', text: 'Reading.' },
          { type: 'tool_use', id: 'c1', name: 'get_weather', input: { city: 'Paris' } },
          { type: 'tool_use', id: 'c2', name: 'get_weather', input: { city: 'Rome' } }
        ]
      }
    ]
    const lastTurns = [
      {
        role: 'assistant',
        content: [
          { type: 'text', text: 'Done.' },
          { type: 'tool_use', id: 'c3', name: 'get_weather', input: {} }
        ]
      },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'c3', content: 'cloudy' }] }
    ]
    const results = [
      { type: 'tool_result', tool_use_id: 'c1', content: 'sunny' },
      { type: 'tool_result', tool_use_id: 'c2' }
    ]
    assert.deepEqual(wrapped.messages, [
      ...firstTurns,
      {
        role: 'user',
        content: [...results, { type: 'text', text: 'also this' }, { type: 'text', text: '<system-message>\nmid-history note\n</system-message>' }]
      },
      ...lastTurns
    ])
    for (const state of ['forbidden', 'unknown'] as const) assert.deepEqual(project(state), wrapped, state)
    const native = project('allowed')
    assert.deepEqual(native.system, wrapped.system, 'never lifted into the top-level system')
    assert.deepEqual(native.messages, [
      ...firstTurns,
      { role: 'user', content: [...results, { type: 'text', text: 'also this' }] },
      { role: 'system', content: 'mid-history note' },
      ...lastTurns
    ])
    assert.deepEqual(project('required'), native)
    assert.equal(JSON.stringify(messages), before, 'the transcript is never modified')

    const systemOnlyRun = projectAnthropicMessages({
      messages: [new HumanMessage('a'), new AIMessage('b'), new SystemMessage('note')],
      nativeReplay: [],
      target: target({ midHistorySystem: 'allowed' })
    })
    assert.deepEqual(systemOnlyRun.messages.slice(2), [{ role: 'system', content: 'note' }], 'a request may end with a system turn')
  })

  await runCase('projection: content Anthropic cannot take, an empty request and an assistant prefill are refused', () => {
    const refuses = (messages: BaseMessage[], pattern: RegExp) =>
      assert.throws(() => projectAnthropicMessages({ messages, nativeReplay: [], target: target() }), isUnsupported(pattern), String(pattern))
    const hi = new HumanMessage('hi')
    const image = (url: unknown) => new HumanMessage({ content: [{ type: 'image_url', image_url: url }] as any })
    refuses([new SystemMessage({ content: [{ type: 'image_url', image_url: { url: 'x' } }] }), hi], /system message has a image_url block/)
    refuses([hi, new AIMessage('a'), new SystemMessage({ content: [{ type: 'file', data: 'x' }] as any }), hi], /system message has a file block/)
    refuses([image({ url: '' })], /image block has no url/)
    refuses([image({})], /image block has no url/)
    refuses([image('data:image/png,AAAA')], /image data URL is not base64/)
    refuses([image('data:image/bmp;base64,AAAA')], /image type image\/bmp is not supported/)
    refuses([image('data:application/pdf;base64,AAAA')], /image type application\/pdf is not supported/)
    refuses([image('ftp://example.com/y.png')], /neither a base64 data URL nor http\(s\)/)
    refuses([new HumanMessage({ content: [{ type: 'file', data: 'x' }] as any })], /user message has a file block/)
    refuses([hi, new AIMessage({ content: [{ type: 'image_url', image_url: { url: 'x' } }] as any }), hi], /assistant message has a image_url block/)
    refuses([hi, new AIMessage({ content: [{ type: 'thinking', thinking: 'x', signature: 's' }] as any }), hi], /assistant message has a thinking block/)
    refuses([new ToolMessage({ content: [{ type: 'image_url', image_url: { url: 'x' } }] as any, tool_call_id: 'c' })], /tool message has a image_url block/)
    refuses([new ToolMessage({ content: 'x', tool_call_id: '' })], /tool result without a call id/)
    refuses([hi, Object.assign(new AIMessage('a'), { tool_calls: [{ name: 'f', args: {} }] }), hi], /assistant tool call without id or name/)
    refuses([hi, Object.assign(new AIMessage('a'), { tool_calls: [{ id: 'c', name: '', args: {} }] }), hi], /assistant tool call without id or name/)
    refuses([new ChatMessage('x', 'critic')], /generic messages cannot be sent/)
    refuses([], /the request has no message to send/)
    refuses([new SystemMessage('only a system prompt')], /the request has no message to send/)
    refuses([new HumanMessage('   '), new AIMessage('')], /the request has no message to send/)
    refuses([hi, new AIMessage('a prefill')], /ends with an assistant turn \(an assistant prefill is not sent\)/)
    refuses([hi, new AIMessage('a'), new SystemMessage('   ')], /ends with an assistant turn/)

    const error = (() => {
      try {
        projectAnthropicMessages({ messages: [hi, new AIMessage('a prefill')], nativeReplay: [], target: target() })
      } catch (caught) {
        return caught
      }
      return null
    })()
    assert.equal(classifyModelError(error, { stage: 'pre-request', aborted: false }).kind, 'capability', 'a projection refusal is not retried')
    assert.match(String((error as Error).message), /^anthropic-messages: /)
  })

  await runCase('projection: a reused tool_use id is renamed for its turn, with the tool results that follow it', () => {
    const turn = (calls: Array<[string, string]>) =>
      new AIMessage({ content: '', tool_calls: calls.map(([id, city]) => ({ id, name: 'get_weather', args: { city }, type: 'tool_call' as const })) })
    const result = (id: string, content: string) => new ToolMessage({ content, tool_call_id: id })
    const messages: BaseMessage[] = [
      new HumanMessage('go'),
      turn([['call_0', 'Paris']]),
      result('call_0', 'r1'),
      turn([['call_0', 'Rome'], ['call_1', 'Oslo']]),
      result('call_0', 'r2'),
      result('call_1', 'r3'),
      turn([['call_0', 'Nice']]),
      result('call_0', 'r4')
    ]
    const before = JSON.stringify(messages)
    const projected = projectAnthropicMessages({ messages, nativeReplay: [], target: target() }).messages
    const ids = projected.map((message) =>
      (message.content as Array<Record<string, any>>).map((block) => block.id ?? block.tool_use_id ?? block.type)
    )
    assert.deepEqual(ids, [['text'], ['call_0'], ['call_0'], ['call_0_1', 'call_1'], ['call_0_1', 'call_1'], ['call_0_2'], ['call_0_2']])
    const contents = projected.flatMap((message) => (message.content as Array<Record<string, any>>).filter((block) => block.type === 'tool_result'))
    assert.deepEqual(contents.map((block) => block.content), ['r1', 'r2', 'r3', 'r4'], 'every result stays with its own call')
    assert.equal(JSON.stringify(messages), before, 'application identities are untouched')

    const long = 'x'.repeat(64)
    const longIds = projectAnthropicMessages({
      messages: [new HumanMessage('go'), turn([[long, 'a']]), result(long, 'r1'), turn([[long, 'b']]), result(long, 'r2')],
      nativeReplay: [],
      target: target()
    }).messages.map((message) => (message.content as Array<Record<string, any>>).map((block) => block.id ?? block.tool_use_id))
    const renamed = longIds[3][0] as string
    assert.match(renamed, /^x{55}_[0-9a-f]{8}$/, 'hashed down to the 64-character wire limit')
    assert.deepEqual(longIds.slice(1), [[long], [long], [renamed], [renamed]])
  })

  await runCase('decoder: a thinking tool turn streams reasoning, text, call identity, arguments, then usage', () => {
    const events = turnEvents()
    const { decoder, deltas } = decodeAll(prepare(history()), events)
    assert.deepEqual(
      deltas.map((delta) => delta.body.type),
      ['reasoning_delta', 'reasoning_delta', 'text_delta', 'text_delta', 'tool_call_delta', 'tool_call_delta', 'tool_call_delta', 'usage']
    )
    assert.deepEqual(
      deltas.slice(4, 7).map((delta) => (delta.body as any).toolCalls),
      [[{ index: 0, wireCallId: 'toolu_01', wireToolName: 'get_weather' }], [{ index: 0, argsDelta: '{"city":' }], [{ index: 0, argsDelta: '"Paris"}' }]]
    )
    assert.deepEqual((deltas[7].body as any).usage, FINAL_USAGE)
    assert.equal(decoder.reasoningText, THOUGHT)
    assert.equal(decoder.partialText, TEXT)
    assert.equal(decoder.modelName, 'claude-haiku-4-5')
    assert.equal(decoder.stopReason, 'tool_use')
    assert.equal(decoder.started && decoder.stopped, true)
    assert.equal(decoder.rawChunks.length, events.length)
    assert.equal(JSON.stringify(decoder.rawChunks).includes(SIGNATURE), false, 'raw chunks never hold a signature')
    assert.ok(JSON.stringify(decoder.rawChunks).includes('[omitted]'))
    assert.equal(decoder.ignoredEvents + decoder.ignoredContent + decoder.duplicateEvents + decoder.lateEvents, 0)
    assert.deepEqual(decoder.flush(), [])

    const redacted = decodeAll(prepare(history()), turnEvents({ blocks: [redactedBlock(), textBlock('ok')] })).decoder
    assert.equal(JSON.stringify(redacted.rawChunks).includes(REDACTED), false, 'nor redacted thinking data')
    const two = decodeAll(prepare(history()), turnEvents({ blocks: [thinkingBlock(SIGNATURE, ['first']), textBlock('a'), thinkingBlock(SIGNATURE, ['second', ' part'])] }))
    assert.equal(two.decoder.reasoningText, 'first\n\nsecond part', 'thinking blocks read as one text, a blank line apart')
    assert.deepEqual(
      two.deltas.filter((delta) => delta.body.type === 'reasoning_delta').map((delta) => (delta.body as any).delta),
      ['first', '\n\nsecond', ' part']
    )
  })

  await runCase('decoder: start-block values, deltas, pings and repeated stops yield the same turn (metamorphic)', async () => {
    const p = prepare(history())
    const reference = await resultOf(p, turnEvents())
    const startValues = turnEvents().filter((event) => event.type !== 'content_block_delta')
    startValues[1] = { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: THOUGHT, signature: SIGNATURE } }
    startValues[3] = { type: 'content_block_start', index: 1, content_block: { type: 'text', text: TEXT } }
    startValues[5] = { type: 'content_block_start', index: 2, content_block: { type: 'tool_use', id: 'toolu_01', name: 'get_weather', input: { city: 'Paris' } } }
    const noisy = turnEvents().flatMap((event) =>
      event.type === 'content_block_stop' ? [{ type: 'ping' }, event, event] : event.type === 'message_stop' ? [event, { type: 'ping' }, event] : [event]
    )
    const signedTwice = turnEvents({ blocks: [thinkingBlock('SIG-OLD'), textBlock(TEXT), toolBlock()] })
    assert.deepEqual(signedTwice[4].delta, { type: 'signature_delta', signature: 'SIG-OLD' })
    signedTwice.splice(5, 0, { type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: SIGNATURE } })
    for (const [name, events] of [
      ['start values', startValues],
      ['pings and repeats', noisy],
      ['latest signature wins', signedTwice]
    ] as const) {
      const result = await resultOf(p, events)
      assert.deepEqual(result.message.content, reference.message.content, name)
      assert.deepEqual(result.message.tool_calls, reference.message.tool_calls, name)
      assert.equal(result.reasoningText, reference.reasoningText, name)
      assert.deepEqual(result.sidecars, reference.sidecars, name)
      assert.deepEqual(result.usage, reference.usage, name)
    }
    const counts = decodeAll(p, noisy).decoder
    assert.deepEqual([counts.ignoredEvents, counts.duplicateEvents, counts.lateEvents], [3, 3, 2])
    assert.equal(counts.rawChunks.length, noisy.length - 2, 'late events are not recorded')
    const start = decodeAll(p, startValues).deltas.filter((delta) => delta.body.type === 'tool_call_delta')
    assert.deepEqual(
      start.map((delta) => (delta.body as any).toolCalls),
      [[{ index: 0, wireCallId: 'toolu_01', wireToolName: 'get_weather' }], [{ index: 0, argsDelta: '{"city":"Paris"}' }]],
      'a complete start input streams as one argument delta at the block stop'
    )
  })

  await runCase('decoder: malformed events and contradicting events fail as stream integrity errors', () => {
    const p = prepare(history())
    const [messageStart, thinkingStart] = turnEvents()
    const textStart = { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }
    const toolStart = (input: unknown) => ({ type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'toolu_1', name: 'f', input } })
    const delta = (index: number, body: unknown) => ({ type: 'content_block_delta', index, delta: body })
    const fails = (events: unknown[], reason: 'conflict' | 'malformed', pattern: RegExp) =>
      assert.throws(() => decodeAll(p, events), isIntegrity(reason, pattern), String(pattern))

    for (const event of [null, 'x', 3, [], {}, { type: 7 }]) fails([event], 'malformed', /not an object with a type/)
    fails([textStart], 'malformed', /content_block_start arrived before message_start/)
    fails([{ type: 'message_stop' }], 'malformed', /message_stop arrived before message_start/)
    fails([{ type: 'message_delta', delta: { stop_reason: 'end_turn' } }], 'malformed', /message_delta arrived before message_start/)
    fails([{ type: 'message_start' }], 'malformed', /message_start has no message/)
    fails([{ type: 'message_start', message: { content: [{ type: 'text', text: 'x' }] } }], 'malformed', /carries content blocks/)
    for (const index of [undefined, -1, 1.5, '0']) {
      fails([messageStart, { ...textStart, index }], 'malformed', /content_block_start has no block index/)
    }
    fails([messageStart, { type: 'content_block_start', index: 0, content_block: {} }], 'malformed', /content block 0 has no type/)
    fails([messageStart, { type: 'content_block_start', index: 0 }], 'malformed', /content block 0 has no type/)
    fails([messageStart, { ...textStart, content_block: { type: 'text', text: 5 } }], 'malformed', /text block text is not a string/)
    fails([messageStart, { ...thinkingStart, content_block: { type: 'thinking', thinking: '', signature: 9 } }], 'malformed', /thinking signature is not a string/)
    fails([messageStart, { type: 'content_block_start', index: 0, content_block: { type: 'redacted_thinking', data: {} } }], 'malformed', /redacted thinking data is not a string/)
    fails([messageStart, { ...toolStart({}), content_block: { type: 'tool_use', id: 1, name: 'f' } }], 'malformed', /tool_use id is not a string/)
    for (const input of ['x', [], 3]) fails([messageStart, toolStart(input)], 'malformed', /tool_use block 0 input is not an object/)
    fails([messageStart, textStart, delta(0, { text: 'x' })], 'malformed', /delta of content block 0 has no type/)
    fails([messageStart, textStart, delta(0, 'x')], 'malformed', /delta of content block 0 has no type/)
    fails([messageStart, textStart, delta(0, { type: 'text_delta' })], 'malformed', /text delta is not a string/)
    fails([messageStart, thinkingStart, delta(0, { type: 'thinking_delta', thinking: null })], 'malformed', /thinking delta is not a string/)
    fails([messageStart, thinkingStart, delta(0, { type: 'signature_delta' })], 'malformed', /signature delta is not a string/)
    fails([messageStart, toolStart({}), delta(0, { type: 'input_json_delta', partial_json: {} })], 'malformed', /input_json delta is not a string/)

    fails([messageStart, messageStart], 'conflict', /a second message_start arrived/)
    fails([messageStart, textStart, textStart], 'conflict', /content block 0 started twice/)
    fails([messageStart, textStart, { type: 'content_block_stop', index: 0 }, textStart], 'conflict', /content block 0 started twice/)
    fails([messageStart, delta(3, { type: 'text_delta', text: 'x' })], 'conflict', /content_block_delta for content block 3, which never started/)
    fails([messageStart, { type: 'content_block_stop', index: 3 }], 'conflict', /content_block_stop for content block 3, which never started/)
    fails([messageStart, textStart, { type: 'content_block_stop', index: 0 }, delta(0, { type: 'text_delta', text: 'x' })], 'conflict', /received a delta after it stopped/)
    fails([messageStart, thinkingStart, delta(0, { type: 'text_delta', text: 'x' })], 'conflict', /text_delta for thinking block 0/)
    fails([messageStart, textStart, delta(0, { type: 'signature_delta', signature: 's' })], 'conflict', /signature_delta for text block 0/)
    fails([messageStart, textStart, delta(0, { type: 'input_json_delta', partial_json: '{}' })], 'conflict', /input_json_delta for text block 0/)
    fails([messageStart, toolStart({ a: 1 }), delta(0, { type: 'input_json_delta', partial_json: '{"a":1}' })], 'conflict', /has a start input and partial_json/)
    // the decoder state after a failure is not used: the gate fails the attempt
  })

  await runCase('decoder: message_stop ends a complete response only; a call id names one tool_use block', async () => {
    const p = prepare(history())
    const fails = (events: unknown[], reason: 'conflict' | 'malformed', pattern: RegExp) =>
      assert.throws(() => decodeAll(p, events), isIntegrity(reason, pattern), String(pattern))
    const events = turnEvents()
    const [messageStart] = events
    const textStart = { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }
    const stop = { type: 'message_stop' }
    // a truncated response (the reviewer's repro: message_stop while a block is open) is not a complete turn
    fails([messageStart, textStart, { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'partial' } }, stop], 'malformed', /content block 0 was open/)
    fails([...events.slice(0, 3), stop], 'malformed', /content block 0 was open/)
    const lastStop = events.map((event) => event.type).lastIndexOf('content_block_stop')
    fails([...events.slice(0, lastStop), stop], 'malformed', /content block 2 was open/)
    // every block stopped, but no message_delta named the stop reason
    fails(events.filter((event) => event.type !== 'message_delta'), 'malformed', /without a message_delta stop_reason/)
    for (const stopReason of [null, '', 7]) {
      const delta = events.map((event) => (event.type === 'message_delta' ? { ...event, delta: { stop_reason: stopReason } } : event))
      fails(delta, 'malformed', /without a message_delta stop_reason/)
    }
    fails([messageStart, stop], 'malformed', /without a message_delta stop_reason/)
    // controls: the complete stream and a block-less complete stream decode and assemble
    assert.equal((await resultOf(p, events)).message.tool_calls?.length, 1)
    assert.doesNotThrow(() => decodeAll(p, [messageStart, { type: 'message_delta', delta: { stop_reason: 'end_turn' } }, stop]))
    // a stream that ends without message_stop is unaffected (an interrupted stream; its partial is classified elsewhere)
    assert.doesNotThrow(() => decodeAll(p, turnEvents({ terminal: false })))

    // two tool_use blocks under one id: tool results address a call by id, so the turn cannot be answered
    const second = toolBlock(['{"city":"Rome"}'], 'toolu_01', 'get_weather')
    fails(turnEvents({ blocks: [toolBlock(), second] }), 'conflict', /tool_use blocks 0 and 1 share id toolu_01/)
    fails(turnEvents({ blocks: [textBlock('x'), toolBlock(), thinkingBlock(), second] }), 'conflict', /tool_use blocks 1 and 3 share id toolu_01/)
    const distinct = await resultOf(p, turnEvents({ blocks: [toolBlock(), toolBlock(['{"city":"Rome"}'], 'toolu_02')] }))
    assert.deepEqual(distinct.message.tool_calls?.map((call) => call.args), [{ city: 'Paris' }, { city: 'Rome' }])
  })

  await runCase('decoder: unknown blocks, citations, unknown deltas and future events are counted, never projected', () => {
    const p = prepare(history())
    const base = turnEvents({ blocks: [textBlock(TEXT)] })
    const serverTool = [
      { type: 'content_block_start', index: 5, content_block: { type: 'server_tool_use', id: 'srvtoolu_1', name: 'web_search', input: {} } },
      { type: 'content_block_delta', index: 5, delta: { type: 'input_json_delta', partial_json: '{"query":"x"}' } },
      { type: 'content_block_delta', index: 5, delta: { type: 'text_delta', text: 'never shown' } },
      { type: 'content_block_stop', index: 5 }
    ]
    const citation = { type: 'content_block_delta', index: 0, delta: { type: 'citations_delta', citation: { type: 'char_location', cited_text: 'x' } } }
    const futureDelta = { type: 'content_block_delta', index: 0, delta: { type: 'text_summary_delta', text: 'x' } }
    for (const [name, extra, ignoredContent] of [
      ['server tool block', serverTool, 1],
      ['citation', [citation], 1],
      ['unknown delta kind', [futureDelta], 1]
    ] as const) {
      const events = name === 'server tool block' ? beforeEnd(base, ...extra) : [...base.slice(0, 3), ...extra, ...base.slice(3)]
      const { decoder, deltas } = decodeAll(p, events)
      assert.equal(decoder.ignoredContent, ignoredContent, name)
      assert.equal(decoder.partialText, TEXT, `${name}: only text blocks are text`)
      assert.deepEqual(decoder.calls(), [], `${name}: only tool_use blocks are calls`)
      assert.equal(deltas.filter((delta) => delta.body.type === 'text_delta').length, 1, name)
    }
    const future = decodeAll(p, beforeEnd(base, { type: 'message_annotation', data: 'x' }, { type: 'ping' })).decoder
    assert.deepEqual([future.ignoredEvents, future.ignoredContent], [2, 0])
    assert.equal(JSON.stringify(future.rawChunks).includes('"data":"x"'), false, 'a data field is omitted wherever it appears')
  })

  await runCase('decoder: provider errors inside the stream carry the error type and its HTTP-equivalent status', () => {
    const p = prepare(history())
    const types: Array<[string, number, string, boolean]> = [
      ['invalid_request_error', 400, 'invalid_request', false],
      ['authentication_error', 401, 'auth', false],
      ['billing_error', 402, 'permission', false],
      ['permission_error', 403, 'permission', false],
      ['not_found_error', 404, 'not_found', false],
      ['request_too_large', 413, 'invalid_request', false],
      ['rate_limit_error', 429, 'rate_limit', true],
      ['api_error', 500, 'server', true],
      ['timeout_error', 504, 'server', true],
      ['overloaded_error', 529, 'server', true]
    ]
    for (const [type, status, kind, retryable] of types) {
      let caught: unknown
      try {
        decodeAll(p, [...turnEvents().slice(0, 3), apiError(type, `${type} happened`)])
      } catch (error) {
        caught = error
      }
      assert.ok(caught instanceof AnthropicStreamError, type)
      assert.deepEqual([caught.status, caught.code, caught.message, caught.error], [status, type, `${type} happened`, { type, message: `${type} happened` }])
      const classification = REG.classifyError(caught, STREAMING)
      assert.deepEqual([classification.kind, classification.status, classification.code, classification.retryable], [kind, status, type, retryable], type)
    }
    const unknown = new AnthropicStreamError({ type: 'brand_new_error' }, 'fallback text')
    assert.deepEqual([unknown.status, unknown.code, unknown.message], [undefined, 'brand_new_error', 'fallback text'])
    assert.deepEqual([REG.classifyError(unknown, STREAMING).kind, REG.classifyError(unknown, STREAMING).retryable], ['unknown', true])
    const unsafe = new AnthropicStreamError({ type: 'has spaces and <html>', message: 'm' }, 'f')
    assert.deepEqual([unsafe.code, unsafe.status, unsafe.error.type], [undefined, undefined, 'has spaces and <html>'], 'only safe tokens become codes')
    const bare = new AnthropicStreamError(undefined, 'The provider reported an error in the response stream.')
    assert.deepEqual(bare.error, { type: null, message: 'The provider reported an error in the response stream.' })
    const overflow = new AnthropicStreamError({ type: 'invalid_request_error', message: 'prompt is too long: 210000 tokens > 200000 maximum' }, 'f')
    assert.deepEqual([REG.classifyError(overflow, STREAMING).kind, REG.classifyError(overflow, STREAMING).retryable], ['context_window', false])
  })

  await runCase('usage normalization: input counts uncached, cache writes and cache reads; later values replace earlier ones', () => {
    assert.deepEqual(
      normalizeAnthropicUsage({
        input_tokens: 50,
        cache_creation_input_tokens: 10,
        cache_read_input_tokens: 40,
        output_tokens: 20,
        output_tokens_details: { thinking_tokens: 7 }
      }),
      { inputTokens: 100, outputTokens: 20, totalTokens: 120, reasoningTokens: 7, cachedInputTokens: 40 }
    )
    assert.deepEqual(normalizeAnthropicUsage({ input_tokens: 3 }), { inputTokens: 3 })
    assert.deepEqual(normalizeAnthropicUsage({ output_tokens: 5, cache_read_input_tokens: 4 }), { outputTokens: 5, cachedInputTokens: 4 })
    assert.equal(normalizeAnthropicUsage({ input_tokens: -1, output_tokens: Number.NaN, cache_read_input_tokens: '9' }), undefined)
    for (const garbage of [undefined, null, 3, 'x', [1], {}]) assert.equal(normalizeAnthropicUsage(garbage), undefined)

    const events = turnEvents({ blocks: [textBlock(TEXT)] })
    events[events.length - 2] = { ...events[events.length - 2], usage: { output_tokens: 30, input_tokens: null, cache_read_input_tokens: 45 } }
    const { decoder, deltas } = decodeAll(prepare(history()), events)
    assert.deepEqual(decoder.normalizedUsage, { inputTokens: 95, outputTokens: 30, totalTokens: 125, cachedInputTokens: 45 }, 'null keeps the earlier value')
    assert.deepEqual(deltas.filter((delta) => delta.body.type === 'usage').length, 1, 'message_start usage is not a delta of its own')
  })

  await runCase('assembly: a completed thinking tool turn -> app-identity message, usage, one bound opaque sidecar', async () => {
    const p = prepare(history())
    const result = await resultOf(p, turnEvents())
    const message = result.message as AIMessage
    assert.equal(message.content, TEXT)
    assert.deepEqual(message.tool_calls, [{ type: 'tool_call', id: 'toolu_01', name: 'get_weather', args: { city: 'Paris' } }])
    assert.deepEqual(message.invalid_tool_calls, [])
    assert.deepEqual(message.usage_metadata, { input_tokens: 90, output_tokens: 120, total_tokens: 210, input_token_details: { cache_read: 40 } })
    assert.equal(message.response_metadata.model_name, 'claude-haiku-4-5')
    assert.equal(message.response_metadata.stop_reason, 'tool_use')
    assert.equal(result.reasoningText, THOUGHT)
    assert.deepEqual(result.stop, { reason: 'tool_calls' })
    assert.deepEqual(result.usage, FINAL_USAGE)
    assert.equal(result.requestFingerprint, p.requestFingerprint)

    const [draft] = result.sidecars
    assert.equal(result.sidecars.length, 1)
    assert.equal(draft.kind, 'anthropic.thinking')
    assert.equal(draft.redaction, 'opaque')
    assert.equal(draft.targetFingerprint, p.target.targetFingerprint)
    assert.equal(draft.replayKey, p.replayKey)
    assert.equal(draft.prefixDigest, computePrefixDigests(p)[p.messages.length], 'bound to the whole request it answered')
    assert.equal(draft.contentHash, messageContentHash(message))
    assert.deepEqual(draft.payload, {
      blocks: [{ type: 'thinking', thinking: THOUGHT, signature: SIGNATURE }],
      positions: [0],
      layout: [
        { type: 'text', textLength: TEXT.length },
        { type: 'tool_use', id: 'toolu_01', name: 'get_weather' }
      ]
    })
    assert.ok(validateSidecarDraft(draft).ok)
    assert.equal(JSON.stringify(result.rawChunks).includes(SIGNATURE), false)
    assert.equal(JSON.stringify(message).includes(SIGNATURE), false, 'the message never carries opaque material')

    const textOnly = await resultOf(p, turnEvents({ blocks: [textBlock('Sunny.')] }))
    assert.deepEqual(textOnly.stop, { reason: 'stop' })
    assert.deepEqual(textOnly.sidecars, [], 'nothing to replay without thinking')
    assert.equal(textOnly.reasoningText, '')

    const layered = await resultOf(
      p,
      turnEvents({ blocks: [thinkingBlock(), textBlock('Part one. '), redactedBlock(), textBlock(''), textBlock('Part two.'), toolBlock()] })
    )
    assert.equal(layered.message.content, 'Part one. Part two.')
    assert.deepEqual(
      layered.sidecars[0].payload,
      {
        blocks: [
          { type: 'thinking', thinking: THOUGHT, signature: SIGNATURE },
          { type: 'redacted_thinking', data: REDACTED }
        ],
        positions: [0, 2],
        layout: [
          { type: 'text', textLength: 10 },
          { type: 'text', textLength: 9 },
          { type: 'tool_use', id: 'toolu_01', name: 'get_weather' }
        ]
      },
      'empty text blocks are left out of the layout'
    )
    const signatureOnly = await resultOf(p, turnEvents({ blocks: [thinkingBlock(SIGNATURE, []), textBlock('ok')] }))
    assert.deepEqual((signatureOnly.sidecars[0].payload as any).blocks, [{ type: 'thinking', thinking: '', signature: SIGNATURE }])
  })

  await runCase('assembly: no sidecar when the turn could not be replayed exactly', async () => {
    const p = prepare(history())
    const none = async (events: unknown[], prepared = p) => {
      const result = await resultOf(prepared, events)
      assert.deepEqual(result.sidecars, [])
      return result
    }
    await none(turnEvents(), prepare(history(), { t: target({ nativeReasoningReplay: 'forbidden' }) }))
    // a decision stores no native material, even from a thinking model (control: the same turn as a main turn does)
    const thinker = target({}, { reasoning: ALWAYS_THINKS })
    const decided = turnEvents({ blocks: [thinkingBlock(), toolBlock(['{"done":true}'], 'toolu_d', 'decide')] })
    await none(decided, decision(thinker, [toolNamed('decide')]))
    assert.equal((await resultOf(prepare(history(), { t: thinker, tools: [toolNamed('decide')] }), decided)).sidecars.length, 1)
    await none(turnEvents({ blocks: [thinkingBlock(null), textBlock(TEXT)] }))
    await none(turnEvents({ blocks: [thinkingBlock('undefined'), textBlock(TEXT)] }))
    await none(turnEvents({ blocks: [redactedBlock(''), textBlock(TEXT)] }))
    await none(turnEvents({ blocks: [thinkingBlock(), textBlock('  '), toolBlock()] }))
    const events = turnEvents()
    const serverTool = { type: 'content_block_start', index: 7, content_block: { type: 'server_tool_use', id: 's', name: 'web_search', input: {} } }
    await none(beforeEnd(events, serverTool, { type: 'content_block_stop', index: 7 }))
    await none([...events.slice(0, 8), { type: 'content_block_delta', index: 1, delta: { type: 'citations_delta', citation: {} } }, ...events.slice(8)])
    // a block still open at message_stop is a truncated response, not a turn without replay: the decoder fails closed
    assert.throws(
      () => decodeAll(p, events.filter((event) => !(event.type === 'content_block_stop' && event.index === 1))),
      isIntegrity('malformed', /message_stop arrived while content block 1 was open/)
    )

    const broken = await none(turnEvents({ blocks: [thinkingBlock(), toolBlock(['{"city":'])] }))
    assert.deepEqual(broken.message.tool_calls, [])
    const invalid = (broken.message as AIMessage).invalid_tool_calls ?? []
    assert.deepEqual(invalid.map((call) => [call.id, call.name, call.args]), [['toolu_01', 'get_weather', '{"city":']])
    assert.match(String(invalid[0].error), /not valid JSON/)
    assert.deepEqual(broken.stop, { reason: 'tool_calls' })
    const arrayArgs = await none(turnEvents({ blocks: [toolBlock(['[1]'])] }))
    assert.match(String((arrayArgs.message as AIMessage).invalid_tool_calls?.[0].error), /not a JSON object/)
    const anonymous = await none(turnEvents({ blocks: [thinkingBlock(), toolBlock(['{}'], '', '')] }))
    assert.match(String((anonymous.message as AIMessage).invalid_tool_calls?.[0].error), /no id or name/)
    // an unfinished tool block at message_stop fails the stream (an interrupted stream's partial keeps finished calls only)
    assert.throws(
      () => decodeAll(p, turnEvents().filter((event) => !(event.type === 'content_block_stop' && event.index === 2))),
      isIntegrity('malformed', /content block 2 was open/)
    )

    const noArgs = await resultOf(p, turnEvents({ blocks: [toolBlock([])] }))
    assert.deepEqual(noArgs.message.tool_calls?.[0].args, {}, 'a call without arguments has an empty input')
    const truncated = await resultOf(p, turnEvents({ blocks: [thinkingBlock(), textBlock('Cut')], stop: 'max_tokens' }))
    assert.deepEqual(truncated.stop, { reason: 'max_tokens' }, 'other stop reasons are reported as sent')
    assert.equal(truncated.sidecars.length, 1, 'signed thinking of a cut answer still replays')
  })

  await runCase('assembly failures: no message_stop, an empty or thinking-only answer, a foreign decoder', async () => {
    const p = prepare(history())
    const cut = await assemble(p, decodeAll(p, turnEvents({ terminal: false })).decoder)
    assert.ok(!cut.ok && isIntegrity('malformed', /ended without message_stop/)(cut.error))
    assert.equal(!cut.ok && (cut.partial?.message as AIMessage).content, TEXT)
    assert.deepEqual(!cut.ok && cut.partial?.message?.tool_calls?.map((call) => call.id), ['toolu_01'], 'a finished call survives')
    assert.equal(!cut.ok && cut.partial?.reasoningText, THOUGHT)

    const events = turnEvents()
    const firstArgs = events.findIndex((event) => event.delta?.type === 'input_json_delta')
    const callStop = events.findIndex((event) => event.type === 'content_block_stop' && event.index === 2)
    for (const end of [firstArgs + 1, callStop]) {
      const interrupted = decodeAll(p, events.slice(0, end)).decoder.partial()
      assert.equal(interrupted.partialText, TEXT)
      assert.deepEqual(interrupted.message?.tool_calls, [], 'an unfinished call is never kept, even with complete JSON so far')
      assert.deepEqual((interrupted.message as AIMessage).invalid_tool_calls, [], 'nor reported as invalid: it may still have finished')
      assert.equal(interrupted.reasoningText, THOUGHT)
    }
    assert.equal(new AnthropicStreamDecoder(p).partial().message, null)
    assert.equal(decodeAll(p, events.slice(0, 4)).decoder.partial().message, null, 'reasoning alone is no partial message')

    const empty = await assemble(p, decodeAll(p, turnEvents({ blocks: [] })).decoder)
    assert.ok(!empty.ok && isGateError('empty_response')(empty.error))
    assert.match(String(!empty.ok && (empty.error as Error).message), /stop_reason=end_turn\)/)
    for (const blocks of [[thinkingBlock()], [textBlock('  \n')], [thinkingBlock(), textBlock(' ')]]) {
      const outcome = await assemble(p, decodeAll(p, turnEvents({ blocks })).decoder)
      assert.ok(!outcome.ok && isGateError('empty_response')(outcome.error))
    }
    // a stream whose message_delta names no stop reason never assembles (it is not a complete Messages response)
    const noReason = turnEvents({ blocks: [] }).map((event) => (event.type === 'message_delta' ? { type: 'message_delta', delta: {} } : event))
    assert.throws(() => decodeAll(p, noReason), isIntegrity('malformed', /without a message_delta stop_reason/))

    const foreign: StreamDecoder = { decode: () => [], flush: () => [], partial: () => ({ message: null, rawChunks: [], partialText: '', reasoningText: '' }) }
    const outcome = await assemble(p, foreign)
    assert.ok(!outcome.ok && isGateError('invalid_transport')(outcome.error))
  })

  await runCase('replay: the same target gets its signed thinking back, in place, with the current text and arguments', async () => {
    const r1 = await resultOf(prepare(history()), turnEvents())
    const record = recordOf(r1, 'a1')
    const p2 = prepare(followUp(r1))
    assert.deepEqual(p2.messageIds, ['s0', 'u1', 'a1', 't1'])
    const projection = REG.projectReplay(p2, [record])
    assert.equal(projection.injected, 1)
    assert.deepEqual(projection.skipped, [])
    for (const key of ['target', 'policy', 'messages', 'tools'] as const) assert.equal(projection.prepared[key], p2[key], key)
    assert.deepEqual(projection.prepared.nativeReplay.map((entry) => [entry.messageIndex, entry.sidecarId]), [[2, 'sc1']])
    const replayed = withNativeReplay(p2, projection.prepared.nativeReplay)
    assert.notEqual(replayed.requestFingerprint, p2.requestFingerprint)
    const toolUse = { type: 'tool_use', id: 'toolu_01', name: 'get_weather', input: { city: 'Paris' } }
    assert.deepEqual(buildAnthropicBody(replayed).messages, [
      { role: 'user', content: [{ type: 'text', text: 'Weather in Paris?' }] },
      { role: 'assistant', content: [{ type: 'thinking', thinking: THOUGHT, signature: SIGNATURE }, { type: 'text', text: TEXT }, toolUse] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_01', content: 'Sunny, 21 C' }] }
    ])
    assert.deepEqual(
      (buildAnthropicBody(p2).messages as unknown[])[1],
      { role: 'assistant', content: [{ type: 'text', text: TEXT }, toolUse] },
      'without replay no assistant message carries a thinking block'
    )

    // the reply to the replayed request binds to the same prefix chain, so both turns replay on the next request
    const r2 = await resultOf(replayed, turnEvents({ blocks: [thinkingBlock('SIG-2', ['Sunny.']), textBlock('It is sunny.')], id: '2' }))
    const p3 = prepare([...followUp(r1), committed(r2, 'a2'), withId(new HumanMessage('Thanks'), 'u2')])
    const both = REG.projectReplay(p3, [recordOf(r2, 'a2', 'sc2'), record])
    assert.equal(both.injected, 2)
    assert.deepEqual(both.prepared.nativeReplay.map((entry) => [entry.messageIndex, entry.sidecarId]).sort(), [[2, 'sc1'], [4, 'sc2']])
    const messages = buildAnthropicBody(withNativeReplay(p3, both.prepared.nativeReplay)).messages as Array<{ content: any[] }>
    assert.deepEqual(
      messages.map((message) => message.content.map((block) => block.type)),
      [['text'], ['thinking', 'text', 'tool_use'], ['tool_result'], ['thinking', 'text'], ['text']]
    )
    assert.equal(messages[3].content[0].signature, 'SIG-2')
  })

  await runCase('replay: thinking, redacted thinking, text slices and calls go back in their original order', async () => {
    const blocks = [thinkingBlock(), textBlock('Part one. '), redactedBlock(), textBlock('Part two.'), toolBlock()]
    const r1 = await resultOf(prepare(history()), turnEvents({ blocks }))
    const p2 = prepare(followUp(r1))
    const projection = REG.projectReplay(p2, [recordOf(r1, 'a1')])
    assert.equal(projection.injected, 1)
    assert.deepEqual((buildAnthropicBody(withNativeReplay(p2, projection.prepared.nativeReplay)).messages as any[])[1].content, [
      { type: 'thinking', thinking: THOUGHT, signature: SIGNATURE },
      { type: 'text', text: 'Part one. ' },
      { type: 'redacted_thinking', data: REDACTED },
      { type: 'text', text: 'Part two.' },
      { type: 'tool_use', id: 'toolu_01', name: 'get_weather', input: { city: 'Paris' } }
    ])
    const replayedSidecar = { kind: 'openai-responses.items', payload: { items: [] } } as any
    assert.throws(
      () => buildAnthropicBody({ ...p2, nativeReplay: [{ messageIndex: 2, sidecarId: 'x', body: replayedSidecar }] }),
      isGateError('invalid_transport'),
      'foreign material never reaches the wire'
    )
    const misfit = { kind: 'anthropic.thinking', payload: { ...(recordOf(r1, 'a1').payload as any), layout: [] } } as any
    assert.throws(() => buildAnthropicBody({ ...p2, nativeReplay: [{ messageIndex: 2, sidecarId: 'x', body: misfit }] }), isGateError('invalid_transport'))
  })

  await runCase('replay gate: every binding mismatch is skipped with its reason and the message goes out plain', async () => {
    const r1 = await resultOf(prepare(history()), turnEvents())
    const record = recordOf(r1, 'a1')
    const check = (p: PreparedRequest, records: NativeSidecarRecord[], expected: string[]) => {
      const projection = REG.projectReplay(p, records)
      assert.equal(projection.injected, 0)
      assert.deepEqual(projection.skipped.map((item) => item.reason), expected)
      assert.equal(JSON.stringify(buildAnthropicBody(withNativeReplay(p, projection.prepared.nativeReplay))).includes(SIGNATURE), false)
    }
    const withTarget = (overrides: Partial<TargetIdentity>, capabilities: Partial<ModelCapabilityStates> = {}) =>
      prepare(followUp(r1), { t: target(capabilities, overrides) })
    check(withTarget({ model: 'claude-sonnet-4-5' }), [record], ['replay_key'])
    check(withTarget({ credentialRef: 'acct0002' }), [record], ['replay_key'])
    check(withTarget({ baseUrl: 'https://proxy.example' }), [record], ['replay_key'])
    check(withTarget({ provider: 'openrouter' }), [record], ['replay_key'])
    // a changed adapter version or capability keeps the replay key but is another target (its fingerprint differs)
    check(withTarget({ adapterVersion: 'anthropic-messages/0' }), [record], ['target'])
    check(withTarget({}, { imageInput: 'allowed' }), [record], ['target'])
    check(withTarget({}, { nativeReasoningReplay: 'forbidden' }), [record], ['capability'])
    check(prepare(followUp(r1, 'Weather in Rome?')), [record], ['prefix'])
    check(prepare(followUp(r1), { tools: [WEATHER, toolNamed('read_file')] }), [record], ['prefix'])

    const edited = (message: AIMessage) => {
      const messages = followUp(r1)
      messages[2] = withId(message, 'a1')
      return prepare(messages)
    }
    check(edited(new AIMessage({ content: 'Edited.', tool_calls: r1.message.tool_calls })), [record], ['content'])
    check(edited(new AIMessage({ content: TEXT, tool_calls: [{ ...r1.message.tool_calls![0], args: { city: 'Rome' } }] })), [record], ['content'])
    // the content hash covers readable text only: a block the projection cannot express passes it, never the layout
    const withImage = edited(
      new AIMessage({ content: [{ type: 'text', text: TEXT }, { type: 'image_url', image_url: { url: 'https://example.com/x.png' } }] as any, tool_calls: r1.message.tool_calls })
    )
    const imageProjection = REG.projectReplay(withImage, [record])
    assert.deepEqual([imageProjection.injected, imageProjection.skipped.map((item) => item.reason)], [0, ['structure']], 'projectReplay never throws')
    assert.throws(() => buildAnthropicBody(withImage), isUnsupported(/assistant message has a image_url block/), 'the request reports it')

    const p2 = prepare(followUp(r1))
    check(p2, [record, { ...record, sidecarId: 'sc2' }], ['duplicate', 'duplicate'])
    check(p2, [{ ...record, messageId: 'zz' }], ['unmatched'])
    check(p2, [{ ...record, messageId: 'u1' }], ['unmatched'])
    check(p2, [{ ...record, messageId: 't1' }], ['unmatched'])
    check(p2, [{ ...record, kind: 'openai-responses.items' } as unknown as NativeSidecarRecord], ['kind'])
    const payload = record.payload as any
    const withPayload = (next: Record<string, unknown>) => ({ ...record, payload: { ...payload, ...next } }) as NativeSidecarRecord
    check(p2, [withPayload({ blocks: [{ ...payload.blocks[0], signature: 'undefined' }] })], ['invalid'])
    check(p2, [withPayload({ blocks: [{ ...payload.blocks[0], signature: '' }] })], ['invalid'])
    check(p2, [withPayload({ positions: [3] })], ['invalid'])
    check(p2, [withPayload({ layout: [{ type: 'text', textLength: TEXT.length - 1 }, payload.layout[1]] })], ['structure'])
    check(p2, [withPayload({ layout: [payload.layout[0]] })], ['structure'])
    check(p2, [withPayload({ layout: [payload.layout[0], { ...payload.layout[1], id: 'toolu_09' }] })], ['structure'])
    check(p2, [withPayload({ layout: [payload.layout[0], { ...payload.layout[1], name: 'read_file' }] })], ['structure'])
    check(p2, [withPayload({ layout: undefined })], ['structure'])
    const garbage = [null, { kind: 'anthropic.thinking', messageId: 'a1' }] as unknown as NativeSidecarRecord[]
    check(p2, garbage, ['kind', 'invalid'])
  })

  await runCase('replay: rewritten wire tool names and call ids still bind (content is compared in application identities)', async () => {
    const appName = 'mcp.weather/get'
    const tools = [toolNamed(appName)]
    const p1 = prepare(history(), { tools })
    const wireName = p1.tools[0].function.name
    assert.notEqual(wireName, appName)
    assert.match(wireName, /^[a-zA-Z0-9_-]{1,64}$/)
    const r1 = await resultOf(p1, turnEvents({ blocks: [thinkingBlock(), toolBlock(['{"city":"Paris"}'], 'toolu_01', wireName)] }))
    assert.equal(r1.message.tool_calls?.[0].name, appName)
    const p2 = prepare(followUp(r1), { tools })
    const projection = REG.projectReplay(p2, [recordOf(r1, 'a1')])
    assert.equal(projection.injected, 1)
    const assistant = (buildAnthropicBody(withNativeReplay(p2, projection.prepared.nativeReplay)).messages as any[])[1]
    assert.deepEqual(
      assistant.content.map((block: any) => [block.type, block.name]),
      [['thinking', undefined], ['tool_use', wireName]]
    )

    const foreign = 'functions.get_weather:0'
    const body = buildAnthropicBody(
      prepare([
        ...history(),
        new AIMessage({ content: '', tool_calls: [{ id: foreign, name: 'get_weather', args: { city: 'Oslo' }, type: 'tool_call' }] }),
        new ToolMessage({ content: 'Snow', tool_call_id: foreign })
      ])
    )
    const [, assistantTurn, resultTurn] = body.messages as any[]
    const wireId = assistantTurn.content[0].id
    assert.notEqual(wireId, foreign)
    assert.match(wireId, /^[a-zA-Z0-9_-]{1,64}$/)
    assert.equal(resultTurn.content[0].tool_use_id, wireId, 'a tool result follows its call to the wire id')
  })

  await runCase('decisions: one plain tool call on the streamed wire; every unusable answer is a typed failure', async () => {
    const schema = z.object({ done: z.boolean() })
    const plain = decision(target(), [toolNamed('decide')])
    const invocation = { schema, decisionName: 'task_completion', toolName: 'decide' }
    const controller = new AbortController()
    const decide = (events: unknown[], inv: any = invocation, bodies: Array<Record<string, unknown>> = [], signals: unknown[] = [], prepared = plain) =>
      REG.invokeDecision({ prepared, transport: fakeTransport(events, bodies, signals), signal: controller.signal }, inv)
    const textTurn = (...text: string[]) => turnEvents({ blocks: text.length > 0 ? [textBlock(...text)] : [] })
    const callOf = (args: string[], name = 'decide') => turnEvents({ blocks: [toolBlock(args, 'toolu_x', name)] })

    const bodies: Array<Record<string, unknown>> = []
    const signals: unknown[] = []
    assert.deepEqual(await decide(callOf(['{"done":', 'false}']), invocation, bodies, signals), { done: false })
    assert.deepEqual(bodies, [buildAnthropicBody(plain)], 'the request is the decision body')
    assert.equal(signals[0], controller.signal)
    const thinker = decision(target({}, { reasoning: ALWAYS_THINKS }), [toolNamed('decide')])
    const thoughtFirst = turnEvents({ blocks: [thinkingBlock(), toolBlock(['{"done":true}'], 'toolu_t', 'decide')] })
    assert.deepEqual(await decide(thoughtFirst, invocation, [], [], thinker), { done: true }, 'thinking is not part of the answer')

    const two = turnEvents({ blocks: [toolBlock(['{"done":false}'], 'toolu_a', 'other'), toolBlock(['{"done":true}'], 'toolu_b', 'decide')] })
    assert.deepEqual(await decide(two), { done: true }, 'the decision tool call wins')
    assert.deepEqual(await decide(two, { ...invocation, toolName: 'missing' }), { done: false }, 'else the first call')

    await assert.rejects(decide(callOf(['{"done":'])), (error: unknown) => isGateError('invalid_output')(error) && /unusable/.test(String(error)))
    await assert.rejects(decide(textTurn('I think yes')), (error: unknown) => {
      assert.ok(isGateError('invalid_output')(error) && /No tool call/.test(String(error)))
      const details = (error as ModelGateError).details as Record<string, unknown>
      assert.equal(details.responseText, 'I think yes')
      assert.equal(details.modelToolName, 'decide')
      assert.equal(details.strategy, 'plain_tool_call_without_tool_choice_stream')
      return true
    })
    await assert.rejects(
      decide(turnEvents({ blocks: [textBlock('I cannot help with that.')], stop: 'refusal' })),
      (error: unknown) => isGateError('invalid_output')(error) && /No tool call/.test(String(error)),
      'a refusal'
    )
    await assert.rejects(decide(callOf(['{"done":"yes"}'])), (error: unknown) => (error as Error).name === 'ZodError')
    await assert.rejects(decide(textTurn()), isGateError('empty_response'))
    await assert.rejects(decide(textTurn(' \n')), isGateError('empty_response'))
    await assert.rejects(decide(turnEvents({ blocks: [toolBlock(['{"done":true}'], 'toolu_x', 'decide')], terminal: false })), isIntegrity('malformed'))
    await assert.rejects(decide([...textTurn().slice(0, 1), apiError('overloaded_error', 'Overloaded')]), AnthropicStreamError)

    await assert.rejects(REG.invokeDecision({ prepared: plain, transport: {} }, invocation), isGateError('invalid_transport'))
    await assert.rejects(
      decide(callOf(['{"done":true}']), { ...invocation, schema: {} }),
      (error: unknown) => isGateError('invalid_output')(error) && /cannot parse/.test(String(error))
    )
  })

  await runCase('validateCapabilities: consistent policies pass; every inconsistency is named; a decision while thinking is allowed', () => {
    const t = target()
    const policy = resolveCallPolicy({ callSite: 'guard_task_completion', role: 'thinking', backingRole: 'thinking', target: t })
    assert.equal(policy.tools, 'decision')
    assert.deepEqual(REG.validateCapabilities(t, policy), [])
    const names = (tt: TargetIdentity, pp: typeof policy) => REG.validateCapabilities(tt, pp).map((item) => item.capability)
    const chat = target({}, { apiType: 'openai-chat' })
    assert.deepEqual(names(chat, { ...policy, targetFingerprint: chat.targetFingerprint }), ['policy'])
    // temperature is not a capability: a sampling state left in stored capabilities (normalization drops it) refuses nothing
    const legacy = target({ sampling: 'forbidden' } as unknown as Partial<ModelCapabilityStates>)
    assert.deepEqual(names(legacy, policy), ['policy'], 'the policy of another target')
    assert.deepEqual(names(legacy, { ...policy, targetFingerprint: legacy.targetFingerprint }), [])
    const thinks = target({}, { reasoning: ALWAYS_THINKS })
    const thinkingPolicy = resolveCallPolicy({ callSite: 'guard_task_completion', role: 'thinking', backingRole: 'thinking', target: thinks })
    assert.deepEqual([thinkingPolicy.tools, callThinks(thinkingPolicy)], ['decision', true])
    assert.deepEqual(REG.validateCapabilities(thinks, thinkingPolicy), [], 'the decision tool is offered, so thinking may stay on')
  })

  await runCase('transport shape checks fail as invalid_transport before any request; the signal reaches the transport', async () => {
    const p = prepare(history())
    for (const transport of [null, 'x', {}, { stream() {} }, { messages: null }, { messages: { create: 'x' } }, { createStreamWithRetry: async () => [] }]) {
      assert.throws(() => REG.buildRequest({ prepared: p, transport }), isGateError('invalid_transport'))
    }
    const bodies: Array<Record<string, unknown>> = []
    const signals: unknown[] = []
    const controller = new AbortController()
    const request = REG.buildRequest({ prepared: p, transport: fakeTransport(turnEvents(), bodies, signals), signal: controller.signal })
    assert.equal(request.invoke, undefined, 'no non-stream recovery request')
    assert.equal(bodies.length, 0, 'nothing is sent before open()')
    const events = await drain(await request.open())
    assert.equal(events.length, turnEvents().length)
    assert.deepEqual(bodies, [buildAnthropicBody(p)])
    assert.equal(signals[0], controller.signal)
    assert.ok(REG.decodeStream(p) instanceof AnthropicStreamDecoder)
  })

  await runCase('real SDK client: POST /v1/messages with the adapter body and one credential; the shell environment never leaks', async () => {
    const events = turnEvents()
    await withEnv(HOSTILE_ENV, async () => {
      for (const suffix of ['', '/v1', '/v1/']) {
        await withServer([sse(events)], async (root, requests) => {
          const transport = createAnthropicClient(definitionFor(`${root}${suffix}`))
          const p = prepare(history())
          const request = REG.buildRequest({ prepared: p, transport })
          const decoder = REG.decodeStream(p)
          for (const event of await drain(await request.open())) decoder.decode(event)
          const outcome = await REG.assembleResponse({ prepared: p, transport, request, decoder, reprepare: () => p })
          if (!outcome.ok) throw outcome.error
          assert.equal(outcome.result.message.content, TEXT)
          assert.deepEqual(outcome.result.sidecars, (await resultOf(p, events)).sidecars, 'the SDK stream decodes like the fixture')
          assert.equal(requests.length, 1)
          assert.equal(requests[0].path, '/v1/messages', `base URL suffix ${JSON.stringify(suffix)}`)
          assert.deepEqual(requests[0].body, buildAnthropicBody(p))
          const headers = requests[0].headers
          assert.equal(headers['x-api-key'], 'sk-ant-test')
          assert.equal(headers['anthropic-version'], '2023-06-01')
          for (const name of ['authorization', 'x-leak', 'anthropic-beta']) assert.equal(headers[name], undefined, name)
          assert.equal(JSON.stringify(headers).includes('env-'), false, 'no ANTHROPIC_* value reaches the request')
        })
      }
      await withServer([sse(events)], async (root, requests) => {
        const transport = createAnthropicClient(definitionFor(root, { apiKey: undefined }))
        await drain(await REG.buildRequest({ prepared: prepare(history()), transport }).open())
        assert.equal(requests.length, 1, 'a keyless endpoint (a local proxy) is still called')
        for (const name of ['x-api-key', 'authorization', 'x-leak']) assert.equal(requests[0].headers[name], undefined, name)
        assert.equal(requests[0].headers['anthropic-version'], '2023-06-01')
      })
    })
  })

  await runCase('real SDK client: configured request parameters (a temperature too) apply; system, model, stream, tools, tool_choice and output_config.format stay', async () => {
    const requestParameters = {
      system: 'injected system',
      model: 'claude-opus-5',
      stream: false,
      messages: [],
      tools: [],
      tool_choice: { type: 'any' },
      thinking: { type: 'enabled', budget_tokens: 1024 },
      output_config: { format: { type: 'json_schema', schema: { type: 'object' } }, effort: 'low' },
      metadata: { user_id: 'gyshell' },
      max_tokens: 2048,
      temperature: 1,
      cache_control: { type: 'ephemeral', ttl: '1h' }
    }
    await withServer([sse(turnEvents()), sse(turnEvents({ blocks: [toolBlock(['{"done":true}'], 'toolu_d', 'decide')] }))], async (root, requests) => {
      const transport = createAnthropicClient(definitionFor(root, { requestParameters }))
      const p = prepare(history())
      await drain(await REG.buildRequest({ prepared: p, transport }).open())
      assert.deepEqual(requests[0].body, {
        ...buildAnthropicBody(p),
        thinking: { type: 'enabled', budget_tokens: 1024 },
        output_config: { effort: 'low' },
        metadata: { user_id: 'gyshell' },
        max_tokens: 2048,
        temperature: 1,
        cache_control: { type: 'ephemeral', ttl: '1h' }
      })
      const decisionPrepared = decision(target(), [toolNamed('decide')])
      const invocation = { schema: z.object({ done: z.boolean() }), decisionName: 'task_completion', toolName: 'decide' }
      assert.deepEqual(await REG.invokeDecision({ prepared: decisionPrepared, transport }, invocation), { done: true })
      const runtime = buildAnthropicBody(decisionPrepared)
      assert.deepEqual(requests[1].body.output_config, { effort: 'low' }, 'a configured output format never reaches a decision')
      assert.equal('tool_choice' in requests[1].body, false, 'a configured tool_choice never forces the decision tool')
      assert.deepEqual(requests[1].body.tools, runtime.tools)
      assert.deepEqual(requests[1].body.system, runtime.system)
      assert.deepEqual(requests[1].body.thinking, { type: 'enabled', budget_tokens: 1024 }, 'a configured thinking parameter is the user choice')
      assert.equal(requests[1].body.temperature, 1, 'and so is a configured temperature')
      assert.equal(requests.length, 2)
    })
  })

  await runCase('real SDK client: a reasoning section owns thinking and output_config.effort', async () => {
    const requestParameters = {
      thinking: { type: 'enabled', budget_tokens: 1024 },
      output_config: { effort: 'low', format: { type: 'json_schema', schema: { type: 'object' } } },
      temperature: 1
    }
    await withServer([sse(turnEvents())], async (root, requests) => {
      const definition = definitionFor(root, { requestParameters, reasoning: ADAPTIVE })
      const transport = createAnthropicClient(definition)
      const p = prepare(history(), { t: target({}, { reasoning: ADAPTIVE }) })
      const runtime = buildAnthropicBody(p)
      assert.notDeepEqual(runtime.thinking, requestParameters.thinking, 'GyShell sends its own thinking')
      assert.deepEqual(runtime.output_config, { effort: 'high' }, 'and its own effort')
      await drain(await REG.buildRequest({ prepared: p, transport }).open())
      assert.deepEqual(requests[0].body, { ...runtime, temperature: 1 }, 'only the free parameter applies')
      assert.equal(requests.length, 1)
    })
  })

  await runCase('real SDK client: one request per call; HTTP and in-stream errors classify by status and error type', async () => {
    const httpCases: Array<[Responder, string, number, boolean]> = [
      [json(500, apiError('api_error', 'boom')), 'server', 500, true],
      [json(529, apiError('overloaded_error', 'Overloaded')), 'server', 529, true],
      [json(529, apiError('overloaded_error', 'Overloaded'), { 'x-should-retry': 'false' }), 'server', 529, false],
      [json(429, apiError('rate_limit_error', 'slow down')), 'rate_limit', 429, true],
      [json(401, apiError('authentication_error', 'invalid x-api-key')), 'auth', 401, false],
      [json(403, apiError('permission_error', 'no access')), 'permission', 403, false],
      [json(404, apiError('not_found_error', 'model: claude-x')), 'not_found', 404, false],
      [json(400, apiError('invalid_request_error', 'prompt is too long: 210000 tokens > 200000 maximum')), 'context_window', 400, false],
      [json(400, apiError('invalid_request_error', 'messages.1.content.0: unexpected tool_use_id')), 'invalid_request', 400, false]
    ]
    for (const [responder, kind, status, retryable] of httpCases) {
      await withServer([responder], async (root, requests) => {
        const transport = createAnthropicClient(definitionFor(root))
        const error = await REG.buildRequest({ prepared: prepare(history()), transport })
          .open()
          .then(() => null, (caught: unknown) => caught)
        assert.ok(error, `${status} rejects open()`)
        assert.equal(requests.length, 1, `${status} is not retried (retries belong to call sites)`)
        const classification = REG.classifyError(error, { stage: 'pre-header', aborted: false })
        assert.deepEqual([classification.kind, classification.status, classification.retryable], [kind, status, retryable], `${status} ${kind}`)
      })
    }

    for (const [type, kind, retryable] of [
      ['overloaded_error', 'server', true],
      ['rate_limit_error', 'rate_limit', true],
      ['api_error', 'server', true],
      ['authentication_error', 'auth', false],
      ['invalid_request_error', 'context_window', false]
    ] as const) {
      const message = type === 'invalid_request_error' ? 'prompt is too long: 201000 tokens > 200000 maximum' : 'stream failed'
      await withServer([sse([...turnEvents().slice(0, 3), apiError(type, message)])], async (root) => {
        const transport = createAnthropicClient(definitionFor(root))
        const p = prepare(history())
        const decoder = new AnthropicStreamDecoder(p)
        let caught: unknown
        try {
          for await (const event of await REG.buildRequest({ prepared: p, transport }).open()) decoder.decode(event)
        } catch (error) {
          caught = error
        }
        assert.ok(caught && !(caught instanceof AnthropicStreamError), `${type}: the SDK throws the named error frame itself`)
        assert.equal(decoder.started, true, 'the frames before the error were decoded')
        assert.equal(classifyModelError(caught, STREAMING).status, undefined, 'the SDK error has no HTTP status')
        const classification = REG.classifyError(caught, STREAMING)
        assert.deepEqual([classification.kind, classification.retryable], [kind, retryable], type)
        assert.deepEqual(classification, REG.classifyError(new AnthropicStreamError({ type, message }, 'f'), STREAMING), 'same as the decoded frame')
      })
    }
  })

  await runCase('classifyError: only a status-less error with an Anthropic error type is reread; everything else is the shared classifier', () => {
    const sdkShaped = (type: string, status?: number) =>
      Object.assign(new Error('stream failed'), { status, error: apiError(type, 'stream failed'), type })
    const overloaded = REG.classifyError(sdkShaped('overloaded_error'), STREAMING)
    assert.deepEqual([overloaded.kind, overloaded.status, overloaded.retryable, overloaded.code], ['server', 529, true, 'overloaded_error'])
    assert.equal(classifyModelError(sdkShaped('overloaded_error'), STREAMING).status, undefined, 'the shared classifier alone sees no status')
    const billing = REG.classifyError(sdkShaped('billing_error'), STREAMING)
    assert.deepEqual([billing.kind, billing.status, billing.retryable], ['permission', 402, false])
    assert.equal(REG.classifyError(sdkShaped('overloaded_error', 500), STREAMING).status, 500, 'an HTTP status wins over the type')

    const preHeader = { stage: 'pre-header' as const, aborted: false }
    const overflow = ContextOverflowError.fromError(Object.assign(new Error('prompt is too long: 210000 tokens > 200000 maximum'), { status: 400 }))
    const others: unknown[] = [
      sdkShaped('error'),
      sdkShaped('some_future_error'),
      Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }),
      new Error('fetch failed'),
      Object.assign(new Error('Overloaded'), { status: 529, error: apiError('overloaded_error', 'Overloaded') }),
      overflow,
      new APIUserAbortError(),
      new ModelGateError('empty_response', 'empty'),
      new StreamIntegrityError('Anthropic stream ended without message_stop', 'malformed'),
      'a string',
      null
    ]
    for (const error of others) {
      for (const context of [STREAMING, preHeader, { stage: 'streaming' as const, aborted: true }]) {
        assert.deepEqual(REG.classifyError(error, context), classifyModelError(error, context), String(error))
      }
    }
    assert.equal(REG.classifyError(overflow, preHeader).kind, 'context_window')
    assert.equal(REG.classifyError(new APIUserAbortError(), STREAMING).kind, 'abort')
    assert.equal(REG.classifyError(sdkShaped('overloaded_error'), { stage: 'streaming', aborted: true }).kind, 'abort', 'an aborted caller wins')
  })

  await runCase('abort: an aborted call settles promptly before headers and mid-stream, on every path, and classifies as abort', async () => {
    const isAbort = (error: unknown) => REG.classifyError(error, { stage: 'streaming', aborted: true }).kind === 'abort' && classifyModelError(error, STREAMING).kind === 'abort'
    const partial = turnEvents().slice(0, 4)

    await withServer([silent], async (root, requests) => {
      const controller = new AbortController()
      const transport = createAnthropicClient(definitionFor(root))
      const opened = REG.buildRequest({ prepared: prepare(history()), transport, signal: controller.signal }).open()
      await until(() => requests.length === 1, 'the request to arrive')
      controller.abort()
      const error = await within(opened.then(() => null, (caught: unknown) => caught), 'open() before headers')
      assert.ok(isAbort(error), `before headers: ${String(error)}`)
    })

    await withServer([hold(partial)], async (root, requests) => {
      const controller = new AbortController()
      const transport = createAnthropicClient(definitionFor(root))
      const p = prepare(history())
      const request = REG.buildRequest({ prepared: p, transport, signal: controller.signal })
      const decoder = REG.decodeStream(p) as AnthropicStreamDecoder
      const reading = (async () => {
        for await (const event of await request.open()) decoder.decode(event)
      })().then(() => null, (caught: unknown) => caught)
      await until(() => decoder.started && requests.length === 1, 'the first frames')
      await pause(20)
      controller.abort()
      const error = await within(reading, 'a stream aborted mid-flight')
      // the SDK ends an aborted stream without an error; the caller's aborted signal is what classifies it
      assert.ok(error === null || isAbort(error), `mid-stream: ${String(error)}`)
      const outcome = await REG.assembleResponse({ prepared: p, transport, request, decoder, reprepare: () => p })
      assert.equal(outcome.ok, false, 'an unfinished turn is never a result')
      if (!outcome.ok) assert.equal(REG.classifyError(outcome.error, { stage: 'streaming', aborted: true }).kind, 'abort')
    })

    await withServer([hold(partial)], async (root, requests) => {
      const controller = new AbortController()
      const transport = createAnthropicClient(definitionFor(root))
      const deciding = REG.invokeDecision(
        { prepared: decision(target(), [toolNamed('decide')]), transport, signal: controller.signal },
        { schema: z.object({ done: z.boolean() }), decisionName: 'task_completion', toolName: 'decide' }
      ).then(() => null, (caught: unknown) => caught)
      await until(() => requests.length === 1, 'the decision request')
      await pause(20)
      controller.abort()
      const error = await within(deciding, 'an aborted decision')
      assert.ok(error !== null, 'an aborted decision never returns a value')
      assert.equal(REG.classifyError(error, { stage: 'streaming', aborted: true }).kind, 'abort')
    })

  })

  await runCase('projection: tool_use input is a copy of the call arguments; non-object arguments become {}', () => {
    const project = (assistant: AIMessage) =>
      projectAnthropicMessages({
        messages: [new HumanMessage('q'), assistant, new ToolMessage({ content: 'r', tool_call_id: 'toolu_a' })],
        nativeReplay: [],
        target: target()
      })
    const assistant = new AIMessage({
      content: '',
      tool_calls: [{ id: 'toolu_a', name: 'get_weather', args: { city: 'Paris', days: [1, 2] }, type: 'tool_call' }]
    })
    const args = assistant.tool_calls![0].args
    const input = (project(assistant).messages[1].content as any[])[0].input
    assert.deepEqual(input, { city: 'Paris', days: [1, 2] })
    input.days.push(3)
    assert.deepEqual(args.days, [1, 2], 'the wire body never aliases history')
    for (const bad of [undefined, null, 'x', [1], 3]) {
      const message = new AIMessage({ content: '', tool_calls: [{ id: 'toolu_a', name: 'get_weather', args: {}, type: 'tool_call' }] })
      ;(message.tool_calls![0] as { args: unknown }).args = bad
      assert.deepEqual((project(message).messages[1].content as any[])[0].input, {}, String(bad))
    }
  })

  await runCase('replay payload: the decoder itself refuses a turn without thinking or with an unverifiable signature', () => {
    // sidecar validation checks the same rules again; each layer must hold on its own
    const payloadOf = (blocks: readonly Block[]) => decodeAll(prepare(history()), turnEvents({ blocks })).decoder.replayPayload()
    assert.ok(payloadOf([thinkingBlock(), textBlock('hi')]), 'control: a signed thinking turn is replayable')
    assert.ok(payloadOf([redactedBlock(), toolBlock()]), 'control: redacted thinking alone is replayable')
    assert.equal(payloadOf([textBlock('hi')]), null)
    assert.equal(payloadOf([textBlock('hi'), toolBlock()]), null)
    for (const signature of ['undefined', '', null]) {
      assert.equal(payloadOf([thinkingBlock(signature), textBlock('hi')]), null, String(signature))
      assert.equal(payloadOf([redactedBlock(), thinkingBlock(signature), textBlock('hi')]), null, `${String(signature)} after redacted`)
    }
  })

  await runCase('recorded OpenRouter streams: the real SDK decodes them whole or split anywhere, as read without the SDK; the thinking replays', async () => {
    const realTurn = async (responder: Responder) => {
      const turns: Array<{ result: TurnResult; decoder: AnthropicStreamDecoder }> = []
      await withServer([responder], async (root, requests) => {
        const transport = createAnthropicClient(definitionFor(root))
        const p = prepare(history())
        const request = REG.buildRequest({ prepared: p, transport })
        const decoder = REG.decodeStream(p) as AnthropicStreamDecoder
        for await (const event of await request.open()) decoder.decode(event)
        const outcome = await REG.assembleResponse({ prepared: p, transport, request, decoder, reprepare: () => p })
        if (!outcome.ok) throw outcome.error
        assert.equal(requests.length, 1)
        turns.push({ result: outcome.result, decoder })
      })
      assert.equal(turns.length, 1)
      return turns[0]
    }
    const summary = ({ result, decoder }: { result: TurnResult; decoder: AnthropicStreamDecoder }) => ({
      content: result.message.content,
      toolCalls: result.message.tool_calls,
      invalidToolCalls: result.message.invalid_tool_calls ?? [],
      metadata: result.message.response_metadata,
      reasoningText: result.reasoningText,
      stop: result.stop,
      usage: result.usage,
      sidecars: result.sidecars,
      rawChunks: result.rawChunks,
      counters: [decoder.ignoredEvents, decoder.ignoredContent, decoder.duplicateEvents, decoder.lateEvents]
    })

    const decoded = new Map<string, { result: TurnResult; decoder: AnthropicStreamDecoder }>()
    for (const [name, raw] of [['haiku-5.5 plain', RECORDED_PLAIN_TURN], ['haiku-4.5 thinking', RECORDED_THINKING_TURN]] as const) {
      const turn = await realTurn(rawBody(raw))
      decoded.set(name, turn)
      const whole = summary(turn)
      for (const seed of [1, 7, 1234]) assert.deepEqual(summary(await realTurn(chunked(raw, seed))), whole, `${name}: split (seed ${seed}) = whole`)

      const frames = framesOf(raw)
      const tool = frames.find((frame) => frame.type === 'content_block_start' && frame.content_block.type === 'tool_use')!.content_block
      const usage = frames.find((frame) => frame.type === 'message_delta')!.usage
      assert.equal(whole.content, deltaText(frames, 'text_delta', 'text'), `${name}: text`)
      assert.equal(whole.reasoningText, deltaText(frames, 'thinking_delta', 'thinking'), `${name}: reasoning`)
      assert.deepEqual(
        whole.toolCalls?.map((call) => [call.id, call.name, call.args]),
        [[tool.id, 'get_weather', JSON.parse(deltaText(frames, 'input_json_delta', 'partial_json'))]],
        `${name}: the routed tool id is kept`
      )
      assert.deepEqual(whole.invalidToolCalls, [])
      assert.deepEqual(whole.stop, { reason: 'tool_calls' })
      assert.deepEqual(whole.metadata, { model_name: frames[0].message.model, stop_reason: 'tool_use' })
      assert.deepEqual(
        whole.usage,
        {
          inputTokens: usage.input_tokens + usage.cache_creation_input_tokens + usage.cache_read_input_tokens,
          outputTokens: usage.output_tokens,
          totalTokens: usage.input_tokens + usage.output_tokens,
          reasoningTokens: usage.output_tokens_details.thinking_tokens,
          cachedInputTokens: usage.cache_read_input_tokens
        },
        `${name}: the final usage replaces the start snapshot; cost fields are not token counts`
      )
      assert.deepEqual(whole.counters, [0, 0, 0, 0], `${name}: citations [], caller, stop_details and cost are known shapes, not ignored content`)
      assert.equal(whole.rawChunks.length, frames.length)
      assert.equal(JSON.stringify(whole.rawChunks).includes(SIGNATURE), false, `${name}: raw chunks hold no signature`)
    }

    assert.deepEqual(decoded.get('haiku-5.5 plain')!.result.sidecars, [], 'no thinking, nothing to replay')
    const thinking = decoded.get('haiku-4.5 thinking')!.result
    const frames = framesOf(RECORDED_THINKING_TURN)
    const thought = deltaText(frames, 'thinking_delta', 'thinking')
    const text = deltaText(frames, 'text_delta', 'text')
    const toolId = 'toolu_bdrk_01BEsTzGQqqgMxx4x6GQ1Avn'
    assert.ok(JSON.stringify(thinking.rawChunks).includes('"signature":"[omitted]"'))
    assert.equal(thinking.sidecars.length, 1)
    assert.ok(validateSidecarDraft(thinking.sidecars[0]).ok)
    assert.deepEqual(thinking.sidecars[0].payload, {
      blocks: [{ type: 'thinking', thinking: thought, signature: SIGNATURE }],
      positions: [0],
      layout: [
        { type: 'text', textLength: text.length },
        { type: 'tool_use', id: toolId, name: 'get_weather' }
      ]
    }, 'the signature_delta replaces the empty start signature')

    const p2 = prepare([...history(), committed(thinking, 'a1'), withId(new ToolMessage({ content: 'Sunny, 21 C', tool_call_id: toolId }), 't1')])
    const projection = REG.projectReplay(p2, [recordOf(thinking, 'a1')])
    assert.equal(projection.injected, 1)
    assert.deepEqual((buildAnthropicBody(withNativeReplay(p2, projection.prepared.nativeReplay)).messages as unknown[]).slice(1), [
      {
        role: 'assistant',
        content: [
          { type: 'thinking', thinking: thought, signature: SIGNATURE },
          { type: 'text', text },
          { type: 'tool_use', id: toolId, name: 'get_weather', input: { city: 'Paris' } }
        ]
      },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: toolId, content: 'Sunny, 21 C' }] }
    ])
  })
}

main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
