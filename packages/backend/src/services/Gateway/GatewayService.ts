import { v4 as uuidv4 } from "uuid";
import { EventEmitter } from "events";
import {
  clipToOneLine,
  describeTerminalInput,
  readOpaqueNonBlankWellFormedString,
  revealHiddenCharacters,
  type PendingApprovalDescription,
} from "@gyshell/shared";
import type {
  IGatewayRuntime,
  GatewayEvent,
  GatewayEventType,
  SessionContext,
  IClientTransport,
  RunOutcome,
  StartTaskOptions,
  StartTaskInput,
  GatewaySessionMetadata,
  GatewaySessionSnapshot,
  GatewaySessionSummary,
} from "./types";
import type { UIHistoryService } from "../UIHistoryService";
import type { UIUpdateAction } from "../../types/ui-chat";
import type {
  IAgentRuntime,
  ICommandPolicyRuntime,
  IGatewayTerminalRuntime,
  IMcpRuntime,
  ISettingsRuntime,
} from "../runtimeContracts";
import { getRunExperimentalFlagsFromSettings } from "../AgentHelper/utils/experimental_flags";
import {
  type QueuedAgentInsertion,
  type QueuedAgentInsertionInput,
  type RunBackgroundExecCommand,
  type RunBackgroundExecCommandInput,
  type RunBackgroundFileTransfer,
  type RunBackgroundFileTransferInput,
} from "../AgentHelper/queuedInsertions";
import { messagesOfLastRun } from "./runMessages";
import { TransportHub } from "./TransportHub";

type QueuedInsertionWaiterEntry = {
  sessionId: string;
  resolve: (available: boolean) => void;
  cleanup: () => void;
};

export interface GatewayRunStateSnapshot {
  activeSessionIds: string[];
  activeCount: number;
}

type GatewayRunStateListener = (snapshot: GatewayRunStateSnapshot) => void;

/** How long a question to the user stays open; an approval nobody answers is a refusal. */
const FEEDBACK_TIMEOUT_MS = 120_000;
/** A call may ask to be allowed, and later be told to skip its wait: both under the call's id, never one for the other. */
const approvalOf = (messageId: string): string => `approval:${messageId}`;
const feedbackOf = (messageId: string): string => `feedback:${messageId}`;

const readGatewaySessionId = (value: unknown): string | undefined =>
  readOpaqueNonBlankWellFormedString(value);

const requireGatewaySessionId = (value: unknown): string => {
  const sessionId = readGatewaySessionId(value);
  if (sessionId === undefined) {
    throw new Error("Session id is required.");
  }
  return sessionId;
};

const requireGatewaySessionIds = (value: unknown): string[] => {
  if (!Array.isArray(value)) {
    throw new Error("Session ids must be an array.");
  }
  const sessionIds: string[] = [];
  for (const candidate of value) {
    sessionIds.push(requireGatewaySessionId(candidate));
  }
  return Array.from(new Set(sessionIds));
};

export class GatewayService extends EventEmitter implements IGatewayRuntime {
  private sessions: Map<string, SessionContext> = new Map();
  private eventBus: EventEmitter = new EventEmitter();
  private feedbackBus: EventEmitter = new EventEmitter();
  private feedbackCache: Map<string, any> = new Map();
  private transportHub: TransportHub = new TransportHub();
  private queuedInsertionsByAgentRun: Map<string, QueuedAgentInsertion[]> =
    new Map();
  private queuedInsertionWaitersByAgentRun: Map<
    string,
    Set<QueuedInsertionWaiterEntry>
  > = new Map();
  private backgroundExecCommandsByAgentRun: Map<
    string,
    Map<string, RunBackgroundExecCommand>
  > = new Map();
  private backgroundFileTransfersByAgentRun: Map<
    string,
    Map<string, RunBackgroundFileTransfer>
  > = new Map();
  private runStateListeners: Set<GatewayRunStateListener> = new Set();
  private registeredRendererSessionOwners: Map<string, Set<string>> = new Map();
  /** Tombstones: chats a delete here started (still in flight, or finished). A tombstoned chat admits no run. */
  private deletedSessionIds: Set<string> = new Set();
  /** Deletes of each chat started here and not ended yet: the chat stays tombstoned while any is in flight. */
  private deletesInFlightBySessionId: Map<string, number> = new Map();
  /**
   * Chats a delete here finished: a delete of one that fails afterwards does not take its tombstone back, and their
   * events are dropped (recorded, they would store a UI history again).
   */
  private deleteFinishedSessionIds: Set<string> = new Set();
  private uiRevision = 0;
  private sessionUiRevisionById: Map<string, number> = new Map();
  private lastRunStateKey = "";

  constructor(
    private terminalService: IGatewayTerminalRuntime,
    private agentService: IAgentRuntime,
    private uiHistoryService: UIHistoryService,
    private commandPolicyService: ICommandPolicyRuntime,
    private settingsService: ISettingsRuntime,
    private mcpToolService: IMcpRuntime,
  ) {
    super();

    this.uiRevision = this.uiHistoryService.getMaxUiRevision();
    this.uiHistoryService.getAllSessionSummaries().forEach((summary) => {
      this.sessionUiRevisionById.set(
        summary.id,
        Math.max(0, Math.floor(summary.uiRevision || 0)),
      );
    });

    this.terminalService.setRawEventPublisher((channel, data) =>
      this.broadcastRaw(channel, data),
    );
    this.agentService.setEventPublisher((sessionId, event) => {
      this.broadcast({
        type: "agent:event",
        sessionId,
        payload: event,
      });
    });
    this.agentService.setFeedbackWaiter((messageId, timeoutMs, signal) =>
      this.waitForFeedback(messageId, timeoutMs, signal),
    );
    this.agentService.setQueuedInsertionProvider?.((sessionId, agentRunId) =>
      this.peekQueuedInsertions(sessionId, agentRunId),
    );
    this.agentService.setQueuedInsertionAcknowledger?.(
      (sessionId, agentRunId, itemIds) =>
        this.acknowledgeQueuedInsertions(sessionId, agentRunId, itemIds),
    );
    this.agentService.setQueuedInsertionAvailabilityWaiter?.(
      (sessionId, agentRunId, signal) =>
        this.waitForQueuedInsertion(sessionId, agentRunId, signal),
    );
    this.agentService.setQueuedInsertionEnqueuer?.((sessionId, insertion) =>
      this.enqueueQueuedInsertion(sessionId, insertion),
    );
    this.agentService.setBackgroundExecCommandRegistrar?.(
      (sessionId, command) =>
        this.registerBackgroundExecCommand(sessionId, command),
    );
    this.agentService.setBackgroundExecCommandCompleter?.(
      (sessionId, command) =>
        this.completeBackgroundExecCommand(sessionId, command),
    );
    this.agentService.setUnfinishedBackgroundExecCommandProvider?.(
      (sessionId, agentRunId) =>
        this.consumeUnfinishedBackgroundExecCommands(sessionId, agentRunId),
    );
    this.agentService.setBackgroundFileTransferRegistrar?.(
      (sessionId, transfer) =>
        this.registerBackgroundFileTransfer(sessionId, transfer),
    );
    this.agentService.setBackgroundFileTransferCompleter?.(
      (sessionId, transfer) =>
        this.completeBackgroundFileTransfer(sessionId, transfer),
    );
    this.agentService.setUnfinishedBackgroundFileTransferProvider?.(
      (sessionId, agentRunId) =>
        this.consumeUnfinishedBackgroundFileTransfers(sessionId, agentRunId),
    );
    this.commandPolicyService.setFeedbackWaiter(
      (messageId, timeoutMs, signal) =>
        this.waitForAnswer(approvalOf(messageId), timeoutMs, signal),
    );

    this.setupInternalSubscriptions();
    this.setupServiceSubscriptions();
  }

