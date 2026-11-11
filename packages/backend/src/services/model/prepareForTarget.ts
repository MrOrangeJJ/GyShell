import type { ToolDefinition } from '@langchain/core/language_models/base'
import {
  mapChatMessagesToStoredMessages,
  mapStoredMessagesToChatMessages,
  type BaseMessage
} from '@langchain/core/messages'
import { convertToOpenAITool } from '@langchain/core/utils/function_calling'
import { normalizeToolCallIds, normalizeToolCallNames, type ModelToolCall } from '../llmCore/tool_call_repair'
import { completeUnmatchedToolCallsInHistory } from '../llmCore/tool_call_history'
import { deepFreeze, digestOf } from './canonical'
import type { NativeReplayEntry, PreparedRequest, ProjectionReport, ResolvedCallPolicy, TargetIdentity } from './contracts'
import { nonEmptyString } from './guards'
import { computeReplayKey } from './nativeSidecar'
import { ToolIdentityMap } from './toolIdentityMap'

/**
 * prepareForTarget (steps 1-7 below): pure projection of the canonical transcript for one target. It works on
 * fresh copies only — the caller's BaseMessage[], content, additional_kwargs and tool objects are never mutated — and
 * returns a PreparedRequest that an adapter turns into wire JSON. It constructs no client.
 *
 *   1 copy & strip     stored-form deep copy; additional_kwargs are dropped (a legacy function_call becomes a
 *                      parsed call first, see convertLegacyFunctionCall)
 *   2 system policy    system roles stay where they are; mid-history ones are counted for the adapter's projection
 *   3 provenance gate  no provider-native reasoning survives the projection; the gate re-adds it afterwards only
 *                      through registration.projectReplay from validated sidecars bound to this target, request
 *                      prefix (computePrefixDigests) and content (messageContentHash). `messageIds` keeps each
 *                      projected message's persisted id so sidecars can find their message.
 *   4 content repair   native reasoning blocks leave assistant content; raw <think> text stays ordinary text
 *   5 close tool calls parsed tool_calls are the only call carrier; blank/duplicate ids and blank names are repaired
 *                      with the persistence-time rules (normalizeToolCallIds/Names, deterministic ids); every call
 *                      then gets a result (synthetic unknown_outcome), orphan/duplicate results are excluded
 *   6 ID & name map    tool names and call ids become wire-safe, reversibly (ToolIdentityMap); safe ones are unchanged
 *   7 dialect patch    not here: each adapter owns its wire dialect (openai-chat: dialects/chatDialects.ts builds
 *                      the per-call wire plan from this PreparedRequest and its projectReplay entries)
 *
 * The caller runs its own history preparation (compaction boundary, prune materialization, image sanitizing, raw
 * response stripping) before this step.
 */

/*
 * No additional_kwargs member reaches an adapter. They are app bookkeeping (_gyshell*, gyshell_turn, compaction and
 * zero-retention flags), debug material (__raw_response), metadata (usage, finish_reason), provider-native material
 * (reasoning_content, reasoning_details, reasoning, audio ids) that only a sidecar-backed projection for the matching
 * target may re-add, or call carriers other than parsed tool_calls.
 *
 * Raw additional_kwargs.tool_calls is dropped. The app deletes it before persisting (cleanupModelToolCallMetadata)
 * and the Chat converter ignores it whenever parsed tool_calls exist. When only the raw form exists, the converter would
 * send calls that tool-call closure cannot see, so their results would be excluded as orphans and the request would be
 * invalid. The legacy function_call carrier is converted into a parsed call (convertLegacyFunctionCall): only the Chat
 * converter reads it, so leaving it in place would lose the call on a Responses or Anthropic target. Parsed tool_calls
 * are therefore the single call carrier of the projection.
 */

/** Stored type of a LangChain FunctionMessage: the result of a legacy function_call. */
const LEGACY_FUNCTION_RESULT_TYPE = 'function'

interface LegacyCall {
  readonly id: string
  readonly name: string
}

