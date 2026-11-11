/**
 * Rows of the native_sidecars table: the native records a chat session stores with its messages. Each function runs
 * on the connection it is given; HistorySqliteStore owns the connection and its transactions.
 */
import type { DatabaseHandle } from "./betterSqlite3Runtime";
import type { ChatSessionNativeRecords } from "./historyTypes";
import {
  SIDECAR_KINDS,
  validateSidecarRecord,
  type NativeSidecarRecord,
} from "../model/nativeSidecar";

export interface PreparedNativeRecords {
  sidecars: Array<{ record: NativeSidecarRecord; payloadJson: string }>;
  messageIds: string[];
}

/** native_sidecars columns that make two rows the same record (session_id aside: a branch copies records). */
const SIDECAR_RECORD_COLUMNS = [
  "message_id",
  "turn_id",
  "kind",
  "redaction",
  "target_fingerprint",
  "replay_key",
  "prefix_digest",
  "content_hash",
  "schema",
  "payload_json",
  "created_at",
] as const;

type SidecarRecordColumn = (typeof SIDECAR_RECORD_COLUMNS)[number];

const sidecarColumnValues = (
  record: NativeSidecarRecord,
  payloadJson: string,
): Record<SidecarRecordColumn, string | number> => ({
  message_id: record.messageId,
  turn_id: record.turnId,
  kind: record.kind,
  redaction: record.redaction,
  target_fingerprint: record.targetFingerprint,
  replay_key: record.replayKey,
  prefix_digest: record.prefixDigest,
  content_hash: record.contentHash,
  schema: record.schema,
  payload_json: payloadJson,
  created_at: record.createdAt,
});

/** SQL: the rows aliased `left` and `right` hold the same record. */
const SAME_SIDECAR_COLUMNS = (left: string, right: string): string =>
  SIDECAR_RECORD_COLUMNS.map((column) => `${left}.${column} = ${right}.${column}`).join(" AND ");

/** Validates the records of one write before its transaction; a bad record refuses the whole write. */
export const prepareNativeRecords = (
  sessionId: string,
  records: ChatSessionNativeRecords | undefined,
): PreparedNativeRecords | null => {
  const sidecars = records?.sidecars ?? [];
  if (sidecars.length === 0) return null;
  const refuse = (reason: string): never => {
    throw new Error(
      `Invalid native records for chat session ${JSON.stringify(sessionId)}: ${reason}; nothing was written.`,
    );
  };
  const messageIds = new Set<string>();
  const sidecarIds = new Set<string>();
  const prepared: PreparedNativeRecords = { sidecars: [], messageIds: [] };
  for (const record of sidecars) {
    const checked = validateSidecarRecord(record);
    if (!checked.ok) refuse(`sidecar ${JSON.stringify(record?.sidecarId)} ${checked.reason}`);
    if (record.sessionId !== sessionId) {
      refuse(`sidecar ${JSON.stringify(record.sidecarId)} belongs to session ${JSON.stringify(record.sessionId)}`);
    }
    if (sidecarIds.has(record.sidecarId)) refuse(`sidecar ${JSON.stringify(record.sidecarId)} is listed twice`);
    sidecarIds.add(record.sidecarId);
    messageIds.add(record.messageId);
    prepared.sidecars.push({ record, payloadJson: JSON.stringify(record.payload) });
  }
  prepared.messageIds = Array.from(messageIds);
  return prepared;
};

/** Records of messages the session no longer holds (call inside the transaction that removed them). */
export function pruneNativeRecords(db: DatabaseHandle, sessionId: string): void {
  db
    .prepare(
      `DELETE FROM native_sidecars
       WHERE session_id = ?
         AND message_id NOT IN (SELECT message_id FROM chat_session_messages WHERE session_id = ?)`,
    )
    .run(sessionId, sessionId);
}

/**
 * Writes the records (call inside the transaction that wrote their messages). A sidecar id the session already
 * holds is accepted only for the same record (a retried save); a different record under it refuses the whole
 * write, so a save never reports native material as committed while the store keeps other material.
 */
export function writeNativeRecords(db: DatabaseHandle, sessionId: string, prepared: PreparedNativeRecords): void {
  const holdsMessage = db.prepare(
    "SELECT 1 FROM chat_session_messages WHERE session_id = ? AND message_id = ?",
  );
  for (const messageId of prepared.messageIds) {
    if (!holdsMessage.get(sessionId, messageId)) {
      throw new Error(
        `Invalid native records for chat session ${JSON.stringify(sessionId)}: message ${JSON.stringify(messageId)} is not in the session; nothing was written.`,
      );
    }
  }
  const selectStored = db.prepare(
    `SELECT ${SIDECAR_RECORD_COLUMNS.join(", ")}
     FROM native_sidecars
     WHERE session_id = ? AND sidecar_id = ?`,
  );
  const insertSidecar = db.prepare(
    `INSERT INTO native_sidecars (
       sidecar_id, session_id, ${SIDECAR_RECORD_COLUMNS.join(", ")}
     ) VALUES (?, ?, ${SIDECAR_RECORD_COLUMNS.map(() => "?").join(", ")})`,
  );
  for (const { record, payloadJson } of prepared.sidecars) {
    const values = sidecarColumnValues(record, payloadJson);
    const stored = selectStored.get(sessionId, record.sidecarId) as
      | Record<string, unknown>
      | undefined;
    if (stored) {
      if (SIDECAR_RECORD_COLUMNS.some((column) => stored[column] !== values[column])) {
        throw new Error(
          `Invalid native records for chat session ${JSON.stringify(sessionId)}: sidecar ${JSON.stringify(record.sidecarId)} is already stored with different content; nothing was written.`,
        );
      }
      continue;
    }
    insertSidecar.run(
      record.sidecarId,
      sessionId,
      ...SIDECAR_RECORD_COLUMNS.map((column) => values[column]),
    );
  }
}

