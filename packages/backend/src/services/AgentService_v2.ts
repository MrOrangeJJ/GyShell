import type { FeedbackWaiter } from "../command-policy/FileCommandPolicyStore";
import type { BackendSettings, ChatSession } from "../types";
import type {
  QueuedAgentInsertionAcknowledger,
  QueuedAgentInsertionAvailabilityWaiter,
  QueuedAgentInsertionEnqueuer,
  QueuedAgentInsertionProvider,
  RunBackgroundExecCommandCompleter,
  RunBackgroundExecCommandRegistrar,
  RunBackgroundFileTransferCompleter,
  RunBackgroundFileTransferRegistrar,
  UnfinishedRunBackgroundExecCommandProvider,
  UnfinishedRunBackgroundFileTransferProvider,
} from "./AgentHelper/queuedInsertions";
import type { StoredChatSession } from "./ChatHistoryService";
import type { FileTransferService } from "./FileTransferService";
import type { StartTaskInput, StartTaskMode } from "./Gateway/types";
import type { ImageAttachmentService } from "./ImageAttachmentService";
import type { TerminalService } from "./TerminalService";
import type { UIHistoryService } from "./UIHistoryService";
import { type AgentCore, createAgentCore } from "./agent/agentCore";
import type { HistoryExport, HistoryExportMode } from "./history/historyExport";
import { isAbortError } from "./llmCore/error_predicates";
import type {
  IAgentRuntime,
  IChatHistoryRuntime,
  ICommandPolicyRuntime,
  IMcpRuntime,
  IMemoryRuntime,
  ISkillRuntime,
} from "./runtimeContracts";

/**
 * The agent as the rest of the backend sees it: settings and host callbacks go in, runs and chat session operations
 * come out. It holds no state and no logic of its own; services/agent/ does the work, wired in agent/agentCore.ts.
 */
export class AgentService_v2 {
  private readonly core: AgentCore;

  constructor(
    terminalService: TerminalService,
    commandPolicyService: ICommandPolicyRuntime,
    mcpToolService: IMcpRuntime,
    skillService: ISkillRuntime,
    memoryService: IMemoryRuntime,
    uiHistoryService: UIHistoryService,
    chatHistoryService: IChatHistoryRuntime,
    imageAttachmentService?: ImageAttachmentService,
    fileTransferService?: FileTransferService,
  ) {
    this.core = createAgentCore({
      terminalService,
      commandPolicyService,
      mcpToolService,
      skillService,
      memoryService,
      uiHistoryService,
      chatHistoryService,
      imageAttachmentService: imageAttachmentService || null,
      fileTransferService: fileTransferService || null,
    });
  }

  updateSettings(settings: BackendSettings): void {
    this.core.settings.update(settings);
  }

  setEventPublisher(publisher: (sessionId: string, event: any) => void): void {
    this.core.helpers.setEventPublisher(publisher);
  }

  setFeedbackWaiter(waiter: FeedbackWaiter): void {
    this.core.host.waitForFeedback = waiter;
  }

  setQueuedInsertionProvider(provider: QueuedAgentInsertionProvider): void {
    this.core.host.queuedInsertionProvider = provider;
  }

  setQueuedInsertionAcknowledger(
    acknowledger: QueuedAgentInsertionAcknowledger,
  ): void {
    this.core.host.queuedInsertionAcknowledger = acknowledger;
  }

  setQueuedInsertionAvailabilityWaiter(
    waiter: QueuedAgentInsertionAvailabilityWaiter,
  ): void {
    this.core.host.queuedInsertionAvailabilityWaiter = waiter;
  }

  setQueuedInsertionEnqueuer(enqueuer: QueuedAgentInsertionEnqueuer): void {
    this.core.host.queuedInsertionEnqueuer = enqueuer;
  }

  setBackgroundExecCommandRegistrar(
    registrar: RunBackgroundExecCommandRegistrar,
  ): void {
    this.core.host.backgroundExecCommandRegistrar = registrar;
  }

  setBackgroundExecCommandCompleter(
    completer: RunBackgroundExecCommandCompleter,
  ): void {
    this.core.host.backgroundExecCommandCompleter = completer;
  }

