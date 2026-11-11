import type { BaseMessage } from '@langchain/core/messages'
import { isModelApiType, isModelDialectId, type ModelApiType, type ModelDialectId } from '@gyshell/shared'
import { cloneMessageWithPatch } from '../llmCore/message_clone'
import type { NormalizedUsage, TargetIdentity, TurnResult } from './contracts'
import { nonEmptyString } from './guards'
import { SIDECAR_KINDS, type SidecarKind, type SidecarRedaction } from './nativeSidecar'
import { GY_TURN_META_KEY } from './turnMetaKey'

export { GY_TURN_META_KEY }

export interface GyTurnNativeRef {
  readonly sidecarId: string
  readonly kind: SidecarKind
  readonly contentHash: string
  readonly replayKey: string
  readonly redaction: SidecarRedaction
}

export interface GyTurnProvenance {
  readonly api: ModelApiType | 'unknown'
  readonly provider: string
  readonly model: string
  /** non-reversible account reference; never a credential */
  readonly account?: string
  readonly dialect?: ModelDialectId
}

/**
 * Compact per-message metadata stored inline at `additional_kwargs.gyshell_turn` (GY_TURN_META_KEY).
 * It only references native material (ids + hashes); opaque payloads live in validated sidecars.
 */
export interface GyTurnMetaV2 {
  readonly v: 2
  readonly turnId: string
  readonly messageId: string
  readonly nativeRefs?: readonly GyTurnNativeRef[]
  readonly provenance: GyTurnProvenance
  readonly targetFingerprint?: string
  readonly requestFingerprint?: string
  readonly stop?: { readonly reason: string }
  readonly usage?: NormalizedUsage
  /** false when native material is unavailable (stripped by export, unknown provenance, failed validation) */
  readonly replayable?: boolean
  /** legacy migration marker: readable reasoning kept for history only, never replayed natively */
  readonly legacy?: { readonly reasoning: 'historical' }
}

export function validateTurnMeta(value: unknown): { ok: true; meta: GyTurnMetaV2 } | { ok: false; reason: string } {
  const meta = value as any
  if (!meta || typeof meta !== 'object') return { ok: false, reason: 'not an object' }
  if (meta.v !== 2) return { ok: false, reason: 'unsupported version' }
  if (!nonEmptyString(meta.turnId) || !nonEmptyString(meta.messageId)) return { ok: false, reason: 'ids missing' }
  const provenance = meta.provenance
  if (!provenance || typeof provenance !== 'object') return { ok: false, reason: 'provenance missing' }
  if (provenance.api !== 'unknown' && !isModelApiType(provenance.api)) {
    return { ok: false, reason: 'provenance api invalid' }
  }
  if (typeof provenance.provider !== 'string' || typeof provenance.model !== 'string') {
    return { ok: false, reason: 'provenance provider/model invalid' }
  }
  if (provenance.dialect !== undefined && !isModelDialectId(provenance.dialect)) {
    return { ok: false, reason: 'provenance dialect invalid' }
  }
  if (provenance.account !== undefined && !nonEmptyString(provenance.account)) {
    return { ok: false, reason: 'provenance account invalid' }
  }
  for (const key of ['targetFingerprint', 'requestFingerprint'] as const) {
    if (meta[key] !== undefined && !nonEmptyString(meta[key])) return { ok: false, reason: `${key} invalid` }
  }
  if (meta.stop !== undefined && (!meta.stop || typeof meta.stop.reason !== 'string')) {
    return { ok: false, reason: 'stop invalid' }
  }
  if (meta.usage !== undefined) {
    if (!meta.usage || typeof meta.usage !== 'object' || Array.isArray(meta.usage)) return { ok: false, reason: 'usage invalid' }
    for (const value of Object.values(meta.usage)) {
      if (typeof value !== 'number' || !Number.isFinite(value)) return { ok: false, reason: 'usage invalid' }
    }
  }
  if (meta.replayable !== undefined && typeof meta.replayable !== 'boolean') return { ok: false, reason: 'replayable invalid' }
  if (meta.nativeRefs !== undefined) {
    if (!Array.isArray(meta.nativeRefs)) return { ok: false, reason: 'nativeRefs not an array' }
    for (const ref of meta.nativeRefs) {
      if (!ref || !nonEmptyString(ref.sidecarId) || !nonEmptyString(ref.contentHash) || !nonEmptyString(ref.replayKey)) {
        return { ok: false, reason: 'nativeRef incomplete' }
      }
      if (!(SIDECAR_KINDS as readonly string[]).includes(ref.kind)) return { ok: false, reason: 'nativeRef kind invalid' }
      if (ref.redaction !== 'opaque' && ref.redaction !== 'readable') return { ok: false, reason: 'nativeRef redaction invalid' }
    }
  }
  return { ok: true, meta: meta as GyTurnMetaV2 }
}

