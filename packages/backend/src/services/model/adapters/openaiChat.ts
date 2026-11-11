import { MODEL_API_CAPABILITY_DEFAULTS, MODEL_CHAT_DIALECT_CAPABILITY_DEFAULTS } from '@gyshell/shared'
import { AIMessage, AIMessageChunk, type BaseMessage } from '@langchain/core/messages'
import { ChatOpenAICompletions } from '@langchain/openai'
import type { ModelDefinition } from '../../../types'
import { extractText, parseStrictJsonObject } from '../../llmCore/text'
import { captureRawResponseChunk } from '../../llmCore/raw_response'
import { createStreamReasoningExtractor } from './streamReasoningExtractor'
import {
  appendStreamedModelResponseChunk,
  describeStreamedResponseFinish,
  extractStreamedResponseUsage,
  isEmptyMalformedToolCallFinish,
  isEmptyUnusableModelResponse
} from '../../llmCore/streamed_model_response'
import {
  buildToolArgumentContracts,
  reconcileStreamedToolCalls,
  type ToolArgumentContracts
} from '../../llmCore/streamed_tool_call_integrity'
import { createOpenAIClientConfiguration } from '../requestParameters'
import { callTurnsThinkingOff, isCapabilityUsable } from '../callPolicy'
import { deepFreeze } from '../canonical'
import {
  ChatReasoningCapture,
  buildChatWirePlan,
  chatDialectReplayFields,
  chatWirePatchOfCurrentCall,
  runWithChatWirePlan
} from '../dialects/chatDialects'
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
import { missingDecisionToolCall, parseDecision } from '../decisionOutput'
import { ModelGateError, classifyModelError, errorMessageOf } from '../errors'
import { asArray, isCount, isNonNegativeInteger, isRecord } from '../guards'
import { chatDialectRedactionOf, type NativeSidecarDraft, type NativeSidecarRecord } from '../nativeSidecar'
import { ToolIdentityMap } from '../toolIdentityMap'
import { REASONING_BLOCK_ID, TEXT_BLOCK_ID, TOOL_CALL_BLOCK_ID, outputTokenCap, validateCapabilitiesFor } from './common'
import { draftSidecar, projectSidecarReplay } from './sidecars'

/**
 * OpenAI Chat Completions adapter (apiType `openai-chat`): turns a PreparedRequest into wire calls and the provider's
 * stream back into normalized events.
 *
 * The transport is a LangChain chat model (createOpenAIChatTransport, or a test fake with the same surface). Wire
 * calls: `bindTools(tools)` without kwargs (no tool_choice, no strict) + `stream(messages, {signal})` for free-form
 * turns, and `bindTools([decisionTool])` + `stream` for decisions (one plain tool call, no tool_choice).
 *
 * Tool identities: requests carry wire names/ids (PreparedRequest.toolMap). Tool-call integrity is reconciled in wire
 * space (contracts are keyed by wire names), and every message the adapter returns is translated back to application
 * identities. Streamed deltas keep wire identities (ToolCallDelta.wireCallId / wireToolName).
 *
 * Dialects (dialects/chatDialects.ts): every request runs inside its wire plan's scope, and the client's fetch wrapper
 * writes the plan's thinking controls and assistant reasoning fields below LangChain. Reasoning is captured from the
 * raw stream into `chat.dialect-reasoning` sidecars and replayed only through projectReplay.
 */

/**
 * Part of every openai-chat targetFingerprint; bump when the adapter's wire construction changes.
 * 2: the definition's maxOutputTokens is sent (max_tokens, or max_completion_tokens for o-series/gpt-5+ names).
 * 3: dialect wire plans (thinking controls, replayed reasoning fields, DeepSeek tool-turn placeholders).
 * 4: reasoning fields from the model's reasoning section at the calling role's effort (dialect effort / off fields).
 * 5: no temperature of GyShell's own (only the request parameters set one).
 */