  public registerTransport(transport: IClientTransport) {
    this.transportHub.register(transport);
  }

  public unregisterTransport(transportId: string) {
    this.transportHub.unregister(transportId);
  }

  public onRunStateChanged(listener: GatewayRunStateListener): () => void {
    this.runStateListeners.add(listener);
    listener(this.getRunStateSnapshot());
    return () => this.runStateListeners.delete(listener);
  }

  private setupServiceSubscriptions() {
    // MCP tool status updates
    this.mcpToolService.on("updated", (summary) => {
      this.transportHub.send("tools:mcpUpdated", summary);
    });
  }

  private setupInternalSubscriptions() {
    // UIHistoryService subscribes to all agent events for persistence
    this.subscribe("agent:event", (event) => {
      const sessionId = readGatewaySessionId(event.sessionId);
      // a chat whose delete is in flight is still recorded (its stopped run's end included): the delete may fail and
      // keep it, and it removes what was recorded
      if (
        sessionId === undefined ||
        this.deleteFinishedSessionIds.has(sessionId)
      ) {
        return;
      }
      const actions = this.uiHistoryService.recordEvent(
        sessionId,
        event.payload,
      );

      // 1. Send processed UI Actions (for core UI like message list)
      actions.forEach((action) => this.sendUIUpdate(action));
      // 2. Send raw Agent Event (for auxiliary components like Banners, status lights, etc.)
      this.transportHub.emitEvent(event);
      const commandOutput = event.payload.commandOutput;
      if (
        event.payload.type === "command_finished" &&
        event.payload.isNowait === true &&
        commandOutput !== undefined
      ) {
        // Every typed background transition is its own durability boundary.
        // In particular, a manual stop clears the foreground run before the
        // exec_command AbortError handler can publish its still-running
        // replacement. Relying on dispatchTask's finally-flush would then
        // leave that late running snapshot dirty only in memory. Persist both
        // the running handoff and the eventual settled replacement so a
        // restart can conservatively recover either state.
        try {
          this.uiHistoryService.flush(sessionId, {
            preserveLiveTransientState: true,
          });
        } catch (error) {
          console.error(
            `[GatewayService] Failed to persist background command transition for ${sessionId}:`,
            error,
          );
        }
      }
    });
  }

  private sendUIUpdate(action: UIUpdateAction): void {
    const sessionId = readGatewaySessionId(action.sessionId);
    if (sessionId === undefined) return;
    this.uiRevision += 1;
    const uiRevision = this.uiRevision;
    this.sessionUiRevisionById.set(sessionId, uiRevision);
    this.uiHistoryService.noteUiRevision(sessionId, uiRevision);
    this.transportHub.sendUIUpdate({
      ...action,
      sessionId,
      uiRevision,
    } satisfies UIUpdateAction);
  }

  getUiRevision(): number {
    return this.uiRevision;
  }

  async createSession(): Promise<string> {
    const sessionId = uuidv4();
    this.deletedSessionIds.delete(sessionId);
    const context = this.createEmptySessionContext(sessionId);
    this.sessions.set(sessionId, context);
    return sessionId;
  }

  registerSession(sessionId: string, ownerId = "renderer"): void {
    sessionId = requireGatewaySessionId(sessionId);
    const normalizedOwnerId = String(ownerId || "").trim() || "renderer";
    if (this.deletedSessionIds.has(sessionId)) {
      throw new Error(`Session has been deleted: ${sessionId}`);
    }
    const owners =
      this.registeredRendererSessionOwners.get(sessionId) || new Set<string>();
    owners.add(normalizedOwnerId);
    this.registeredRendererSessionOwners.set(sessionId, owners);
  }

  unregisterSession(sessionId: string, ownerId = "renderer"): void {
    const exactSessionId = readGatewaySessionId(sessionId);
    if (exactSessionId === undefined) return;
    sessionId = exactSessionId;
    const owners = this.registeredRendererSessionOwners.get(sessionId);
    if (!owners) return;
    owners.delete(String(ownerId || "").trim() || "renderer");
    if (owners.size === 0) {
      this.registeredRendererSessionOwners.delete(sessionId);
    }
  }

  unregisterSessionOwner(ownerId: string): void {
    const normalizedOwnerId = String(ownerId || "").trim();
    if (!normalizedOwnerId) return;
    this.registeredRendererSessionOwners.forEach((owners, sessionId) => {
      owners.delete(normalizedOwnerId);
      if (owners.size === 0) {
        this.registeredRendererSessionOwners.delete(sessionId);
      }
    });
  }

  getSession(sessionId: string): SessionContext | undefined {
    const exactSessionId = readGatewaySessionId(sessionId);
    return exactSessionId === undefined
      ? undefined
      : this.sessions.get(exactSessionId);
  }

