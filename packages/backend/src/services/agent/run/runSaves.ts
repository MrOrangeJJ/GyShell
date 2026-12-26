import type { ChatSession } from "../../../types";
import {
  type ChatSessionMergeOptions,
  StaleChatSessionWriteError,
} from "../../history/historyTypes";
import type { IChatHistoryRuntime } from "../../runtimeContracts";
import type { ChatSessionCatalog } from "../sessions/chatSessionCatalog";
import type { AgentRunRegistry } from "./runScope";

export interface RunSavesPorts {
  chatHistoryService: Pick<IChatHistoryRuntime, "saveRuntimeSession">;
  runs: Pick<AgentRunRegistry, "find">;
  sessions: Pick<ChatSessionCatalog, "isDeleted">;
}

/** Saves of a running run, fenced by the revision it claimed. */
export class RunSaves {
  constructor(private readonly ports: RunSavesPorts) {}

  /**
   * Run saves (end of run, abort save, in-run compaction commit). A session deleted in this process is not written
   * again. A claimed run writes only while its claim is the session's current revision: after a rollback, or once a
   * newer run claimed the session, the save is dropped. A dropped save is logged, not reported in the chat; it returns
   * false.
   */
  saveRunChatSession(
    physicalRunId: string | undefined,
    session: ChatSession,
    rawSession?: ChatSession,
  ): boolean {
    const run = this.ports.runs.find(physicalRunId);
    if (this.ports.sessions.isDeleted(session.id)) {
      console.warn(
        `[AgentService_v2] Dropped a run save for a deleted session (sessionId=${session.id}).`,
      );
      run?.dropPendingNativeRecords();
      return false;
    }
    const claim = run?.revisionClaim;
    const pending = run?.takeSavedNativeRecords(
      session.id,
      rawSession ?? session,
    );
    const options: ChatSessionMergeOptions = {
      ...(claim && claim.sessionId === session.id
        ? { expectedRevision: claim.revision }
        : {}),
      ...(pending ? { nativeRecords: pending.records } : {}),
    };
    try {
      this.ports.chatHistoryService.saveRuntimeSession(
        session,
        rawSession,
        Object.keys(options).length > 0 ? options : undefined,
      );
      pending?.commit();
      return true;
    } catch (error) {
      if (!(error instanceof StaleChatSessionWriteError)) throw error;
      // a superseded run never writes again: its pending records go with it
      run?.dropPendingNativeRecords();
      console.warn(
        `[AgentService_v2] Dropped a save from a superseded run (sessionId=${session.id}): ${error.message}`,
      );
      return false;
    }
  }
}