export const OPENAI_CHAT_ADAPTER_VERSION = 'openai-chat/5'

/**
 * API-level defaults (MODEL_API_CAPABILITY_DEFAULTS and the dialect layers, shared with the settings editor so it shows
 * the state calls use). `midHistorySystem` is `allowed` because Chat Completions accepts system messages at any
 * position, so they are sent in place. Every model-specific ability stays `unknown` until a user switch says
 * otherwise; nothing treats unknown as usable.
 *
 * Dialect defaults: DeepSeek, Kimi, GLM and OpenRouter document a field that sends reasoning back, so replay is
 * `allowed` there. Generic Chat (`none`) replays only when the user turns it on. Thinking is not a capability: it
 * follows the model's reasoning section (whether `off` is offered differs per model).
 */
export const OPENAI_CHAT_DESCRIPTOR: ProviderDescriptorV1 = deepFreeze({
  v: 1,
  apiType: 'openai-chat',
  adapterVersion: OPENAI_CHAT_ADAPTER_VERSION,
  defaultCapabilities: MODEL_API_CAPABILITY_DEFAULTS['openai-chat'],
  dialectCapabilities: MODEL_CHAT_DIALECT_CAPABILITY_DEFAULTS
} as const)

/**
 * Chat Completions client for one model definition: every request goes to POST {baseUrl}/chat/completions.
 * ChatOpenAICompletions is used instead of ChatOpenAI because ChatOpenAI switches some model names (codex, gpt-5.6,
 * gpt-5.x-pro) to the Responses API on its own, even with useResponsesApi false. Fields: raw chunks kept (reasoning
 * and tool-call integrity read them), LangChain retries off (retries belong to call sites), no temperature (LangChain
 * then sends none; the fetch adds one set in the request parameters), and the definition's output cap: LangChain
 * sends it as max_completion_tokens for reasoning model names (o<digit>, gpt-5, gpt-6; those reject max_tokens) and
 * as max_tokens otherwise. The client's fetch applies the wire plan of the call being made (none outside a plan
 * scope: those requests pass through untouched).
 */
export function createOpenAIChatTransport(definition: Readonly<ModelDefinition>): ChatOpenAICompletions {
  return new ChatOpenAICompletions({
    model: definition.model,
    apiKey: definition.apiKey,
    configuration: createOpenAIClientConfiguration(definition, { runtimePatch: chatWirePatchOfCurrentCall }),
    __includeRawResponse: true,
    ...(outputTokenCap(definition) !== undefined ? { maxTokens: outputTokenCap(definition) } : {}),
    maxRetries: 0,
    modelKwargs: {}
  })
}

interface ChatRunnable {
  stream(messages: BaseMessage[], options: { signal?: AbortSignal }): Promise<AsyncIterable<unknown>>
  invoke?: (messages: BaseMessage[], options: { signal?: AbortSignal }) => Promise<unknown>
}

function requireMethod(target: unknown, method: string): void {
  if (!target || typeof (target as Record<string, unknown>)[method] !== 'function') {
    throw new ModelGateError('invalid_transport', `openai-chat transport must provide ${method}()`, { method })
  }
}

/**
 * Wire tools are deep-frozen in the PreparedRequest; LangChain's strict-mode conversion writes `function.strict` into
 * the dict it is given, so the transport always receives its own copy.
 */
function cloneTools(tools: PreparedRequest['tools']): unknown[] {
  return JSON.parse(JSON.stringify(tools)) as unknown[]
}

/** The runnable a free-form request streams from: the bound tool set, or the bare transport when there are no tools. */
function bindForRequest(transport: unknown, prepared: PreparedRequest): ChatRunnable {
  if (prepared.tools.length === 0) {
    requireMethod(transport, 'stream')
    return transport as ChatRunnable
  }
  requireMethod(transport, 'bindTools')
  const bound = (transport as { bindTools(tools: unknown[]): unknown }).bindTools(cloneTools(prepared.tools))
  requireMethod(bound, 'stream')
  return bound as ChatRunnable
}

