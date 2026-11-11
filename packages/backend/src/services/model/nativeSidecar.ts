import { MODEL_DIALECT_IDS, type ModelDialectId } from '@gyshell/shared'
import { digestOf } from './canonical'
import type { TargetIdentity } from './contracts'
import { nonEmptyString } from './guards'

/**
 * Provider-native material that must survive between turns (encrypted Responses reasoning, Anthropic thinking
 * signatures, dialect reasoning fields). It never rides inline in persisted message JSON: persistence stores it in a
 * dedicated sidecar table, exports strip it, and replay requires the full binding below to match:
 *   targetFingerprint  the exact resolved target (adapter version, capabilities, limits, request parameters, model item)
 *   replayKey     same api/provider/model/base URL/dialect/account (never replay another model's reasoning)
 *   prefixDigest  the canonical request prefix the material was produced for (Anthropic signatures, Responses items);
 *                 not compared for readable chat dialect reasoning (see requiresPrefixBinding)
 *   contentHash   the readable assistant content it belongs to (a patched answer invalidates it)
 */

export const SIDECAR_SCHEMA_VERSION = 1 as const
/** Hard cap per record; larger material is dropped (recorded as `oversize`) rather than truncated. */
export const MAX_SIDECAR_PAYLOAD_BYTES = 512 * 1024

export const SIDECAR_KINDS = ['openai-responses.items', 'anthropic.thinking', 'chat.dialect-reasoning'] as const
export type SidecarKind = (typeof SIDECAR_KINDS)[number]
/** opaque = provider-encrypted/signed (never shown/exported); readable = plain reasoning text exists */
export type SidecarRedaction = 'opaque' | 'readable'

/** A reasoning output item as returned with `include: ['reasoning.encrypted_content']` (store: false). */
export interface ResponsesReasoningItemV1 {
  readonly type: 'reasoning'
  readonly id: string
  readonly summary: ReadonlyArray<{ readonly type: 'summary_text'; readonly text: string }>
  /** without it a stateless request cannot resolve the item, so a sidecar always carries it */
  readonly encrypted_content: string
  /** provider format tag some gateways add (OpenRouter: openai-responses-v1); replayed as returned */
  readonly format?: string
}
/** A message output item: its id, phase and the length of its text within the assistant message content. */
export interface ResponsesMessageItemRefV1 {
  readonly type: 'message'
  readonly id: string
  readonly phase?: string
  /** UTF-16 length of the item's text; the items' texts concatenated in order are the message content */
  readonly textLength: number
}
export interface ResponsesFunctionCallRefV1 {
  readonly type: 'function_call'
  readonly id: string
  readonly call_id: string
  readonly name: string
}
export type ResponsesItemV1 = ResponsesReasoningItemV1 | ResponsesMessageItemRefV1 | ResponsesFunctionCallRefV1
export interface ResponsesSidecarPayloadV1 {
  readonly responseId?: string
  readonly items: readonly ResponsesItemV1[]
}

export interface AnthropicThinkingBlockV1 {
  readonly type: 'thinking'
  readonly thinking: string
  readonly signature: string
}
export interface AnthropicRedactedThinkingBlockV1 {
  readonly type: 'redacted_thinking'
  readonly data: string
}
/** A text block of the response: its length within the assistant message content (texts concatenated in order). */
export interface AnthropicTextRefV1 {
  readonly type: 'text'
  /** UTF-16 length, at least 1 (empty text blocks are not part of a replayable layout) */
  readonly textLength: number
}
/** A tool_use block of the response under its wire identities. */
export interface AnthropicToolUseRefV1 {
  readonly type: 'tool_use'
  readonly id: string
  readonly name: string
}
export type AnthropicLayoutRefV1 = AnthropicTextRefV1 | AnthropicToolUseRefV1
export interface AnthropicThinkingSidecarPayloadV1 {
  readonly blocks: ReadonlyArray<AnthropicThinkingBlockV1 | AnthropicRedactedThinkingBlockV1>
  /** index of each block within the provider content array (keeps thinking/text/tool_use order) */
  readonly positions: readonly number[]
  /**
   * the response's other content blocks in order (they fill the indexes `positions` leaves free). Written by the
   * Anthropic adapter; a payload without it cannot be laid out again and is not replayed.
   */
  readonly layout?: readonly AnthropicLayoutRefV1[]
}

