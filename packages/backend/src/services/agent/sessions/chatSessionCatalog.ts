import type { ChatSession } from "../../../types";
import type { StoredChatSession } from "../../ChatHistoryService";
import type { UIHistoryService } from "../../UIHistoryService";
import {
  buildHistoryExport,
  type HistoryExport,
  type HistoryExportMode,
} from "../../history/historyExport";
import { redactHistoryValue } from "../../history/historyRedaction";
import type { IChatHistoryRuntime } from "../../runtimeContracts";
import type { AgentSettingsState } from "../agentSettingsState";
import type { FallbackCompactionExports } from "../compaction/fallbackExports";
import {
  readAgentSessionId,
  requireAgentSessionId,
  requireAgentSessionIds,
} from "../sessionIds";

export interface ChatSessionCatalogPorts {
  chatHistoryService: Pick<
    IChatHistoryRuntime,
    | "loadSession"
    | "loadRuntimeSession"
    | "getAllSessions"
    | "getAllSessionSummaries"
    | "getSessionSummary"
    | "deleteSession"
    | "deleteSessions"
    | "renameSession"
    | "exportSession"
  >;
  uiHistoryService: Pick<
    UIHistoryService,
    | "getSession"
    | "getAllSessionSummaries"
    | "toReadableMarkdown"
    | "deleteSession"
    | "deleteSessions"
    | "renameSession"
  >;
  settings: Pick<AgentSettingsState, "shouldKeepDebugPayloadInPersistence">;
  fallbackExports: Pick<FallbackCompactionExports, "deleteExportsForSession">;
  /** forgets the models and running audits a session holds */
  releaseSessionModels: (sessionId: string) => void;
}

/** The stored chats: reading, listing, renaming, exporting and deleting them. */
export class ChatSessionCatalog {
  /**
   * Sessions deleted in this process. Nothing recreates one: no run of it starts, a run already running has its saves
   * dropped, and a rename is refused. A delete that failed halfway leaves the UI history, which the gateway lists again
   * (it takes its delete back), until a second delete finishes it.
   */
  private deletedSessionIds: Set<string> = new Set();

  constructor(private readonly ports: ChatSessionCatalogPorts) {}

  /** Whether the chat was deleted in this process. */
  isDeleted(sessionId: string): boolean {
    return this.deletedSessionIds.has(sessionId);
  }

  /**
   * The error a run of a chat deleted here is refused with, or null when the chat may run. A run of it would call
   * models and run commands whose results are never stored (every run save of a deleted chat is dropped). Only a
   * delete that failed halfway leaves such a chat reachable: its UI history is left, and the gateway takes its own
   * delete back, so a window can still send.
   */
  refuseRunOfDeletedChat(sessionId: string): Error | null {
    if (this.deletedSessionIds.has(sessionId)) {
      return new Error(
        `Chat ${sessionId} was deleted, so it cannot run. Delete it again to finish removing it.`,
      );
    }
    return null;
  }

  /**
   * Outbound copy of a stored session (IPC / WebSocket): messages are redacted plain data (see historyRedaction),
   * not message instances. Internal code reads sessions through chatHistoryService.
   */
  loadChatSession(sessionId: string): ChatSession | null {
    const exactSessionId = readAgentSessionId(sessionId);
    return exactSessionId === undefined
      ? null
      : this.redactOutboundSession(
          this.ports.chatHistoryService.loadSession(exactSessionId),
        );
  }

  /**
   * Desktop-only runtime hydration. Unlike loadChatSession(), this never
   * materializes the authoritative transcript and returns only the bounded
   * post-compaction context needed to resume an agent run. Outbound copy,
   * redacted like loadChatSession().
   */
  loadChatRuntimeSession(sessionId: string): ChatSession | null {
    const exactSessionId = readAgentSessionId(sessionId);
    return exactSessionId === undefined
      ? null
      : this.redactOutboundSession(
          this.ports.chatHistoryService.loadRuntimeSession(exactSessionId),
        );
  }

  private redactOutboundSession(
    session: ChatSession | null,
  ): ChatSession | null {
    if (!session) return null;
    return {
      ...session,
      messages: redactHistoryValue(session.messages, {
        keepRawResponse:
          this.ports.settings.shouldKeepDebugPayloadInPersistence(),
      }),
    };
  }

  listStoredChatSessions(): StoredChatSession[] {
    return this.ports.chatHistoryService.getAllSessions();
  }

