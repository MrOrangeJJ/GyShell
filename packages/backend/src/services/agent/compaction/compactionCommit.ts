import type { BaseMessage } from "@langchain/core/messages";
import { v4 as uuidv4 } from "uuid";
import type { IChatHistoryRuntime } from "../../runtimeContracts";
import type { AgentEventSink } from "../agentPorts";
import type { SessionModelBindings } from "../modelBindings";
import type { RunSaves } from "../run/runSaves";
import type { AgentRunRegistry } from "../run/runScope";
import type { SessionTranscript } from "../run/sessionTranscript";
import {
  type CompactionCandidate,
  materializeBoundedCompactionRuntime,
} from "./compactionCandidate";

export interface CompactionCommitPorts {
  chatHistoryService: Pick<IChatHistoryRuntime, "loadRuntimeSession">;
  modelBindings: Pick<
    SessionModelBindings,
    "getPrimaryModelMaxTokensForSession"
  >;
  transcript: Pick<
    SessionTranscript,
    "buildRawChatSessionFromMessages" | "updateSessionFromMessages"
  >;
  runSaves: Pick<RunSaves, "saveRunChatSession">;
  runs: Pick<AgentRunRegistry, "find">;
  events: AgentEventSink;
}

/** What a compaction attempt leaves the caller to continue with. */
export interface CompactionResult {
  changed: boolean;
  messages: BaseMessage[];
}

/**
 * Commits a compaction in one synchronous step: the full history is saved (fenced by the run's claim), the chat view
 * gets its boundary, and the run remembers the bounded history until its checkpoint holds it.
 */
export class CompactionCommit {
  constructor(private readonly ports: CompactionCommitPorts) {}

  commitCompactionCandidate(
    sessionId: string,
    candidate: CompactionCandidate,
    compactionMessageId: string,
    physicalRunId?: string,
  ): CompactionResult {
    const runtimeMessages = materializeBoundedCompactionRuntime(
      candidate.messages,
      candidate.summaryMessageBackendId,
    );
    const session = this.ports.chatHistoryService.loadRuntimeSession(
      sessionId,
    ) || {
      id: sessionId,
      title: "New Session",
      messages: new Map(),
      lastCheckpointOffset: 0,
      lastProfileMaxTokens:
        this.ports.modelBindings.getPrimaryModelMaxTokensForSession(sessionId),
    };
    const rawSession = this.ports.transcript.buildRawChatSessionFromMessages(
      session,
      candidate.messages,
      this.ports.modelBindings.getPrimaryModelMaxTokensForSession(sessionId),
    );
    this.ports.transcript.updateSessionFromMessages(
      session,
      candidate.messages,
      this.ports.modelBindings.getPrimaryModelMaxTokensForSession(sessionId),
    );
    // Persist every message produced before the cut before physically dropping
    // it from graph state. The append-preserving transcript remains available
    // for export/rollback while subsequent graph nodes retain only the latest
    // summary marker and tail.
    this.ports.runSaves.saveRunChatSession(physicalRunId, session, rawSession);

    console.log(
      `[TokenManager] ${candidate.logLabel} inserted summary at index=${candidate.insertionIndex} and bounded runtime history to ${runtimeMessages.length} messages (sessionId=${sessionId}).`,
    );
    this.ports.events.sendEvent(sessionId, {
      messageId: uuidv4(),
      type: "compaction_boundary",
      boundaryTargetMessageId: candidate.boundaryTargetMessageId,
      boundaryPreviousMessageId: candidate.boundaryPreviousMessageId,
      summaryMessageId: candidate.summaryMessageBackendId,
      protectedNormalRounds: candidate.protectedNormalRounds,
    });
    const run = this.ports.runs.find(physicalRunId);
    if (run) {
      run.committedCompaction = {
        sessionId,
        summaryMessageBackendId: candidate.summaryMessageBackendId,
        messages: [...runtimeMessages],
      };
    }
    finishCompactionProgress(this.ports.events, sessionId, compactionMessageId);
    return { changed: true, messages: runtimeMessages };
  }
}

/** Opens the chat's compaction progress row and returns its message id. */
export function startCompactionProgress(
  events: AgentEventSink,
  sessionId: string,
): string {
  const compactionMessageId = uuidv4();
  events.sendEvent(sessionId, {
    messageId: compactionMessageId,
    type: "sub_tool_started",
    title: "Compaction...",
    level: "info",
  });
  return compactionMessageId;
}

export function finishCompactionProgress(
  events: AgentEventSink,
  sessionId: string,
  compactionMessageId: string,
): void {
  events.sendEvent(sessionId, {
    messageId: compactionMessageId,
    type: "sub_tool_finished",
  });
}