export const CHAT_DIALECT_FIELDS = ['reasoning_content', 'reasoning_details', 'reasoning'] as const
export type ChatDialectField = (typeof CHAT_DIALECT_FIELDS)[number]
export interface ChatDialectSidecarPayloadV1 {
  readonly dialect: ModelDialectId
  readonly field: ChatDialectField
  /** a non-empty string (reasoning_content / reasoning) or the reasoning_details array exactly as streamed */
  readonly value: unknown
}

/** What some gateways stream instead of encrypted reasoning data; it cannot be sent back. */
const REDACTED_STAND_IN = '[REDACTED]'
/** A missing value serialized as text (LangChain v1 writes a missing signature as "undefined"). */
const MISSING_VALUE_TEXT = 'undefined'

/**
 * One OpenRouter reasoning_details entry (documented types: reasoning.text, reasoning.summary, reasoning.encrypted).
 * An encrypted entry needs its data, and the streamed `[REDACTED]` stand-in is not data. A signature or data that is
 * the text "undefined" is a lost value, not provider material.
 */
export function isReplayableReasoningDetail(entry: unknown): boolean {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return false
  const detail = entry as Record<string, unknown>
  switch (detail.type) {
    case 'reasoning.text':
      return (
        typeof detail.text === 'string' &&
        (detail.signature === undefined ||
          detail.signature === null ||
          (typeof detail.signature === 'string' && detail.signature !== MISSING_VALUE_TEXT))
      )
    case 'reasoning.summary':
      return typeof detail.summary === 'string'
    case 'reasoning.encrypted':
      return (
        typeof detail.data === 'string' &&
        detail.data.length > 0 &&
        detail.data !== REDACTED_STAND_IN &&
        detail.data !== MISSING_VALUE_TEXT
      )
    default:
      return false
  }
}

/**
 * Redaction class of a chat dialect value: plain text is readable; reasoning_details is opaque as soon as one entry is
 * encrypted or signed (the provider verifies it, so it keeps the full prefix binding).
 */
export function chatDialectRedactionOf(value: unknown): SidecarRedaction {
  if (!Array.isArray(value)) return 'readable'
  const opaque = value.some(
    (entry: any) =>
      entry?.type === 'reasoning.encrypted' || (typeof entry?.signature === 'string' && entry.signature.length > 0)
  )
  return opaque ? 'opaque' : 'readable'
}

export interface SidecarBinding {
  readonly targetFingerprint: string
  readonly replayKey: string
  readonly prefixDigest: string
  readonly contentHash: string
}

export type ResponsesSidecarV1 = { readonly kind: 'openai-responses.items'; readonly payload: ResponsesSidecarPayloadV1 }
export type AnthropicThinkingSidecarV1 = { readonly kind: 'anthropic.thinking'; readonly payload: AnthropicThinkingSidecarPayloadV1 }
export type ChatDialectSidecarV1 = { readonly kind: 'chat.dialect-reasoning'; readonly payload: ChatDialectSidecarPayloadV1 }
export type SidecarBody = ResponsesSidecarV1 | AnthropicThinkingSidecarV1 | ChatDialectSidecarV1

/** Produced by the gate/adapter for one turn; ids are assigned when the turn commits. */
export type NativeSidecarDraft = SidecarBody & SidecarBinding & { readonly redaction: SidecarRedaction }

export type NativeSidecarRecord = NativeSidecarDraft & {
  readonly schema: typeof SIDECAR_SCHEMA_VERSION
  readonly sidecarId: string
  readonly sessionId: string
  readonly turnId: string
  readonly messageId: string
  readonly createdAt: number
}

export function computeReplayKey(target: Pick<TargetIdentity, 'apiType' | 'provider' | 'model' | 'baseUrl' | 'dialect' | 'credentialRef'>): string {
  return digestOf({
    v: 1,
    apiType: target.apiType,
    provider: target.provider,
    model: target.model,
    baseUrl: target.baseUrl ?? null,
    dialect: target.dialect,
    credentialRef: target.credentialRef
  })
}

