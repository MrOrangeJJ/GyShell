import { MODEL_API_CAPABILITY_DEFAULTS } from '@gyshell/shared'
import { AIMessage, type BaseMessage } from '@langchain/core/messages'
import { ChatOpenAIResponses } from '@langchain/openai'
import type { ModelDefinition } from '../../../types'
import { createOpenAIClientConfiguration } from '../requestParameters'
import { callThinks, isCapabilityUsable } from '../callPolicy'
import { deepFreeze, digestOf } from '../canonical'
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
  type NativeSidecarDraft,
  type NativeSidecarRecord,
  type ResponsesItemV1,
  type ResponsesSidecarPayloadV1,
  type SidecarBody
} from '../nativeSidecar'
import { ToolIdentityMap } from '../toolIdentityMap'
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
 * OpenAI Responses adapter (apiType `openai-responses`).
 *
 * Wire ownership: the adapter builds the request body itself (buildResponsesBody) and sends it through the transport's
 * `completionWithRetry` (LangChain ChatOpenAIResponses: the openai SDK's responses.create with LangChain's error
 * wrapping; retries off). LangChain's own Responses converter is not used for gate calls: it replays stored output
 * items verbatim (including another model's reasoning), re-adds item ids from message metadata and switches system
 * messages to developer by model name. Decisions use the same body builder and decoder (one plain tool, no tool_choice).
 *
 * Statelessness: every request sends `store: false` and the full input; nothing refers to server-side state. Reasoning
 * survives between turns only as provider-encrypted items kept in validated sidecars, and is sent back only to the
 * same target, for the same request prefix and the same assistant content (projectReplay).
 *
 * Stream integrity: the decoder sees every provider event, so it owns `sequence_number` checks (duplicates dropped,
 * rewrites and regressions fail the call) and passes no provider sequence to the turn assembler (the assembler sees
 * only the events that carry output and would count every other event as a gap).
 */

/**
 * Part of every openai-responses targetFingerprint; bump when the adapter's wire construction changes.
 * 2: reasoning fields from the model's reasoning section at the calling role's effort.
 * 3: no temperature of GyShell's own (only the request parameters set one).
 * 4: a reasoning summary on every free-form call that reasons (no switch).
 */
export const OPENAI_RESPONSES_ADAPTER_VERSION = 'openai-responses/4'

/**
 * API-level defaults (MODEL_API_CAPABILITY_DEFAULTS, shared with the settings editor). `midHistorySystem` is allowed:
 * Responses input accepts system messages at any position. Every model-specific ability stays `unknown` until a user
 * switch says otherwise.
 */
export const OPENAI_RESPONSES_DESCRIPTOR: ProviderDescriptorV1 = deepFreeze({
  v: 1,
  apiType: 'openai-responses',
  adapterVersion: OPENAI_RESPONSES_ADAPTER_VERSION,
  defaultCapabilities: MODEL_API_CAPABILITY_DEFAULTS['openai-responses']
} as const)

/** Smallest max_output_tokens the Responses API accepts. */
export const RESPONSES_MIN_OUTPUT_TOKENS = 16

const ENCRYPTED_REASONING_INCLUDE = 'reasoning.encrypted_content'

/**
 * Responses client for one model definition: every request goes to POST {baseUrl}/responses. ChatOpenAIResponses is
 * used instead of ChatOpenAI{useResponsesApi} because ChatOpenAI routes requests by model name. zdrEnabled keeps any
 * request LangChain itself would build stateless (store: false); gate requests are built by buildResponsesBody and
 * set their own output cap from the target.
 */
export function createOpenAIResponsesTransport(definition: Readonly<ModelDefinition>): ChatOpenAIResponses {
  const cap = outputTokenCap(definition)
  return new ChatOpenAIResponses({
    model: definition.model,
    apiKey: definition.apiKey,
    configuration: createOpenAIClientConfiguration(definition),
    ...(cap !== undefined ? { maxTokens: Math.max(RESPONSES_MIN_OUTPUT_TOKENS, cap) } : {}),
    maxRetries: 0,
    zdrEnabled: true
  })
}

/** The transport surface gate calls use. */
interface ResponsesTransport {
  completionWithRetry(request: Record<string, unknown>, options: { signal?: AbortSignal }): Promise<unknown>
}

function requireTransport(transport: unknown): ResponsesTransport {
  if (!transport || typeof (transport as Record<string, unknown>).completionWithRetry !== 'function') {
    throw new ModelGateError('invalid_transport', 'openai-responses transport must provide completionWithRetry()', {
      method: 'completionWithRetry'
    })
  }
  return transport as ResponsesTransport
}

const { unsupported, plainText, assistantText, toolCallsOf, appIdentityView } = messageProjection('openai-responses')

// ---------------------------------------------------------------------------------------------------------------
// Request body
// ---------------------------------------------------------------------------------------------------------------

/**
 * Whether this request asks for encrypted reasoning items (sidecar material): free-form calls that think, when the
 * replay switch is on (with `store: false` the encrypted items are the only reasoning that can be sent back).
 */
export function requestsEncryptedReasoning(prepared: Pick<PreparedRequest, 'target' | 'policy'>): boolean {
  return (
    !isDecisionPolicy(prepared.policy) &&
    callThinks(prepared.policy) &&
    isCapabilityUsable(prepared.target.capabilities.nativeReasoningReplay)
  )
}

/**
 * Reasoning controls from the model's reasoning section: none without one; at `off` the effort of `off` (nothing when
 * it is null); at a level its effort, and on free-form calls a readable summary (`summary: 'auto'`; decisions ask for
 * none: only their output is used). A `reasoning.summary` in the model's request parameters is sent instead, on every
 * call (`null` asks for none): the manual way out for a provider that refuses summaries.
 */
function reasoningParams(prepared: Pick<PreparedRequest, 'policy'>): Record<string, unknown> | undefined {
  const reasoning = prepared.policy.reasoning
  if (reasoning === null) return undefined
  if (reasoning.effort === 'off') return reasoning.value === null ? undefined : { effort: reasoning.value }
  return { effort: reasoning.value, ...(isDecisionPolicy(prepared.policy) ? {} : { summary: 'auto' }) }
}

/** Wire tool (Responses function tool). strict is explicit: Responses defaults it to true. */
function toResponsesTool(tool: PreparedRequest['tools'][number]): Record<string, unknown> {
  const fn = tool.function
  return {
    type: 'function',
    name: fn.name,
    ...(typeof fn.description === 'string' ? { description: fn.description } : {}),
    parameters: JSON.parse(JSON.stringify(fn.parameters ?? { type: 'object', properties: {} })),
    strict: false
  }
}

/**
 * The complete request body of one call (stream: true, store: false). A decision is the same body with its one
 * decision tool: no tool_choice, no text format.
 */
export function buildResponsesBody(prepared: PreparedRequest): Record<string, unknown> {
  const { target } = prepared
  const body: Record<string, unknown> = { model: target.model, input: projectInput(prepared) }
  if (prepared.tools.length > 0) body.tools = prepared.tools.map(toResponsesTool)
  if (target.maxOutputTokens !== undefined) {
    body.max_output_tokens = Math.max(RESPONSES_MIN_OUTPUT_TOKENS, target.maxOutputTokens)
  }
  const reasoning = reasoningParams(prepared)
  if (reasoning) body.reasoning = reasoning
  if (requestsEncryptedReasoning(prepared)) body.include = [ENCRYPTED_REASONING_INCLUDE]
  body.store = false
  body.stream = true
  return body
}

// ---------------------------------------------------------------------------------------------------------------
// Input projection
// ---------------------------------------------------------------------------------------------------------------

const IMAGE_DETAILS = ['low', 'high', 'auto']

function userContent(content: unknown): string | unknown[] {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) throw unsupported('user message content is not text or image blocks')
  return content.map((part) => {
    if (typeof part === 'string') return { type: 'input_text', text: part }
    if (isRecord(part) && part.type === 'text' && typeof part.text === 'string') return { type: 'input_text', text: part.text }
    if (isRecord(part) && part.type === 'image_url') {
      const image = part.image_url
      const url = typeof image === 'string' ? image : isRecord(image) ? image.url : undefined
      if (!nonEmptyString(url)) throw unsupported('image block has no url')
      const detail = isRecord(image) && IMAGE_DETAILS.includes(image.detail) ? image.detail : 'auto'
      return { type: 'input_image', image_url: url, detail }
    }
    throw unsupported(`user message has a ${String(isRecord(part) ? part.type : typeof part)} block`)
  })
}