  async dispatchTask(
    sessionId: string,
    input: StartTaskInput,
    options?: StartTaskOptions,
  ): Promise<void> {
    sessionId = requireGatewaySessionId(sessionId);
    if (this.deletedSessionIds.has(sessionId)) {
      throw new Error(`Session has been deleted: ${sessionId}`);
    }
    let context = this.sessions.get(sessionId);
    if (!context) {
      context = this.createEmptySessionContext(sessionId);
      this.sessions.set(sessionId, context);
    }

    this.ensureSessionProfileLock(context);
    const preserveAgentRun =
      context.status !== "idle" && options?.startMode === "inserted";
    const inheritedAgentRunId = preserveAgentRun
      ? this.getContextAgentRunId(context) || uuidv4()
      : undefined;
    if (inheritedAgentRunId) {
      context.metadata.agentRunId = inheritedAgentRunId;
      context.metadata.agentRunRestartInProgress = inheritedAgentRunId;
    }

    // Admission: start only when no run of this session is running or still finishing (its abort save included).
    // Re-checked after every wait: another dispatch released by the same completion may have started first; it is
    // then preempted like any running task, so two runs of one session never overlap.
    let stoppedRun = false;
    for (let firstPass = true; ; firstPass = false) {
      if (this.deletedSessionIds.has(sessionId)) {
        this.endRefusedAdmission(context, inheritedAgentRunId, stoppedRun);
        throw new Error(`Session has been deleted: ${sessionId}`);
      }
      // Messages can follow each other within milliseconds: a run that has not recorded its own message yet is
      // stopped only once it has, or the model would never get that message.
      const pendingInput = context.abortController
        ? this.agentService.pendingRunInput?.(sessionId)
        : null;
      if (pendingInput) await pendingInput;
      // looked at after that wait: another caller may have stopped the run meanwhile
      if (context.abortController) {
        // this stop keeps the lock for this dispatch, so it tells nobody: the run that starts next, or the refusal
        // (endRefusedAdmission), ends the stopped run
        stoppedRun = true;
        await this.stopTask(sessionId, {
          waitForCompletion: true,
          preserveProfileLock: true,
          // only the run this dispatch was inserted into keeps its agent run
          preserveAgentRun: firstPass && preserveAgentRun,
        });
      } else if (context.metadata.runCompletion) {
        // status already idle but the previous run's finalization is not finished yet
        await this.waitForRunCompletionIfAny(sessionId);
      } else if (!pendingInput) {
        break;
      }
    }
    // locks again: the lock may have been given back while this dispatch waited (a run admitted meanwhile was
    // stopped by a stop that does not keep it, or a dispatch of this chat was refused meanwhile), and a no-profile
    // lock takes a profile set up meanwhile
    this.ensureSessionProfileLock(context);

    const runId = uuidv4();
    const agentRunId = inheritedAgentRunId || uuidv4();
    const abortController = new AbortController();
    let resolveRunCompletion: () => void = () => {};
    const runCompletion = new Promise<void>((resolve) => {
      resolveRunCompletion = resolve;
    });

    context.activeRunId = runId;
    context.abortController = abortController;
    context.status = "running";
    context.metadata.runCompletion = runCompletion;
    context.metadata.runId = runId;
    context.metadata.agentRunId = agentRunId;
    delete context.metadata.lastRunOutcome;
    let failure: string | undefined;
    if (context.metadata.agentRunRestartInProgress === agentRunId) {
      delete context.metadata.agentRunRestartInProgress;
    }
    this.publishRunStateChanged();

    try {
      // AgentService has been refactored as stateless run
      await this.agentService.run(
        context,
        input,
        abortController.signal,
        options?.startMode || "normal",
      );
    } catch (error: any) {
      const isAbortError =
        typeof this.agentService.isAbortError === "function"
          ? this.agentService.isAbortError(error)
          : error instanceof Error &&
            (error.name === "AbortError" || error.message === "AbortError");
      if (isAbortError) {
        // User stopped manually, not treated as an error, handled by stopTask
        return;
      }
      failure = error instanceof Error ? error.message : String(error);
      console.error(
        `[GatewayService] Task execution error (sessionId=${sessionId}):`,
        error,
      );
      // AgentService.run reports every failure, start failures included, to the chat; it is only logged here.
    } finally {
      const outcome: RunOutcome = abortController.signal.aborted
        ? { state: "stopped" }
        : failure !== undefined
          ? { state: "failed", error: failure }
          : { state: "completed" };
      context.metadata.lastRunOutcome = outcome;
      resolveRunCompletion();
      // clear completion tracker for this run id
      if (context.metadata.runId === runId) {
        delete context.metadata.runCompletion;
        delete context.metadata.runId;
      }
      if (context.activeRunId === runId) {
        // Unified cleanup of run state
        this.cleanupAgentRun(agentRunId);
        this.clearRunState(context);
        this.releaseSessionProfileLock(context);
        if (context.metadata.agentRunId === agentRunId) {
          delete context.metadata.agentRunId;
        }
        if (context.metadata.agentRunRestartInProgress === agentRunId) {
          delete context.metadata.agentRunRestartInProgress;
        }
        // 1. Send DONE action (for UI state like isThinking)
        this.broadcast({
          type: "agent:event",
          sessionId,
          payload: { type: "done" },
        });
        // 2. Send SESSION_READY action (for admission control and queue scheduling)
        // This MUST be sent after clearRunState to ensure backend is truly idle
        this.sendUIUpdate({ type: "SESSION_READY", sessionId });
        this.uiHistoryService.flush(sessionId);
      }
    }
  }

  /**
   * A dispatch refused while it waited for admission (the chat was tombstoned meanwhile) ends as a dispatch ends, since
   * the delete may still fail and keep the chat: it gives back the profile lock it took or kept (with the model binding
   * of the run it stopped) and the agent run it inherited, and clients are told DONE and SESSION_READY (the window that
   * sent it marked the chat busy and thinking). When its wait stopped a run (stoppedRun), that run is ended as a stop
   * ends it, since that stop kept the lock for this dispatch and told nobody: a done is recorded, which settles the
   * run's streaming rows. A run another caller stopped was ended by that caller, and once the chat's delete finished
   * its events are dropped: DONE then goes as a UI update only. Then the chat is saved; a failed save is logged, as the
   * dispatch fails with its refusal. No run holds the session then: it waited for the last run to end, and a
   * tombstoned chat admits no run. Another dispatch of the chat that waited too and is admitted (the delete failed
   * meanwhile) takes a lock again.
   */
  private endRefusedAdmission(
    context: SessionContext,
    inheritedAgentRunId: string | undefined,
    stoppedRun: boolean,
  ): void {
    const sessionId = context.sessionId;
    this.releaseSessionProfileLock(context);
    if (inheritedAgentRunId) {
      this.cleanupAgentRun(inheritedAgentRunId);
      if (context.metadata.agentRunId === inheritedAgentRunId) {
        delete context.metadata.agentRunId;
      }
      if (context.metadata.agentRunRestartInProgress === inheritedAgentRunId) {
        delete context.metadata.agentRunRestartInProgress;
      }
    }
    if (stoppedRun && !this.deleteFinishedSessionIds.has(sessionId)) {
      this.broadcast({ type: "agent:event", sessionId, payload: { type: "done" } });
    } else {
      this.sendUIUpdate({ type: "DONE", sessionId });
    }
    this.sendUIUpdate({ type: "SESSION_READY", sessionId });
    try {
      this.uiHistoryService.flush(sessionId);
    } catch (error) {
      // the dispatch fails with its refusal
      console.error(
        `[GatewayService] Failed to persist the end of a refused dispatch for ${sessionId}:`,
        error,
      );
    }
  }