/**
 * Step 1/5 on one stored assistant record without parsed tool_calls: its legacy `additional_kwargs.function_call`
 * ({name, arguments: JSON text or object}) becomes one parsed call with a deterministic id (derived from the record
 * position, like repaired ids). A carrier without a name, or whose arguments are not a JSON object, cannot be sent as
 * a call on any API and is counted as dropped. Returns the call, so the function message answering it can be paired.
 */
function convertLegacyFunctionCall(data: Record<string, any>, recordIndex: number, counts: ToolCallRepairCounts): LegacyCall | null {
  const carrier = data.additional_kwargs?.function_call
  if (carrier === undefined || carrier === null) return null
  if (Array.isArray(data.tool_calls) && data.tool_calls.length > 0) return null
  let args: unknown = carrier?.arguments
  if (typeof args === 'string') {
    try {
      args = JSON.parse(args.trim().length === 0 ? '{}' : args)
    } catch {
      args = undefined
    }
  } else if (args === undefined || args === null) {
    args = {}
  }
  if (!nonEmptyString(carrier?.name) || !args || typeof args !== 'object' || Array.isArray(args)) {
    counts.droppedToolCalls += 1
    return null
  }
  const id = `gyshell_legacy_${digestOf({ v: 1, record: recordIndex, legacyFunctionCall: true }).slice(0, 24)}`
  data.tool_calls = [{ type: 'tool_call', id, name: carrier.name, args: JSON.parse(JSON.stringify(args)) }]
  counts.legacyFunctionCalls += 1
  return { id, name: carrier.name }
}

/**
 * A function message (legacy function result) becomes a tool result: of the converted legacy call it answers (same
 * name, before the next assistant record, first answer only), else with a blank call id (LangChain requires the field;
 * a blank id answers no call). Step 5 then pairs the first and excludes the second as an orphan result on every API
 * (left as a function message, Responses and Anthropic would refuse the request and Chat would send a function role
 * that answers no call).
 */
function convertLegacyFunctionResult(record: StoredRecord, call: LegacyCall | null): void {
  const name = nonEmptyString(record.data.name) ? record.data.name : undefined
  record.type = 'tool'
  record.data = {
    content: record.data.content ?? '',
    tool_call_id: call ? call.id : '',
    ...(name ? { name } : {}),
    additional_kwargs: {}
  }
}

/** Provider-native reasoning blocks; replayed only from a validated sidecar under a matching replay key. */
const NATIVE_REASONING_BLOCK_TYPES: readonly string[] = ['thinking', 'redacted_thinking', 'reasoning', 'reasoning_content']

export type ProjectableTool = Parameters<typeof convertToOpenAITool>[0]

export interface PrepareForTargetInput {
  readonly target: TargetIdentity
  readonly policy: ResolvedCallPolicy
  readonly messages: readonly BaseMessage[]
  readonly tools?: readonly ProjectableTool[]
}

/**
 * `unsupported_content`: an adapter cannot express a projected message or content block on its wire (raised while the
 * adapter builds the request; nothing is sent).
 */
export type TargetProjectionErrorCode =
  | 'policy_target_mismatch'
  | 'tool_policy_violation'
  | 'unsupported_tool'
  | 'unsupported_content'

export class TargetProjectionError extends Error {
  constructor(
    readonly code: TargetProjectionErrorCode,
    message: string
  ) {
    super(message)
    this.name = 'TargetProjectionError'
  }
}

interface StoredRecord {
  type: string
  data: Record<string, any>
}

/** Persisted id of a transcript message (`additional_kwargs._gyshellMessageId`), if it has one. */
function persistedMessageId(message: BaseMessage): string | undefined {
  const value = (message as { additional_kwargs?: Record<string, unknown> }).additional_kwargs?._gyshellMessageId
  return nonEmptyString(value) ? value : undefined
}

function isNativeReasoningBlock(block: unknown): boolean {
  return (
    !!block &&
    typeof block === 'object' &&
    NATIVE_REASONING_BLOCK_TYPES.includes(String((block as { type?: unknown }).type))
  )
}

function toStored(messages: readonly BaseMessage[]): StoredRecord[] {
  return mapChatMessagesToStoredMessages([...messages]) as unknown as StoredRecord[]
}

function fromStored(records: StoredRecord[]): BaseMessage[] {
  return mapStoredMessagesToChatMessages(records as any)
}

