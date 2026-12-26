import {
  type BaseMessage,
  mapStoredMessagesToChatMessages,
} from "@langchain/core/messages";
import { v4 as uuidv4 } from "uuid";
import type { BackendSettings, ChatSession } from "../../../types";
import { resolveRunExperimentalFlags } from "../../AgentHelper/utils/experimental_flags";
import {
  expireUnbackedStoredCommandOutputEnvelopes,
  sanitizeStoredMessagesForChatRuntime,
} from "../../AgentHelper/utils/model_messages";
import { extractErrorDetails } from "../../AgentHelper/utils/runtime";
import type { StartTaskInput, StartTaskMode } from "../../Gateway/types";
import { isAbortError } from "../../llmCore/error_predicates";
import type { IChatHistoryRuntime } from "../../runtimeContracts";
import type { AgentEventSink } from "../agentPorts";
import type { AgentSettingsState } from "../agentSettingsState";
import type { AgentGraph } from "../graph/agentGraph";
import type { AgentGraphState } from "../graph/graphState";
import type {
  SessionModelBinding,
  SessionModelBindings,
} from "../modelBindings";
import type { ModelInputSources } from "../modelInputSources";
import { requireAgentSessionId } from "../sessionIds";
import type { ChatSessionCatalog } from "../sessions/chatSessionCatalog";
import type { CheckpointRecovery } from "./checkpointRecovery";
import type { RunSaves } from "./runSaves";
import type { AgentRunRegistry, AgentRunScope } from "./runScope";
import type { SelfCorrectionAudits } from "./selfCorrectionAudits";
import type { SessionTranscript } from "./sessionTranscript";

export interface AgentRunnerPorts {
  settings: Pick<AgentSettingsState, "current">;
  sessions: Pick<ChatSessionCatalog, "refuseRunOfDeletedChat">;
  modelBindings: Pick<SessionModelBindings, "ensureSessionModelBinding">;
  selfCorrection: Pick<SelfCorrectionAudits, "clearSession">;
  runs: Pick<AgentRunRegistry, "open" | "bindAgentRun" | "close">;
  chatHistoryService: Pick<
    IChatHistoryRuntime,
    "claimSessionRevision" | "loadRuntimeSession"
  >;
  modelInput: Pick<ModelInputSources, "getCommandOutputBackingSource">;
  graph: Pick<AgentGraph, "invoke" | "clearCheckpoint">;
  transcript: Pick<
    SessionTranscript,
    "buildRawChatSessionFromMessages" | "updateSessionFromMessages"
  >;
  runSaves: Pick<RunSaves, "saveRunChatSession">;
  checkpointRecovery: Pick<CheckpointRecovery, "trySaveSessionFromCheckpoint">;
  events: AgentEventSink;
}

/** The transcript a run starts from. */
interface RunHistory {
  /** null: the session is not stored yet */
  loadedSession: ChatSession | null;
  messages: BaseMessage[];
}

/** One physical run from admission to cleanup. */
export class AgentRunner {
  constructor(private readonly ports: AgentRunnerPorts) {}

  async run(
    context: any,
    input: StartTaskInput,
    signal: AbortSignal,
    startMode: StartTaskMode,
  ): Promise<void> {
    const sessionId = requireAgentSessionId(context?.sessionId);
    const sessionBinding = this.admitRun(
      sessionId,
      String(context.lockedProfileId || ""),
    );

    const run = this.ports.runs.open({
      // A logical agentRunId can span inserted restarts. Partial model output is
      // owned by one physical graph invocation, so it needs a fresh identity.
      physicalRunId: uuidv4(),
      sessionId,
      agentRunId: readAgentRunId(context),
    });
    let graphStarted = false;
    try {
      const history = this.loadRunHistory(run);
      const initialState: Partial<AgentGraphState> = {
        messages: [...history.messages],
        sessionId,
        physicalRunId: run.physicalRunId,
        startup_input: input,
        startup_mode: startMode,
        ...readRunFlags(context, this.ports.settings.current),
      };

      // registered only once the run starts: an early failure leaves no stale active run behind
      this.ports.runs.bindAgentRun(run);
      graphStarted = true;
      await this.executeRun(
        run,
        history.loadedSession,
        initialState,
        sessionBinding.globalMaxTokens,
        signal,
      );
    } finally {
      // the one place a run's state is dropped, however it ended
      this.ports.runs.close(run);
      if (graphStarted) {
        this.ports.selfCorrection.clearSession(sessionId);
        await this.ports.graph.clearCheckpoint(sessionId);
      }
    }
  }

  /** The models the run works with. A run that must not start is explained in the chat, and throws. */
  private admitRun(
    sessionId: string,
    lockedProfileId: string,
  ): SessionModelBinding {
    const deletedChatError =
      this.ports.sessions.refuseRunOfDeletedChat(sessionId);
    if (deletedChatError) {
      this.reportRunStartFailure(sessionId, deletedChatError);
      throw deletedChatError;
    }
    if (!lockedProfileId) {
      // the gateway locks a chat to the active profile, which settings only leave empty when there is no profile
      const noProfileError = new Error(
        "No model profile is set up. Add a model and a profile in Settings > Model.",
      );
      this.reportRunStartFailure(sessionId, noProfileError);
      throw noProfileError;
    }
    this.ports.selfCorrection.clearSession(sessionId);
    try {
      return this.ports.modelBindings.ensureSessionModelBinding(
        sessionId,
        lockedProfileId,
      );
    } catch (error) {
      this.reportRunStartFailure(sessionId, error);
      throw error;
    }
  }

