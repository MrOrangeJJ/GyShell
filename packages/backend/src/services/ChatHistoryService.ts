import type { ChatSession } from "../types";
import type { NativeSidecarRecord } from "./model/nativeSidecar";
import type {
  ChatSessionMergeOptions,
  ChatSessionRewriteOptions,
  ChatSessionSummaryRecord,
  StoredChatMessageRecord,
  StoredChatSessionRecord,
} from "./history/historyTypes";
import { HistorySqliteStore } from "./history/HistorySqliteStore";
import type { IChatHistoryRuntime } from "./runtimeContracts";

export type StoredChatSession = StoredChatSessionRecord;

export interface StoredChatHistory {
  sessions: StoredChatSession[];
}

interface ChatHistoryServiceOptions {
  store?: HistorySqliteStore;
}

const isCompactionMarker = (message: StoredChatMessageRecord): boolean =>
  message.data?.data?.additional_kwargs?.last_compaction === true ||
  message.data?.additional_kwargs?.last_compaction === true;

/**
 * Stored message data that names its own row: a message saved without `_gyshellMessageId` (older system prompts,
 * any other id-less message) gets its row id back on load, so the next save updates that row instead of adding a
 * copy under a fresh random id. Returns the input when nothing changes; never mutates it.
 */
const withRowMessageId = (rowId: string, data: any): any => {
  const inner = data?.data;
  if (!rowId || !inner || typeof inner !== "object" || Array.isArray(inner)) {
    return data;
  }
  const kwargs =
    inner.additional_kwargs &&
    typeof inner.additional_kwargs === "object" &&
    !Array.isArray(inner.additional_kwargs)
      ? inner.additional_kwargs
      : undefined;
  const current = kwargs?._gyshellMessageId;
  if (typeof current === "string" && current.length > 0) return data;
  return {
    ...data,
    data: {
      ...inner,
      additional_kwargs: { ...(kwargs || {}), _gyshellMessageId: rowId },
    },
  };
};

const isSystemMessage = (message: StoredChatMessageRecord): boolean =>
  message.data?.type === "system";

const buildRuntimeMessageWindow = (
  messages: StoredChatMessageRecord[],
): StoredChatMessageRecord[] => {
  let markerIndex = -1;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    if (isCompactionMarker(messages[index])) {
      markerIndex = index;
      break;
    }
  }
  if (markerIndex < 0) return messages;

  let leadingSystemCount = 0;
  while (
    leadingSystemCount < messages.length &&
    isSystemMessage(messages[leadingSystemCount])
  ) {
    leadingSystemCount += 1;
  }
  return [
    ...messages.slice(0, leadingSystemCount),
    ...messages.slice(Math.max(markerIndex, leadingSystemCount)),
  ];
};

export class ChatHistoryService implements IChatHistoryRuntime {
  private readonly store: HistorySqliteStore;

  constructor(options?: ChatHistoryServiceOptions) {
    this.store = options?.store || new HistorySqliteStore();
  }

  /**
   * Authoritative replacement used by explicit history rewrites such as
   * rollback and branch creation. A branch passes its source session so the
   * native records of the copied messages are copied in the same write.
   * expectedRevision fences the rewrite (StaleChatSessionWriteError, nothing
   * written): the revision of the snapshot being rewritten (see
   * loadSessionSnapshot), or null for a session that must not exist yet.
   */
  saveSession(
    session: ChatSession,
    options?: ChatSessionRewriteOptions,
  ): void {
    const header = this.store.loadChatSessionHeader(session.id);
    const now = Date.now();
    const messages = this.serializeSessionMessages(session);
    this.store.saveChatSession({
      id: session.id,
      title: header?.title || session.title,
      messages,
      lastCheckpointOffset: session.lastCheckpointOffset,
      lastProfileMaxTokens: session.lastProfileMaxTokens,
      createdAt: header?.createdAt || now,
      updatedAt: now,
    }, options);
  }

  /**
   * Starts a writer epoch for a run (see HistorySqliteStore.claimChatSessionRevision); pass the returned revision to
   * saveRuntimeSession so a save from a superseded run is refused.
   */
  claimSessionRevision(sessionId: string): number {
    return this.store.claimChatSessionRevision(sessionId);
  }

