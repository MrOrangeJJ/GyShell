import type { BaseMessage } from "@langchain/core/messages";
import { TokenManager } from "../../AgentHelper/TokenManager";
import type { IChatHistoryRuntime } from "../../runtimeContracts";
import type { AgentGraph } from "../graph/agentGraph";
import type { AgentGraphState } from "../graph/graphState";
import { getBaseMessageBackendId } from "../messageIds";
import type { SessionModelBindings } from "../modelBindings";
import type { RunSaves } from "./runSaves";
import type { AgentRunRegistry, AgentRunScope } from "./runScope";
import type { SessionTranscript } from "./sessionTranscript";

export interface CheckpointRecoveryPorts {
  graph: Pick<AgentGraph, "getState">;
  runs: Pick<AgentRunRegistry, "find">;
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
}

/** Saves what a stopped or failed run left behind. */
export class CheckpointRecovery {
  constructor(private readonly ports: CheckpointRecoveryPorts) {}

  async trySaveSessionFromCheckpoint(
    sessionId: string,
    physicalRunId: unknown,
  ): Promise<void> {
    const run = this.ports.runs.find(physicalRunId);
    try {
      const channels = await this.readCheckpointChannels(sessionId, run);
      const messages = recoverMessages(sessionId, channels, run);
      if (messages.length === 0) return;

      const { modelBindings, transcript, runSaves } = this.ports;
      const session = this.ports.chatHistoryService.loadRuntimeSession(
        sessionId,
      ) || {
        id: sessionId,
        title: "New Session",
        messages: new Map(),
        lastCheckpointOffset: 0,
        lastProfileMaxTokens:
          modelBindings.getPrimaryModelMaxTokensForSession(sessionId),
      };
      const rawSession = transcript.buildRawChatSessionFromMessages(
        session,
        messages,
        modelBindings.getPrimaryModelMaxTokensForSession(sessionId),
      );
      transcript.updateSessionFromMessages(
        session,
        messages,
        modelBindings.getPrimaryModelMaxTokensForSession(sessionId),
      );
      runSaves.saveRunChatSession(run?.physicalRunId, session, rawSession);
      if (run) {
        run.abortedMessages = null;
        run.committedCompaction = null;
      }
    } catch (error) {
      console.warn(
        "[AgentService_v2] Failed to save session from checkpoint:",
        error,
      );
    }
  }

  /** An unreadable checkpoint is fatal, unless the run committed a compaction to recover from. */
  private async readCheckpointChannels(
    sessionId: string,
    run: AgentRunScope | undefined,
  ): Promise<Partial<AgentGraphState> | undefined> {
    try {
      const snapshot = await this.ports.graph.getState(sessionId);
      return snapshot?.values;
    } catch (error) {
      if (!run?.committedCompaction) throw error;
      console.warn(
        "[AgentService_v2] Failed to read checkpoint; recovering the committed in-node compaction snapshot.",
        error,
      );
      return undefined;
    }
  }
}

/** The checkpoint's messages, completed with what the run holds that the checkpoint does not. */
function recoverMessages(
  sessionId: string,
  channels: Partial<AgentGraphState> | undefined,
  run: AgentRunScope | undefined,
): BaseMessage[] {
  let messages: BaseMessage[] = Array.isArray(channels?.messages)
    ? channels.messages
    : [];

  const committedCompaction = run?.committedCompaction;
  if (
    committedCompaction?.sessionId === sessionId &&
    !messages.some(
      (message) =>
        TokenManager.hasLastCompactionFlag(message) &&
        getBaseMessageBackendId(message) ===
          committedCompaction.summaryMessageBackendId,
    )
  ) {
    messages = [...committedCompaction.messages];
  }

  const pendingToolSupplementMessages = channels?.pendingToolSupplementMessages;
  if (
    Array.isArray(pendingToolSupplementMessages) &&
    pendingToolSupplementMessages.length > 0
  ) {
    // A stop can land after a tool result was committed but before image
    // bridge/supplement messages were flushed. Persist both; the history
    // reconciler will keep all tool results before these supplements.
    messages = [...messages, ...pendingToolSupplementMessages];
  }

  const abortedMessages = run?.abortedMessages;
  if (abortedMessages && abortedMessages.length > 0) {
    console.log(
      `[AgentService_v2] Appending ${abortedMessages.length} interrupted message(s) for this physical run to history.`,
    );
    messages = [...messages, ...abortedMessages];
  }
  return messages;
}
