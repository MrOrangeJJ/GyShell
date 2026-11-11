import { AsyncLocalStorage } from 'node:async_hooks'
import type { BaseMessage } from '@langchain/core/messages'
import type { ModelDialectId, ReasoningWireValue } from '@gyshell/shared'
import { deepFreeze } from '../canonical'
import type { PreparedRequest } from '../contracts'
import { isRecord } from '../guards'
import { readableContentText, type ChatDialectField, type ChatDialectSidecarPayloadV1 } from '../nativeSidecar'
import type { ModelRuntimeBodyPatch } from '../requestParameters'

/**
 * OpenAI Chat dialects: the vendor rules of one Chat Completions
 * request, and the per-call wire plan that writes them below LangChain.
 *
 * LangChain's converter never writes reasoning fields onto outgoing assistant messages and drops unknown request
 * fields differently on its streaming and non-streaming paths, so the adapter builds a plan from the PreparedRequest
 * and runs the request inside runWithChatWirePlan; the Chat client's fetch wrapper applies the plan of the request it
 * is sending (chatWirePatchOfCurrentCall). The transport is shared by concurrent calls, so the plan lives in the
 * call's async context, never on the transport.
 */

/** Where a stream carries reasoning: raw `choices[0].delta` members. */
export type ChatReasoningSource = 'reasoning_content' | 'reasoning' | 'reasoning_details'

type RequestFields = Readonly<Record<string, unknown>>

export interface ChatDialectRule {
  /** capture order: the first source with a value is stored, under the paired field (the field it is replayed in) */
  readonly capture: ReadonlyArray<readonly [ChatReasoningSource, ChatDialectField]>
  /** request fields of a call at a reasoning level, from the level's value (a non-empty string on Chat) */
  readonly effortFields: (value: ReasoningWireValue) => RequestFields
  /** request fields of a call at `off`, from the value of `off` (null = send no value) */
  readonly offFields: (value: ReasoningWireValue) => RequestFields
  /** request fields when the request replays reasoning (thinking not off); undefined = none for this model */
  readonly replayRequest?: (model: string) => Readonly<Record<string, unknown>> | undefined
  /** every assistant message without replayed reasoning gets `reasoning_content: ""` on tool requests */
  readonly toolTurnPlaceholder?: boolean
}

const enableThinking = (): RequestFields => ({ thinking: { type: 'enabled' } })
const disableThinking = (): RequestFields => ({ thinking: { type: 'disabled' } })

/** Model name without a gateway/vendor prefix, lowercase (`moonshotai/Kimi-K2.6` -> `kimi-k2.6`). */
function bareModelName(model: string): string {
  const lower = model.trim().toLowerCase()
  return lower.slice(lower.lastIndexOf('/') + 1)
}

/**
 * One table for every dialect. Sources: DeepSeek thinking_mode guide (`thinking` on/off with `reasoning_effort`; tool
 * requests need every earlier assistant turn's reasoning_content), Kimi K2 thinking guide (on/off only; k2.6 ignores
 * history reasoning unless `keep: all`), GLM thinking-mode guide (on/off only; `clear_thinking: false` keeps preserved
 * thinking), OpenRouter reasoning-tokens guide (`reasoning.effort`, `none` turns it off; replay through
 * reasoning_details or reasoning). `none` sends OpenAI's `reasoning_effort` and replays a value only in the field it
 * was captured from. The effort and off fields are the ones CHAT_DIALECT_REASONING (@gyshell/shared) names, which the
 * settings editor and the request merge read; a spec keeps the two tables equal.
 */
