import { Anthropic } from '@anthropic-ai/sdk'
import { AIMessage, type BaseMessage } from '@langchain/core/messages'
import {
  MODEL_API_CAPABILITY_DEFAULTS,
  MODEL_API_DEFAULT_BASE_URLS,
  modelReasoningRequestKeys,
  normalizeModelBaseUrl,
  normalizeModelRequestParameters
} from '@gyshell/shared'
import type { ModelDefinition } from '../../../types'
import { createModelRequestFetch } from '../requestParameters'
import { isCapabilityUsable } from '../callPolicy'
import { deepFreeze, sha256Hex } from '../canonical'
import {
  isDecisionPolicy,
  type AdapterCallContext,
  type AdapterStreamRequest,
  type AssembleContext,
  type AssembleOutcome,
  type DecisionInvocation,
  type DecodedDelta,
  type ErrorClassification,
  type ErrorContext,
  type NormalizedUsage,
  type PartialTurn,
  type PreparedRequest,
  type ProviderDescriptorV1,
  type ProviderRegistrationV1,
  type ReplayProjection,
  type StreamDecoder,
  type ToolCallDelta,
  type TurnResult
} from '../contracts'
import { ModelGateError, classifyModelError, errorMessageOf, httpStatusOf, providerCodeOf } from '../errors'
import { SAFE_TOKEN_RE, asArray, isCount, isNonNegativeInteger, isRecord, nonEmptyString } from '../guards'
import {
  readableContentText,
  type AnthropicLayoutRefV1,
  type AnthropicRedactedThinkingBlockV1,
  type AnthropicThinkingBlockV1,
  type AnthropicThinkingSidecarPayloadV1,
  type NativeSidecarDraft,
  type NativeSidecarRecord,
  type SidecarBody
} from '../nativeSidecar'
import { ToolIdentityMap, WIRE_IDENTIFIER_MAX, isWireSafeIdentifier } from '../toolIdentityMap'
import { StreamIntegrityError } from '../turnAssembler'
import {
  OMITTED,
  REASONING_BLOCK_ID,
  TEXT_BLOCK_ID,
  TOOL_CALL_BLOCK_ID,
  decisionOf,
  messageProjection,
  outputTokenCap,
  usageMetadataOf,
  validateCapabilitiesFor,
  type ProjectedCall
} from './common'
import { draftSidecar, projectSidecarReplay } from './sidecars'

/**
 * Anthropic Messages adapter (apiType `anthropic-messages`).
 *
 * Wire ownership: the adapter builds the request body itself (buildAnthropicBody) and sends it with its SDK client's
 * `messages.create` (stream: true; the SDK's retries are off, call sites retry). Decisions use the same body builder
 * and decoder (one plain tool, no tool_choice).
 *
 * Client and environment: the adapter builds the SDK client itself with an explicit base URL and exactly one
 * credential (x-api-key), so no ANTHROPIC_* variable, credential file or shell-level custom header reaches a GyShell
 * endpoint.
 *
 * Signed thinking: thinking blocks survive between turns only in validated sidecars (blocks, signatures and the layout
 * of the response's other blocks). They are sent back only to the same target, for the same request prefix and the
 * same assistant content (projectReplay); no other assistant message ever carries a thinking block.
 */

/**
 * Part of every anthropic-messages targetFingerprint; bump when the adapter's wire construction changes.
 * 2: thinking from the model's reasoning section at the calling role's effort; no temperature while the call thinks.
 * 3: no temperature of GyShell's own (only the request parameters set one).
 */
export const ANTHROPIC_MESSAGES_ADAPTER_VERSION = 'anthropic-messages/3'

/** Room kept for the answer next to a thinking budget: the budget is at most max_tokens - 1024. */
const THINKING_ANSWER_RESERVE = 1024
/** Smallest thinking budget Anthropic accepts; it is sent when the clamp leaves nothing. */
const MIN_THINKING_BUDGET = 1024

/**
 * API-level defaults (MODEL_API_CAPABILITY_DEFAULTS, shared with the settings editor). Model-specific abilities stay
 * `unknown` until a user switch decides: images and native mid-history system messages (a beta; Anthropic-compatible
 * third parties are unknown, so they are sent wrapped in a user turn). Thinking follows the reasoning section. Signed
 * thinking replay is the Messages API contract (allowed).
 */
export const ANTHROPIC_MESSAGES_DESCRIPTOR: ProviderDescriptorV1 = deepFreeze({
  v: 1,
  apiType: 'anthropic-messages',
  adapterVersion: ANTHROPIC_MESSAGES_ADAPTER_VERSION,
  defaultCapabilities: MODEL_API_CAPABILITY_DEFAULTS['anthropic-messages']
} as const)

/** Base of a definition without a base URL: the same default endpoint identity and the settings editor use. */
export const ANTHROPIC_DEFAULT_BASE_URL = MODEL_API_DEFAULT_BASE_URLS['anthropic-messages']
/** The API version the SDK sends (client.js buildHeaders); kept when a shell-level custom header names it. */
const ANTHROPIC_API_VERSION = '2023-06-01'
/** max_tokens of a model the table does not know. */
const FALLBACK_MAX_TOKENS = 4096
/** Default max_tokens by normalized model id prefix. Anthropic requires max_tokens on every request. */
const MAX_TOKENS_BY_MODEL_PREFIX: ReadonlyArray<readonly [string, number]> = [
  ['claude-opus-5', 16384],
  ['claude-sonnet-5', 16384],
  ['claude-haiku-5', 16384],
  ['claude-fable-5', 16384],
  ['claude-mythos-5', 16384],
  ['claude-mythos-preview', 16384],
  ['claude-opus-4', 16384],
  ['claude-sonnet-4', 16384],
  ['claude-haiku-4', 16384],
  ['claude-3-7-sonnet', 8192],
  ['claude-3-5-sonnet', 8192],
  ['claude-3-5-haiku', 8192],
  ['claude-3-opus', 4096],
  ['claude-3-sonnet', 4096],
  ['claude-3-haiku', 4096]
]

const IMAGE_MEDIA_TYPES: readonly string[] = ['image/jpeg', 'image/png', 'image/gif', 'image/webp']

/** Anthropic rejects empty and whitespace-only text blocks. */
const hasVisibleText = (text: string): boolean => text.trim().length > 0

/** A signature Anthropic can verify: never missing, empty or LangChain's serialized "undefined". */
const isValidSignature = (value: unknown): value is string => nonEmptyString(value) && value !== 'undefined'