/** Reads the sidecars of a session id the caller has checked (HistorySqliteStore.loadNativeSidecars). */
export function readNativeSidecars(
  db: DatabaseHandle,
  exactSessionId: string,
  messageIds?: readonly string[],
): { records: NativeSidecarRecord[]; invalid: number } {
  const columns = `sidecar_id, session_id, message_id, turn_id, kind, redaction, target_fingerprint, replay_key,
              prefix_digest, content_hash, schema, payload_json, created_at`;
  const rows = (
    messageIds
      ? db
          .prepare(
            `SELECT ${columns}
             FROM native_sidecars
             WHERE session_id = ? AND message_id IN (SELECT value FROM json_each(?))
             ORDER BY created_at ASC, sidecar_id ASC`,
          )
          .all(exactSessionId, JSON.stringify(Array.from(new Set(messageIds))))
      : db
          .prepare(
            `SELECT ${columns}
             FROM native_sidecars
             WHERE session_id = ?
             ORDER BY created_at ASC, sidecar_id ASC`,
          )
          .all(exactSessionId)
  ) as Array<Record<string, any>>;
  const records: NativeSidecarRecord[] = [];
  let invalid = 0;
  for (const row of rows) {
    let payload: unknown;
    try {
      payload = JSON.parse(String(row.payload_json));
    } catch {
      invalid += 1;
      continue;
    }
    const record = {
      kind: row.kind,
      payload,
      redaction: row.redaction,
      targetFingerprint: row.target_fingerprint,
      replayKey: row.replay_key,
      prefixDigest: row.prefix_digest,
      contentHash: row.content_hash,
      schema: Number(row.schema),
      sidecarId: row.sidecar_id,
      sessionId: row.session_id,
      turnId: row.turn_id,
      messageId: row.message_id,
      createdAt: Number(row.created_at),
    } as NativeSidecarRecord;
    if (
      !(SIDECAR_KINDS as readonly string[]).includes(String(row.kind)) ||
      !validateSidecarRecord(record).ok
    ) {
      invalid += 1;
      continue;
    }
    records.push(record);
  }
  return { records, invalid };
}

/**
 * Copies the source session's records of the messages the target session holds (same ids, new session). A record
 * the target already holds under the same sidecar id is kept only when it is the same record; a different one
 * refuses the whole write (the copied messages' turn metadata names the source's record).
 */
export function copyNativeRecords(db: DatabaseHandle, sourceSessionId: string, targetSessionId: string): void {
  const conflict = db
    .prepare(
      `SELECT source.sidecar_id AS sidecar_id
       FROM native_sidecars AS source
       JOIN native_sidecars AS target
         ON target.session_id = ? AND target.sidecar_id = source.sidecar_id
       WHERE source.session_id = ?
         AND source.message_id IN (SELECT message_id FROM chat_session_messages WHERE session_id = ?)
         AND NOT (${SAME_SIDECAR_COLUMNS("source", "target")})
       LIMIT 1`,
    )
    .get(targetSessionId, sourceSessionId, targetSessionId) as
    | { sidecar_id: string }
    | undefined;
  if (conflict) {
    throw new Error(
      `Cannot copy native records from chat session ${JSON.stringify(sourceSessionId)} to ${JSON.stringify(targetSessionId)}: sidecar ${JSON.stringify(conflict.sidecar_id)} is already stored there with different content; nothing was written.`,
    );
  }
  db
    .prepare(
      `INSERT OR IGNORE INTO native_sidecars (
         sidecar_id, session_id, message_id, turn_id, kind, redaction, target_fingerprint, replay_key,
         prefix_digest, content_hash, schema, payload_json, created_at
       )
       SELECT sidecar_id, ?, message_id, turn_id, kind, redaction, target_fingerprint, replay_key,
              prefix_digest, content_hash, schema, payload_json, created_at
       FROM native_sidecars
       WHERE session_id = ?
         AND message_id IN (SELECT message_id FROM chat_session_messages WHERE session_id = ?)`,
    )
    .run(targetSessionId, sourceSessionId, targetSessionId);
}