function copyToolDefinition(tool: ProjectableTool): ToolDefinition {
  let converted: unknown
  try {
    converted = convertToOpenAITool(tool)
  } catch (error) {
    throw new TargetProjectionError('unsupported_tool', `Tool cannot be converted: ${(error as Error)?.message ?? error}`)
  }
  // convertToOpenAITool returns OpenAI-shaped dicts by reference; the projection owns a JSON copy.
  const copy = JSON.parse(JSON.stringify(converted ?? null)) as any
  if (!copy || copy.type !== 'function' || !copy.function || !nonEmptyString(copy.function.name)) {
    throw new TargetProjectionError('unsupported_tool', 'Only named function tools can be projected')
  }
  return copy as ToolDefinition
}

interface ToolCallRepairCounts {
  repairedToolCallIds: number
  repairedToolCallNames: number
  droppedToolCalls: number
  legacyFunctionCalls: number
}

/**
 * Step 5 precondition on one stored assistant record: drop entries that are not call objects (the converter cannot
 * serialize them), then apply the persistence-time repair rules so closure can pair every call. Repaired ids are
 * derived from the record position, so equal inputs keep equal requests; existing non-blank unique ids are untouched.
 */
function repairToolCalls(data: Record<string, any>, recordIndex: number, counts: ToolCallRepairCounts): void {
  if (!Array.isArray(data.tool_calls) || data.tool_calls.length === 0) return
  const calls = data.tool_calls.filter(
    (call: unknown): call is ModelToolCall => !!call && typeof call === 'object' && !Array.isArray(call)
  )
  counts.droppedToolCalls += data.tool_calls.length - calls.length
  let sequence = 0
  const createId = () => digestOf({ v: 1, record: recordIndex, sequence: sequence++ }).slice(0, 24)
  const ids = normalizeToolCallIds(calls, createId)
  const names = normalizeToolCallNames(ids.toolCalls)
  counts.repairedToolCallIds += ids.repairs.length
  counts.repairedToolCallNames += names.repairedOrdinals.length
  data.tool_calls = names.toolCalls
}

function collectIdentities(messages: readonly BaseMessage[], tools: readonly ToolDefinition[]) {
  const names: string[] = tools.map((tool) => tool.function.name)
  const ids: string[] = []
  const addName = (value: unknown) => {
    if (nonEmptyString(value)) names.push(value)
  }
  const addId = (value: unknown) => {
    if (nonEmptyString(value)) ids.push(value)
  }
  for (const message of messages) {
    const type = message.getType()
    const anyMessage = message as any
    if (type === 'ai') {
      for (const call of Array.isArray(anyMessage.tool_calls) ? anyMessage.tool_calls : []) {
        addName(call?.name)
        addId(call?.id)
      }
    } else if (type === 'tool') {
      addName(anyMessage.name)
      addId(anyMessage.tool_call_id)
    }
  }
  return { names, ids }
}

function rewriteIdentities(messages: readonly BaseMessage[], map: ToolIdentityMap): BaseMessage[] {
  const wireName = (value: unknown) => (nonEmptyString(value) ? map.wireToolName(value) : value)
  const wireId = (value: unknown) => (nonEmptyString(value) ? map.wireCallId(value) : value)
  const records = toStored(messages)
  for (const record of records) {
    const data = record.data
    if (record.type === 'ai') {
      if (Array.isArray(data.tool_calls)) {
        data.tool_calls = data.tool_calls.map((call: ModelToolCall) => ({
          ...call,
          id: wireId(call.id),
          name: wireName(call.name)
        }))
      }
    } else if (record.type === 'tool') {
      data.tool_call_id = wireId(data.tool_call_id)
      data.name = wireName(data.name)
    }
  }
  return fromStored(records)
}