export const CHAT_DIALECT_RULES: Readonly<Record<ModelDialectId, ChatDialectRule>> = deepFreeze({
  none: {
    capture: [
      ['reasoning_content', 'reasoning_content'],
      ['reasoning', 'reasoning'],
      ['reasoning_details', 'reasoning_details']
    ],
    effortFields: (value: ReasoningWireValue) => ({ reasoning_effort: value }),
    offFields: (value: ReasoningWireValue) => (value === null ? {} : { reasoning_effort: value })
  },
  deepseek: {
    capture: [
      ['reasoning_content', 'reasoning_content'],
      ['reasoning', 'reasoning_content']
    ],
    effortFields: (value: ReasoningWireValue) => ({ thinking: { type: 'enabled' }, reasoning_effort: value }),
    offFields: disableThinking,
    toolTurnPlaceholder: true
  },
  kimi: {
    capture: [
      ['reasoning_content', 'reasoning_content'],
      ['reasoning', 'reasoning_content']
    ],
    effortFields: enableThinking,
    offFields: disableThinking,
    // k2.7-code treats keep as `all` and k3 always preserves thinking; only k2.6 needs the opt-in
    replayRequest: (model: string) =>
      /^kimi-k2\.6(?![0-9])/.test(bareModelName(model)) ? { thinking: { type: 'enabled', keep: 'all' } } : undefined
  },
  glm: {
    capture: [
      ['reasoning_content', 'reasoning_content'],
      ['reasoning', 'reasoning_content']
    ],
    effortFields: enableThinking,
    offFields: disableThinking,
    replayRequest: () => ({ thinking: { type: 'enabled', clear_thinking: false } })
  },
  openrouter: {
    capture: [
      ['reasoning_details', 'reasoning_details'],
      ['reasoning', 'reasoning'],
      ['reasoning_content', 'reasoning']
    ],
    effortFields: (value: ReasoningWireValue) => ({ reasoning: { effort: value } }),
    offFields: (value: ReasoningWireValue) => (value === null ? {} : { reasoning: { effort: value } })
  }
} satisfies Record<ModelDialectId, ChatDialectRule>)

/** Fields a dialect replays reasoning in (the fields its capture stores). */
export function chatDialectReplayFields(dialect: ModelDialectId): readonly ChatDialectField[] {
  const rule = CHAT_DIALECT_RULES[dialect]
  if (!rule) return []
  const fields: ChatDialectField[] = []
  for (const [, field] of rule.capture) if (!fields.includes(field)) fields.push(field)
  return fields
}

/** What one assistant message of the request looks like on the wire, and what the plan writes onto it. */
export interface ChatWireAssistantPlan {
  /** wire tool-call ids, in order (what LangChain serializes as `tool_calls[].id`) */
  readonly toolCallIds: readonly string[]
  /** readable text of the message content */
  readonly text: string
  /** message fields to write; empty when the message gets none */
  readonly fields: Readonly<Record<string, unknown>>
}

/** Dialect wire fields of one request. A pure function of the PreparedRequest (inside its fingerprint). */
export interface ChatWirePlan {
  /** model of the request the plan was built for; a body for any other model is left alone */
  readonly model: string
  readonly dialect: ModelDialectId
  /** top-level request fields to set; empty when none */
  readonly requestFields: Readonly<Record<string, unknown>>
  /** every assistant message of the request, in order */
  readonly assistants: readonly ChatWireAssistantPlan[]
}

/** `base` with `extra` on top, object fields merged one level (`thinking: {type}` + `thinking: {keep}`). */
function mergeRequestFields(base: RequestFields, extra: RequestFields | undefined): RequestFields {
  if (!extra) return base
  const merged: Record<string, unknown> = { ...base }
  for (const [key, value] of Object.entries(extra)) {
    merged[key] = isRecord(merged[key]) && isRecord(value) ? { ...merged[key], ...value } : value
  }
  return merged
}

/**
 * Wire ids of a prepared assistant message, as LangChain's converter serializes them: prepareForTarget drops raw
 * `additional_kwargs.tool_calls`, so parsed tool_calls are the only call carrier (the alignment check catches any
 * other serialization and skips the message fields).
 */
function wireToolCallIdsOf(message: BaseMessage): string[] {
  const calls = (message as { tool_calls?: unknown }).tool_calls
  return Array.isArray(calls) ? calls.map((call: any) => String(call?.id ?? '')) : []
}

/**
 * Wire plan of one prepared request, or null when the dialect writes nothing for it (the request is sent exactly as
 * LangChain builds it).
 *
 * - a reasoning level (policy): the dialect's effort fields; `off`: its off fields, and no reasoning on any message;
 *   no reasoning section: no reasoning field;
 * - replayed sidecars (projectReplay already checked dialect, field, binding and capability): the value on its message,
 *   plus the dialect's replay request field (merged into the effort fields);
 * - DeepSeek tool requests: `reasoning_content: ""` on every other assistant message (DeepSeek's thinking-mode guide
 *   requires the field on every earlier assistant turn of a tool request).
 */
