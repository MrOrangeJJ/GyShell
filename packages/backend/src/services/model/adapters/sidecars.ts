import type { BaseMessage } from '@langchain/core/messages'
import type { NativeReplayEntry, PreparedRequest, ReplayProjection } from '../contracts'
import {
  checkSidecarReplay,
  messageContentHash,
  validateSidecarDraft,
  type NativeSidecarDraft,
  type NativeSidecarRecord,
  type SidecarBody,
  type SidecarKind,
  type SidecarRedaction
} from '../nativeSidecar'
import { computePrefixDigests } from '../prepareForTarget'
import { ToolIdentityMap } from '../toolIdentityMap'

/** How the adapters bind native material to a response (sidecar drafts) and send it back (projectReplay). */

/**
 * The draft of `body` for the response to this request: bound to the target, the whole request and the response
 * message's content. Null when the draft is invalid.
 */
export function draftSidecar(
  prepared: PreparedRequest,
  body: SidecarBody,
  message: { content?: unknown; tool_calls?: ReadonlyArray<any> },
  redaction: SidecarRedaction
): NativeSidecarDraft | null {
  const draft: NativeSidecarDraft = {
    ...body,
    targetFingerprint: prepared.target.targetFingerprint,
    replayKey: prepared.replayKey,
    prefixDigest: computePrefixDigests(prepared)[prepared.messages.length],
    contentHash: messageContentHash(message),
    redaction
  }
  return validateSidecarDraft(draft).ok ? draft : null
}

type SidecarRecordOf<K extends SidecarKind> = Extract<NativeSidecarRecord, { readonly kind: K }>

/** What an adapter replays, and when. */
export interface SidecarReplayRules<K extends SidecarKind> {
  /** the one sidecar kind the adapter replays; every other kind is skipped as `kind` */
  readonly kind: K
  /** false when this call may not replay at all: every candidate is skipped (as `capability`, unless a `duplicate`) */
  readonly usable?: boolean
  /** the projected assistant message in application identities (what a sidecar's contentHash was computed over) */
  appIdentityView(message: BaseMessage, map: ToolIdentityMap): { content: unknown; tool_calls: unknown[] }
  /** whether the stored material fits the message as it is projected now (a throw counts as not fitting) */
  fits(sidecar: SidecarRecordOf<K>, message: BaseMessage): boolean
}

/**
 * The request with stored material attached to its assistant messages. A sidecar is sent again only when its message
 * is an assistant message of this request, it is the message's only sidecar of the adapter's kind, the call may
 * replay, the binding matches (checkSidecarReplay: target, replay key, request prefix up to the message, content in
 * application identities) and it fits the message. Every other sidecar is skipped with the first rule it failed.
 */
export function projectSidecarReplay<K extends SidecarKind>(
  prepared: PreparedRequest,
  sidecars: readonly NativeSidecarRecord[],
  rules: SidecarReplayRules<K>
): ReplayProjection {
  const skipped: Array<{ sidecarId: string; reason: string }> = []
  const skip = (sidecar: NativeSidecarRecord, reason: string) => skipped.push({ sidecarId: String(sidecar?.sidecarId), reason })
  const assistantIndex = new Map<string, number>()
  prepared.messageIds.forEach((id, index) => {
    if (id !== undefined && prepared.messages[index]?.getType() === 'ai') assistantIndex.set(id, index)
  })
  const candidates = new Map<number, SidecarRecordOf<K>[]>()
  for (const sidecar of sidecars) {
    if (sidecar?.kind !== rules.kind) {
      skip(sidecar, 'kind')
      continue
    }
    const index = assistantIndex.get(sidecar.messageId)
    if (index === undefined) {
      skip(sidecar, 'unmatched')
      continue
    }
    candidates.set(index, [...(candidates.get(index) ?? []), sidecar as SidecarRecordOf<K>])
  }

  const entries: NativeReplayEntry[] = []
  let digests: string[] | null = null
  let map: ToolIdentityMap | null = null
  for (const [index, group] of candidates) {
    if (group.length > 1) {
      for (const sidecar of group) skip(sidecar, 'duplicate')
      continue
    }
    const sidecar = group[0]
    if (rules.usable === false) {
      skip(sidecar, 'capability')
      continue
    }
    const message = prepared.messages[index]
    try {
      digests = digests ?? computePrefixDigests(prepared)
      map = map ?? ToolIdentityMap.fromSnapshot(prepared.toolMap)
      const decision = checkSidecarReplay(sidecar, {
        target: prepared.target,
        prefixDigest: digests[index],
        contentHash: messageContentHash(rules.appIdentityView(message, map))
      })
      if (!decision.replay) {
        skip(sidecar, decision.reason)
        continue
      }
      if (!rules.fits(sidecar, message)) {
        skip(sidecar, 'structure')
        continue
      }
    } catch {
      // a message the projection cannot express replays nothing; the request itself reports the content error
      skip(sidecar, 'structure')
      continue
    }
    const body = { kind: sidecar.kind, payload: sidecar.payload } as SidecarBody
    entries.push({ messageIndex: index, sidecarId: sidecar.sidecarId, body })
  }
  return { prepared: { ...prepared, nativeReplay: entries }, injected: entries.length, skipped }
}