/** Wire-relevant, key-order-independent form of a projected message (no ids, usage or response metadata). */
function neutralMessage(message: BaseMessage): Record<string, unknown> {
  const anyMessage = message as any
  const type = message.getType()
  const out: Record<string, unknown> = { type, content: message.content }
  if (typeof anyMessage.role === 'string' && type === 'generic') out.role = anyMessage.role
  if (typeof anyMessage.name === 'string') out.name = anyMessage.name
  if (type === 'ai' && Array.isArray(anyMessage.tool_calls) && anyMessage.tool_calls.length > 0) {
    out.tool_calls = anyMessage.tool_calls.map((call: any) => ({
      id: call?.id ?? null,
      name: call?.name ?? null,
      args: call?.args ?? null
    }))
  }
  if (typeof anyMessage.tool_call_id === 'string') out.tool_call_id = anyMessage.tool_call_id
  const kwargs = anyMessage.additional_kwargs
  if (kwargs && typeof kwargs === 'object' && Object.keys(kwargs).length > 0) out.additional_kwargs = kwargs
  const outputVersion = anyMessage.response_metadata?.output_version
  if (outputVersion !== undefined) out.output_version = outputVersion
  return out
}

export function prepareForTarget(input: PrepareForTargetInput): PreparedRequest {
  const { target, policy } = input
  if (!target || !nonEmptyString(target.targetFingerprint) || !policy || policy.targetFingerprint !== target.targetFingerprint) {
    throw new TargetProjectionError('policy_target_mismatch', 'Call policy was not resolved for this target')
  }
  const tools = input.tools ?? []
  if (policy.tools === 'decision' && tools.length !== 1) {
    throw new TargetProjectionError('tool_policy_violation', `Call site ${policy.callSite} sends exactly one decision tool`)
  }

  // Steps 1, 3, 4 and the step 5 call repair on a stored-form deep copy.
  const records = toStored(input.messages)
  let strippedKwargs = 0
  let strippedNativeBlocks = 0
  const repairs: ToolCallRepairCounts = { repairedToolCallIds: 0, repairedToolCallNames: 0, droppedToolCalls: 0, legacyFunctionCalls: 0 }
  // the converted legacy call of the latest assistant record, until its function result is found
  let legacyCall: LegacyCall | null = null
  for (let index = 0; index < records.length; index += 1) {
    const record = records[index]
    const data = record.data
    const isAssistant = record.type === 'ai'
    // reads the legacy carrier, so it runs before the strip
    if (isAssistant) legacyCall = convertLegacyFunctionCall(data, index, repairs)
    const kwargs = data.additional_kwargs
    if (kwargs && typeof kwargs === 'object') {
      strippedKwargs += Object.keys(kwargs).length
      data.additional_kwargs = {}
    }
    if (record.type === LEGACY_FUNCTION_RESULT_TYPE) {
      const answered = legacyCall && data.name === legacyCall.name ? legacyCall : null
      convertLegacyFunctionResult(record, answered)
      if (answered) legacyCall = null
    }
    if (isAssistant && Array.isArray(data.content)) {
      const content = data.content.filter((block: unknown) => !isNativeReasoningBlock(block))
      strippedNativeBlocks += data.content.length - content.length
      data.content = content
    }
    if (isAssistant) repairToolCalls(data, index, repairs)
  }
  const copied = fromStored(records)
  // fromStored keeps order and count; closure (step 5) keeps the message objects it passes through
  const sourceIds = new Map<BaseMessage, string | undefined>()
  copied.forEach((message, index) => sourceIds.set(message, persistedMessageId(input.messages[index])))

  // Step 2.
  let seenNonSystem = false
  let midHistorySystemMessages = 0
  for (const message of copied) {
    if (message.getType() !== 'system') seenNonSystem = true
    else if (seenNonSystem) midHistorySystemMessages += 1
  }

  // Step 5.
  const closure = completeUnmatchedToolCallsInHistory(copied, { status: 'unknown_outcome' })

  // Step 6.
  const wireTools = tools.map(copyToolDefinition)
  const map = new ToolIdentityMap({ targetFingerprint: target.targetFingerprint })
  const identities = collectIdentities(closure.messages, wireTools)
  map.registerToolNames(identities.names)
  map.registerCallIds(identities.ids)
  let messages = closure.messages
  // synthetic tool results are not in the map: they have no persisted id
  const messageIds = messages.map((message) => sourceIds.get(message))
  if (map.hasRewrites()) {
    // one output message per input message, in order
    messages = rewriteIdentities(messages, map)
    for (const tool of wireTools) tool.function.name = map.wireToolName(tool.function.name)
  }
  const toolMap = map.snapshot()

  const report: ProjectionReport = {
    strippedKwargs,
    strippedNativeBlocks,
    syntheticToolResults: closure.addedToolMessageCount,
    orphanToolResults: closure.orphanToolResponseCount,
    duplicateToolResults: closure.duplicateToolResponseCount,
    ...repairs,
    toolNameRewrites: toolMap.names.filter(([app, wire]) => app !== wire).length,
    toolIdRewrites: toolMap.ids.filter(([app, wire]) => app !== wire).length,
    midHistorySystemMessages
  }
  const requestFingerprint = digestOf({
    v: 1,
    targetFingerprint: target.targetFingerprint,
    policy,
    messages: messages.map(neutralMessage),
    tools: wireTools,
    toolMap: { names: toolMap.names, ids: toolMap.ids }
  })

  return Object.freeze({
    v: 1 as const,
    target,
    policy,
    messages: Object.freeze([...messages]),
    messageIds: Object.freeze(messageIds),
    nativeReplay: Object.freeze([]),
    tools: deepFreeze(wireTools),
    toolMap: deepFreeze(toolMap),
    replayKey: computeReplayKey(target),
    requestFingerprint,
    report: Object.freeze(report)
  })
}