  listStoredChatSessionSummaries() {
    return this.ports.chatHistoryService.getAllSessionSummaries();
  }

  getStoredChatSessionSummary(sessionId: string) {
    const exactSessionId = readAgentSessionId(sessionId);
    return exactSessionId === undefined
      ? null
      : this.ports.chatHistoryService.getSessionSummary(exactSessionId);
  }

  getAllChatHistory() {
    const backendSessions = this.listStoredChatSessionSummaries();
    const uiSessions = this.ports.uiHistoryService.getAllSessionSummaries();
    const uiById = new Map(
      uiSessions.map((session) => [session.id, session] as const),
    );

    return backendSessions
      .map((backend) => {
        const ui = uiById.get(backend.id);
        return {
          ...backend,
          title: ui?.title || backend.title,
          // Chat activity (user messages, rollbacks), which every chat list sorts
          // by; the transcript's own time also moves with each agent save.
          updatedAt: ui?.updatedAt ?? backend.updatedAt,
          messagesCount: ui?.messagesCount || 0,
          lastMessagePreview: ui?.lastMessagePreview || "",
        };
      })
      .sort((left, right) => right.updatedAt - left.updatedAt);
  }

  deleteChatSession(sessionId: string): void {
    sessionId = requireAgentSessionId(sessionId);
    this.ports.releaseSessionModels(sessionId);
    this.ports.fallbackExports.deleteExportsForSession(sessionId);
    this.ports.chatHistoryService.deleteSession(sessionId);
    this.deletedSessionIds.add(sessionId);
    this.ports.uiHistoryService.deleteSession(sessionId);
  }

  deleteChatSessions(sessionIds: string[]): void {
    const ids = requireAgentSessionIds(sessionIds);
    if (ids.length === 0) {
      return;
    }
    ids.forEach((id) => this.ports.releaseSessionModels(id));
    ids.forEach((id) => this.ports.fallbackExports.deleteExportsForSession(id));
    this.ports.chatHistoryService.deleteSessions(ids);
    ids.forEach((id) => this.deletedSessionIds.add(id));
    this.ports.uiHistoryService.deleteSessions(ids);
  }

  /**
   * Renaming a missing history creates it, so a chat deleted here would come back (a delete that failed halfway
   * leaves the UI history, which the gateway lists again): such a chat is renamed in neither history, and the caller
   * gets an error, so no client is told of a rename.
   */
  renameChatSession(sessionId: string, newTitle: string): void {
    sessionId = requireAgentSessionId(sessionId);
    if (this.deletedSessionIds.has(sessionId)) {
      throw new Error(`Chat ${sessionId} was deleted, so it was not renamed.`);
    }
    // A rename is not chat activity: a UI history first created by it starts at
    // the transcript's time, so the chat keeps its place in recency order.
    const transcriptUpdatedAt =
      this.ports.chatHistoryService.getSessionSummary(sessionId)?.updatedAt;
    this.ports.chatHistoryService.renameSession(sessionId, newTitle);
    this.ports.uiHistoryService.renameSession(
      sessionId,
      newTitle,
      transcriptUpdatedAt,
    );
  }

  /** The stored session through the redaction projection (the backend part of exportHistory). */
  exportChatSession(sessionId: string): any | null {
    const exactSessionId = readAgentSessionId(sessionId);
    if (exactSessionId === undefined) return null;
    const stored = this.ports.chatHistoryService.exportSession(exactSessionId);
    return stored
      ? redactHistoryValue(stored, {
          keepRawResponse:
            this.ports.settings.shouldKeepDebugPayloadInPersistence(),
        })
      : null;
  }

  /**
   * The history export of the Electron save dialog and both gateway bridges (history/historyExport.ts): the stored
   * transcript and the chat view's copy, both projected. Null: no such session.
   */
  exportHistory(
    sessionId: string,
    mode: HistoryExportMode,
  ): HistoryExport | null {
    const exactSessionId = readAgentSessionId(sessionId);
    if (exactSessionId === undefined) return null;
    const storedSession =
      this.ports.chatHistoryService.exportSession(exactSessionId);
    if (!storedSession) return null;
    return buildHistoryExport(mode, {
      storedSession,
      uiSession: this.ports.uiHistoryService.getSession(exactSessionId),
      toReadableMarkdown: (messages, title) =>
        this.ports.uiHistoryService.toReadableMarkdown(messages, title),
      redaction: {
        keepRawResponse:
          this.ports.settings.shouldKeepDebugPayloadInPersistence(),
      },
    });
  }
}