function argumentsOf(call: ProjectedCall): string {
  return JSON.stringify(call.args === undefined || call.args === null ? {} : call.args)
}

function plainAssistantItems(message: BaseMessage): unknown[] {
  const text = assistantText(message.content)
  const items: unknown[] = []
  if (text.length > 0) items.push({ type: 'message', role: 'assistant', content: text })
  for (const call of toolCallsOf(message)) {
    items.push({ type: 'function_call', call_id: call.id, name: call.name, arguments: argumentsOf(call) })
  }
  return items
}

/** Stored output items of one replayed assistant message, with its current text and arguments. */
function replayedAssistantItems(message: BaseMessage, body: SidecarBody): unknown[] {
  if (body.kind !== 'openai-responses.items') {
    throw new ModelGateError('invalid_transport', `openai-responses cannot replay ${body.kind} material`)
  }
  const text = assistantText(message.content)
  const calls = toolCallsOf(message)
  if (!replayStructureMatches(body.payload, text, calls)) {
    throw new ModelGateError('invalid_transport', 'openai-responses replay entry does not match its message')
  }
  const items: unknown[] = []
  let offset = 0
  let callIndex = 0
  for (const item of body.payload.items) {
    if (item.type === 'reasoning') {
      items.push({
        type: 'reasoning',
        id: item.id,
        summary: item.summary.map((part) => ({ type: 'summary_text', text: part.text })),
        encrypted_content: item.encrypted_content,
        ...(item.format !== undefined ? { format: item.format } : {})
      })
    } else if (item.type === 'message') {
      items.push({
        type: 'message',
        role: 'assistant',
        id: item.id,
        status: 'completed',
        content: [{ type: 'output_text', text: text.slice(offset, offset + item.textLength), annotations: [] }],
        ...(item.phase !== undefined ? { phase: item.phase } : {})
      })
      offset += item.textLength
    } else {
      const call = calls[callIndex]
      callIndex += 1
      items.push({
        type: 'function_call',
        id: item.id,
        call_id: item.call_id,
        name: item.name,
        arguments: argumentsOf(call),
        status: 'completed'
      })
    }
  }
  return items
}