/** Version of the prefix digest chain; bump when its inputs change (stored sidecars then stop replaying). */
const PREFIX_DIGEST_VERSION = 3

/**
 * Digests of every request prefix: entry i covers the wire-relevant request state before message i (entry
 * `messages.length` covers the whole request). Native material (Responses reasoning items, Anthropic thinking
 * signatures) was produced for exactly the request that preceded it; replay requires the new request to have the same
 * prefix up to the owning message (the provider verifies the material against that context).
 *
 * The chain covers the adapter version, the wire policy (reasoning level and value, tool set), the wire tools and each
 * message's neutral form in wire identities; the request parameters (a temperature included) are part of the target
 * fingerprint. After an effort change, prefix-bound material from earlier runs is not replayed (the same conservative
 * rule as for tools); readable dialect reasoning is not prefix-bound and still replays (requiresPrefixBinding). It
 * excludes the call-site and role labels (they never reach the wire: a main pass and a thinking pass at the same effort
 * on the same target share prefixes) and the tool map snapshot (it grows with every later call; the identities inside
 * the messages and tools are what was sent). The decision method needs no entry: decisions store no native material,
 * and their tool set (`tools` and the wire tools) never equals a free-form call's, so no free-form material matches a
 * decision prefix.
 */
export function computePrefixDigests(
  prepared: Pick<PreparedRequest, 'target' | 'policy' | 'messages' | 'tools'>
): string[] {
  const { policy } = prepared
  let digest = digestOf({
    v: PREFIX_DIGEST_VERSION,
    adapterVersion: prepared.target.adapterVersion,
    policy: {
      reasoning: policy.reasoning,
      tools: policy.tools
    },
    tools: prepared.tools
  })
  const digests = [digest]
  for (const message of prepared.messages) {
    digest = digestOf({ previous: digest, message: neutralMessage(message) })
    digests.push(digest)
  }
  return digests
}

/**
 * The request after native replay: the same projection plus the sidecars a registration attached. The fingerprint
 * changes with the attached sidecars, so a replayed request never shares a fingerprint with its plain form.
 */
export function withNativeReplay(prepared: PreparedRequest, entries: readonly NativeReplayEntry[]): PreparedRequest {
  if (entries.length === 0) return prepared
  const sorted = [...entries].sort((a, b) => a.messageIndex - b.messageIndex)
  return Object.freeze({
    ...prepared,
    // a JSON copy: the request never aliases (or freezes) the caller's sidecar records
    nativeReplay: deepFreeze(JSON.parse(JSON.stringify(sorted)) as NativeReplayEntry[]),
    requestFingerprint: digestOf({
      v: 1,
      base: prepared.requestFingerprint,
      replay: sorted.map((entry) => [entry.messageIndex, entry.sidecarId])
    })
  })
}