export function normalizeChatUsage(usage: unknown): NormalizedUsage | undefined {
  if (!isRecord(usage)) return undefined
  const details = (key: string): Record<string, any> => (isRecord(usage[key]) ? usage[key] : {})
  const pick = (...values: unknown[]): number | undefined => values.find(isCount) as number | undefined
  const normalized: Record<string, number | undefined> = {
    inputTokens: pick(usage.input_tokens, usage.prompt_tokens, usage.inputTokens, usage.promptTokens),
    outputTokens: pick(usage.output_tokens, usage.completion_tokens, usage.outputTokens, usage.completionTokens),
    totalTokens: pick(usage.total_tokens, usage.totalTokens),
    reasoningTokens: pick(details('output_token_details').reasoning, details('completion_tokens_details').reasoning_tokens),
    cachedInputTokens: pick(details('input_token_details').cache_read, details('prompt_tokens_details').cached_tokens)
  }
  const result: Record<string, number> = {}
  for (const [key, value] of Object.entries(normalized)) if (value !== undefined) result[key] = value
  return Object.keys(result).length > 0 ? (result as NormalizedUsage) : undefined
}

/**
 * The provider's finish reason for one response: the last `choices[0].finish_reason` of that response's raw payload
 * (authoritative: LangChain concatenates string metadata across chunks, so a provider that repeats the reason on its
 * usage chunk aggregates to "stopstop"), else the message's own metadata. Undefined when the provider sent none.
 */
function finishReasonOf(message: unknown, rawChunks: readonly unknown[]): string | undefined {
  const usable = (value: unknown): value is string => typeof value === 'string' && value.trim().length > 0
  for (let index = rawChunks.length - 1; index >= 0; index -= 1) {
    const choice = asArray((rawChunks[index] as { choices?: unknown } | null)?.choices)[0]
    if (!isRecord(choice)) continue
    const reason = choice.finish_reason ?? choice.finishReason
    if (usable(reason)) return reason
  }
  const metadata = (message as { response_metadata?: unknown } | null)?.response_metadata
  if (!isRecord(metadata)) return undefined
  const reason = metadata.finish_reason ?? metadata.finishReason
  return usable(reason) ? reason : undefined
}

/** Tool-call fragments of one LangChain chunk, in chunk order (entry positions are preserved for ordinal keying). */
function toolCallDeltasOf(chunk: unknown): ToolCallDelta[] {
  const entries = (chunk as { tool_call_chunks?: unknown } | null)?.tool_call_chunks
  if (!Array.isArray(entries)) return []
  return entries.map((entry): ToolCallDelta => {
    if (!isRecord(entry)) return {}
    return {
      ...(isNonNegativeInteger(entry.index) ? { index: entry.index } : {}),
      ...(typeof entry.id === 'string' ? { wireCallId: entry.id } : {}),
      ...(typeof entry.name === 'string' ? { wireToolName: entry.name } : {}),
      ...(typeof entry.args === 'string' ? { argsDelta: entry.args } : {})
    }
  })
}

/**
 * Translates every tool-call representation of a provider message (parsed calls, invalid calls, chunks, raw
 * additional_kwargs.tool_calls) from wire to application identities. Returns the message itself when the request used
 * no rewritten identity, so the common path keeps the provider object untouched.
 */
