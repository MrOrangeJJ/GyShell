/**
 * chat_session_messages rows as read, and the stored message JSON they hold: the shapes HistorySqliteStore and the
 * read_file supplement repair read alike.
 */

export interface ChatSessionMessageRow {
  position?: number;
  message_id: string;
  message_type: string;
  message_data_json: string;
  is_compaction_marker?: number | null;
}

export type StoredMessageData = Record<string, any>;

export const asStoredMessageData = (value: unknown): StoredMessageData | null =>
  value && typeof value === "object" && !Array.isArray(value)
    ? (value as StoredMessageData)
    : null;

/**
 * Role of a stored row: its stored message's own type, else (JSON without one) the message_type column. The column
 * alone is not enough: releases before 2.0.0 that kept history in SQLite wrote "unknown" there for every row they saved.
 */
export const storedRowRole = (
  row: ChatSessionMessageRow,
  data: StoredMessageData | null,
): string => (typeof data?.type === "string" ? data.type : row.message_type);
