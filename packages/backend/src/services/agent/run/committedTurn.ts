import type { ModelRole } from "@gyshell/shared";
import { v4 as uuidv4 } from "uuid";
import type { ModelCallGate } from "../../model/callGate";
import type { TurnResult } from "../../model/contracts";
import {
  describeSidecarForLog,
  messageContentHash,
  type NativeSidecarRecord,
  SIDECAR_SCHEMA_VERSION,
  validateSidecarDraft,
} from "../../model/nativeSidecar";
import {
  buildCommittedTurnMeta,
  GY_TURN_META_KEY,
  type GyTurnNativeRef,
} from "../../model/turnMeta";
import type { AgentRunScope } from "./runScope";

/** Native records of one committed assistant message, before the run save that writes them. */
interface CommittedNativeRecords {
  sidecars: NativeSidecarRecord[];
  nativeRefs: GyTurnNativeRef[];
}

/**
 * Records who produced an assistant message (gyshell_turn). Metadata problems never fail the
 * turn: the message is kept without metadata and the reason is logged.
 */
export function attachCommittedTurnMeta(turn: {
  response: any;
  messageId: string;
  gate: Pick<ModelCallGate, "target">;
  role: ModelRole;
  result: TurnResult;
  sessionId: string;
  /** the open run that will save the message; undefined outside one */
  run: AgentRunScope | undefined;
}): void {
  const { response, messageId, gate, role, result, sessionId, run } = turn;
  let native: CommittedNativeRecords | null = null;
  try {
    native = buildCommittedNativeRecords(
      result,
      response,
      messageId,
      sessionId,
      run,
    );
  } catch (error) {
    console.warn(
      `[AgentService_v2] Dropped the native records of an assistant message (sessionId=${sessionId}, messageId=${messageId}): ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  let built: ReturnType<typeof buildCommittedTurnMeta>;
  try {
    built = buildCommittedTurnMeta({
      messageId,
      turnId: messageId,
      target: gate.target(role),
      result,
      nativeRefs: native?.nativeRefs,
    });
  } catch (error) {
    built = {
      ok: false,
      reason: error instanceof Error ? error.message : String(error),
    };
  }
  if (!built.ok) {
    console.warn(
      `[AgentService_v2] Assistant message kept without turn metadata (sessionId=${sessionId}, messageId=${messageId}): ${built.reason}`,
    );
    return;
  }
  response.additional_kwargs = {
    ...(response.additional_kwargs || {}),
    [GY_TURN_META_KEY]: built.meta,
  };
  // records are kept only when the metadata that references them is on the message
  if (native && run) {
    run.addPendingNativeRecords(messageId, native.sidecars);
  }
}

/**
 * Native records of an accepted turn: valid sidecar drafts become records referenced by
 * gyshell_turn.nativeRefs (an invalid draft is dropped and logged without its payload). A draft is kept only
 * when its content hash is the committed message's: the message can differ from the model's result (the loop
 * guard's tool-call review), and material bound to other content would never replay. Everything kept here
 * passes the store's validation, so the records never make the save that writes the message fail. Without a
 * physical run nothing could save them: none are made.
 */
function buildCommittedNativeRecords(
  result: TurnResult,
  committed: { content?: unknown; tool_calls?: any[] },
  messageId: string,
  sessionId: string,
  run: AgentRunScope | undefined,
): CommittedNativeRecords | null {
  if (!run) return null;
  const createdAt = Date.now();
  const sidecars: NativeSidecarRecord[] = [];
  let committedHash: string | undefined;
  for (const draft of result.sidecars ?? []) {
    const checked = validateSidecarDraft(draft);
    if (!checked.ok) {
      console.warn(
        `[AgentService_v2] Dropped a native sidecar of an assistant message (sessionId=${sessionId}, messageId=${messageId}): ${checked.reason} ${JSON.stringify(describeSidecarForLog(draft))}`,
      );
      continue;
    }
    committedHash = committedHash ?? messageContentHash(committed);
    if (draft.contentHash !== committedHash) {
      console.warn(
        `[AgentService_v2] Dropped a native sidecar of an assistant message (sessionId=${sessionId}, messageId=${messageId}): the committed message differs from the content it was produced for ${JSON.stringify(describeSidecarForLog(draft))}`,
      );
      continue;
    }
    sidecars.push({
      ...draft,
      schema: SIDECAR_SCHEMA_VERSION,
      sidecarId: uuidv4(),
      sessionId,
      turnId: messageId,
      messageId,
      createdAt,
    } as NativeSidecarRecord);
  }
  if (sidecars.length === 0) return null;
  return {
    sidecars,
    nativeRefs: sidecars.map((record) => ({
      sidecarId: record.sidecarId,
      kind: record.kind,
      contentHash: record.contentHash,
      replayKey: record.replayKey,
      redaction: record.redaction,
    })),
  };
}
