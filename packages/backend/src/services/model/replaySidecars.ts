import type { BaseMessage } from '@langchain/core/messages'
import type { NativeSidecarRecord } from './nativeSidecar'
import { readTurnMeta } from './turnMeta'

/**
 * Sidecar lookup of one request. A request may offer the gate exactly the records
 * its assistant messages reference in their own gyshell_turn.nativeRefs: a record stored under another message, a
 * record no message references, and the references of a message marked not replayable are never offered. Which of
 * the offered records are actually sent is decided by the target's registration (projectReplay: same replay key,
 * request prefix and content).
 */

function persistedMessageId(message: BaseMessage): string | undefined {
  const value = (message as { additional_kwargs?: Record<string, unknown> }).additional_kwargs?._gyshellMessageId
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

/** Referenced sidecar ids by persisted message id (assistant messages whose metadata names that same message). */
export function referencedSidecarIds(messages: readonly BaseMessage[]): Map<string, Set<string>> {
  const referenced = new Map<string, Set<string>>()
  for (const message of messages) {
    if (message.getType() !== 'ai') continue
    const messageId = persistedMessageId(message)
    const meta = readTurnMeta(message)
    if (!messageId || !meta || meta.messageId !== messageId || meta.replayable === false) continue
    const ids = new Set((meta.nativeRefs ?? []).map((ref) => ref.sidecarId))
    if (ids.size > 0) referenced.set(messageId, ids)
  }
  return referenced
}

export interface ReplaySidecarSources {
  /** records not written to the store yet (turns committed by the running run), by message id */
  readonly pending?: ReadonlyMap<string, { readonly sidecars: readonly NativeSidecarRecord[] }>
  /** stored records of the given messages (the store validates them on read) */
  readonly loadStored?: (messageIds: string[]) => readonly NativeSidecarRecord[]
}

/**
 * The referenced records of a request's messages: pending records first (a turn of the running run is stored only
 * when the run saves), then stored records for the references still missing. Each record is offered once.
 */
export function collectReplaySidecars(messages: readonly BaseMessage[], sources: ReplaySidecarSources): NativeSidecarRecord[] {
  const referenced = referencedSidecarIds(messages)
  if (referenced.size === 0) return []
  const found = new Map<string, NativeSidecarRecord>()
  const accept = (record: NativeSidecarRecord | null | undefined) => {
    if (!record || found.has(record.sidecarId)) return
    if (referenced.get(record.messageId)?.has(record.sidecarId)) found.set(record.sidecarId, record)
  }
  for (const messageId of referenced.keys()) {
    for (const record of sources.pending?.get(messageId)?.sidecars ?? []) accept(record)
  }
  const missing = [...referenced]
    .filter(([, ids]) => [...ids].some((id) => !found.has(id)))
    .map(([messageId]) => messageId)
  if (missing.length > 0 && sources.loadStored) {
    for (const record of sources.loadStored(missing)) accept(record)
  }
  return [...found.values()]
}