/** Responses input items of a prepared request, in transcript order. */
export function projectInput(prepared: Pick<PreparedRequest, 'messages' | 'nativeReplay'>): unknown[] {
  const replay = new Map<number, SidecarBody>()
  for (const entry of prepared.nativeReplay) replay.set(entry.messageIndex, entry.body)
  const items: unknown[] = []
  prepared.messages.forEach((message, index) => {
    const type = message.getType()
    if (type === 'system') {
      items.push({ type: 'message', role: 'system', content: plainText(message.content, 'system') })
    } else if (type === 'human') {
      items.push({ type: 'message', role: 'user', content: userContent(message.content) })
    } else if (type === 'tool') {
      const callId = (message as { tool_call_id?: unknown }).tool_call_id
      if (!nonEmptyString(callId)) throw unsupported('tool result without a call id')
      items.push({ type: 'function_call_output', call_id: callId, output: plainText(message.content, 'tool') })
    } else if (type === 'ai') {
      const body = replay.get(index)
      items.push(...(body ? replayedAssistantItems(message, body) : plainAssistantItems(message)))
    } else {
      throw unsupported(`${type} messages cannot be sent`)
    }
  })
  return items
}

// ---------------------------------------------------------------------------------------------------------------
// Stream decoding
// ---------------------------------------------------------------------------------------------------------------

/** HTTP-equivalent status of documented in-stream error codes (context_length_exceeded is matched by its code). */
const RESPONSES_ERROR_STATUS: ReadonlyMap<string, number> = new Map([
  ['rate_limit_exceeded', 429],
  ['insufficient_quota', 429],
  ['server_error', 500],
  ['server_is_overloaded', 503],
  ['invalid_prompt', 400],
  ['context_length_exceeded', 400]
])

function responsesErrorStatus(code: unknown): number | undefined {
  return typeof code === 'string' ? RESPONSES_ERROR_STATUS.get(code) : undefined
}

/** A provider failure reported inside the stream (`response.failed` or an `error` event). */
export class ResponsesStreamError extends Error {
  /** HTTP-equivalent status of the provider code, when known (classification) */
  readonly status?: number
  readonly code?: string
  readonly error: { readonly code: string | number | null; readonly message: string; readonly type?: string }

  constructor(source: unknown, fallbackMessage: string) {
    const record = isRecord(source) ? source : {}
    const rawCode = record.code
    const message = nonEmptyString(record.message) ? record.message : fallbackMessage
    super(message)
    this.name = 'ResponsesStreamError'
    this.error = {
      code: typeof rawCode === 'string' || typeof rawCode === 'number' ? rawCode : null,
      message,
      ...(typeof record.type === 'string' ? { type: record.type } : {})
    }
    if (typeof rawCode === 'string' && SAFE_TOKEN_RE.test(rawCode)) this.code = rawCode
    const status = typeof rawCode === 'number' ? rawCode : responsesErrorStatus(rawCode)
    if (typeof status === 'number' && Number.isInteger(status) && status >= 400 && status <= 599) this.status = status
  }
}

type PartKind = 'output_text' | 'refusal' | 'other'

interface ItemSlot {
  readonly outputIndex: number
  type: string
  id?: string
  /** reasoning: summary parts and reasoning content parts (readable) */
  summary: string[]
  content: string[]
  encryptedContent?: string
  format?: string
  /** message: content parts */
  parts: Array<{ kind: PartKind; text: string }>
  phase?: string
  /** function_call */
  callId?: string
  name?: string
  args: string
  ordinal?: number
  callIdEmitted: boolean
  nameEmitted: boolean
  /** a done item (or the terminal response's output) carried this item's final value */
  done: boolean
}

interface TerminalResponse {
  readonly status: 'completed' | 'incomplete'
  readonly incompleteReason?: string
  readonly usage?: Record<string, any>
  readonly model?: string
}

function conflict(message: string): StreamIntegrityError {
  return new StreamIntegrityError(`Responses stream conflict: ${message}`, 'conflict')
}

/** JSON copy of a provider event without opaque material (debug persistence never stores it inline). */
function redactRawEvent(event: unknown): unknown {
  return JSON.parse(
    JSON.stringify(event, (key, value) => (key === 'encrypted_content' && typeof value === 'string' ? OMITTED : value))
  )
}

export function normalizeResponsesUsage(usage: unknown): NormalizedUsage | undefined {
  if (!isRecord(usage)) return undefined
  const details = (key: string): Record<string, any> => (isRecord(usage[key]) ? usage[key] : {})
  const normalized: Record<string, unknown> = {
    inputTokens: usage.input_tokens,
    outputTokens: usage.output_tokens,
    totalTokens: usage.total_tokens,
    reasoningTokens: details('output_tokens_details').reasoning_tokens,
    cachedInputTokens: details('input_tokens_details').cached_tokens
  }
  const result: Record<string, number> = {}
  for (const [key, value] of Object.entries(normalized)) if (isCount(value)) result[key] = value
  return Object.keys(result).length > 0 ? (result as NormalizedUsage) : undefined
}