/** Valid metadata of a message, or null (absent or invalid metadata is treated as "no native material"). */
export function readTurnMeta(message: BaseMessage | null | undefined): GyTurnMetaV2 | null {
  const raw = (message as any)?.additional_kwargs?.[GY_TURN_META_KEY]
  if (raw === undefined) return null
  const result = validateTurnMeta(raw)
  return result.ok ? result.meta : null
}

/**
 * Returns a new message carrying a detached copy of `meta`; neither the input message nor `meta` is aliased.
 * (LangChain message constructors keep additional_kwargs objects by reference.)
 */
export function withTurnMeta(message: BaseMessage, meta: GyTurnMetaV2): BaseMessage {
  const result = validateTurnMeta(meta)
  if (!result.ok) throw new Error(`Invalid gyshell_turn metadata: ${result.reason}`)
  const detached = JSON.parse(JSON.stringify(meta)) as GyTurnMetaV2
  const additionalKwargs = { ...((message as any).additional_kwargs || {}), [GY_TURN_META_KEY]: detached }
  return cloneMessageWithPatch(message, { additionalKwargs })
}

export interface CommittedTurnInput {
  readonly messageId: string
  /** the gate's run.turnId of the call that produced the message */
  readonly turnId: string
  readonly target: Pick<TargetIdentity, 'apiType' | 'provider' | 'model' | 'dialect' | 'credentialRef' | 'targetFingerprint'>
  readonly result: Pick<TurnResult, 'requestFingerprint' | 'stop' | 'usage'>
  readonly nativeRefs?: readonly GyTurnNativeRef[]
}

/**
 * Metadata of an assistant message produced by a completed model call: who served it (provenance =
 * the serving target, account = the credential reference, never the key), the request it answered and its stop
 * reason / usage. The result is a validated, detached plain object (JSON round-trip drops undefined fields).
 */
export function buildCommittedTurnMeta(input: CommittedTurnInput): { ok: true; meta: GyTurnMetaV2 } | { ok: false; reason: string } {
  const { target, result } = input
  const draft: GyTurnMetaV2 = {
    v: 2,
    turnId: input.turnId,
    messageId: input.messageId,
    ...(input.nativeRefs && input.nativeRefs.length > 0 ? { nativeRefs: input.nativeRefs } : {}),
    provenance: {
      api: target.apiType,
      provider: target.provider,
      model: target.model,
      account: target.credentialRef,
      dialect: target.dialect
    },
    targetFingerprint: target.targetFingerprint,
    requestFingerprint: result.requestFingerprint,
    ...(result.stop && typeof result.stop.reason === 'string' ? { stop: { reason: result.stop.reason } } : {}),
    ...(result.usage ? { usage: result.usage } : {})
  }
  let detached: GyTurnMetaV2
  try {
    detached = JSON.parse(JSON.stringify(draft)) as GyTurnMetaV2
  } catch (error) {
    return { ok: false, reason: `not serializable: ${error instanceof Error ? error.message : String(error)}` }
  }
  const checked = validateTurnMeta(detached)
  return checked.ok ? { ok: true, meta: checked.meta } : checked
}

/** Export/redaction view: references stay (ids/hashes), the turn is marked non-replayable. */
export function markTurnMetaNotReplayable(meta: GyTurnMetaV2): GyTurnMetaV2 {
  return { ...meta, replayable: false }
}