export function buildChatWirePlan(
  prepared: Pick<PreparedRequest, 'target' | 'policy' | 'messages' | 'tools' | 'nativeReplay'>
): ChatWirePlan | null {
  const { target, policy } = prepared
  const rule = CHAT_DIALECT_RULES[target.dialect]
  if (!rule) return null
  const reasoning = policy.reasoning
  const thinkingOff = reasoning?.effort === 'off'
  const replayed = new Map<number, ChatDialectSidecarPayloadV1>()
  if (!thinkingOff) {
    for (const entry of prepared.nativeReplay) {
      if (entry.body.kind === 'chat.dialect-reasoning') replayed.set(entry.messageIndex, entry.body.payload)
    }
  }
  const placeholder = rule.toolTurnPlaceholder === true && !thinkingOff && prepared.tools.length > 0
  let writesMessages = false
  const assistants: ChatWireAssistantPlan[] = []
  prepared.messages.forEach((message, index) => {
    if (message.getType() !== 'ai') return
    const payload = replayed.get(index)
    const fields: Record<string, unknown> = payload
      ? { [payload.field]: payload.value }
      : placeholder
        ? { reasoning_content: '' }
        : {}
    if (Object.keys(fields).length > 0) writesMessages = true
    assistants.push({ toolCallIds: wireToolCallIdsOf(message), text: readableContentText(message.content), fields })
  })
  const replayFields = replayed.size > 0 ? rule.replayRequest?.(target.model) : undefined
  const requestFields =
    reasoning === null
      ? (replayFields ?? {})
      : thinkingOff
        ? rule.offFields(reasoning.value)
        : mergeRequestFields(rule.effortFields(reasoning.value), replayFields)
  if (!writesMessages && Object.keys(requestFields).length === 0) return null
  return deepFreeze({ model: target.model, dialect: target.dialect, requestFields: { ...requestFields }, assistants })
}

/**
 * Why the body's assistant messages are not the plan's (count, then pair by pair tool-call ids and readable text), or
 * null when they align. Reasoning is never written onto a message it was not produced for.
 */
export function chatWireAlignmentIssue(plan: ChatWirePlan, messages: unknown): string | null {
  if (!Array.isArray(messages)) return 'request has no messages'
  const wire = messages.filter((message) => isRecord(message) && message.role === 'assistant') as Array<Record<string, any>>
  if (wire.length !== plan.assistants.length) {
    return `assistant message count ${wire.length} differs from the prepared ${plan.assistants.length}`
  }
  for (let index = 0; index < wire.length; index += 1) {
    const expected = plan.assistants[index]
    const ids = Array.isArray(wire[index].tool_calls) ? wire[index].tool_calls.map((call: any) => String(call?.id ?? '')) : []
    if (ids.length !== expected.toolCallIds.length || ids.some((id: string, at: number) => id !== expected.toolCallIds[at])) {
      return `tool call ids of assistant message ${index} differ`
    }
    if (readableContentText(wire[index].content) !== expected.text) return `text of assistant message ${index} differs`
  }
  return null
}

export type ChatWireWarn = (message: string) => void

const warnSkipped: ChatWireWarn = (reason) => console.warn(`[openai-chat] dialect message fields skipped: ${reason}`)

/**
 * The body with the plan applied: request fields set (they replace a runtime value of the same key; configured request
 * parameters are merged afterwards and still win), message fields written only when the body's assistant messages
 * align with the plan. A body for another model is returned untouched. Never mutates the body.
 */
export function patchChatRequestBody(
  plan: ChatWirePlan,
  body: Record<string, unknown>,
  warn: ChatWireWarn = warnSkipped
): Record<string, unknown> {
  if (body.model !== plan.model) {
    warn('the request is not for the planned model')
    return body
  }
  let next = body
  if (Object.keys(plan.requestFields).length > 0) next = { ...next, ...plan.requestFields }
  if (!plan.assistants.some((assistant) => Object.keys(assistant.fields).length > 0)) return next
  const issue = chatWireAlignmentIssue(plan, body.messages)
  if (issue) {
    warn(issue)
    return next
  }
  let position = 0
  const messages = (body.messages as unknown[]).map((message) => {
    if (!isRecord(message) || message.role !== 'assistant') return message
    const fields = plan.assistants[position].fields
    position += 1
    return Object.keys(fields).length > 0 ? { ...message, ...fields } : message
  })
  return { ...next, messages }
}