export function toAppToolIdentities<T>(message: T, map: ToolIdentityMap): T {
  if (!message || !map.hasRewrites()) return message
  const source = message as any
  const mapCall = (call: unknown): unknown => {
    if (!isRecord(call)) return call
    const copy: Record<string, any> = { ...call }
    if (typeof copy.name === 'string') copy.name = map.appToolName(copy.name)
    if (typeof copy.id === 'string') copy.id = map.appCallId(copy.id)
    return copy
  }
  const mapRawCall = (call: unknown): unknown => {
    if (!isRecord(call)) return call
    const copy: Record<string, any> = { ...call }
    if (typeof copy.id === 'string') copy.id = map.appCallId(copy.id)
    if (isRecord(copy.function) && typeof copy.function.name === 'string') {
      copy.function = { ...copy.function, name: map.appToolName(copy.function.name) }
    }
    return copy
  }
  const additionalKwargs: Record<string, any> = { ...(isRecord(source.additional_kwargs) ? source.additional_kwargs : {}) }
  if (Array.isArray(additionalKwargs.tool_calls)) additionalKwargs.tool_calls = additionalKwargs.tool_calls.map(mapRawCall)
  const toolCalls = asArray(source.tool_calls).map(mapCall)
  const invalidToolCalls = asArray(source.invalid_tool_calls).map(mapCall)
  const fields = {
    content: source.content ?? '',
    additional_kwargs: additionalKwargs,
    response_metadata: isRecord(source.response_metadata) ? source.response_metadata : {},
    usage_metadata: source.usage_metadata,
    id: source.id,
    name: source.name
  }
  if (AIMessageChunk.isInstance(source)) {
    const chunk = new AIMessageChunk({ ...fields, tool_call_chunks: asArray(source.tool_call_chunks).map(mapCall) } as any)
    // explicit calls win over the lazily collapsed chunks (they carry reconcile's integrity markers)
    ;(chunk as any).tool_calls = toolCalls
    ;(chunk as any).invalid_tool_calls = invalidToolCalls
    return chunk as unknown as T
  }
  return new AIMessage({ ...fields, tool_calls: toolCalls, invalid_tool_calls: invalidToolCalls } as any) as unknown as T
}

/** Decoder state of one Chat Completions stream. */
export class ChatStreamDecoder implements StreamDecoder {
  /** LangChain aggregate of the stream so far, in wire identities (null until a mergeable chunk arrived) */
  response: any = null
  /** raw provider chunks of the stream (never includes a recovery request's payload) */
  readonly rawChunks: unknown[] = []
  skippedEmptyChunks = 0
  partialText = ''
  readonly contracts: ToolArgumentContracts
  readonly toolMap: ToolIdentityMap
  /** the stream's reasoning members exactly as sent (replay material; display uses the extractor) */
  readonly reasoningCapture = new ChatReasoningCapture()
  private readonly extractor = createStreamReasoningExtractor()

  constructor(prepared: PreparedRequest) {
    this.contracts = buildToolArgumentContracts([...prepared.tools])
    this.toolMap = ToolIdentityMap.fromSnapshot(prepared.toolMap)
  }

  decode(chunk: unknown): readonly DecodedDelta[] {
    const rawChunk = captureRawResponseChunk(chunk, this.rawChunks)
    if (rawChunk !== undefined) this.reasoningCapture.push(rawChunk)
    const extracted = this.extractor.processChunk(chunk, rawChunk)
    const appended = appendStreamedModelResponseChunk(this.response, chunk, rawChunk)
    this.response = appended.response
    if (appended.skippedEmptyGenericChunk) this.skippedEmptyChunks += 1
    const rawDelta = extractText((chunk as { content?: unknown } | null)?.content)
    if (rawDelta) this.partialText += rawDelta

    const deltas: DecodedDelta[] = []
    if (extracted.reasoning) {
      deltas.push({ body: { type: 'reasoning_delta', blockId: REASONING_BLOCK_ID, delta: extracted.reasoning } })
    }
    if (extracted.content) deltas.push({ body: { type: 'text_delta', blockId: TEXT_BLOCK_ID, delta: extracted.content } })
    const toolCalls = toolCallDeltasOf(chunk)
    if (toolCalls.length > 0) deltas.push({ body: { type: 'tool_call_delta', blockId: TOOL_CALL_BLOCK_ID, toolCalls } })
    const usage = normalizeChatUsage((chunk as { usage_metadata?: unknown } | null)?.usage_metadata)
    if (usage) deltas.push({ body: { type: 'usage', usage } })
    return deltas
  }