/** Readable text of a message content value (string or content-block array); native blocks are ignored. */
export function readableContentText(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .map((part: any) => (part && part.type === 'text' && typeof part.text === 'string' ? part.text : ''))
    .join('')
}

/** Hash of the readable assistant content a sidecar belongs to: text plus tool calls (id, name, args). */
export function messageContentHash(message: { content?: unknown; tool_calls?: ReadonlyArray<any> }): string {
  const toolCalls = Array.isArray(message.tool_calls)
    ? message.tool_calls.map((call: any) => ({ id: call?.id ?? null, name: call?.name ?? null, args: call?.args ?? null }))
    : []
  return digestOf({ v: 1, text: readableContentText(message.content), toolCalls })
}

export type SidecarValidation = { readonly ok: true } | { readonly ok: false; readonly reason: string }

function validatePayload(body: SidecarBody): string | null {
  const payload = body.payload as any
  if (!payload || typeof payload !== 'object') return 'payload missing'
  switch (body.kind) {
    case 'openai-responses.items': {
      if (!Array.isArray(payload.items) || payload.items.length === 0) return 'responses: items missing'
      const itemIds = new Set<string>()
      const callIds = new Set<string>()
      for (const item of payload.items) {
        if (!item || !nonEmptyString(item.id)) return 'responses: item id missing'
        // a replay addresses each item by its id and each call result by its call id
        if (itemIds.has(item.id)) return 'responses: duplicate item id'
        itemIds.add(item.id)
        if (item.type === 'function_call' && nonEmptyString(item.call_id)) {
          if (callIds.has(item.call_id)) return 'responses: duplicate call id'
          callIds.add(item.call_id)
        }
        if (item.type === 'reasoning') {
          if (!Array.isArray(item.summary)) return 'responses: reasoning summary not an array'
          for (const part of item.summary) {
            if (part?.type !== 'summary_text' || typeof part.text !== 'string') return 'responses: invalid summary part'
          }
          if (!nonEmptyString(item.encrypted_content) || item.encrypted_content === MISSING_VALUE_TEXT) {
            return 'responses: encrypted_content missing'
          }
          if (item.format !== undefined && !nonEmptyString(item.format)) return 'responses: invalid format'
        } else if (item.type === 'function_call') {
          if (!nonEmptyString(item.call_id) || !nonEmptyString(item.name)) return 'responses: function_call ids missing'
        } else if (item.type === 'message') {
          if (!Number.isSafeInteger(item.textLength) || item.textLength < 0) return 'responses: message textLength invalid'
          if (item.phase !== undefined && !nonEmptyString(item.phase)) return 'responses: invalid phase'
        } else {
          return `responses: unsupported item type ${String(item.type)}`
        }
      }
      return null
    }
    case 'anthropic.thinking': {
      if (!Array.isArray(payload.blocks) || payload.blocks.length === 0) return 'anthropic: blocks missing'
      if (!Array.isArray(payload.positions) || payload.positions.length !== payload.blocks.length) {
        return 'anthropic: positions do not match blocks'
      }
      let previous = -1
      for (const position of payload.positions) {
        if (!Number.isSafeInteger(position) || position <= previous) return 'anthropic: positions not increasing'
        previous = position
      }
      if (payload.layout !== undefined) {
        if (!Array.isArray(payload.layout)) return 'anthropic: layout not an array'
        const toolIds = new Set<string>()
        for (const ref of payload.layout) {
          if (ref?.type === 'text') {
            if (!Number.isSafeInteger(ref.textLength) || ref.textLength < 1) return 'anthropic: text length invalid'
          } else if (ref?.type === 'tool_use') {
            if (!nonEmptyString(ref.id) || !nonEmptyString(ref.name)) return 'anthropic: tool_use ids missing'
            if (toolIds.has(ref.id)) return 'anthropic: duplicate tool_use id'
            toolIds.add(ref.id)
          } else {
            return `anthropic: unsupported layout type ${String(ref?.type)}`
          }
        }
        if (previous >= payload.blocks.length + payload.layout.length) return 'anthropic: position outside the layout'
      }
      for (const block of payload.blocks) {
        if (block?.type === 'thinking') {
          if (typeof block.thinking !== 'string') return 'anthropic: thinking text missing'
          // LangChain v1 serializes a missing signature as the string "undefined"; never accept it.
          if (!nonEmptyString(block.signature) || block.signature === MISSING_VALUE_TEXT) return 'anthropic: invalid signature'
        } else if (block?.type === 'redacted_thinking') {
          if (!nonEmptyString(block.data) || block.data === MISSING_VALUE_TEXT) return 'anthropic: redacted data missing'
        } else {
          return `anthropic: unsupported block type ${String(block?.type)}`
        }
      }
      return null
    }
    case 'chat.dialect-reasoning':
      if (!(MODEL_DIALECT_IDS as readonly string[]).includes(payload.dialect)) return 'dialect: unknown dialect'
      if (!(CHAT_DIALECT_FIELDS as readonly string[]).includes(payload.field)) return 'dialect: unsupported field'
      if (payload.field === 'reasoning_details') {
        if (!Array.isArray(payload.value) || payload.value.length === 0) return 'dialect: details missing'
        if (!payload.value.every(isReplayableReasoningDetail)) return 'dialect: invalid detail'
        return null
      }
      if (!nonEmptyString(payload.value)) return 'dialect: text missing'
      return null
    default:
      return `unknown sidecar kind ${String((body as any).kind)}`
  }
}

