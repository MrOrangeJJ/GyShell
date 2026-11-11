import type { ChatMessage, UIChatSession } from "../../types/ui-chat";
import type { UiMessageGeometryIndex } from "@gyshell/shared";
import type { NativeSidecarRecord } from "../model/nativeSidecar";

export interface StoredChatMessageRecord {
  id: string;
  type: string;
  data: any;
}

export interface StoredChatSessionRecord {
  id: string;
  title: string;
  messages: StoredChatMessageRecord[];
  lastCheckpointOffset: number;
  lastProfileMaxTokens?: number;
  createdAt: number;
  updatedAt: number;
}

export interface ChatSessionSummaryRecord {
  id: string;
  title: string;
  updatedAt: number;
  createdAt: number;
  messagesCount: number;
  lastCheckpointOffset: number;
  lastProfileMaxTokens?: number;
}

export interface StoredChatSessionHeader extends ChatSessionSummaryRecord {
  runtimeStartPosition?: number;
  runtimeMarkerMessageId?: string;
}

export interface PositionedUiMessage {
  position: number;
  message: ChatMessage;
}

export interface UiMessagePage {
  sessionId: string;
  entries: PositionedUiMessage[];
  totalCount: number;
  startPosition: number | null;
  endPosition: number | null;
  hasOlder: boolean;
  hasNewer: boolean;
  uiRevision: number;
}

export interface UiMessagePageRequest {
  limit?: number;
  beforePosition?: number;
  afterPosition?: number;
  aroundPosition?: number;
}

export type { UiMessageGeometryIndex };

export interface UiMessageSearchMatch {
  messageId: string;
  position: number;
  preview: string;
}

export interface UiMessageSearchResult {
  sessionId: string;
  query: string;
  matches: UiMessageSearchMatch[];
  totalMatches: number;
  truncated: boolean;
  uiRevision: number;
}

export interface UiFullMessagesResult {
  sessionId: string;
  messages: ChatMessage[];
  uiRevision: number;
}

export interface UISessionSummaryRecord {
  id: string;
  title: string;
  updatedAt: number;
  messagesCount: number;
  lastMessagePreview: string;
  uiRevision: number;
}

export interface UISessionRecord extends UIChatSession {
  messages: ChatMessage[];
}

/**
 * Native material committed with assistant messages: replay-only sidecars. Written in the
 * transaction that writes the messages; a record must belong to the session and to a message the session holds after
 * the write. (A turn's wire tool names and call ids are not stored: each request derives them again from the
 * application identities, deterministically, so a stored copy would add nothing.)
 */
export interface ChatSessionNativeRecords {
  sidecars?: readonly NativeSidecarRecord[];
}

/**
 * Write fencing: a stale run never overwrites a newer transcript. chat_sessions.revision is the transcript epoch: a
 * run claims the session (a new epoch) before it loads the transcript, and authoritative rewrites (rollback, branch,
 * repair) start a new epoch too. A save fenced with the revision its writer claimed is applied only while that
 * revision is still current.
 *
 * Epochs come from one store-wide counter, so a revision value is never used twice, for any session, even after a
 * delete. A claim on a session that has no stored row yet is kept in chat_session_claims until the first save
 * creates the row at that revision (or the session is deleted): two first runs get different epochs, and a run that
 * started before a delete cannot recreate the session, after a restart too.
 */
export interface ChatSessionWriteFence {
  /**
   * Revision the writer claimed or read with its snapshot; the save is refused when the current one differs.
   * null: the session must not exist yet (no stored row and no pending claim).
   */
  expectedRevision?: number | null;
}

/** A fenced save found another transcript epoch (or a deleted, or an already existing session): nothing was written. */
export class StaleChatSessionWriteError extends Error {
  constructor(
    readonly sessionId: string,
    /** null: the writer expected the session not to exist */
    readonly expectedRevision: number | null,
    /** null: the session does not exist (deleted, or never saved nor claimed) */
    readonly actualRevision: number | null,
  ) {
    super(
      expectedRevision === null
        ? `Chat session ${JSON.stringify(sessionId)} already exists (revision ${actualRevision}); the write was dropped.`
        : actualRevision === null
          ? `Chat session ${JSON.stringify(sessionId)} no longer exists (expected revision ${expectedRevision}); the write was dropped.`
          : `Chat session ${JSON.stringify(sessionId)} is at revision ${actualRevision}, not ${expectedRevision}; the write was dropped.`,
    );
    this.name = "StaleChatSessionWriteError";
  }
}

export type ChatSessionMergeOptions = ChatSessionWriteFence & {
  nativeRecords?: ChatSessionNativeRecords;
};

export interface ChatSessionWindowOptions extends ChatSessionWriteFence {
  startPosition?: number;
  leadingMessages?: StoredChatMessageRecord[];
  /** Branch: copy this session's native records of the messages the window writes. */
  copyNativeRecordsFrom?: string;
}

/** Options of a whole-transcript authoritative rewrite (rollback, branch). */
export type ChatSessionRewriteOptions = Pick<
  ChatSessionWindowOptions,
  "copyNativeRecordsFrom" | "expectedRevision"
>;