  /** the extractor emits every chunk's text with that chunk: nothing is held back */
  flush(): readonly DecodedDelta[] {
    return []
  }

  reasoningText(): string {
    return this.extractor.getReasoningContent()
  }

  partial(): PartialTurn {
    const base = { rawChunks: [...this.rawChunks], partialText: this.partialText, reasoningText: this.reasoningText() }
    if (!this.response) return { ...base, message: null }
    try {
      const integrity = reconcileStreamedToolCalls(this.response, this.rawChunks, this.contracts)
      return { ...base, message: toAppToolIdentities(integrity.response, this.toolMap) }
    } catch (integrityError) {
      return { ...base, message: null, integrityError }
    }
  }
}

/** Every request of a call runs in the wire plan of the PreparedRequest it was built from (recoveries included). */
function buildRequest(ctx: AdapterCallContext): AdapterStreamRequest {
  const bound = bindForRequest(ctx.transport, ctx.prepared)
  const signal = ctx.signal
  const plan = buildChatWirePlan(ctx.prepared)
  const request: AdapterStreamRequest = {
    open: async () => await runWithChatWirePlan(plan, () => bound.stream([...ctx.prepared.messages], { signal }))
  }
  if (typeof bound.invoke !== 'function') return request
  return {
    ...request,
    invoke: async (prepared: PreparedRequest) => {
      const rebound = bindForRequest(ctx.transport, prepared)
      requireMethod(rebound, 'invoke')
      const invoke = rebound.invoke as NonNullable<ChatRunnable['invoke']>
      return await runWithChatWirePlan(buildChatWirePlan(prepared), () => invoke.call(rebound, [...prepared.messages], { signal }))
    }
  }
}

function decodeStream(prepared: PreparedRequest): StreamDecoder {
  return new ChatStreamDecoder(prepared)
}

/**
 * Dialect reasoning of a free-form result, or null. Only when the target may replay it, the call did not turn thinking
 * off and the result is the streamed message (a non-stream recovery answered another request). A malformed call is
 * still this message's call: reconcile keeps it with its identity and the agent commits it with an error result, so
 * the reasoning stays bound to that message. The content hash is over the message in application identities (what
 * the transcript stores); a committed message that differs is never replayed into.
 */
function sidecarDraftOf(
  prepared: PreparedRequest,
  decoder: ChatStreamDecoder,
  message: unknown,
  replaced: boolean
): NativeSidecarDraft | null {
  if (replaced || isDecisionPolicy(prepared.policy) || callTurnsThinkingOff(prepared.policy)) return null
  if (!isCapabilityUsable(prepared.target.capabilities.nativeReasoningReplay)) return null
  const payload = decoder.reasoningCapture.select(prepared.target.dialect)
  if (!payload) return null
  return draftSidecar(
    prepared,
    { kind: 'chat.dialect-reasoning', payload },
    message as { content?: unknown; tool_calls?: any[] },
    chatDialectRedactionOf(payload.value)
  )
}

/**
 * Post-stream assembly, in this order: reconcile the streamed calls against raw SSE; when the stream ended in a
 * payload-free tool-call finish or ambiguous fragments, make one non-streaming request for a fresh projection of the
 * same call and keep it only if it is usable; then reject an empty unusable response.
 */