  async stopTask(
    sessionId: string,
    options?: {
      waitForCompletion?: boolean;
      preserveProfileLock?: boolean;
      preserveAgentRun?: boolean;
    },
  ): Promise<void> {
    sessionId = requireGatewaySessionId(sessionId);
    const context = this.sessions.get(sessionId);
    if (context && context.abortController) {
      const runCompletion = context.metadata.runCompletion as
        | Promise<void>
        | undefined;
      const agentRunId = this.getContextAgentRunId(context);
      context.abortController.abort();
      this.clearRunState(context);
      if (!options?.preserveAgentRun) {
        this.cleanupAgentRun(agentRunId);
        if (agentRunId && context.metadata.agentRunId === agentRunId) {
          delete context.metadata.agentRunId;
        }
        if (
          agentRunId &&
          context.metadata.agentRunRestartInProgress === agentRunId
        ) {
          delete context.metadata.agentRunRestartInProgress;
        }
      }
      if (!options?.preserveProfileLock) {
        this.releaseSessionProfileLock(context);
      }
      // Sync UI and disk immediately on a real stop.
      // For inserted-message restart flow, dispatchTask will continue with a new run immediately,
      // so we intentionally avoid emitting SESSION_READY here.
      if (!options?.preserveProfileLock) {
        this.broadcast({
          type: "agent:event",
          sessionId,
          payload: { type: "done" },
        });
        this.sendUIUpdate({ type: "SESSION_READY", sessionId });
        this.uiHistoryService.flush(sessionId);
      }
      if (options?.waitForCompletion && runCompletion) {
        await runCompletion.catch(() => undefined);
      }
      return;
    }
    if (context && options?.waitForCompletion) {
      const runCompletion = context.metadata.runCompletion as
        | Promise<void>
        | undefined;
      if (runCompletion) {
        await runCompletion.catch(() => undefined);
      }
    }
  }

  async waitForRunCompletion(sessionId: string): Promise<void> {
    sessionId = requireGatewaySessionId(sessionId);
    await this.waitForRunCompletionIfAny(sessionId);
  }

  /**
   * Stops any run of the session, waits until it has fully finished (its abort save included), then calls action in
   * the same synchronous step as the final check, so no other run can start in between. Loops because a dispatch
   * waiting on the same completion may start a run before this caller resumes.
   */
  private async whenSessionSettled<T>(
    sessionId: string,
    action: () => T,
  ): Promise<T> {
    for (;;) {
      const context = this.sessions.get(sessionId);
      if (!context?.abortController && !context?.metadata.runCompletion) {
        return action();
      }
      await this.stopTask(sessionId, { waitForCompletion: true });
    }
  }

  listSessionSummaries(): GatewaySessionSummary[] {
    const uiSummaryById = new Map(
      this.uiHistoryService
        .getAllSessionSummaries()
        .map((session) => [session.id, session] as const),
    );
    const storedById = new Map(
      this.agentService
        .listStoredChatSessionSummaries()
        .map((session) => [session.id, session] as const),
    );
    const knownSessionIds = new Set<string>([
      ...uiSummaryById.keys(),
      ...storedById.keys(),
      ...this.sessions.keys(),
    ]);

    return Array.from(knownSessionIds)
      .map((sessionId) => {
        const uiSummary = uiSummaryById.get(sessionId);
        const storedSession = storedById.get(sessionId);
        const context = this.sessions.get(sessionId);
        const isBusy = context ? context.status !== "idle" : false;
        const lockedProfileId =
          isBusy && context ? context.lockedProfileId || null : null;

        return {
          id: sessionId,
          title: this.resolveSessionTitle(
            uiSummary?.title,
            storedSession?.title,
            context,
          ),
          updatedAt: this.resolveSessionUpdatedAt(
            uiSummary?.updatedAt,
            storedSession?.updatedAt,
            context,
          ),
          messagesCount: this.resolveSessionMessageCount(
            uiSummary,
            storedSession,
          ),
          lastMessagePreview: this.normalizeSessionPreview(
            uiSummary?.lastMessagePreview || "",
          ),
          isBusy,
          lockedProfileId,
          uiRevision: Math.max(
            this.sessionUiRevisionById.get(sessionId) || 0,
            uiSummary?.uiRevision || 0,
          ),
        };
      })
      .sort((left, right) => right.updatedAt - left.updatedAt);
  }

  getSessionMetadata(sessionId: string): GatewaySessionMetadata | null {
    const exactSessionId = readGatewaySessionId(sessionId);
    if (exactSessionId === undefined) return null;
    sessionId = exactSessionId;
    // Reading one session must not aggregate every stored session: this runs on
    // the paging path, where the cost lands on the main process input loop.
    const uiSummary = this.uiHistoryService
      .getAllSessionSummaries()
      .find((candidate) => candidate.id === sessionId);
    const storedCandidate =
      this.agentService.getStoredChatSessionSummary(sessionId);
    const storedSummary =
      storedCandidate?.id === sessionId ? storedCandidate : null;
    const context = this.sessions.get(sessionId);
    if (!uiSummary && !storedSummary && !context) return null;

    const isBusy = context ? context.status !== "idle" : false;
    return {
      id: sessionId,
      title: this.resolveSessionTitle(
        uiSummary?.title,
        storedSummary?.title,
        context,
      ),
      updatedAt: this.resolveSessionUpdatedAt(
        uiSummary?.updatedAt,
        storedSummary?.updatedAt,
        context,
      ),
      messagesCount: this.resolveSessionMessageCount(
        uiSummary,
        storedSummary ?? undefined,
      ),
      isBusy,
      lockedProfileId: isBusy ? context?.lockedProfileId || null : null,
      uiRevision: Math.max(
        this.sessionUiRevisionById.get(sessionId) || 0,
        uiSummary?.uiRevision || 0,
      ),
    };
  }

  getSessionSnapshot(sessionId: string): GatewaySessionSnapshot | null {
    const exactSessionId = readGatewaySessionId(sessionId);
    if (exactSessionId === undefined) return null;
    sessionId = exactSessionId;
    const sessionCandidate = this.uiHistoryService.getSession(sessionId);
    const session =
      sessionCandidate?.id === sessionId ? sessionCandidate : null;
    const storedSummary = this.agentService
      .listStoredChatSessionSummaries()
      .find((candidate) => candidate.id === sessionId);
    const context = this.sessions.get(sessionId);
    if (!session && !storedSummary && !context) return null;

    const isBusy = context ? context.status !== "idle" : false;
    const lockedProfileId = isBusy ? context?.lockedProfileId || null : null;
    return {
      id: sessionId,
      title: this.resolveSessionTitle(
        session?.title,
        storedSummary?.title,
        context,
      ),
      updatedAt: this.resolveSessionUpdatedAt(
        session?.updatedAt,
        storedSummary?.updatedAt,
        context,
      ),
      messages: (session?.messages || []).map((message) => ({
        ...message,
        metadata: message.metadata ? { ...message.metadata } : undefined,
      })),
      isBusy,
      lockedProfileId,
      uiRevision: Math.max(
        this.sessionUiRevisionById.get(sessionId) || 0,
        this.uiHistoryService.getUiRevision(sessionId),
      ),
    };
  }