const wirePlanScope = new AsyncLocalStorage<ChatWirePlan | null>()

/**
 * Runs one Chat request inside its plan's scope (null = this request writes nothing; it also shields the request from
 * an enclosing call's plan). LangChain sends the HTTP request inside the caller's async context: stream() resolves
 * after the first chunk and invoke() is one promise chain; LangChain's request queue starts every call immediately
 * (maxConcurrency is never set), so a request never runs from another call's context.
 */
export function runWithChatWirePlan<T>(plan: ChatWirePlan | null, fn: () => T): T {
  return wirePlanScope.run(plan, fn)
}

/** Patch of the Chat request being sent (ModelRuntimePatchSource); undefined outside a plan scope. */
export function chatWirePatchOfCurrentCall(): ModelRuntimeBodyPatch | undefined {
  const plan = wirePlanScope.getStore()
  if (!plan) return undefined
  return (endpoint, body) => (endpoint === 'chat' ? patchChatRequestBody(plan, body) : body)
}

/**
 * Adds one streamed reasoning_details fragment. A fragment of the same `type` and `index` as the last entry continues
 * it (text / summary appended; id, format, signature and other members filled where the entry has none); anything
 * else starts a new entry. Encrypted entries are never merged. Non-object fragments are kept as they came, so the
 * value fails sidecar validation instead of being replayed with a gap.
 */
export function mergeReasoningDetail(details: unknown[], fragment: unknown): void {
  if (!isRecord(fragment)) {
    details.push(fragment)
    return
  }
  const appendKey = fragment.type === 'reasoning.text' ? 'text' : fragment.type === 'reasoning.summary' ? 'summary' : undefined
  const last = details[details.length - 1]
  if (appendKey === undefined || !isRecord(last) || last.type !== fragment.type || last.index !== fragment.index) {
    details.push({ ...fragment })
    return
  }
  for (const key of Object.keys(fragment)) {
    const value = fragment[key]
    if (key === appendKey) {
      if (typeof value === 'string') last[key] = (typeof last[key] === 'string' ? last[key] : '') + value
    } else if ((last[key] === undefined || last[key] === null) && value !== undefined && value !== null) {
      last[key] = value
    }
  }
}

/** Reasoning members of one Chat stream as the provider sent them (raw `choices[0].delta`), independent of display. */
export class ChatReasoningCapture {
  private reasoningContent = ''
  private reasoning = ''
  private readonly details: unknown[] = []

  /** records the reasoning members of one raw provider chunk */
  push(rawChunk: unknown): void {
    const choices = (rawChunk as { choices?: unknown } | null)?.choices
    const delta = Array.isArray(choices) && isRecord(choices[0]) ? choices[0].delta : undefined
    if (!isRecord(delta)) return
    if (typeof delta.reasoning_content === 'string') this.reasoningContent += delta.reasoning_content
    if (typeof delta.reasoning === 'string') this.reasoning += delta.reasoning
    if (Array.isArray(delta.reasoning_details)) {
      for (const fragment of delta.reasoning_details) mergeReasoningDetail(this.details, fragment)
    }
  }

  /** The value the dialect stores (first non-empty source of its capture order), or null when there is none. */
  select(dialect: ModelDialectId): ChatDialectSidecarPayloadV1 | null {
    const rule = CHAT_DIALECT_RULES[dialect]
    if (!rule) return null
    for (const [source, field] of rule.capture) {
      if (source === 'reasoning_details') {
        if (this.details.length > 0) return { dialect, field, value: JSON.parse(JSON.stringify(this.details)) }
        continue
      }
      const value = source === 'reasoning_content' ? this.reasoningContent : this.reasoning
      if (value.length > 0) return { dialect, field, value }
    }
    return null
  }
}