async function assembleResponse(ctx: AssembleContext): Promise<AssembleOutcome> {
  const decoder = ctx.decoder
  if (!(decoder instanceof ChatStreamDecoder)) {
    return { ok: false, error: new ModelGateError('invalid_transport', 'openai-chat assembly requires its own stream decoder') }
  }
  try {
    if (!decoder.response) {
      return {
        ok: false,
        error: new ModelGateError('empty_response', 'Model stream ended without a usable response.'),
        partial: decoder.partial()
      }
    }
    const streamRawChunks = decoder.rawChunks
    const streamed = reconcileStreamedToolCalls(decoder.response, streamRawChunks, decoder.contracts)
    let finalMessage: any = streamed.response
    let finalPrepared = ctx.prepared
    let finalMap = decoder.toolMap
    const recoveryRawChunks: unknown[] = []
    /** raw payload of the response that becomes the result (finish reason source) */
    let finalRawChunks: readonly unknown[] = streamRawChunks
    let fallback: TurnResult['fallback']

    const needsRecovery =
      streamed.requiresNonStreamingFallback || isEmptyMalformedToolCallFinish(finalMessage, streamRawChunks)
    if (needsRecovery && ctx.request.invoke) {
      let recoveryPrepared: PreparedRequest
      let recoveryResponse: any
      try {
        recoveryPrepared = ctx.reprepare()
        recoveryResponse = await ctx.request.invoke(recoveryPrepared)
      } catch (error) {
        return { ok: false, error, partial: decoder.partial() }
      }
      captureRawResponseChunk(recoveryResponse, recoveryRawChunks)
      const recovery = reconcileStreamedToolCalls(
        recoveryResponse,
        recoveryRawChunks,
        buildToolArgumentContracts([...recoveryPrepared.tools])
      )
      const usable =
        !recovery.requiresNonStreamingFallback &&
        !isEmptyMalformedToolCallFinish(recovery.response, recoveryRawChunks) &&
        !isEmptyUnusableModelResponse(recovery.response, recoveryRawChunks)
      if (usable) {
        fallback = { reason: 'non_stream_fallback', streamedMessage: toAppToolIdentities(finalMessage, decoder.toolMap) }
        finalMessage = recovery.response
        finalPrepared = recoveryPrepared
        finalMap = ToolIdentityMap.fromSnapshot(recoveryPrepared.toolMap)
        finalRawChunks = recoveryRawChunks
      }
    }

    // the call's raw payload: the stream, then the recovery response
    const rawChunks = [...streamRawChunks, ...recoveryRawChunks]
    if (!isEmptyMalformedToolCallFinish(finalMessage, rawChunks) && isEmptyUnusableModelResponse(finalMessage, rawChunks)) {
      return {
        ok: false,
        error: new ModelGateError(
          'empty_response',
          `Model stream ended with an empty unusable response (finish_reason=${describeStreamedResponseFinish(finalMessage, rawChunks)}).`
        ),
        partial: decoder.partial()
      }
    }

    const usageInfo = extractStreamedResponseUsage(finalMessage, rawChunks)
    const usage = usageInfo ? normalizeChatUsage(usageInfo.usage) : undefined
    const finishReason = finishReasonOf(finalMessage, finalRawChunks)
    const message = toAppToolIdentities(finalMessage, finalMap)
    const draft = sidecarDraftOf(ctx.prepared, decoder, message, fallback !== undefined)
    const result: TurnResult = {
      message,
      reasoningText: decoder.reasoningText(),
      ...(finishReason !== undefined ? { stop: { reason: finishReason } } : {}),
      ...(usage ? { usage } : {}),
      sidecars: draft ? [draft] : [],
      requestFingerprint: finalPrepared.requestFingerprint,
      rawChunks,
      integrity: { status: streamed.status, issues: [...streamed.issues], rawCallCount: streamed.rawCallCount },
      ...(fallback ? { fallback } : {}),
      ...(decoder.skippedEmptyChunks > 0 ? { skippedEmptyChunks: decoder.skippedEmptyChunks } : {})
    }
    return { ok: true, result }
  } catch (error) {
    return { ok: false, error, partial: decoder.partial() }
  }
}

/**
 * One decision: binds the prepared decision tool without tool_choice, streams, and parses the call of that tool (else
 * the first call). The request runs in the decision's own wire plan (reasoning fields
 * at the calling role's effort; DeepSeek tool-turn placeholders).
 */