  getLastRunOutcome(sessionId: string): RunOutcome | undefined {
    return this.sessions.get(sessionId)?.metadata.lastRunOutcome;
  }

  isSessionBusy(sessionId: string): boolean {
    const context = this.sessions.get(sessionId);
    return (
      context !== undefined &&
      (context.status !== "idle" ||
        context.metadata.runCompletion !== undefined ||
        context.metadata.agentRunRestartInProgress !== undefined)
    );
  }

  private isApprovalWaitedFor(approvalId: string): boolean {
    return this.feedbackBus.listenerCount(approvalOf(approvalId)) > 0;
  }

  /** The approvals a run waits for now. */
  listPendingApprovals(): PendingApprovalDescription[] {
    return [...this.sessions.values()].flatMap(({ sessionId, status }) => {
      if (status === "idle") return [];
      const messages = this.uiHistoryService.getMessages(sessionId);
      return messagesOfLastRun(messages).flatMap((message) => {
        const approvalId = message.metadata?.approvalId;
        return message.type === "ask" &&
          approvalId &&
          !message.metadata?.decision &&
          this.isApprovalWaitedFor(approvalId)
          ? [
              {
                approvalId,
                sessionId,
                command:
                  message.metadata?.toolName === "write_stdin"
                    ? describeTerminalInput(message.content)
                    : revealHiddenCharacters(message.content),
                toolName: message.metadata?.toolName ?? "",
                askedAt: message.timestamp,
                expiresAt: message.timestamp + FEEDBACK_TIMEOUT_MS,
              },
            ]
          : [];
      });
    });
  }

  /**
   * Hands an answer to what waits for it. The answer to an approval is refused (`ok: false`) once nothing waits for it:
   * it would run nothing, and must not be shown as given.
   */
  submitFeedback(messageId: string, payload: any): { ok: boolean } {
    const decision = payload?.decision;
    if (decision === "allow" || decision === "deny") {
      if (!this.isApprovalWaitedFor(messageId)) return { ok: false };
      this.feedbackBus.emit(approvalOf(messageId), payload);
      const update = this.uiHistoryService.recordFeedbackDecision(
        messageId,
        decision,
      );
      if (update) this.sendUIUpdate(update);
      return { ok: true };
    }
    this.feedbackCache.set(messageId, payload);
    this.feedbackBus.emit(feedbackOf(messageId), payload);
    return { ok: true };
  }

  async deleteChatSession(sessionId: string): Promise<void> {
    sessionId = requireGatewaySessionId(sessionId);
    this.beginDelete(sessionId);
    try {
      // the stopped run's abort save lands before the delete, never after it
      await this.whenSessionSettled(sessionId, () => {
        this.agentService.deleteChatSession(sessionId);
        // in the same step as the delete: the chat's events from then on are dropped
        this.finishDelete(sessionId);
      });
    } catch (error) {
      this.takeDeleteBack(sessionId);
      throw error;
    }
    this.sessions.delete(sessionId);
    this.registeredRendererSessionOwners.delete(sessionId);
    this.sessionUiRevisionById.delete(sessionId);
    this.cleanupSessionAgentRuns(sessionId);
  }

  async deleteChatSessions(sessionIds: string[]): Promise<void> {
    const ids = requireGatewaySessionIds(sessionIds);
    if (ids.length === 0) {
      return;
    }
    ids.forEach((id) => this.beginDelete(id));
    try {
      // tombstoned ids admit no new run while this delete is in flight, so settling them one by one is enough; a
      // failure gives the ids back only once every one has settled, so no settling stops a run admitted after it
      const settled = await Promise.allSettled(
        ids.map((id) => this.whenSessionSettled(id, () => undefined)),
      );
      for (const result of settled) {
        if (result.status === "rejected") throw result.reason;
      }
      this.agentService.deleteChatSessions(ids);
    } catch (error) {
      ids.forEach((id) => this.takeDeleteBack(id));
      throw error;
    }
    // in the same step as the delete: the chats' events from then on are dropped
    ids.forEach((id) => this.finishDelete(id));
    ids.forEach((id) => {
      this.sessions.delete(id);
      this.registeredRendererSessionOwners.delete(id);
      this.sessionUiRevisionById.delete(id);
      this.cleanupSessionAgentRuns(id);
    });
  }

  /**
   * A delete of the chat starts: the chat is tombstoned while the delete is in flight, and for good once it finished
   * (finishDelete); a failed one may take the tombstone back (takeDeleteBack).
   */
  private beginDelete(sessionId: string): void {
    this.deletesInFlightBySessionId.set(
      sessionId,
      (this.deletesInFlightBySessionId.get(sessionId) || 0) + 1,
    );
    this.deletedSessionIds.add(sessionId);
  }

  /** A delete of the chat ends; returns how many deletes of it are still in flight. */
  private endDelete(sessionId: string): number {
    const inFlight = (this.deletesInFlightBySessionId.get(sessionId) || 1) - 1;
    if (inFlight > 0) {
      this.deletesInFlightBySessionId.set(sessionId, inFlight);
    } else {
      this.deletesInFlightBySessionId.delete(sessionId);
    }
    return inFlight;
  }

  /**
   * A delete failed: the chat's tombstone is taken back (the chat is kept) unless another delete of it is still in
   * flight (which relies on it: no run starts while it waits) or finished meanwhile.
   */
  private takeDeleteBack(sessionId: string): void {
    if (
      this.endDelete(sessionId) === 0 &&
      !this.deleteFinishedSessionIds.has(sessionId)
    ) {
      this.deletedSessionIds.delete(sessionId);
    }
  }

  /**
   * A delete finished: the chat stays tombstoned (it is while the delete is in flight), whatever another delete of it
   * does, and its events are dropped.
   */
  private finishDelete(sessionId: string): void {
    this.endDelete(sessionId);
    this.deleteFinishedSessionIds.add(sessionId);
  }

  renameSession(sessionId: string, newTitle: string): void {
    sessionId = requireGatewaySessionId(sessionId);
    const isRegistered =
      (this.registeredRendererSessionOwners.get(sessionId)?.size || 0) > 0;
    if (
      this.deletedSessionIds.has(sessionId) ||
      (!isRegistered &&
        !this.listSessionSummaries().some(
          (summary) => summary.id === sessionId,
        ))
    ) {
      throw new Error(`Session not found: ${sessionId}`);
    }

    this.agentService.renameChatSession(sessionId, newTitle);
    this.sendUIUpdate({
      type: "SESSION_RENAMED",
      sessionId,
      title: newTitle,
    } satisfies UIUpdateAction);
  }