  private loadRunHistory(run: AgentRunScope): RunHistory {
    const { sessionId } = run;
    try {
      // Claim the transcript before reading it: this run's saves are fenced by the claimed revision.
      this.claimRunRevision(run);
      const loadedSession =
        this.ports.chatHistoryService.loadRuntimeSession(sessionId);
      if (!loadedSession) return { loadedSession, messages: [] };

      const storedMessages = Array.from(loadedSession.messages.values());
      const sanitizedStoredMessages = sanitizeStoredMessagesForChatRuntime(
        storedMessages as any[],
      );
      if (sanitizedStoredMessages.removedCount > 0) {
        console.warn(
          `[AgentService_v2] Dropped ${sanitizedStoredMessages.removedCount} invalid stored message(s) ` +
            `before restoring session history (sessionId=${sessionId}).`,
        );
      }
      expireUnbackedStoredCommandOutputEnvelopes(
        sanitizedStoredMessages.messages as any[],
        this.ports.modelInput.getCommandOutputBackingSource,
      );
      return {
        loadedSession,
        messages: mapStoredMessagesToChatMessages(
          sanitizedStoredMessages.messages as any[],
        ),
      };
    } catch (error) {
      this.reportRunStartFailure(sessionId, error);
      throw error;
    }
  }

  /**
   * Claims a new transcript revision for a starting run and records it as the run's claim (write fencing). A revision
   * that is not a non-negative safe integer is not recorded; that run's saves are unfenced.
   */
  private claimRunRevision(run: AgentRunScope): void {
    const { sessionId } = run;
    const revision =
      this.ports.chatHistoryService.claimSessionRevision(sessionId);
    if (Number.isSafeInteger(revision) && revision >= 0) {
      run.revisionClaim = { sessionId, revision };
    }
  }

  /** Runs the graph and saves its history: the final one, or what a stop or a failure left in the checkpoint. */
  private async executeRun(
    run: AgentRunScope,
    loadedSession: ChatSession | null,
    initialState: Partial<AgentGraphState>,
    maxTokens: number,
    signal: AbortSignal,
  ): Promise<void> {
    const { sessionId, physicalRunId } = run;
    try {
      const result = await this.ports.graph.invoke(initialState, {
        sessionId,
        signal,
      });

      if (result && result.messages) {
        const finalMessages = result.messages as BaseMessage[];
        const sessionToSave = loadedSession || {
          id: sessionId,
          title: "New Session",
          messages: new Map(),
          lastCheckpointOffset: 0,
          lastProfileMaxTokens: maxTokens,
        };
        const { transcript, runSaves } = this.ports;
        const rawSession = transcript.buildRawChatSessionFromMessages(
          sessionToSave,
          finalMessages,
          maxTokens,
        );
        transcript.updateSessionFromMessages(
          sessionToSave,
          finalMessages,
          maxTokens,
        );
        runSaves.saveRunChatSession(physicalRunId, sessionToSave, rawSession);
      }
    } catch (err: any) {
      const isAbort = isAbortError(err);

      // For any stop path or internal failure, try to save all history in the current Checkpoint.
      await this.ports.checkpointRecovery.trySaveSessionFromCheckpoint(
        sessionId,
        physicalRunId,
      );

      if (isAbort) {
        console.log(
          `[AgentService_v2] Run abort trigger received (sessionId=${sessionId}).`,
        );
        return;
      }

      console.error(
        `[AgentService_v2] Run task failed (sessionId=${sessionId}):`,
        err,
      );
      // Broadcast with full details
      this.ports.events.sendEvent(sessionId, {
        type: "error",
        message: err.message || String(err),
        details: extractErrorDetails(err),
      });

      throw err; // Throw to Gateway for UI notification
    }
  }

  /**
   * Tells the chat why its run could not start: the run's own error handling is not reached yet, and the gateway only
   * logs a run failure. The caller throws the error. A report that fails itself is logged with the error, so the
   * error still reaches the caller.
   */
  private reportRunStartFailure(sessionId: string, error: any): void {
    try {
      this.ports.events.sendEvent(sessionId, {
        type: "error",
        message: error?.message || String(error),
        details: extractErrorDetails(error),
      });
    } catch (reportError) {
      console.error(
        `[AgentService_v2] Could not show in chat ${sessionId} why its run did not start:`,
        error,
        reportError,
      );
    }
  }
}

/** The logical agent run the gateway started this run for; the gateway's run id without one. */
function readAgentRunId(context: any): string | undefined {
  const { agentRunId, runId } = context?.metadata ?? {};
  if (typeof agentRunId === "string") return agentRunId;
  return typeof runId === "string" ? runId : undefined;
}

/** The experimental flags of the run, fixed for its whole length. */
function readRunFlags(context: any, settings: BackendSettings | null) {
  const flags = resolveRunExperimentalFlags(context, settings);
  return {
    runtimeThinkingCorrectionEnabled: flags.runtimeThinkingCorrectionEnabled,
    loopGuardEnabled: flags.loopGuardEnabled,
    taskFinishGuardEnabled: flags.taskFinishGuardEnabled,
    firstTurnThinkingModelEnabled: flags.firstTurnThinkingModelEnabled,
    execCommandActionModelEnabled: flags.execCommandActionModelEnabled,
    writeStdinActionModelEnabled: flags.writeStdinActionModelEnabled,
  };
}