interface AssembledCall {
  readonly slot: ItemSlot
  readonly args?: Record<string, unknown>
  readonly error?: string
}

/** Decoder state of one Responses stream. */
export class ResponsesStreamDecoder implements StreamDecoder {
  readonly rawChunks: unknown[] = []
  partialText = ''
  reasoningText = ''
  duplicateEvents = 0
  lateEvents = 0
  ignoredEvents = 0
  terminal: TerminalResponse | null = null
  /** false once the provider changed an item's id mid-stream (ids are what a replay sends back) */
  itemIdsStable = true
  readonly toolMap: ToolIdentityMap
  private readonly slots = new Map<number, ItemSlot>()
  private readonly indexByItemId = new Map<string, number>()
  private readonly digestBySeq = new Map<number, string>()
  private lastSeq: number | null = null
  private lastReasoningKey: string | null = null
  private callCount = 0
  private model?: string

  constructor(prepared: Pick<PreparedRequest, 'toolMap'>) {
    this.toolMap = ToolIdentityMap.fromSnapshot(prepared.toolMap)
  }

  decode(chunk: unknown): readonly DecodedDelta[] {
    if (!isRecord(chunk) || typeof chunk.type !== 'string') {
      throw new StreamIntegrityError('Responses stream event is not an object with a type', 'malformed')
    }
    if (this.terminal) {
      this.lateEvents += 1
      return []
    }
    const seq = chunk.sequence_number
    if (seq !== undefined && seq !== null) {
      if (!isNonNegativeInteger(seq)) throw new StreamIntegrityError('Responses event sequence_number is invalid', 'malformed')
      const digest = digestOf(chunk)
      const previous = this.digestBySeq.get(seq)
      if (previous !== undefined) {
        if (previous === digest) {
          this.duplicateEvents += 1
          return []
        }
        throw conflict(`event ${seq} was rewritten`)
      }
      if (this.lastSeq !== null && seq < this.lastSeq) throw conflict(`sequence went back from ${this.lastSeq} to ${seq}`)
      this.lastSeq = seq
      this.digestBySeq.set(seq, digest)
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

  /** Output items in output order. */
  orderedSlots(): ItemSlot[] {
    return [...this.slots.values()].sort((a, b) => a.outputIndex - b.outputIndex)
  }

  /** Visible text of the response: every message item's parts, in output order. */
  text(): string {
    return this.orderedSlots()
      .filter((slot) => slot.type === 'message')
      .map((slot) => slot.parts.map((part) => part.text).join(''))
      .join('')
  }

  get modelName(): string | undefined {
    return this.terminal?.model ?? this.model
  }

  private handle(event: Record<string, any>): DecodedDelta[] {
    switch (event.type) {
      case 'response.created':
      case 'response.in_progress':
      case 'response.queued':
        if (isRecord(event.response) && nonEmptyString(event.response.model)) this.model = event.response.model
        return []
      case 'response.output_item.added':
        return this.applyItem(this.indexOf(event, true), event.item, false)
      case 'response.output_item.done':
        return this.applyItem(this.indexOf(event, true), event.item, true)
      case 'response.content_part.added':
      case 'response.content_part.done':
        return this.applyPart(event)
      case 'response.output_text.delta':
        return this.appendPart(this.messageSlot(event), event.content_index, 'output_text', event.delta)
      case 'response.refusal.delta':
        return this.appendPart(this.messageSlot(event), event.content_index, 'refusal', event.delta)
      case 'response.output_text.done':
        return this.extendPart(this.messageSlot(event), event.content_index, 'output_text', event.text)
      case 'response.refusal.done':
        return this.extendPart(this.messageSlot(event), event.content_index, 'refusal', event.refusal)
      case 'response.reasoning_summary_part.added':
      case 'response.reasoning_summary_part.done':
        return this.extendReasoning(this.reasoningSlot(event), 'summary', event.summary_index, event.part?.text)
      case 'response.reasoning_summary_text.delta':
        return this.appendReasoning(this.reasoningSlot(event), 'summary', event.summary_index, event.delta)
      case 'response.reasoning_summary_text.done':
        return this.extendReasoning(this.reasoningSlot(event), 'summary', event.summary_index, event.text)
      case 'response.reasoning_text.delta':
        return this.appendReasoning(this.reasoningSlot(event), 'content', event.content_index, event.delta)
      case 'response.reasoning_text.done':
        return this.extendReasoning(this.reasoningSlot(event), 'content', event.content_index, event.text)
      case 'response.function_call_arguments.delta':
        return this.appendArguments(this.callSlot(event), event.delta)
      case 'response.function_call_arguments.done': {
        const slot = this.callSlot(event)
        const named = nonEmptyString(event.name) ? this.setCallIdentity(slot, undefined, event.name) : []
        return [...named, ...this.extendArguments(slot, event.arguments)]
      }
      case 'response.completed':
      case 'response.incomplete':
        return this.applyTerminal(event)
      case 'response.failed':
        throw new ResponsesStreamError(event.response?.error, 'The provider reported that the response failed.')
      case 'error':
        throw new ResponsesStreamError(event, 'The provider reported an error in the response stream.')
      default:
        // annotations, built-in tool progress and future event kinds carry nothing this adapter projects
        this.ignoredEvents += 1
        return []
    }
  }

  /** output_index of an event (or of its item id); `create` allows a new index (item events). */
  private indexOf(event: Record<string, any>, create: boolean): number {
    if (isNonNegativeInteger(event.output_index)) return event.output_index
    const itemId = nonEmptyString(event.item_id) ? event.item_id : isRecord(event.item) ? event.item.id : undefined
    if (nonEmptyString(itemId) && this.indexByItemId.has(itemId)) return this.indexByItemId.get(itemId) as number
    if (create) return this.slots.size === 0 ? 0 : Math.max(...this.slots.keys()) + 1
    throw new StreamIntegrityError(`Responses ${String(event.type)} event names no output item`, 'malformed')
  }

  private slot(index: number, type: string): ItemSlot {
    const existing = this.slots.get(index)
    if (existing) {
      if (existing.type !== type) throw conflict(`output item ${index} changed type from ${existing.type} to ${type}`)
      return existing
    }
    const created: ItemSlot = {
      outputIndex: index,
      type,
      summary: [],
      content: [],
      parts: [],
      args: '',
      callIdEmitted: false,
      nameEmitted: false,
      done: false
    }
    if (type === 'function_call') {
      created.ordinal = this.callCount
      this.callCount += 1
    }
    this.slots.set(index, created)
    return created
  }

  private setItemId(slot: ItemSlot, id: unknown): void {
    if (!nonEmptyString(id)) return
    // an item id names one output item: events and a replay address the item by it
    const owner = this.indexByItemId.get(id)
    if (owner !== undefined && owner !== slot.outputIndex) throw conflict(`output items ${owner} and ${slot.outputIndex} share id ${id}`)
    if (slot.id !== undefined && slot.id !== id) {
      // ids only matter for replay; a provider that renames items keeps its content but loses replay
      this.itemIdsStable = false
    }
    slot.id = id
    this.indexByItemId.set(id, slot.outputIndex)
  }

  private messageSlot(event: Record<string, any>): ItemSlot {
    return this.slot(this.indexOf(event, false), 'message')
  }

  private reasoningSlot(event: Record<string, any>): ItemSlot {
    return this.slot(this.indexOf(event, false), 'reasoning')
  }

  private callSlot(event: Record<string, any>): ItemSlot {
    const slot = this.slot(this.indexOf(event, false), 'function_call')
    this.setItemId(slot, event.item_id)
    return slot
  }

  private emitText(delta: string): DecodedDelta[] {
    if (delta.length === 0) return []
    this.partialText += delta
    return [{ body: { type: 'text_delta', blockId: TEXT_BLOCK_ID, delta } }]
  }

  private emitReasoning(key: string, delta: string): DecodedDelta[] {
    if (delta.length === 0) return []
    // parts and items are separated by a blank line, as one readable reasoning text
    const separator = this.reasoningText.length > 0 && this.lastReasoningKey !== key ? '\n\n' : ''
    this.lastReasoningKey = key
    this.reasoningText += separator + delta
    return [{ body: { type: 'reasoning_delta', blockId: REASONING_BLOCK_ID, delta: separator + delta } }]
  }

  private part(slot: ItemSlot, index: unknown, kind: PartKind): { kind: PartKind; text: string } {
    const position = isNonNegativeInteger(index) ? index : Math.max(0, slot.parts.length - 1)
    while (slot.parts.length <= position) slot.parts.push({ kind, text: '' })
    const part = slot.parts[position]
    if (part.kind !== kind) {
      if (part.text.length > 0) throw conflict(`content part ${position} changed kind from ${part.kind} to ${kind}`)
      part.kind = kind
    }
    return part
  }

  private appendPart(slot: ItemSlot, index: unknown, kind: PartKind, delta: unknown): DecodedDelta[] {
    if (typeof delta !== 'string') throw new StreamIntegrityError('Responses text delta is not a string', 'malformed')
    const part = this.part(slot, index, kind)
    part.text += delta
    return this.emitText(delta)
  }

  /** A full value for a part: it must extend what streamed; the remainder is emitted. Absent values change nothing. */
  private extendPart(slot: ItemSlot, index: unknown, kind: PartKind, full: unknown): DecodedDelta[] {
    if (typeof full !== 'string') return []
    const part = this.part(slot, index, kind)
    if (!full.startsWith(part.text)) throw conflict(`text of output item ${slot.outputIndex} was rewritten`)
    const rest = full.slice(part.text.length)
    part.text = full
    return this.emitText(rest)
  }

  private applyPart(event: Record<string, any>): DecodedDelta[] {
    const index = this.indexOf(event, false)
    const part = event.part
    if (!isRecord(part)) return []
    if (part.type === 'reasoning_text') {
      return this.extendReasoning(this.slot(index, 'reasoning'), 'content', event.content_index, part.text)
    }
    const slot = this.slot(index, 'message')
    if (part.type === 'output_text') return this.extendPart(slot, event.content_index, 'output_text', part.text)
    if (part.type === 'refusal') return this.extendPart(slot, event.content_index, 'refusal', part.refusal)
    this.part(slot, event.content_index, 'other')
    return []
  }

  private reasoningParts(slot: ItemSlot, field: 'summary' | 'content', index: unknown): { list: string[]; position: number } {
    const list = slot[field]
    const position = isNonNegativeInteger(index) ? index : Math.max(0, list.length - 1)
    while (list.length <= position) list.push('')
    return { list, position }
  }

  private appendReasoning(slot: ItemSlot, field: 'summary' | 'content', index: unknown, delta: unknown): DecodedDelta[] {
    if (typeof delta !== 'string') throw new StreamIntegrityError('Responses reasoning delta is not a string', 'malformed')
    const { list, position } = this.reasoningParts(slot, field, index)
    list[position] += delta
    return this.emitReasoning(`${slot.outputIndex}:${field}:${position}`, delta)
  }

  private extendReasoning(slot: ItemSlot, field: 'summary' | 'content', index: unknown, full: unknown): DecodedDelta[] {
    if (typeof full !== 'string') return []
    const { list, position } = this.reasoningParts(slot, field, index)
    if (!full.startsWith(list[position])) throw conflict(`reasoning of output item ${slot.outputIndex} was rewritten`)
    const rest = full.slice(list[position].length)
    list[position] = full
    return this.emitReasoning(`${slot.outputIndex}:${field}:${position}`, rest)
  }

  private callDelta(slot: ItemSlot, argsDelta: string): DecodedDelta[] {
    const call: ToolCallDelta = {
      index: slot.ordinal as number,
      ...(slot.callId !== undefined && !slot.callIdEmitted ? { wireCallId: slot.callId } : {}),
      ...(slot.name !== undefined && !slot.nameEmitted ? { wireToolName: slot.name } : {}),
      ...(argsDelta.length > 0 ? { argsDelta } : {})
    }
    if (call.wireCallId === undefined && call.wireToolName === undefined && call.argsDelta === undefined) return []
    if (call.wireCallId !== undefined) slot.callIdEmitted = true
    if (call.wireToolName !== undefined) slot.nameEmitted = true
    return [{ body: { type: 'tool_call_delta', blockId: TOOL_CALL_BLOCK_ID, toolCalls: [call] } }]
  }

  private setCallIdentity(slot: ItemSlot, callId: unknown, name: unknown): DecodedDelta[] {
    if (nonEmptyString(callId)) {
      if (slot.callId !== undefined && slot.callId !== callId) throw conflict(`call id of output item ${slot.outputIndex} changed`)
      // a function_call_output answers one call id: two calls under one id cannot both be answered
      const owner = this.orderedSlots().find((other) => other !== slot && other.callId === callId)
      if (owner) throw conflict(`output items ${owner.outputIndex} and ${slot.outputIndex} share call id ${callId}`)
      slot.callId = callId
    }
    if (nonEmptyString(name)) {
      if (slot.name !== undefined && slot.name !== name) throw conflict(`tool name of output item ${slot.outputIndex} changed`)
      slot.name = name
    }
    return this.callDelta(slot, '')
  }

  private appendArguments(slot: ItemSlot, delta: unknown): DecodedDelta[] {
    if (typeof delta !== 'string') throw new StreamIntegrityError('Responses arguments delta is not a string', 'malformed')
    slot.args += delta
    return this.callDelta(slot, delta)
  }

  private extendArguments(slot: ItemSlot, full: unknown): DecodedDelta[] {
    if (typeof full !== 'string') return []
    if (!full.startsWith(slot.args)) throw conflict(`arguments of output item ${slot.outputIndex} were rewritten`)
    const rest = full.slice(slot.args.length)
    slot.args = full
    return this.callDelta(slot, rest)
  }

  /** An output item from output_item.added / .done or the terminal response's output. */
  private applyItem(index: number, item: unknown, done: boolean): DecodedDelta[] {
    if (!isRecord(item) || !nonEmptyString(item.type)) {
      throw new StreamIntegrityError('Responses output item has no type', 'malformed')
    }
    const slot = this.slot(index, item.type)
    this.setItemId(slot, item.id)
    if (done) slot.done = true
    const out: DecodedDelta[] = []
    if (item.type === 'message') {
      if (nonEmptyString(item.phase)) slot.phase = item.phase
      asArray(item.content).forEach((part, position) => {
        if (!isRecord(part)) return
        if (part.type === 'output_text') out.push(...this.extendPart(slot, position, 'output_text', part.text))
        else if (part.type === 'refusal') out.push(...this.extendPart(slot, position, 'refusal', part.refusal))
        else this.part(slot, position, 'other')
      })
    } else if (item.type === 'reasoning') {
      asArray(item.summary).forEach((part, position) => {
        if (isRecord(part)) out.push(...this.extendReasoning(slot, 'summary', position, part.text))
      })
      asArray(item.content).forEach((part, position) => {
        if (isRecord(part)) out.push(...this.extendReasoning(slot, 'content', position, part.text))
      })
      // the added event's encrypted_content may be incomplete: the latest full item wins
      if (nonEmptyString(item.encrypted_content)) slot.encryptedContent = item.encrypted_content
      if (nonEmptyString(item.format)) slot.format = item.format
    } else if (item.type === 'function_call') {
      out.push(...this.setCallIdentity(slot, item.call_id, item.name))
      out.push(...this.extendArguments(slot, item.arguments))
    }
    return out
  }

  private applyTerminal(event: Record<string, any>): DecodedDelta[] {
    const response = isRecord(event.response) ? event.response : {}
    const out: DecodedDelta[] = []
    asArray(response.output).forEach((item, index) => out.push(...this.applyItem(index, item, true)))
    const usage = normalizeResponsesUsage(response.usage)
    if (usage) out.push({ body: { type: 'usage', usage } })
    const reason = isRecord(response.incomplete_details) ? response.incomplete_details.reason : undefined
    this.terminal = {
      status: event.type === 'response.completed' ? 'completed' : 'incomplete',
      ...(nonEmptyString(reason) ? { incompleteReason: reason } : {}),
      ...(isRecord(response.usage) ? { usage: response.usage } : {}),
      ...(nonEmptyString(response.model) ? { model: response.model } : {})
    }
    return out
  }

  /** Function calls in output order with their parsed arguments (or why they cannot be used). */
  calls(): AssembledCall[] {
    return this.orderedSlots()
      .filter((slot) => slot.type === 'function_call')
      .map((slot): AssembledCall => {
        if (slot.callId === undefined || slot.name === undefined) return { slot, error: 'The tool call has no call id or name.' }
        if (!slot.done) return { slot, error: 'The tool call arguments did not finish streaming.' }
        let parsed: unknown
        try {
          parsed = JSON.parse(slot.args.trim().length === 0 ? '{}' : slot.args)
        } catch (error) {
          return { slot, error: `The tool call arguments are not valid JSON: ${errorMessageOf(error)}` }
        }
        if (!isRecord(parsed)) return { slot, error: 'The tool call arguments are not a JSON object.' }
        return { slot, args: parsed }
      })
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
    const usage = usageMetadataOf(normalizeResponsesUsage(this.terminal?.usage))
    const map = this.toolMap
    return new AIMessage({
      content: text,
      tool_calls: valid.map((call) => ({
        type: 'tool_call' as const,
        id: map.appCallId(call.slot.callId as string),
        name: map.appToolName(call.slot.name as string),
        args: call.args as Record<string, unknown>
      })),
      invalid_tool_calls: invalid.map((call) => ({
        type: 'invalid_tool_call' as const,
        ...(call.slot.callId !== undefined ? { id: map.appCallId(call.slot.callId) } : {}),
        ...(call.slot.name !== undefined ? { name: map.appToolName(call.slot.name) } : {}),
        args: call.slot.args,
        error: call.error
      })),
      ...(usage ? { usage_metadata: usage as any } : {}),
      response_metadata: {
        ...(this.modelName ? { model_name: this.modelName } : {}),
        ...(this.terminal ? { status: this.terminal.status } : {}),
        ...(this.terminal?.incompleteReason ? { incomplete_reason: this.terminal.incompleteReason } : {})
      }
    })
  }

  /**
   * Replay material of a completed response: every output item with its stable id, at least one reasoning item, each
   * with encrypted content, and nothing a replay could not reproduce (built-in tool items, refusal or other non-text
   * message parts). Null otherwise (the turn replays as plain items).
   */
  replayPayload(): ResponsesSidecarPayloadV1 | null {
    if (!this.itemIdsStable || this.terminal?.status !== 'completed') return null
    const items: ResponsesItemV1[] = []
    let reasoningItems = 0
    for (const slot of this.orderedSlots()) {
      if (!nonEmptyString(slot.id)) return null
      if (slot.type === 'reasoning') {
        if (!nonEmptyString(slot.encryptedContent)) return null
        reasoningItems += 1
        items.push({
          type: 'reasoning',
          id: slot.id,
          summary: slot.summary.map((text) => ({ type: 'summary_text' as const, text })),
          encrypted_content: slot.encryptedContent,
          ...(slot.format !== undefined ? { format: slot.format } : {})
        })
      } else if (slot.type === 'message') {
        if (slot.parts.some((part) => part.kind !== 'output_text')) return null
        items.push({
          type: 'message',
          id: slot.id,
          ...(slot.phase !== undefined ? { phase: slot.phase } : {}),
          textLength: slot.parts.reduce((total, part) => total + part.text.length, 0)
        })
      } else if (slot.type === 'function_call') {
        if (!nonEmptyString(slot.callId) || !nonEmptyString(slot.name)) return null
        items.push({ type: 'function_call', id: slot.id, call_id: slot.callId, name: slot.name })
      } else {
        return null
      }
    }
    return reasoningItems > 0 ? { items } : null
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Registration
// ---------------------------------------------------------------------------------------------------------------

function buildRequest(ctx: AdapterCallContext): AdapterStreamRequest {
  const transport = requireTransport(ctx.transport)
  const body = buildResponsesBody(ctx.prepared)
  const signal = ctx.signal
  // no non-stream recovery: Responses has no payload-free tool-call finish to recover from
  return {
    open: async () => (await transport.completionWithRetry(body, { signal })) as AsyncIterable<unknown>
  }
}

function decodeStream(prepared: PreparedRequest): StreamDecoder {
  return new ResponsesStreamDecoder(prepared)
}

/** Sidecar draft of a result; null when the response carries no replayable material or the draft is invalid. */
function sidecarDraftOf(prepared: PreparedRequest, decoder: ResponsesStreamDecoder, message: AIMessage): NativeSidecarDraft | null {
  if (!requestsEncryptedReasoning(prepared)) return null
  if (asArray((message as { invalid_tool_calls?: unknown }).invalid_tool_calls).length > 0) return null
  const payload = decoder.replayPayload()
  if (!payload) return null
  return draftSidecar(prepared, { kind: 'openai-responses.items', payload }, message, 'opaque')
}

async function assembleResponse(ctx: AssembleContext): Promise<AssembleOutcome> {
  const decoder = ctx.decoder
  if (!(decoder instanceof ResponsesStreamDecoder)) {
    return { ok: false, error: new ModelGateError('invalid_transport', 'openai-responses assembly requires its own stream decoder') }
  }
  try {
    const terminal = decoder.terminal
    if (!terminal) {
      return {
        ok: false,
        error: new StreamIntegrityError('Responses stream ended without a completed or incomplete event', 'malformed'),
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
          `Model stream ended with an empty unusable response (status=${terminal.status}${terminal.incompleteReason ? `, reason=${terminal.incompleteReason}` : ''}).`
        ),
        partial: decoder.partial()
      }
    }
    const reason =
      terminal.status === 'completed'
        ? callCount + invalidCount > 0
          ? 'tool_calls'
          : 'stop'
        : (terminal.incompleteReason ?? 'incomplete')
    const usage = normalizeResponsesUsage(terminal.usage)
    const draft = sidecarDraftOf(ctx.prepared, decoder, message)
    const result: TurnResult = {
      message,
      reasoningText: decoder.reasoningText,
      stop: { reason },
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
 * (else the first call) is the answer.
 */
async function invokeDecision(ctx: AdapterCallContext, invocation: DecisionInvocation): Promise<unknown> {
  const transport = requireTransport(ctx.transport)
  const body = buildResponsesBody(ctx.prepared)
  const stream = (await transport.completionWithRetry(body, { signal: ctx.signal })) as AsyncIterable<unknown>
  const decoder = new ResponsesStreamDecoder(ctx.prepared)
  for await (const event of stream) decoder.decode(event)
  if (!decoder.terminal) {
    throw new StreamIntegrityError('Responses stream ended without a completed or incomplete event', 'malformed')
  }
  return decisionOf(decoder, invocation)
}

/** Whether stored items fit an assistant message: function calls one-to-one by wire id and name, text lengths sum. */
function replayStructureMatches(payload: ResponsesSidecarPayloadV1, text: string, calls: readonly ProjectedCall[]): boolean {
  const refs = payload.items.filter((item) => item.type === 'function_call')
  if (refs.length !== calls.length) return false
  for (let index = 0; index < refs.length; index += 1) {
    const ref = refs[index] as Extract<ResponsesItemV1, { type: 'function_call' }>
    if (ref.call_id !== calls[index].id || ref.name !== calls[index].name) return false
  }
  const length = payload.items.reduce((total, item) => total + (item.type === 'message' ? item.textLength : 0), 0)
  return length === text.length
}

/**
 * Same-model gate (encrypted reasoning is only ever sent back to the model that produced it): a stored item list is
 * sent again only when its message is an assistant message of this request, it is the message's only Responses
 * sidecar, the binding matches (replay key, request prefix up to the message, content in application identities,
 * capability) and its items fit the message.
 */
function projectReplay(prepared: PreparedRequest, sidecars: readonly NativeSidecarRecord[]): ReplayProjection {
  return projectSidecarReplay(prepared, sidecars, {
    kind: 'openai-responses.items',
    appIdentityView,
    fits: (sidecar, message) => replayStructureMatches(sidecar.payload, assistantText(message.content), toolCallsOf(message))
  })
}

/**
 * In-stream failures arrive two ways: as `error` / `response.failed` events the decoder turns into ResponsesStreamError
 * (gateways that send data-only SSE frames, e.g. OpenRouter), or as an openai SDK APIError without an HTTP status when
 * the frame is named `event: error` (OpenAI: the SDK throws before the decoder sees it). Both carry the same documented
 * code, so a status-less error with such a code is classified exactly as its ResponsesStreamError (quota exhaustion is
 * not retried, an invalid prompt is an invalid request).
 */
function classifyError(error: unknown, context: ErrorContext): ErrorClassification {
  if (!(error instanceof ResponsesStreamError) && httpStatusOf(error) === undefined) {
    const code = providerCodeOf(error)
    if (responsesErrorStatus(code) !== undefined) {
      const message = errorMessageOf(error)
      return classifyModelError(new ResponsesStreamError({ code, message }, message), context)
    }
  }
  return classifyModelError(error, context)
}

export const OPENAI_RESPONSES_REGISTRATION: ProviderRegistrationV1 = Object.freeze({
  ...OPENAI_RESPONSES_DESCRIPTOR,
  createTransport: createOpenAIResponsesTransport,
  validateCapabilities: validateCapabilitiesFor('openai-responses'),
  buildRequest,
  decodeStream,
  assembleResponse,
  invokeDecision,
  projectReplay,
  classifyError
})