  async rollbackSessionToMessage(
    sessionId: string,
    messageId: string,
  ): Promise<{ ok: boolean; removedCount: number }> {
    sessionId = requireGatewaySessionId(sessionId);
    // the stopped run's abort save must land before the rewrite, or it would merge the cut messages back
    return await this.whenSessionSettled(sessionId, () => {
      const result = this.agentService.rollbackToMessage(sessionId, messageId);
      // the UI history and every client cut the conversation only once the transcript was cut: a refused rewrite
      // (unknown message, or another writer moved the session first) leaves both as they were
      if (result.ok) {
        this.broadcast({
          type: "agent:event",
          sessionId,
          payload: {
            type: "rollback",
            messageId,
          },
        });
      }
      return result;
    });
  }

  async branchSessionFromMessage(
    sessionId: string,
    messageId: string,
  ): Promise<{
    ok: boolean;
    sessionId?: string;
    title?: string;
    messageCount?: number;
    reason?: string;
  }> {
    sessionId = requireGatewaySessionId(sessionId);
    // A stopped run may still be saving: branch from the transcript it leaves behind (re-checked after every wait).
    for (;;) {
      const sourceContext = this.sessions.get(sessionId);
      if (sourceContext && sourceContext.status !== "idle") {
        return {
          ok: false,
          reason: "Cannot branch a session while it is running.",
        };
      }
      if (!sourceContext?.metadata.runCompletion) break;
      await this.waitForRunCompletionIfAny(sessionId);
    }

    const branchSessionId = uuidv4();
    this.sessions.set(
      branchSessionId,
      this.createEmptySessionContext(branchSessionId),
    );
    const result = this.agentService.branchFromMessage(
      sessionId,
      messageId,
      branchSessionId,
    );
    if (!result.ok) {
      this.sessions.delete(branchSessionId);
    }
    return result;
  }

  private async waitForRunCompletionIfAny(sessionId: string): Promise<void> {
    const context = this.sessions.get(sessionId);
    if (!context) return;
    const runCompletion = context.metadata.runCompletion as
      | Promise<void>
      | undefined;
    if (runCompletion) {
      await runCompletion.catch(() => undefined);
    }
  }

  private enqueueQueuedInsertion(
    sessionId: string,
    insertion: QueuedAgentInsertionInput,
  ): void {
    const content = String(insertion.content || "").trim();
    if (!content) return;
    const agentRunId = insertion.originAgentRunId;
    if (!agentRunId || !this.isAgentRunAcceptingEvents(sessionId, agentRunId)) {
      return;
    }

    const current = this.queuedInsertionsByAgentRun.get(agentRunId) || [];
    if (
      insertion.dedupeKey &&
      current.some((item) => item.dedupeKey === insertion.dedupeKey)
    ) {
      return;
    }

    current.push({
      ...insertion,
      content,
      id: uuidv4(),
      sessionId,
      agentRunId,
      createdAt: Date.now(),
    });
    this.queuedInsertionsByAgentRun.set(agentRunId, current);
    this.resolveQueuedInsertionWaiters(sessionId, agentRunId, true);
  }

  private peekQueuedInsertions(
    sessionId: string,
    agentRunId: string,
  ): QueuedAgentInsertion[] {
    if (!this.isAgentRunAcceptingEvents(sessionId, agentRunId)) return [];
    return [...(this.queuedInsertionsByAgentRun.get(agentRunId) || [])];
  }

  private acknowledgeQueuedInsertions(
    sessionId: string,
    agentRunId: string,
    itemIds: string[],
  ): void {
    if (!this.isAgentRunAcceptingEvents(sessionId, agentRunId)) return;
    const ids = new Set(itemIds.filter(Boolean));
    if (ids.size === 0) return;
    const items = this.queuedInsertionsByAgentRun.get(agentRunId) || [];
    const remaining = items.filter((item) => !ids.has(item.id));
    if (remaining.length > 0) {
      this.queuedInsertionsByAgentRun.set(agentRunId, remaining);
    } else {
      this.queuedInsertionsByAgentRun.delete(agentRunId);
    }
  }