export function payloadSizeBytes(payload: unknown): number {
  return Buffer.byteLength(JSON.stringify(payload ?? null), 'utf8')
}

export function validateSidecarDraft(draft: NativeSidecarDraft): SidecarValidation {
  if (!draft || !(SIDECAR_KINDS as readonly string[]).includes((draft as any).kind)) return { ok: false, reason: 'unknown kind' }
  for (const key of ['targetFingerprint', 'replayKey', 'prefixDigest', 'contentHash'] as const) {
    if (!nonEmptyString(draft[key])) return { ok: false, reason: `binding ${key} missing` }
  }
  if (draft.redaction !== 'opaque' && draft.redaction !== 'readable') return { ok: false, reason: 'redaction class missing' }
  const payloadIssue = validatePayload(draft)
  if (payloadIssue) return { ok: false, reason: payloadIssue }
  // a readable label would exempt signed/encrypted dialect material from the prefix binding
  if (draft.kind === 'chat.dialect-reasoning' && draft.redaction === 'readable' && chatDialectRedactionOf(draft.payload.value) !== 'readable') {
    return { ok: false, reason: 'dialect: opaque material labelled readable' }
  }
  let size: number
  try {
    size = payloadSizeBytes(draft.payload)
  } catch {
    // a cycle or a BigInt: it could never be stored
    return { ok: false, reason: 'payload not serializable' }
  }
  if (size > MAX_SIDECAR_PAYLOAD_BYTES) return { ok: false, reason: 'oversize' }
  return { ok: true }
}

export function validateSidecarRecord(record: NativeSidecarRecord): SidecarValidation {
  if (!record || record.schema !== SIDECAR_SCHEMA_VERSION) return { ok: false, reason: 'schema version' }
  for (const key of ['sidecarId', 'sessionId', 'turnId', 'messageId'] as const) {
    if (!nonEmptyString(record[key])) return { ok: false, reason: `${key} missing` }
  }
  return validateSidecarDraft(record)
}

export interface ReplayContext {
  readonly target: Pick<
    TargetIdentity,
    'apiType' | 'provider' | 'model' | 'baseUrl' | 'dialect' | 'credentialRef' | 'capabilities' | 'targetFingerprint'
  >
  /** prefix digest of the request being built, up to (excluding) the message that owns the sidecar */
  readonly prefixDigest: string
  /** content hash of the owning message as it exists in the canonical transcript now */
  readonly contentHash: string
}

export type ReplayDecision =
  | { readonly replay: true }
  | { readonly replay: false; readonly reason: 'invalid' | 'capability' | 'target' | 'replay_key' | 'prefix' | 'content' }