  setUnfinishedBackgroundExecCommandProvider(
    provider: UnfinishedRunBackgroundExecCommandProvider,
  ): void {
    this.core.host.unfinishedBackgroundExecCommandProvider = provider;
  }

  setBackgroundFileTransferRegistrar(
    registrar: RunBackgroundFileTransferRegistrar,
  ): void {
    this.core.host.backgroundFileTransferRegistrar = registrar;
  }

  setBackgroundFileTransferCompleter(
    completer: RunBackgroundFileTransferCompleter,
  ): void {
    this.core.host.backgroundFileTransferCompleter = completer;
  }

  setUnfinishedBackgroundFileTransferProvider(
    provider: UnfinishedRunBackgroundFileTransferProvider,
  ): void {
    this.core.host.unfinishedBackgroundFileTransferProvider = provider;
  }

  isAbortError(error: unknown): boolean {
    return isAbortError(error);
  }

  /** Runs one turn of a chat to its end. Every failure is reported in the chat, then thrown; a stop just ends it. */
  run(
    context: any,
    input: StartTaskInput,
    signal: AbortSignal,
    startMode: StartTaskMode = "normal",
  ): Promise<void> {
    return this.core.runner.run(context, input, signal, startMode);
  }

  /**
   * Settles once a stop of the session's run would keep the message the run was started with; null when it would
   * already.
   */
  pendingRunInput(sessionId: string): Promise<void> | null {
    return this.core.runs.pendingInputOf(sessionId);
  }

  /** Forgets the models a session is bound to, and stops its background audits. */
  releaseSessionModelBinding(sessionId: string): void {
    this.core.releaseSessionModels(sessionId);
  }

  /**
   * Outbound copy of a stored session (IPC / WebSocket): messages are redacted plain data (see historyRedaction),
   * not message instances. Internal code reads sessions through chatHistoryService.
   */
  loadChatSession(sessionId: string): ChatSession | null {
    return this.core.sessions.loadChatSession(sessionId);
  }

  /**
   * Desktop-only runtime hydration: the bounded post-compaction context of a session, redacted like
   * loadChatSession().
   */
  loadChatRuntimeSession(sessionId: string): ChatSession | null {
    return this.core.sessions.loadChatRuntimeSession(sessionId);
  }

  listStoredChatSessions(): StoredChatSession[] {
    return this.core.sessions.listStoredChatSessions();
  }

  listStoredChatSessionSummaries() {
    return this.core.sessions.listStoredChatSessionSummaries();
  }

  getStoredChatSessionSummary(sessionId: string) {
    return this.core.sessions.getStoredChatSessionSummary(sessionId);
  }

  getAllChatHistory() {
    return this.core.sessions.getAllChatHistory();
  }

  deleteChatSession(sessionId: string): void {
    this.core.sessions.deleteChatSession(sessionId);
  }

  deleteChatSessions(sessionIds: string[]): void {
    this.core.sessions.deleteChatSessions(sessionIds);
  }

  renameChatSession(sessionId: string, newTitle: string): void {
    this.core.sessions.renameChatSession(sessionId, newTitle);
  }

  /** The stored session through the redaction projection (the backend part of exportHistory). */
  exportChatSession(sessionId: string): any | null {
    return this.core.sessions.exportChatSession(sessionId);
  }

  /** The history export of the Electron save dialog and both gateway bridges. Null: no such session. */
  exportHistory(
    sessionId: string,
    mode: HistoryExportMode,
  ): HistoryExport | null {
    return this.core.sessions.exportHistory(sessionId, mode);
  }

  branchFromMessage(
    sourceSessionId: string,
    messageId: string,
    branchSessionId: string,
  ): ReturnType<IAgentRuntime["branchFromMessage"]> {
    return this.core.rewrites.branchFromMessage(
      sourceSessionId,
      messageId,
      branchSessionId,
    );
  }

  rollbackToMessage(
    sessionId: string,
    messageId: string,
  ): ReturnType<IAgentRuntime["rollbackToMessage"]> {
    return this.core.rewrites.rollbackToMessage(sessionId, messageId);
  }
}