  private waitForQueuedInsertion(
    sessionId: string,
    agentRunId: string,
    signal?: AbortSignal,
  ): Promise<boolean> {
    if (!this.isAgentRunAcceptingEvents(sessionId, agentRunId)) {
      return Promise.resolve(false);
    }
    if ((this.queuedInsertionsByAgentRun.get(agentRunId)?.length || 0) > 0) {
      return Promise.resolve(true);
    }
    if (signal?.aborted) {
      return Promise.resolve(false);
    }

    return new Promise((resolve) => {
      let entry!: QueuedInsertionWaiterEntry;
      const onAbort = () => {
        entry.cleanup();
        resolve(false);
      };
      entry = {
        sessionId,
        resolve,
        cleanup: () => {
          signal?.removeEventListener("abort", onAbort);
          const waiters = this.queuedInsertionWaitersByAgentRun.get(agentRunId);
          if (!waiters) return;
          waiters.delete(entry);
          if (waiters.size === 0) {
            this.queuedInsertionWaitersByAgentRun.delete(agentRunId);
          }
        },
      };

      const waiters =
        this.queuedInsertionWaitersByAgentRun.get(agentRunId) || new Set();
      waiters.add(entry);
      this.queuedInsertionWaitersByAgentRun.set(agentRunId, waiters);
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  }

  private resolveQueuedInsertionWaiters(
    sessionId: string,
    agentRunId: string,
    available: boolean,
  ): void {
    const waiters = this.queuedInsertionWaitersByAgentRun.get(agentRunId);
    if (!waiters) return;
    for (const waiter of [...waiters]) {
      if (sessionId && waiter.sessionId !== sessionId) continue;
      waiter.cleanup();
      waiter.resolve(available);
    }
  }

  private registerBackgroundExecCommand(
    sessionId: string,
    command: RunBackgroundExecCommandInput,
  ): void {
    const agentRunId = command.originAgentRunId;
    if (!agentRunId || !this.isAgentRunAcceptingEvents(sessionId, agentRunId)) {
      return;
    }
    const current =
      this.backgroundExecCommandsByAgentRun.get(agentRunId) ||
      new Map<string, RunBackgroundExecCommand>();
    const existing = current.get(command.historyCommandMatchId);
    current.set(command.historyCommandMatchId, {
      ...existing,
      ...command,
      id: command.historyCommandMatchId,
      sessionId,
      agentRunId,
      createdAt: existing?.createdAt || Date.now(),
      completedAt: existing?.completedAt,
      exitCode: existing?.exitCode,
      guardNotifiedAt: existing?.guardNotifiedAt,
    });
    this.backgroundExecCommandsByAgentRun.set(agentRunId, current);
  }

  private completeBackgroundExecCommand(
    sessionId: string,
    command: RunBackgroundExecCommandInput & { exitCode?: number },
  ): void {
    const agentRunId = command.originAgentRunId;
    if (!agentRunId || !this.isAgentRunAcceptingEvents(sessionId, agentRunId)) {
      return;
    }
    const current =
      this.backgroundExecCommandsByAgentRun.get(agentRunId) ||
      new Map<string, RunBackgroundExecCommand>();
    const existing = current.get(command.historyCommandMatchId);
    current.set(command.historyCommandMatchId, {
      ...existing,
      ...command,
      id: command.historyCommandMatchId,
      sessionId,
      agentRunId,
      createdAt: existing?.createdAt || Date.now(),
      completedAt: Date.now(),
      exitCode: command.exitCode,
      guardNotifiedAt: existing?.guardNotifiedAt,
    });
    this.backgroundExecCommandsByAgentRun.set(agentRunId, current);
  }

  private consumeUnfinishedBackgroundExecCommands(
    sessionId: string,
    agentRunId: string,
  ): RunBackgroundExecCommand[] {
    if (!this.isAgentRunAcceptingEvents(sessionId, agentRunId)) return [];
    const current = this.backgroundExecCommandsByAgentRun.get(agentRunId);
    if (!current) return [];
    const now = Date.now();
    const unfinished = Array.from(current.values()).filter(
      (command) => !command.completedAt && !command.guardNotifiedAt,
    );
    unfinished.forEach((command) => {
      command.guardNotifiedAt = now;
      current.set(command.historyCommandMatchId, command);
    });
    return unfinished;
  }

  private registerBackgroundFileTransfer(
    sessionId: string,
    transfer: RunBackgroundFileTransferInput,
  ): void {
    const agentRunId = transfer.originAgentRunId;
    if (!agentRunId || !this.isAgentRunAcceptingEvents(sessionId, agentRunId)) {
      return;
    }
    const current =
      this.backgroundFileTransfersByAgentRun.get(agentRunId) ||
      new Map<string, RunBackgroundFileTransfer>();
    const existing = current.get(transfer.transferId);
    current.set(transfer.transferId, {
      ...existing,
      ...transfer,
      id: transfer.transferId,
      sessionId,
      agentRunId,
      createdAt: existing?.createdAt || Date.now(),
      completedAt: existing?.completedAt,
      status: existing?.status,
      error: existing?.error,
      guardNotifiedAt: existing?.guardNotifiedAt,
    });
    this.backgroundFileTransfersByAgentRun.set(agentRunId, current);
  }

  private completeBackgroundFileTransfer(
    sessionId: string,
    transfer: RunBackgroundFileTransferInput & {
      status?: string;
      error?: string;
    },
  ): void {
    const agentRunId = transfer.originAgentRunId;
    if (!agentRunId || !this.isAgentRunAcceptingEvents(sessionId, agentRunId)) {
      return;
    }
    const current =
      this.backgroundFileTransfersByAgentRun.get(agentRunId) ||
      new Map<string, RunBackgroundFileTransfer>();
    const existing = current.get(transfer.transferId);
    current.set(transfer.transferId, {
      ...existing,
      ...transfer,
      id: transfer.transferId,
      sessionId,
      agentRunId,
      createdAt: existing?.createdAt || Date.now(),
      completedAt: Date.now(),
      status: transfer.status,
      error: transfer.error,
      guardNotifiedAt: existing?.guardNotifiedAt,
    });
    this.backgroundFileTransfersByAgentRun.set(agentRunId, current);
  }

  private consumeUnfinishedBackgroundFileTransfers(
    sessionId: string,
    agentRunId: string,
  ): RunBackgroundFileTransfer[] {
    if (!this.isAgentRunAcceptingEvents(sessionId, agentRunId)) return [];
    const current = this.backgroundFileTransfersByAgentRun.get(agentRunId);
    if (!current) return [];
    const now = Date.now();
    const unfinished = Array.from(current.values()).filter(
      (transfer) => !transfer.completedAt && !transfer.guardNotifiedAt,
    );
    unfinished.forEach((transfer) => {
      transfer.guardNotifiedAt = now;
      current.set(transfer.transferId, transfer);
    });
    return unfinished;
  }

  private isAgentRunAcceptingEvents(
    sessionId: string,
    agentRunId: string,
  ): boolean {
    const context = this.sessions.get(sessionId);
    if (!context) return false;
    return (
      context.metadata.agentRunId === agentRunId ||
      context.metadata.agentRunRestartInProgress === agentRunId
    );
  }

  private getContextAgentRunId(context: SessionContext): string | undefined {
    return typeof context.metadata.agentRunId === "string"
      ? context.metadata.agentRunId
      : undefined;
  }

  private cleanupAgentRun(agentRunId: string | undefined): void {
    if (!agentRunId) return;
    this.queuedInsertionsByAgentRun.delete(agentRunId);
    this.resolveQueuedInsertionWaiters("", agentRunId, false);
    this.queuedInsertionWaitersByAgentRun.delete(agentRunId);
    this.backgroundExecCommandsByAgentRun.delete(agentRunId);
    this.backgroundFileTransfersByAgentRun.delete(agentRunId);
  }

  private cleanupSessionAgentRuns(sessionId: string): void {
    for (const [agentRunId, items] of this.queuedInsertionsByAgentRun) {
      if (items.some((item) => item.sessionId === sessionId)) {
        this.queuedInsertionsByAgentRun.delete(agentRunId);
      }
    }
    for (const [agentRunId, commands] of this
      .backgroundExecCommandsByAgentRun) {
      if (
        Array.from(commands.values()).some(
          (item) => item.sessionId === sessionId,
        )
      ) {
        this.backgroundExecCommandsByAgentRun.delete(agentRunId);
      }
    }
    for (const [agentRunId, transfers] of this
      .backgroundFileTransfersByAgentRun) {
      if (
        Array.from(transfers.values()).some(
          (item) => item.sessionId === sessionId,
        )
      ) {
        this.backgroundFileTransfersByAgentRun.delete(agentRunId);
      }
    }
  }

  private clearRunState(context: SessionContext) {
    const wasActive = context.status !== "idle";
    context.status = "idle";
    context.activeRunId = null;
    context.abortController = null;
    // Clean up cache for this session's messages if any remain
    // (In a real scenario, we might need a way to map messageId to sessionId here,
    // but for now, the cache is self-cleaning on read)
    if (wasActive) {
      this.publishRunStateChanged();
    }
  }

  private releaseSessionProfileLock(context: SessionContext) {
    if (context.lockedProfileId) {
      this.agentService.releaseSessionModelBinding(context.sessionId);
    }
    context.lockedProfileId = null;
    context.lockedExperimentalFlags = null;
  }

  private createEmptySessionContext(sessionId: string): SessionContext {
    return {
      sessionId,
      activeRunId: null,
      lockedProfileId: null,
      lockedExperimentalFlags: null,
      abortController: null,
      status: "idle",
      metadata: {
        createdAt: Date.now(),
      },
    };
  }

  private resolveSessionTitle(
    uiTitle?: string,
    storedTitle?: string,
    context?: SessionContext,
  ): string {
    const preferredTitle = [uiTitle, storedTitle].find(
      (value) => typeof value === "string" && value.trim().length > 0,
    );
    if (preferredTitle) {
      return preferredTitle;
    }
    if (context) {
      return "New Chat";
    }
    return "Recovered Session";
  }

  private resolveSessionUpdatedAt(
    uiUpdatedAt?: number,
    storedUpdatedAt?: number,
    context?: SessionContext,
  ): number {
    if (typeof uiUpdatedAt === "number" && Number.isFinite(uiUpdatedAt)) {
      return uiUpdatedAt;
    }
    if (
      typeof storedUpdatedAt === "number" &&
      Number.isFinite(storedUpdatedAt)
    ) {
      return storedUpdatedAt;
    }
    const contextCreatedAt = context?.metadata?.createdAt;
    if (
      typeof contextCreatedAt === "number" &&
      Number.isFinite(contextCreatedAt)
    ) {
      return contextCreatedAt;
    }
    return Date.now();
  }

  private resolveSessionMessageCount(
    uiSummary: { messagesCount?: number } | undefined,
    storedSession?: { messages?: unknown[]; messagesCount?: number },
  ): number {
    if (
      typeof uiSummary?.messagesCount === "number" &&
      Number.isFinite(uiSummary.messagesCount)
    ) {
      return uiSummary.messagesCount;
    }
    if (
      typeof storedSession?.messagesCount === "number" &&
      Number.isFinite(storedSession.messagesCount)
    ) {
      return storedSession.messagesCount;
    }
    if (Array.isArray(storedSession?.messages)) {
      return storedSession.messages.length;
    }
    return 0;
  }

  /** Locks the chat to the active profile unless it holds one; "" (no profile) is kept while there is still none. */
  private ensureSessionProfileLock(context: SessionContext): void {
    if (context.lockedProfileId) return;
    const settings = this.settingsService.getSettings();
    const activeProfileId = settings.models.activeProfileId || "";
    if (context.lockedProfileId === "" && !activeProfileId) return;
    context.lockedProfileId = activeProfileId;
    context.lockedExperimentalFlags =
      getRunExperimentalFlagsFromSettings(settings);
    this.sendUIUpdate({
      type: "SESSION_PROFILE_LOCKED",
      sessionId: context.sessionId,
      lockedProfileId: context.lockedProfileId || null,
    });
  }

  /**
   * Marks an active run as paused for Gateway status consumers only.
   * Agent execution is not suspended: IAgentRuntime has no cooperative pause
   * primitive, so tools and graph work continue until completion or stopTask.
   */
  async pauseTask(sessionId: string): Promise<void> {
    sessionId = requireGatewaySessionId(sessionId);
    const context = this.sessions.get(sessionId);
    if (
      context &&
      context.status !== "idle" &&
      context.status !== "paused"
    ) {
      context.status = "paused";
      this.publishRunStateChanged();
    }
  }

  /** Restores the status annotation for a still-live run; never starts a run. */
  async resumeTask(sessionId: string): Promise<void> {
    sessionId = requireGatewaySessionId(sessionId);
    const context = this.sessions.get(sessionId);
    if (!context || context.status !== "paused") return;

    context.status =
      context.activeRunId && context.abortController ? "running" : "idle";
    this.publishRunStateChanged();
  }

  // Event distribution method, renamed to broadcast to avoid conflict with EventEmitter's emit
  broadcast(event: Omit<GatewayEvent, "id" | "timestamp">): void {
    const fullEvent: GatewayEvent = {
      ...event,
      id: uuidv4(),
      timestamp: Date.now(),
    };

    // 1. Internal bus distribution (for other Services like UIHistoryService)
    this.eventBus.emit(fullEvent.type, fullEvent);

    // 2. Send to frontend via all transports.
    // agent:event is emitted by the internal subscription path after UI action generation,
    // so we skip direct fan-out here to avoid duplicate delivery.
    if (fullEvent.type !== "agent:event") {
      this.transportHub.emitEvent(fullEvent);
    }
  }

  // Raw data distribution for non-GatewayEvent messages (e.g. terminal data)
  broadcastRaw(channel: string, data: any): void {
    this.transportHub.send(channel, data);
  }

  subscribe(
    type: GatewayEventType,
    handler: (event: GatewayEvent) => void,
  ): () => void {
    this.eventBus.on(type, handler);
    return () => this.eventBus.off(type, handler);
  }

  /** What a client says about a call that runs (skip its wait); it may come before the run listens. */
  async waitForFeedback<T>(
    messageId: string,
    timeoutMs?: number,
    signal?: AbortSignal,
  ): Promise<T | null> {
    if (!this.feedbackCache.has(messageId)) {
      const payload = await this.waitForAnswer<T>(
        feedbackOf(messageId),
        timeoutMs,
        signal,
      );
      this.feedbackCache.delete(messageId); // it was set for the case that nobody listened yet
      return payload;
    }
    const cached = this.feedbackCache.get(messageId);
    this.feedbackCache.delete(messageId);
    console.log(
      `[GatewayService] Using cached feedback for messageId=${messageId}`,
    );
    return cached as T;
  }

  private waitForAnswer<T>(
    eventName: string,
    timeoutMs: number = FEEDBACK_TIMEOUT_MS,
    signal?: AbortSignal,
  ): Promise<T | null> {
    return new Promise((resolve) => {
      const stopWaiting = (payload: T | null) => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", giveUp);
        this.feedbackBus.off(eventName, stopWaiting);
        resolve(payload);
      };
      const giveUp = () => stopWaiting(null);
      const timer = setTimeout(giveUp, timeoutMs);
      signal?.addEventListener("abort", giveUp, { once: true });
      this.feedbackBus.on(eventName, stopWaiting);
    });
  }

  private normalizeSessionPreview(input: string): string {
    return clipToOneLine(String(input || ""), 160);
  }

  private getRunStateSnapshot(): GatewayRunStateSnapshot {
    const activeSessionIds = Array.from(this.sessions.values())
      .filter((context) => context.status !== "idle")
      .map((context) => context.sessionId)
      .sort();
    return {
      activeSessionIds,
      activeCount: activeSessionIds.length,
    };
  }

  private publishRunStateChanged(): void {
    const snapshot = this.getRunStateSnapshot();
    const stateKey = snapshot.activeSessionIds.join("\0");
    if (stateKey === this.lastRunStateKey) return;
    this.lastRunStateKey = stateKey;
    this.runStateListeners.forEach((listener) => listener(snapshot));
  }
}