/**
 * Whether replay needs the request prefix the material was produced for. Signed or encrypted material does (the
 * provider verifies it against its context); readable chat dialect reasoning is plain text the same model wrote for
 * that exact answer, so replay key + content hash bind it. DeepSeek needs every earlier turn's reasoning, and the
 * prefix also covers the tool list and every request setting, so a prefix rule would drop all of it after a changed
 * tool set, a pass at another effort or a compaction.
 */
export function requiresPrefixBinding(record: Pick<NativeSidecarDraft, 'kind' | 'redaction'>): boolean {
  return !(record.kind === 'chat.dialect-reasoning' && record.redaction === 'readable')
}

/**
 * Decide whether native material may be sent to this target. Fails closed. The record must belong to
 * this exact target (records are keyed by target fingerprint, which also covers the adapter
 * version, capabilities, limits and request parameters); the replay key is checked as well so a reason names the
 * account/model mismatch apart from a changed setting. Readable dialect reasoning is exempt from the prefix
 * check only (see requiresPrefixBinding).
 */
export function checkSidecarReplay(record: NativeSidecarDraft, ctx: ReplayContext): ReplayDecision {
  if (!validateSidecarDraft(record).ok) return { replay: false, reason: 'invalid' }
  if (ctx.target.capabilities.nativeReasoningReplay === 'forbidden') return { replay: false, reason: 'capability' }
  if (record.replayKey !== computeReplayKey(ctx.target)) return { replay: false, reason: 'replay_key' }
  if (!nonEmptyString(ctx.target.targetFingerprint) || record.targetFingerprint !== ctx.target.targetFingerprint) {
    return { replay: false, reason: 'target' }
  }
  if (requiresPrefixBinding(record) && record.prefixDigest !== ctx.prefixDigest) return { replay: false, reason: 'prefix' }
  if (record.contentHash !== ctx.contentHash) return { replay: false, reason: 'content' }
  return { replay: true }
}

/** Export/debug projection: no encrypted content, signatures or redacted data; readable text is kept. */
export function redactSidecarPayload(body: SidecarBody): unknown {
  switch (body.kind) {
    case 'openai-responses.items':
      return {
        items: body.payload.items.map((item) =>
          item.type === 'reasoning'
            ? { type: item.type, id: item.id, summary: item.summary.map((part) => ({ type: part.type, text: part.text })) }
            : { ...item }
        )
      }
    case 'anthropic.thinking':
      return {
        blocks: body.payload.blocks.map((block) =>
          block.type === 'thinking' ? { type: 'thinking', thinking: block.thinking } : { type: 'redacted_thinking' }
        )
      }
    case 'chat.dialect-reasoning':
      return {
        dialect: body.payload.dialect,
        field: body.payload.field,
        value: redactDialectValue(body.payload.value)
      }
    default:
      return undefined
  }
}

function redactDialectValue(value: unknown): unknown {
  if (typeof value === 'string') return value
  if (!Array.isArray(value)) return undefined
  // OpenRouter reasoning_details: keep readable text/summary entries, drop encrypted/signed entries.
  return value
    .filter((entry: any) => entry && (entry.type === 'reasoning.text' || entry.type === 'reasoning.summary'))
    .map((entry: any) => ({ type: entry.type, text: typeof entry.text === 'string' ? entry.text : entry.summary }))
}

const logPrefix = (value: unknown): string => (typeof value === 'string' ? value.slice(0, 12) : '')

/** Log-safe summary (no payload at all). Also describes the malformed drafts being rejected; never throws. */
export function describeSidecarForLog(record: NativeSidecarDraft & Partial<Pick<NativeSidecarRecord, 'sidecarId'>>) {
  let bytes = -1
  try {
    bytes = payloadSizeBytes(record?.payload)
  } catch {
    // unserializable payload: reported as -1
  }
  return {
    sidecarId: record?.sidecarId,
    kind: record?.kind,
    redaction: record?.redaction,
    contentHash: logPrefix(record?.contentHash),
    replayKey: logPrefix(record?.replayKey),
    bytes
  }
}