async function invokeDecision(ctx: AdapterCallContext, invocation: DecisionInvocation): Promise<unknown> {
  return await runWithChatWirePlan(buildChatWirePlan(ctx.prepared), () => invokeDecisionRequest(ctx, invocation))
}

async function invokeDecisionRequest(ctx: AdapterCallContext, invocation: DecisionInvocation): Promise<unknown> {
  const transport = ctx.transport as any
  const messages = [...ctx.prepared.messages]
  const signal = ctx.signal
  const { decisionName } = invocation

  requireMethod(transport, 'bindTools')
  const bound = transport.bindTools(cloneTools(ctx.prepared.tools))
  requireMethod(bound, 'stream')
  const stream: AsyncIterable<unknown> = await bound.stream(messages, { signal })
  let response: any = null
  for await (const chunk of stream) response = appendStreamedModelResponseChunk(response, chunk).response
  if (!response) throw new ModelGateError('empty_response', `No response was returned for ${decisionName}`)

  const toolCalls = asArray(response.tool_calls)
  const call: any = toolCalls.find((item: any) => item?.name === invocation.toolName) || toolCalls[0]
  if (!call) {
    throw missingDecisionToolCall(decisionName, invocation.toolName, {
      responseText: String(extractText(response.content) || ''),
      parsedToolCalls: toolCalls,
      rawToolCalls: asArray(response.additional_kwargs?.tool_calls),
      invalidToolCalls: asArray(response.invalid_tool_calls)
    })
  }
  let rawArgs: unknown
  try {
    rawArgs = typeof call.args === 'string' ? parseStrictJsonObject(call.args) : call.args
  } catch (error) {
    throw new ModelGateError('invalid_output', `Tool call arguments for ${decisionName} are not JSON: ${errorMessageOf(error)}`, {
      decisionName
    })
  }
  return parseDecision(invocation.schema, rawArgs, decisionName)
}

/** The projected assistant message in application identities (what a sidecar's contentHash was computed over). */
function appIdentityView(message: BaseMessage, map: ToolIdentityMap): { content: unknown; tool_calls: unknown[] } {
  return {
    content: message.content,
    tool_calls: asArray((message as { tool_calls?: unknown }).tool_calls).map((call: any) => ({
      id: typeof call?.id === 'string' ? map.appCallId(call.id) : call?.id,
      name: typeof call?.name === 'string' ? map.appToolName(call.name) : call?.name,
      args: call?.args
    }))
  }
}

/**
 * Dialect reasoning replay: a stored value is sent again only when its message is an assistant message
 * of this request, it is that message's only dialect sidecar, the target may replay reasoning on this call, the binding
 * matches (replay key and content; signed or encrypted material also the request prefix) and the value is the
 * target dialect's own, in a field that dialect replays.
 */
function projectReplay(prepared: PreparedRequest, sidecars: readonly NativeSidecarRecord[]): ReplayProjection {
  const usable =
    !callTurnsThinkingOff(prepared.policy) && isCapabilityUsable(prepared.target.capabilities.nativeReasoningReplay)
  const replayFields = chatDialectReplayFields(prepared.target.dialect)
  return projectSidecarReplay(prepared, sidecars, {
    kind: 'chat.dialect-reasoning',
    usable,
    appIdentityView,
    fits: (sidecar) => sidecar.payload.dialect === prepared.target.dialect && replayFields.includes(sidecar.payload.field)
  })
}

function classifyError(error: unknown, context: ErrorContext): ErrorClassification {
  return classifyModelError(error, context)
}

export const OPENAI_CHAT_REGISTRATION: ProviderRegistrationV1 = Object.freeze({
  ...OPENAI_CHAT_DESCRIPTOR,
  createTransport: createOpenAIChatTransport,
  validateCapabilities: validateCapabilitiesFor('openai-chat'),
  buildRequest,
  decodeStream,
  assembleResponse,
  invokeDecision,
  projectReplay,
  classifyError
})