  /**
   * Merge a bounded runtime checkpoint into the append-preserving transcript,
   * then replace only the small runtime context materialization. With
   * expectedRevision the merge throws StaleChatSessionWriteError (writing
   * nothing) once the session moved to another revision. nativeRecords are
   * written in the same transaction as the messages they belong to.
   */
  saveRuntimeSession(
    session: ChatSession,
    rawSession?: ChatSession,
    options?: ChatSessionMergeOptions,
  ): void {
    const header = this.store.loadChatSessionHeader(session.id);
    const now = Date.now();
    const runtimeMessages = this.serializeSessionMessages(session);
    const rawMessages = rawSession
      ? this.serializeSessionMessages(rawSession)
      : runtimeMessages;
    const record: StoredChatSessionRecord = {
      id: session.id,
      title: header?.title || session.title,
      messages: runtimeMessages,
      lastCheckpointOffset:
        session.lastCheckpointOffset ?? header?.lastCheckpointOffset ?? 0,
      lastProfileMaxTokens:
        session.lastProfileMaxTokens ?? header?.lastProfileMaxTokens,
      createdAt: header?.createdAt || now,
      updatedAt: now,
    };
    const rawRecord = { ...record, messages: rawMessages };
    this.store.mergeChatSessionTranscript(rawRecord, options);
  }

  private serializeSessionMessages(
    session: ChatSession,
  ): StoredChatMessageRecord[] {
    return Array.from(session.messages.entries()).map(([id, message]) => ({
      id,
      type:
        typeof (message as any)._getType === "function"
          ? (message as any)._getType()
          : typeof (message as any).type === "string"
            ? (message as any).type
            : typeof (message as any).data?.type === "string"
              ? (message as any).data.type
              : "unknown",
      data: message,
    }));
  }

  /**
   * Stored native sidecars of some messages of a session, re-validated on
   * read; `invalid` counts the records that no longer validate (skipped).
   */
  loadNativeSidecars(
    sessionId: string,
    messageIds?: readonly string[],
  ): { records: NativeSidecarRecord[]; invalid: number } {
    return this.store.loadNativeSidecars(sessionId, messageIds);
  }

  loadSession(sessionId: string): ChatSession | null {
    const storedSession = this.store.loadChatSession(sessionId);
    return storedSession ? this.mapStoredSession(storedSession) : null;
  }

  /** The session and the revision it was read at, for a fenced authoritative rewrite (saveSession). */
  loadSessionSnapshot(
    sessionId: string,
  ): { session: ChatSession; revision: number } | null {
    const snapshot = this.store.loadChatSessionSnapshot(sessionId);
    return snapshot
      ? {
          session: this.mapStoredSession(snapshot.session),
          revision: snapshot.revision,
        }
      : null;
  }

  loadRuntimeSession(sessionId: string): ChatSession | null {
    const header = this.store.loadChatSessionHeader(sessionId);
    if (!header) return null;

    let runtimeMessages: StoredChatMessageRecord[];
    if (
      typeof header.runtimeStartPosition === "number" &&
      header.runtimeMarkerMessageId
    ) {
      runtimeMessages = [
        ...this.store.loadLeadingChatSystemMessages(
          sessionId,
          header.runtimeStartPosition,
        ),
        ...this.store.loadChatSessionMessagesFromPosition(
          sessionId,
          header.runtimeStartPosition,
        ),
      ];
    } else {
      // A legacy transcript without a compaction marker has no safe runtime
      // boundary. Load it in full so TokenManager can perform the first
      // compaction without silently dropping early user or tool context.
      const storedSession = this.store.loadChatSession(sessionId);
      if (!storedSession) return null;
      runtimeMessages = storedSession.messages;
    }

    return this.mapStoredSession({
      id: header.id,
      title: header.title,
      messages: buildRuntimeMessageWindow(runtimeMessages),
      lastCheckpointOffset: header.lastCheckpointOffset,
      lastProfileMaxTokens: header.lastProfileMaxTokens,
      createdAt: header.createdAt,
      updatedAt: header.updatedAt,
    });
  }

  private mapStoredSession(storedSession: StoredChatSessionRecord): ChatSession {
    const messages = new Map<string, any>();
    for (const message of storedSession.messages) {
      messages.set(message.id, withRowMessageId(message.id, message.data));
    }
    return {
      id: storedSession.id,
      title: storedSession.title,
      messages,
      lastCheckpointOffset: storedSession.lastCheckpointOffset,
      lastProfileMaxTokens: storedSession.lastProfileMaxTokens,
    };
  }

  getAllSessions(): StoredChatSession[] {
    return this.store.listChatSessions();
  }

  getAllSessionSummaries(): ChatSessionSummaryRecord[] {
    return this.store.listChatSessionSummaries();
  }

  getSessionSummary(sessionId: string): ChatSessionSummaryRecord | null {
    return this.store.loadChatSessionSummary(sessionId);
  }

  deleteSession(sessionId: string): void {
    this.store.deleteChatSessions([sessionId]);
  }

  deleteSessions(sessionIds: string[]): void {
    this.store.deleteChatSessions(sessionIds);
  }

  clearAll(): void {
    this.store.clearChatSessions();
  }

  /** Keeps the session's time; a session first created by the rename starts now. */
  renameSession(sessionId: string, newTitle: string): void {
    this.store.renameChatSession(sessionId, newTitle, Date.now());
  }

  exportSession(sessionId: string): StoredChatSession | null {
    return this.store.loadChatSession(sessionId);
  }
}