const { unsupported, plainText, assistantText, toolCallsOf, appIdentityView } = messageProjection('anthropic-messages')

// ---------------------------------------------------------------------------------------------------------------
// Transport
// ---------------------------------------------------------------------------------------------------------------

function normalizedModelId(model: unknown): string {
  return String(model ?? '')
    .trim()
    .toLowerCase()
    .replace(/^anthropic\//, '')
    .replace(/\./g, '-')
}

/** max_tokens of every request (Anthropic requires it): the definition's output cap, else the model's default. */
export function anthropicMaxTokens(source: Readonly<{ model: string; maxOutputTokens?: number }>): number {
  const cap = outputTokenCap(source)
  if (cap !== undefined) return cap
  const id = normalizedModelId(source.model)
  for (const [prefix, tokens] of MAX_TOKENS_BY_MODEL_PREFIX) if (id.startsWith(prefix)) return tokens
  return FALLBACK_MAX_TOKENS
}

/**
 * SDK base URL: the normalized base URL with one trailing `/v1` removed (the SDK adds `/v1/messages`), so the
 * documented roots and the OpenAI-style `.../v1` form reach the same endpoint. Absent = Anthropic.
 */
export function anthropicSdkBaseUrl(baseUrl: unknown): string {
  const normalized = normalizeModelBaseUrl(baseUrl)
  if (!normalized) return ANTHROPIC_DEFAULT_BASE_URL
  return normalized.replace(/\/v1$/i, '') || ANTHROPIC_DEFAULT_BASE_URL
}

/**
 * Default headers of the SDK client. The SDK constructor always merges ANTHROPIC_CUSTOM_HEADERS (one `name: value`
 * per line) under the explicit default headers, and default headers win over its auth and version headers; every
 * name found there is overridden: removed (null), or set to GyShell's own value for the credential and API version.
 * A definition without a key sends no credential at all (the SDK would otherwise refuse locally or fall back to its
 * credential chain).
 */
export function anthropicDefaultHeaders(
  apiKey: string | undefined,
  env: Readonly<Record<string, string | undefined>> = process.env
): Record<string, string | null> {
  const headers: Record<string, string | null> = {}
  const raw = env.ANTHROPIC_CUSTOM_HEADERS
  if (typeof raw === 'string') {
    for (const line of raw.split('\n')) {
      const colon = line.indexOf(':')
      if (colon < 0) continue
      const name = line.substring(0, colon).trim()
      if (name.length === 0) continue
      const lower = name.toLowerCase()
      headers[name] = lower === 'anthropic-version' ? ANTHROPIC_API_VERSION : lower === 'x-api-key' ? (apiKey ?? null) : null
    }
  }
  if (apiKey === undefined) headers['x-api-key'] = null
  return headers
}

function definitionApiKey(definition: Readonly<Pick<ModelDefinition, 'apiKey'>>): string | undefined {
  return nonEmptyString(definition.apiKey) ? definition.apiKey : undefined
}

/**
 * SDK client of one definition. Every option the SDK would otherwise read from the environment is explicit: base URL,
 * credential (x-api-key only; authToken null keeps Bearer and the default credential chain off), webhook key, log
 * level, retries (call sites retry). Request parameters are applied by the fetch wrapper on POST .../messages. This
 * client is the adapter's transport: every request goes to POST {sdkBase}/v1/messages.
 */
export function createAnthropicClient(
  definition: Readonly<Pick<ModelDefinition, 'apiKey' | 'baseUrl' | 'requestParameters'> & Partial<Pick<ModelDefinition, 'reasoning'>>>
): Anthropic {
  const apiKey = definitionApiKey(definition)
  const requestParameters = normalizeModelRequestParameters(definition.requestParameters)
  const ownedKeys = modelReasoningRequestKeys({ apiType: 'anthropic-messages', reasoning: definition.reasoning })
  return new Anthropic({
    baseURL: anthropicSdkBaseUrl(definition.baseUrl),
    // '' is not null: the SDK does not start its credential chain; the x-api-key header is removed (anthropicDefaultHeaders)
    apiKey: apiKey ?? '',
    authToken: null,
    webhookKey: null,
    logLevel: 'warn',
    maxRetries: 0,
    defaultHeaders: anthropicDefaultHeaders(apiKey),
    ...(Object.keys(requestParameters).length > 0
      ? { fetch: createModelRequestFetch(requestParameters, { ownedKeys }) }
      : {})
  })
}

/** The transport surface gate calls use: the SDK client's Messages resource. */
interface MessagesTransport {
  readonly messages: {
    create(body: Record<string, unknown>, options: { signal?: AbortSignal }): PromiseLike<unknown>
  }
}

function requireTransport(transport: unknown): MessagesTransport {
  const messages = isRecord(transport) ? transport.messages : undefined
  if (!isRecord(messages) || typeof messages.create !== 'function') {
    throw new ModelGateError('invalid_transport', 'anthropic-messages transport must provide messages.create()', {
      method: 'messages.create'
    })
  }
  return transport as MessagesTransport
}

/** The SSE stream of one request body (stream: true). */
async function openMessagesStream(
  transport: MessagesTransport,
  body: Record<string, unknown>,
  signal: AbortSignal | undefined
): Promise<AsyncIterable<unknown>> {
  return (await transport.messages.create(body, { signal })) as AsyncIterable<unknown>
}

// ---------------------------------------------------------------------------------------------------------------
// Request body
// ---------------------------------------------------------------------------------------------------------------

/** Wire tool: name, description, input_schema (a copy of the function parameters). */
function toAnthropicTool(tool: PreparedRequest['tools'][number]): Record<string, unknown> {
  const fn = tool.function
  return {
    name: fn.name,
    ...(nonEmptyString(fn.description) ? { description: fn.description } : {}),
    input_schema: JSON.parse(JSON.stringify(fn.parameters ?? { type: 'object', properties: {} }))
  }
}

/**
 * Top-level automatic prompt caching (cache_control marks the last cacheable block) on main turns of providers that
 * document it. Decisions and compaction send none: their prefix never matches the main call's cache, so a cache write
 * there is paid and never read. Other providers: a cache_control request parameter (not protected).
 */
function cachesPrompt(prepared: Pick<PreparedRequest, 'target' | 'policy'>): boolean {
  const provider = prepared.target.provider
  return (
    !isDecisionPolicy(prepared.policy) &&
    prepared.policy.callSite === 'main_turn' &&
    (provider === 'anthropic' || provider === 'openrouter')
  )
}

/** Thinking budget sent for a budget value: at most max_tokens - 1024, and 1024 when that leaves none. */
export function anthropicThinkingBudget(value: number, maxTokens: number): number {
  return Math.min(value, Math.max(0, maxTokens - THINKING_ANSWER_RESERVE)) || MIN_THINKING_BUDGET
}

/**
 * The complete request body of one call (stream: true). Thinking follows the model's reasoning section at the call's
 * effort: `off` disables it; a string value is adaptive thinking with `output_config.effort`; a number is a token
 * budget (older models). Both display a summary. Without a section no thinking field is sent. No temperature
 * is sent: one set in the request parameters is added by the client's fetch as entered (Anthropic accepts only its
 * default temperature while the call thinks). A decision is the same body with its one decision tool: no tool_choice,
 * no output format.
 */
export function buildAnthropicBody(prepared: PreparedRequest): Record<string, unknown> {
  const { target, policy } = prepared
  const projection = projectAnthropicMessages(prepared)
  const body: Record<string, unknown> = { model: target.model, max_tokens: anthropicMaxTokens(target) }
  if (projection.system.length > 0) body.system = projection.system
  body.messages = projection.messages
  if (prepared.tools.length > 0) body.tools = prepared.tools.map(toAnthropicTool)
  const reasoning = policy.reasoning
  if (reasoning !== null) {
    if (reasoning.effort === 'off') {
      body.thinking = { type: 'disabled' }
    } else if (typeof reasoning.value === 'number') {
      const budget = anthropicThinkingBudget(reasoning.value, body.max_tokens as number)
      body.thinking = { type: 'enabled', budget_tokens: budget, display: 'summarized' }
    } else {
      body.thinking = { type: 'adaptive', display: 'summarized' }
      body.output_config = { effort: reasoning.value }
    }
  }
  if (cachesPrompt(prepared)) body.cache_control = { type: 'ephemeral' }
  body.stream = true
  return body
}

// ---------------------------------------------------------------------------------------------------------------
// Message projection
// ---------------------------------------------------------------------------------------------------------------

type WireBlock = Record<string, unknown>

export interface AnthropicWireMessage {
  readonly role: 'user' | 'assistant' | 'system'
  readonly content: string | WireBlock[]
}

export interface AnthropicProjection {
  /** leading system messages as text blocks (empty ones dropped) */
  readonly system: ReadonlyArray<{ readonly type: 'text'; readonly text: string }>
  readonly messages: readonly AnthropicWireMessage[]
}

const DATA_URL_RE = /^data:([^;,]+);base64,([\s\S]*)$/i

function imageBlock(part: Record<string, any>): WireBlock {
  const image = part.image_url
  const url = typeof image === 'string' ? image : isRecord(image) ? image.url : undefined
  if (!nonEmptyString(url)) throw unsupported('image block has no url')
  if (/^data:/i.test(url)) {
    const match = DATA_URL_RE.exec(url)
    if (!match) throw unsupported('image data URL is not base64')
    const declared = match[1].trim().toLowerCase()
    const mediaType = declared === 'image/jpg' ? 'image/jpeg' : declared
    if (!IMAGE_MEDIA_TYPES.includes(mediaType)) throw unsupported(`image type ${declared} is not supported`)
    return { type: 'image', source: { type: 'base64', media_type: mediaType, data: match[2] } }
  }
  if (/^https?:\/\//i.test(url)) return { type: 'image', source: { type: 'url', url } }
  throw unsupported('image url is neither a base64 data URL nor http(s)')
}

function userBlocks(content: unknown): WireBlock[] {
  const parts = typeof content === 'string' ? [content] : content
  if (!Array.isArray(parts)) throw unsupported('user message content is not text or image blocks')
  const blocks: WireBlock[] = []
  for (const part of parts) {
    const text = typeof part === 'string' ? part : isRecord(part) && part.type === 'text' && typeof part.text === 'string' ? part.text : null
    if (text !== null) {
      if (hasVisibleText(text)) blocks.push({ type: 'text', text })
    } else if (isRecord(part) && part.type === 'image_url') {
      blocks.push(imageBlock(part))
    } else {
      throw unsupported(`user message has a ${String(isRecord(part) ? part.type : typeof part)} block`)
    }
  }
  return blocks
}

function toolResultBlock(message: BaseMessage): WireBlock {
  const callId = (message as { tool_call_id?: unknown }).tool_call_id
  if (!nonEmptyString(callId)) throw unsupported('tool result without a call id')
  const text = plainText(message.content, 'tool')
  return { type: 'tool_result', tool_use_id: callId, ...(hasVisibleText(text) ? { content: text } : {}) }
}

function toolUseBlock(call: ProjectedCall): WireBlock {
  return {
    type: 'tool_use',
    id: call.id,
    name: call.name,
    input: isRecord(call.args) ? JSON.parse(JSON.stringify(call.args)) : {}
  }
}

function plainAssistantBlocks(message: BaseMessage): WireBlock[] {
  const text = assistantText(message.content)
  const blocks: WireBlock[] = []
  if (hasVisibleText(text)) blocks.push({ type: 'text', text })
  for (const call of toolCallsOf(message)) blocks.push(toolUseBlock(call))
  return blocks
}

/** Whether a stored layout fits an assistant message: tool_use refs one-to-one by wire id and name, text lengths sum. */
function replayStructureMatches(
  payload: AnthropicThinkingSidecarPayloadV1,
  text: string,
  calls: readonly ProjectedCall[]
): boolean {
  if (!Array.isArray(payload.layout)) return false
  const refs = payload.layout.filter((ref) => ref.type === 'tool_use') as Array<Extract<AnthropicLayoutRefV1, { type: 'tool_use' }>>
  if (refs.length !== calls.length) return false
  for (let index = 0; index < refs.length; index += 1) {
    if (refs[index].id !== calls[index].id || refs[index].name !== calls[index].name) return false
  }
  const length = payload.layout.reduce((total, ref) => total + (ref.type === 'text' ? ref.textLength : 0), 0)
  return length === text.length
}

/** Blocks of one replayed assistant message: stored thinking at its positions, current text and calls in between. */
function replayedAssistantBlocks(message: BaseMessage, body: SidecarBody): WireBlock[] {
  if (body.kind !== 'anthropic.thinking') {
    throw new ModelGateError('invalid_transport', `anthropic-messages cannot replay ${body.kind} material`)
  }
  const payload = body.payload
  const text = assistantText(message.content)
  const calls = toolCallsOf(message)
  if (!replayStructureMatches(payload, text, calls)) {
    throw new ModelGateError('invalid_transport', 'anthropic-messages replay entry does not match its message')
  }
  const layout = payload.layout as readonly AnthropicLayoutRefV1[]
  const total = payload.blocks.length + layout.length
  const blocks: WireBlock[] = []
  let stored = 0
  let next = 0
  let offset = 0
  let callIndex = 0
  for (let position = 0; position < total; position += 1) {
    if (stored < payload.positions.length && payload.positions[stored] === position) {
      const block = payload.blocks[stored]
      stored += 1
      blocks.push(
        block.type === 'thinking'
          ? { type: 'thinking', thinking: block.thinking, signature: block.signature }
          : { type: 'redacted_thinking', data: block.data }
      )
      continue
    }
    const ref = layout[next]
    next += 1
    if (ref.type === 'text') {
      blocks.push({ type: 'text', text: text.slice(offset, offset + ref.textLength) })
      offset += ref.textLength
    } else {
      blocks.push(toolUseBlock(calls[callIndex]))
      callIndex += 1
    }
  }
  return blocks
}

/** A renamed tool_use id: `<id>_<n>`, hashed down when that would exceed the wire limit. */
function renamedToolUseId(id: string, ordinal: number): string {
  const plain = `${id}_${ordinal}`
  if (isWireSafeIdentifier(plain)) return plain
  const hash = sha256Hex(`gyshell-anthropic-tool-use:v1:${plain}`).slice(0, 8)
  return `${id.slice(0, WIRE_IDENTIFIER_MAX - hash.length - 1)}_${hash}`
}

/**
 * Anthropic rejects a request in which two tool_use blocks share an id (histories from APIs that reuse call ids
 * per turn). A wire id an earlier tool_use already used is renamed for its turn, and the tool_result blocks of the
 * following user turn are renamed with it. Projection only: app identities, digests and sidecars are untouched.
 */
function renameDuplicateToolUseIds(messages: readonly AnthropicWireMessage[]): void {
  const used = new Set<string>()
  let renames = new Map<string, string>()
  for (const message of messages) {
    if (typeof message.content === 'string') continue
    if (message.role === 'assistant') {
      renames = new Map()
      for (const block of message.content) {
        if (block.type !== 'tool_use') continue
        const id = block.id as string
        if (!used.has(id)) {
          used.add(id)
          continue
        }
        let ordinal = 1
        let candidate = renamedToolUseId(id, ordinal)
        while (used.has(candidate)) {
          ordinal += 1
          candidate = renamedToolUseId(id, ordinal)
        }
        used.add(candidate)
        renames.set(id, candidate)
        block.id = candidate
      }
    } else if (message.role === 'user' && renames.size > 0) {
      for (const block of message.content) {
        const renamed = block.type === 'tool_result' ? renames.get(block.tool_use_id as string) : undefined
        if (renamed !== undefined) block.tool_use_id = renamed
      }
    }
  }
}

type RunItem = { readonly block: WireBlock } | { readonly systemText: string }

/**
 * System and messages of a prepared request. Leading system messages become the top-level system;
 * every maximal run of non-assistant messages becomes one user turn with its tool_result blocks first. A mid-history
 * system message is its own role:system message when the target accepts that (after the run's tool results),
 * otherwise a wrapped text block in place; never lifted into the top-level system (that would change the prefix of
 * every later turn). An assistant message that projects to nothing is skipped and its neighbours merge. The request
 * must end with a user (or system) turn: Anthropic treats a final assistant turn as a prefill, which current models
 * reject and older ones continue instead of answering.
 */
export function projectAnthropicMessages(
  prepared: Pick<PreparedRequest, 'messages' | 'nativeReplay' | 'target'>
): AnthropicProjection {
  const replay = new Map<number, SidecarBody>()
  for (const entry of prepared.nativeReplay) replay.set(entry.messageIndex, entry.body)
  const nativeSystem = isCapabilityUsable(prepared.target.capabilities.midHistorySystem)
  const messages = prepared.messages
  const system: Array<{ type: 'text'; text: string }> = []
  let index = 0
  for (; index < messages.length && messages[index].getType() === 'system'; index += 1) {
    const text = plainText(messages[index].content, 'system')
    if (hasVisibleText(text)) system.push({ type: 'text', text })
  }

  const turns: AnthropicWireMessage[] = []
  let results: WireBlock[] = []
  let items: RunItem[] = []
  const flushRun = (): void => {
    let current = results
    for (const item of items) {
      if ('systemText' in item) {
        if (current.length > 0) turns.push({ role: 'user', content: current })
        current = []
        turns.push({ role: 'system', content: item.systemText })
      } else {
        current.push(item.block)
      }
    }
    if (current.length > 0) turns.push({ role: 'user', content: current })
    results = []
    items = []
  }

  for (; index < messages.length; index += 1) {
    const message = messages[index]
    const type = message.getType()
    if (type === 'ai') {
      const body = replay.get(index)
      const blocks = body ? replayedAssistantBlocks(message, body) : plainAssistantBlocks(message)
      if (blocks.length === 0) continue
      flushRun()
      const last = turns[turns.length - 1]
      if (last && last.role === 'assistant') (last.content as WireBlock[]).push(...blocks)
      else turns.push({ role: 'assistant', content: blocks })
    } else if (type === 'human') {
      for (const block of userBlocks(message.content)) items.push({ block })
    } else if (type === 'tool') {
      results.push(toolResultBlock(message))
    } else if (type === 'system') {
      const text = plainText(message.content, 'system')
      if (!hasVisibleText(text)) continue
      items.push(nativeSystem ? { systemText: text } : { block: { type: 'text', text: `<system-message>\n${text}\n</system-message>` } })
    } else {
      throw unsupported(`${type} messages cannot be sent`)
    }
  }
  flushRun()

  if (turns.length === 0) throw unsupported('the request has no message to send')
  if (turns[turns.length - 1].role === 'assistant') {
    throw unsupported('the request ends with an assistant turn (an assistant prefill is not sent)')
  }
  renameDuplicateToolUseIds(turns)
  return { system, messages: turns }
}

// ---------------------------------------------------------------------------------------------------------------
// Stream decoding
// ---------------------------------------------------------------------------------------------------------------

/** HTTP-equivalent status of the documented Anthropic error types (in-stream errors carry no HTTP status). */
const ANTHROPIC_ERROR_STATUS: ReadonlyMap<string, number> = new Map([
  ['invalid_request_error', 400],
  ['authentication_error', 401],
  ['billing_error', 402],
  ['permission_error', 403],
  ['not_found_error', 404],
  ['request_too_large', 413],
  ['rate_limit_error', 429],
  ['api_error', 500],
  ['timeout_error', 504],
  ['overloaded_error', 529]
])

function anthropicErrorStatus(type: unknown): number | undefined {
  return typeof type === 'string' ? ANTHROPIC_ERROR_STATUS.get(type) : undefined
}

/** A provider failure reported inside the stream (an `error` event's error object). */
export class AnthropicStreamError extends Error {
  /** HTTP-equivalent status of the error type, when known (classification) */
  readonly status?: number
  /** the error type when it is a safe token (spans) */
  readonly code?: string
  readonly error: { readonly type: string | null; readonly message: string }

  constructor(source: unknown, fallbackMessage: string) {
    const record = isRecord(source) ? source : {}
    const message = nonEmptyString(record.message) ? record.message : fallbackMessage
    super(message)
    this.name = 'AnthropicStreamError'
    const type = nonEmptyString(record.type) ? record.type : null
    this.error = { type, message }
    if (type !== null && SAFE_TOKEN_RE.test(type)) this.code = type
    const status = anthropicErrorStatus(type)
    if (status !== undefined) this.status = status
  }
}

type BlockKind = 'text' | 'thinking' | 'redacted_thinking' | 'tool_use' | 'other'
const KNOWN_BLOCK_KINDS: readonly string[] = ['text', 'thinking', 'redacted_thinking', 'tool_use']
/** The block kind each known delta type belongs to. */
const DELTA_BLOCK_KIND: ReadonlyMap<string, BlockKind> = new Map<string, BlockKind>([
  ['text_delta', 'text'],
  ['citations_delta', 'text'],
  ['thinking_delta', 'thinking'],
  ['signature_delta', 'thinking'],
  ['input_json_delta', 'tool_use']
])

interface BlockSlot {
  readonly index: number
  readonly kind: BlockKind
  /** provider block type */
  readonly type: string
  /** text of a text block, thinking text of a thinking block */
  text: string
  signature: string
  /** redacted_thinking data */
  data: string
  /** tool_use */
  id?: string
  name?: string
  /** a non-empty input object on content_block_start (an empty `{}` counts as none: partial_json follows) */
  startInput?: Record<string, unknown>
  json: string
  partialJson: boolean
  ordinal?: number
  idEmitted: boolean
  nameEmitted: boolean
  stopped: boolean
}

function malformed(message: string): StreamIntegrityError {
  return new StreamIntegrityError(`Anthropic stream is malformed: ${message}`, 'malformed')
}

function conflict(message: string): StreamIntegrityError {
  return new StreamIntegrityError(`Anthropic stream conflict: ${message}`, 'conflict')
}

/** JSON copy of a provider event without opaque material (debug persistence never stores it inline). */
function redactRawEvent(event: unknown): unknown {
  return JSON.parse(
    JSON.stringify(event, (key, value) => ((key === 'signature' || key === 'data') && typeof value === 'string' ? OMITTED : value))
  )
}

/**
 * Normalized usage of a cumulative Messages usage object. inputTokens counts everything the context holds (uncached,
 * cache writes and cache reads); cachedInputTokens = cache reads.
 */
export function normalizeAnthropicUsage(usage: unknown): NormalizedUsage | undefined {
  if (!isRecord(usage)) return undefined
  const input = usage.input_tokens
  const creation = usage.cache_creation_input_tokens
  const read = usage.cache_read_input_tokens
  const output = usage.output_tokens
  const details = isRecord(usage.output_tokens_details) ? usage.output_tokens_details : {}
  const result: Record<string, number> = {}
  if (isCount(input)) result.inputTokens = input + (isCount(creation) ? creation : 0) + (isCount(read) ? read : 0)
  if (isCount(output)) result.outputTokens = output
  if (result.inputTokens !== undefined && result.outputTokens !== undefined) {
    result.totalTokens = result.inputTokens + result.outputTokens
  }
  if (isCount(details.thinking_tokens)) result.reasoningTokens = details.thinking_tokens
  if (isCount(read)) result.cachedInputTokens = read
  return Object.keys(result).length > 0 ? (result as NormalizedUsage) : undefined
}

interface AssembledCall {
  readonly slot: BlockSlot
  readonly args?: Record<string, unknown>
  readonly error?: string
}

function optionalString(value: unknown, what: string): string {
  if (value === undefined || value === null) return ''
  if (typeof value !== 'string') throw malformed(`${what} is not a string`)
  return value
}

function requiredString(value: unknown, what: string): string {
  if (typeof value !== 'string') throw malformed(`${what} is not a string`)
  return value
}

/** Decoder state of one Messages stream. */
export class AnthropicStreamDecoder implements StreamDecoder {
  readonly rawChunks: unknown[] = []
  partialText = ''
  reasoningText = ''
  duplicateEvents = 0
  lateEvents = 0
  /** events without content for this adapter (ping, future event kinds) */
  ignoredEvents = 0
  /** content the adapter cannot project or replay (other block kinds, citations, unknown delta kinds) */
  ignoredContent = 0
  started = false
  /** message_stop arrived */
  stopped = false
  stopReason?: string
  readonly toolMap: ToolIdentityMap
  private readonly slots = new Map<number, BlockSlot>()
  private readonly usage: Record<string, unknown> = {}
  private lastReasoningIndex: number | null = null
  private callCount = 0
  private model?: string

  constructor(prepared: Pick<PreparedRequest, 'toolMap'>) {
    this.toolMap = ToolIdentityMap.fromSnapshot(prepared.toolMap)
  }

  decode(chunk: unknown): readonly DecodedDelta[] {
    if (!isRecord(chunk) || typeof chunk.type !== 'string') {
      throw new StreamIntegrityError('Anthropic stream event is not an object with a type', 'malformed')
    }
    if (this.stopped) {
      this.lateEvents += 1
      return []
    }
    this.rawChunks.push(redactRawEvent(chunk))
    return this.handle(chunk)
  }

  flush(): readonly DecodedDelta[] {
    return []
  }

  partial(): PartialTurn {
    return {
      message: this.buildMessage(false),
      rawChunks: [...this.rawChunks],
      partialText: this.partialText,
      reasoningText: this.reasoningText
    }
  }

  /** Content blocks in index order. */
  orderedSlots(): BlockSlot[] {
    return [...this.slots.values()].sort((a, b) => a.index - b.index)
  }

  /** Visible text of the response: every text block, in order. */
  text(): string {
    return this.orderedSlots()
      .filter((slot) => slot.kind === 'text')
      .map((slot) => slot.text)
      .join('')
  }

  /** The cumulative usage snapshot (message_start, then each message_delta's fields replace it). */
  get normalizedUsage(): NormalizedUsage | undefined {
    return normalizeAnthropicUsage(this.usage)
  }

  get modelName(): string | undefined {
    return this.model
  }

  private handle(event: Record<string, any>): DecodedDelta[] {
    switch (event.type) {
      case 'message_start':
        return this.applyMessageStart(event)
      case 'content_block_start':
        return this.applyBlockStart(event)
      case 'content_block_delta':
        return this.applyBlockDelta(event)
      case 'content_block_stop':
        return this.applyBlockStop(event)
      case 'message_delta':
        return this.applyMessageDelta(event)
      case 'message_stop':
        return this.applyMessageStop(event)
      case 'error':
        throw new AnthropicStreamError(event.error, 'The provider reported an error in the response stream.')
      default:
        // ping and future event kinds carry nothing this adapter projects
        this.ignoredEvents += 1
        return []
    }
  }

  private requireStarted(event: Record<string, any>): void {
    if (!this.started) throw malformed(`${String(event.type)} arrived before message_start`)
  }

  private mergeUsage(value: unknown): void {
    if (!isRecord(value)) return
    // cumulative: a later value replaces the earlier one (adding would count output tokens twice)
    for (const [key, field] of Object.entries(value)) if (field !== undefined && field !== null) this.usage[key] = field
  }

  private applyMessageStart(event: Record<string, any>): DecodedDelta[] {
    if (this.started) throw conflict('a second message_start arrived')
    const message = event.message
    if (!isRecord(message)) throw malformed('message_start has no message')
    if (asArray(message.content).length > 0) throw malformed('message_start carries content blocks')
    this.started = true
    if (nonEmptyString(message.model)) this.model = message.model
    this.mergeUsage(message.usage)
    return []
  }

  private blockIndex(event: Record<string, any>): number {
    if (!isNonNegativeInteger(event.index)) throw malformed(`${String(event.type)} has no block index`)
    return event.index
  }

  private existingSlot(event: Record<string, any>): BlockSlot {
    const index = this.blockIndex(event)
    const slot = this.slots.get(index)
    if (!slot) throw conflict(`${String(event.type)} for content block ${index}, which never started`)
    return slot
  }

  private applyBlockStart(event: Record<string, any>): DecodedDelta[] {
    this.requireStarted(event)
    const index = this.blockIndex(event)
    if (this.slots.has(index)) throw conflict(`content block ${index} started twice`)
    const block = event.content_block
    if (!isRecord(block) || !nonEmptyString(block.type)) throw malformed(`content block ${index} has no type`)
    const kind = (KNOWN_BLOCK_KINDS.includes(block.type) ? block.type : 'other') as BlockKind
    const slot: BlockSlot = {
      index,
      kind,
      type: block.type,
      text: '',
      signature: '',
      data: '',
      json: '',
      partialJson: false,
      idEmitted: false,
      nameEmitted: false,
      stopped: false
    }
    this.slots.set(index, slot)
    switch (kind) {
      case 'text':
        return this.appendText(slot, optionalString(block.text, 'text block text'))
      case 'thinking':
        slot.signature = optionalString(block.signature, 'thinking signature')
        return this.appendThinking(slot, optionalString(block.thinking, 'thinking text'))
      case 'redacted_thinking':
        slot.data = optionalString(block.data, 'redacted thinking data')
        return []
      case 'tool_use': {
        const id = optionalString(block.id, 'tool_use id')
        const name = optionalString(block.name, 'tool_use name')
        // tool results address a call by id: two calls under one id cannot both be answered
        const owner = id.length > 0 ? this.orderedSlots().find((other) => other !== slot && other.id === id) : undefined
        if (owner) throw conflict(`tool_use blocks ${owner.index} and ${index} share id ${id}`)
        if (id.length > 0) slot.id = id
        if (name.length > 0) slot.name = name
        if (block.input !== undefined && block.input !== null) {
          if (!isRecord(block.input)) throw malformed(`tool_use block ${index} input is not an object`)
          if (Object.keys(block.input).length > 0) slot.startInput = JSON.parse(JSON.stringify(block.input))
        }
        slot.ordinal = this.callCount
        this.callCount += 1
        return this.callDelta(slot, '')
      }
      default:
        this.ignoredContent += 1
        return []
    }
  }

  private applyBlockDelta(event: Record<string, any>): DecodedDelta[] {
    this.requireStarted(event)
    const slot = this.existingSlot(event)
    if (slot.stopped) throw conflict(`content block ${slot.index} received a delta after it stopped`)
    const delta = event.delta
    if (!isRecord(delta) || !nonEmptyString(delta.type)) throw malformed(`delta of content block ${slot.index} has no type`)
    // content of a block kind the adapter does not project (counted at its start)
    if (slot.kind === 'other') return []
    const expected = DELTA_BLOCK_KIND.get(delta.type)
    if (expected === undefined) {
      this.ignoredContent += 1
      return []
    }
    if (expected !== slot.kind) throw conflict(`${delta.type} for ${slot.type} block ${slot.index}`)
    switch (delta.type) {
      case 'text_delta':
        return this.appendText(slot, requiredString(delta.text, 'text delta'))
      case 'thinking_delta':
        return this.appendThinking(slot, requiredString(delta.thinking, 'thinking delta'))
      case 'signature_delta':
        // the latest signature wins (the SDK's own accumulation)
        slot.signature = requiredString(delta.signature, 'signature delta')
        return []
      case 'input_json_delta': {
        const part = requiredString(delta.partial_json, 'input_json delta')
        if (slot.startInput) throw conflict(`tool_use block ${slot.index} has a start input and partial_json`)
        slot.partialJson = true
        slot.json += part
        return this.callDelta(slot, part)
      }
      default:
        // citations: text with citations cannot be replayed as plain text
        this.ignoredContent += 1
        return []
    }
  }

  private applyBlockStop(event: Record<string, any>): DecodedDelta[] {
    this.requireStarted(event)
    const slot = this.existingSlot(event)
    if (slot.stopped) {
      this.duplicateEvents += 1
      return []
    }
    slot.stopped = true
    if (slot.kind === 'tool_use' && !slot.partialJson && slot.startInput) {
      return this.callDelta(slot, JSON.stringify(slot.startInput))
    }
    return []
  }

  /**
   * The end of a Messages response: every started content block has stopped and a message_delta named the stop
   * reason. A message_stop that arrives earlier ends a truncated response, which must not commit as a complete turn.
   */
  private applyMessageStop(event: Record<string, any>): DecodedDelta[] {
    this.requireStarted(event)
    const open = this.orderedSlots().filter((slot) => !slot.stopped)
    if (open.length > 0) {
      throw malformed(`message_stop arrived while content block ${open.map((slot) => slot.index).join(', ')} was open`)
    }
    if (this.stopReason === undefined) throw malformed('message_stop arrived without a message_delta stop_reason')
    this.stopped = true
    return []
  }

  private applyMessageDelta(event: Record<string, any>): DecodedDelta[] {
    this.requireStarted(event)
    const delta = isRecord(event.delta) ? event.delta : {}
    if (nonEmptyString(delta.stop_reason)) this.stopReason = delta.stop_reason
    if (!isRecord(event.usage)) return []
    this.mergeUsage(event.usage)
    const usage = this.normalizedUsage
    return usage ? [{ body: { type: 'usage', usage } }] : []
  }

  private appendText(slot: BlockSlot, delta: string): DecodedDelta[] {
    if (delta.length === 0) return []
    slot.text += delta
    this.partialText += delta
    return [{ body: { type: 'text_delta', blockId: TEXT_BLOCK_ID, delta } }]
  }

  private appendThinking(slot: BlockSlot, delta: string): DecodedDelta[] {
    if (delta.length === 0) return []
    slot.text += delta
    // thinking blocks are separated by a blank line, as one readable reasoning text
    const separator = this.reasoningText.length > 0 && this.lastReasoningIndex !== slot.index ? '\n\n' : ''
    this.lastReasoningIndex = slot.index
    this.reasoningText += separator + delta
    return [{ body: { type: 'reasoning_delta', blockId: REASONING_BLOCK_ID, delta: separator + delta } }]
  }

  private callDelta(slot: BlockSlot, argsDelta: string): DecodedDelta[] {
    const call: ToolCallDelta = {
      index: slot.ordinal as number,
      ...(slot.id !== undefined && !slot.idEmitted ? { wireCallId: slot.id } : {}),
      ...(slot.name !== undefined && !slot.nameEmitted ? { wireToolName: slot.name } : {}),
      ...(argsDelta.length > 0 ? { argsDelta } : {})
    }
    if (call.wireCallId === undefined && call.wireToolName === undefined && call.argsDelta === undefined) return []
    if (call.wireCallId !== undefined) slot.idEmitted = true
    if (call.wireToolName !== undefined) slot.nameEmitted = true
    return [{ body: { type: 'tool_call_delta', blockId: TOOL_CALL_BLOCK_ID, toolCalls: [call] } }]
  }

  /** tool_use blocks in order with their parsed input (or why they cannot be used). */
  calls(): AssembledCall[] {
    return this.orderedSlots()
      .filter((slot) => slot.kind === 'tool_use')
      .map((slot): AssembledCall => {
        if (slot.id === undefined || slot.name === undefined) return { slot, error: 'The tool call has no id or name.' }
        if (!slot.stopped) return { slot, error: 'The tool call arguments did not finish streaming.' }
        if (!slot.partialJson) return { slot, args: slot.startInput ? JSON.parse(JSON.stringify(slot.startInput)) : {} }
        let parsed: unknown
        try {
          parsed = JSON.parse(slot.json.trim().length === 0 ? '{}' : slot.json)
        } catch (error) {
          return { slot, error: `The tool call arguments are not valid JSON: ${errorMessageOf(error)}` }
        }
        if (!isRecord(parsed)) return { slot, error: 'The tool call arguments are not a JSON object.' }
        return { slot, args: parsed }
      })
  }

  private rawArgs(slot: BlockSlot): string {
    return slot.partialJson ? slot.json : slot.startInput ? JSON.stringify(slot.startInput) : ''
  }

  /**
   * The response as an AIMessage in application identities. `final` = the stream ended: unusable calls become
   * invalid_tool_calls. Otherwise (an interrupted stream) only calls that finished with valid arguments are kept.
   * Null when nothing usable arrived.
   */
  buildMessage(final: boolean): AIMessage | null {
    const text = this.text()
    const calls = this.calls()
    const valid = calls.filter((call) => call.args !== undefined)
    const invalid = final ? calls.filter((call) => call.args === undefined) : []
    if (!final && text.length === 0 && valid.length === 0) return null
    const usage = usageMetadataOf(this.normalizedUsage)
    const map = this.toolMap
    return new AIMessage({
      content: text,
      tool_calls: valid.map((call) => ({
        type: 'tool_call' as const,
        id: map.appCallId(call.slot.id as string),
        name: map.appToolName(call.slot.name as string),
        args: call.args as Record<string, unknown>
      })),
      invalid_tool_calls: invalid.map((call) => ({
        type: 'invalid_tool_call' as const,
        ...(call.slot.id !== undefined ? { id: map.appCallId(call.slot.id) } : {}),
        ...(call.slot.name !== undefined ? { name: map.appToolName(call.slot.name) } : {}),
        args: this.rawArgs(call.slot),
        error: call.error
      })),
      ...(usage ? { usage_metadata: usage as any } : {}),
      response_metadata: {
        ...(this.modelName ? { model_name: this.modelName } : {}),
        ...(this.stopReason ? { stop_reason: this.stopReason } : {})
      }
    })
  }

  /**
   * Replay material of a completed response: at least one thinking or redacted_thinking block, every thinking block
   * signed, every block stopped, and nothing a replay could not reproduce (other block kinds, citations, unknown
   * deltas, whitespace-only text, a call without id or name). The layout keeps the other blocks in order; empty text
   * blocks are left out. Null otherwise (the turn replays as plain blocks, i.e. without its thinking).
   */
  replayPayload(): AnthropicThinkingSidecarPayloadV1 | null {
    if (!this.stopped || this.ignoredContent > 0) return null
    const blocks: Array<AnthropicThinkingBlockV1 | AnthropicRedactedThinkingBlockV1> = []
    const positions: number[] = []
    const layout: AnthropicLayoutRefV1[] = []
    let position = 0
    for (const slot of this.orderedSlots()) {
      if (!slot.stopped) return null
      if (slot.kind === 'text') {
        if (slot.text.length === 0) continue
        if (!hasVisibleText(slot.text)) return null
        layout.push({ type: 'text', textLength: slot.text.length })
      } else if (slot.kind === 'thinking') {
        if (!isValidSignature(slot.signature)) return null
        blocks.push({ type: 'thinking', thinking: slot.text, signature: slot.signature })
        positions.push(position)
      } else if (slot.kind === 'redacted_thinking') {
        if (!nonEmptyString(slot.data)) return null
        blocks.push({ type: 'redacted_thinking', data: slot.data })
        positions.push(position)
      } else if (slot.kind === 'tool_use') {
        if (slot.id === undefined || slot.name === undefined) return null
        layout.push({ type: 'tool_use', id: slot.id, name: slot.name })
      } else {
        return null
      }
      position += 1
    }
    return blocks.length > 0 ? { blocks, positions, layout } : null
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Registration
// ---------------------------------------------------------------------------------------------------------------

function buildRequest(ctx: AdapterCallContext): AdapterStreamRequest {
  const transport = requireTransport(ctx.transport)
  const body = buildAnthropicBody(ctx.prepared)
  const signal = ctx.signal
  // no non-stream recovery: Messages has no payload-free tool-call finish to recover from
  return { open: () => openMessagesStream(transport, body, signal) }
}

function decodeStream(prepared: PreparedRequest): StreamDecoder {
  return new AnthropicStreamDecoder(prepared)
}

/** Sidecar draft of a result; null when the response carries no replayable thinking or the draft is invalid. */
function sidecarDraftOf(prepared: PreparedRequest, decoder: AnthropicStreamDecoder, message: AIMessage): NativeSidecarDraft | null {
  if (isDecisionPolicy(prepared.policy) || !isCapabilityUsable(prepared.target.capabilities.nativeReasoningReplay)) return null
  if (asArray((message as { invalid_tool_calls?: unknown }).invalid_tool_calls).length > 0) return null
  const payload = decoder.replayPayload()
  if (!payload) return null
  return draftSidecar(prepared, { kind: 'anthropic.thinking', payload }, message, 'opaque')
}

/** TurnResult stop reason: end_turn and tool_use in the gate's terms, every other reason as the provider sent it. */
function stopReasonOf(reason: string | undefined): string | undefined {
  if (reason === 'end_turn') return 'stop'
  if (reason === 'tool_use') return 'tool_calls'
  return reason
}

async function assembleResponse(ctx: AssembleContext): Promise<AssembleOutcome> {
  const decoder = ctx.decoder
  if (!(decoder instanceof AnthropicStreamDecoder)) {
    return { ok: false, error: new ModelGateError('invalid_transport', 'anthropic-messages assembly requires its own stream decoder') }
  }
  try {
    if (!decoder.stopped) {
      return {
        ok: false,
        error: new StreamIntegrityError('Anthropic stream ended without message_stop', 'malformed'),
        partial: decoder.partial()
      }
    }
    const message = decoder.buildMessage(true) as AIMessage
    const callCount = message.tool_calls?.length ?? 0
    const invalidCount = message.invalid_tool_calls?.length ?? 0
    if (readableContentText(message.content).trim().length === 0 && callCount + invalidCount === 0) {
      return {
        ok: false,
        error: new ModelGateError(
          'empty_response',
          `Model stream ended with an empty unusable response (stop_reason=${decoder.stopReason ?? 'none'}).`
        ),
        partial: decoder.partial()
      }
    }
    const reason = stopReasonOf(decoder.stopReason)
    const usage = decoder.normalizedUsage
    const draft = sidecarDraftOf(ctx.prepared, decoder, message)
    const result: TurnResult = {
      message,
      reasoningText: decoder.reasoningText,
      ...(reason !== undefined ? { stop: { reason } } : {}),
      ...(usage ? { usage } : {}),
      sidecars: draft ? [draft] : [],
      requestFingerprint: ctx.prepared.requestFingerprint,
      rawChunks: [...decoder.rawChunks]
    }
    return { ok: true, result }
  } catch (error) {
    return { ok: false, error, partial: decoder.partial() }
  }
}

/**
 * One decision on the same wire as free-form calls (one body builder, one decoder): the call of the decision tool
 * (else the first call) is the answer. There is no text-JSON fallback: a second parse path would accept output the
 * model was told not to produce.
 */
async function invokeDecision(ctx: AdapterCallContext, invocation: DecisionInvocation): Promise<unknown> {
  const transport = requireTransport(ctx.transport)
  const body = buildAnthropicBody(ctx.prepared)
  const stream = await openMessagesStream(transport, body, ctx.signal)
  const decoder = new AnthropicStreamDecoder(ctx.prepared)
  for await (const event of stream) decoder.decode(event)
  if (!decoder.stopped) throw new StreamIntegrityError('Anthropic stream ended without message_stop', 'malformed')
  return decisionOf(decoder, invocation)
}

/**
 * Same-model gate (signed thinking is only ever sent back to the model that produced it): stored thinking is sent
 * again only when its message is an assistant message of this request, it is the message's only thinking sidecar, the
 * binding matches (replay key, request prefix up to the message, content in application identities, capability) and
 * its layout fits the message. Never throws.
 */
function projectReplay(prepared: PreparedRequest, sidecars: readonly NativeSidecarRecord[]): ReplayProjection {
  return projectSidecarReplay(prepared, sidecars, {
    kind: 'anthropic.thinking',
    appIdentityView,
    fits: (sidecar, message) => replayStructureMatches(sidecar.payload, assistantText(message.content), toolCallsOf(message))
  })
}

/**
 * In-stream failures arrive two ways: as an `error` object the decoder turns into AnthropicStreamError, or as an SDK
 * APIError without an HTTP status when the frame is named `event: error` (the SDK throws before the decoder sees it;
 * its `type` is the error type). Both are classified by the type's HTTP-equivalent status; without this an overloaded
 * or rate-limited stream would look like an unknown error.
 */
function classifyError(error: unknown, context: ErrorContext): ErrorClassification {
  if (!(error instanceof AnthropicStreamError) && httpStatusOf(error) === undefined) {
    const type = providerCodeOf(error)
    if (anthropicErrorStatus(type) !== undefined) {
      const message = errorMessageOf(error)
      return classifyModelError(new AnthropicStreamError({ type, message }, message), context)
    }
  }
  return classifyModelError(error, context)
}

export const ANTHROPIC_MESSAGES_REGISTRATION: ProviderRegistrationV1 = Object.freeze({
  ...ANTHROPIC_MESSAGES_DESCRIPTOR,
  createTransport: createAnthropicClient,
  validateCapabilities: validateCapabilitiesFor('anthropic-messages'),
  buildRequest,
  decodeStream,
  assembleResponse,
  invokeDecision,
  projectReplay,
  classifyError
})
