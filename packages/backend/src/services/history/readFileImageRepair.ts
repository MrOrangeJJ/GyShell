/**
 * The one-time read_file supplement repair: drops the copies of read_file image supplements that earlier releases'
 * saves repeated, and gives each kept supplement its row's id. HistorySqliteStore runs it
 * (repairReadFileImageSupplementDuplicates), one transaction per session.
 */
import { createHash } from "node:crypto";
import type { DatabaseHandle } from "./betterSqlite3Runtime";
import {
  asStoredMessageData,
  storedRowRole,
  type ChatSessionMessageRow,
  type StoredMessageData,
} from "./storedChatMessageRows";

export interface ReadFileImageSupplementRepairResult {
  sessionsScanned: number;
  sessionsRepaired: number;
  removedMessages: number;
  assignedMessageIds: number;
}

export const noReadFileImageSupplementRepair = (): ReadFileImageSupplementRepairResult => ({
  sessionsScanned: 0,
  sessionsRepaired: 0,
  removedMessages: 0,
  assignedMessageIds: 0,
});

/**
 * Version of the one-time read_file supplement repair recorded in history_meta. Version 1 (2.0.0) judged rows by the
 * message_type column, so it skipped rows saved with "unknown" there, and it kept the first copies of a repeated
 * block, which could drop an image. Version 2 runs once on databases version 1 marked: the rows version 1 kept carry
 * their id, so it leaves them as they are. A higher recorded version (a later release's repair) counts as done, so
 * the mark is only ever raised.
 */
const READ_FILE_IMAGE_SUPPLEMENT_REPAIR_VERSION = 2;
const READ_FILE_IMAGE_SUPPLEMENT_REPAIR_KEY = "read_file_image_supplement_repair_version";
const READ_FILE_IMAGE_BRIDGE_TEXT = "let me see";
const READ_FILE_IMAGE_PROMPT_TEXT =
  "This is the image of the file that was read. Please Continue.";

const parseJsonSafely = (value: string): unknown => {
  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
};

const getStoredMessagePayload = (
  data: unknown,
): StoredMessageData => {
  const record = asStoredMessageData(data);
  if (!record) return {};
  const nested = record.data;
  return nested && typeof nested === "object" && !Array.isArray(nested)
    ? nested
    : record;
};

const getStoredMessageAdditionalKwargs = (
  data: unknown,
): Record<string, any> => {
  const value = getStoredMessagePayload(data).additional_kwargs;
  return value && typeof value === "object" && !Array.isArray(value)
    ? value
    : {};
};

const hasStoredMessageId = (data: StoredMessageData): boolean => {
  const value = getStoredMessageAdditionalKwargs(data)._gyshellMessageId;
  return typeof value === "string" && value.trim().length > 0;
};

const isReadFileImageMessage = (
  row: ChatSessionMessageRow,
  data: StoredMessageData,
): boolean => {
  if (storedRowRole(row, data) !== "human" || hasStoredMessageId(data)) return false;
  const content = getStoredMessagePayload(data).content;
  if (!Array.isArray(content)) return false;
  return (
    content.some(
      (part: any) =>
        part &&
        typeof part === "object" &&
        part.type === "text" &&
        part.text === READ_FILE_IMAGE_PROMPT_TEXT,
    ) &&
    content.some(
      (part: any) =>
        part &&
        typeof part === "object" &&
        part.type === "image_url" &&
        typeof part.image_url?.url === "string" &&
        part.image_url.url.length > 0,
    )
  );
};

const isReadFileImageBridgeMessage = (
  row: ChatSessionMessageRow,
  data: StoredMessageData,
): boolean =>
  storedRowRole(row, data) === "ai" &&
  !hasStoredMessageId(data) &&
  getStoredMessagePayload(data).content === READ_FILE_IMAGE_BRIDGE_TEXT;

const readFileImageSignature = (data: StoredMessageData): string =>
  createHash("sha256")
    .update(JSON.stringify(getStoredMessagePayload(data).content))
    .digest("hex");

/**
 * The read_file supplements a repair keeps, in order: all of them when `keepCount` covers them, else the first of
 * each image. A repeated run of one image is one supplement, so A A A B B B keeps A and B (not the first two, A A).
 * `keepCount` is below the total only when it counts the distinct images; any other count keeps all of them.
 */
const keptReadFileSupplements = <T extends { signature: string }>(
  supplements: T[],
  keepCount: number,
): T[] => {
  if (keepCount >= supplements.length) return supplements;
  const seen = new Set<string>();
  const firstOfEach = supplements.filter((supplement) => {
    if (seen.has(supplement.signature)) return false;
    seen.add(supplement.signature);
    return true;
  });
  return firstOfEach.length === keepCount ? firstOfEach : supplements;
};

const assignStoredMessageId = (
  data: StoredMessageData,
  messageId: string,
): StoredMessageData => {
  const payload = getStoredMessagePayload(data);
  const hasNestedPayload = payload !== data;
  const updatedPayload = {
    ...payload,
    additional_kwargs: {
      ...getStoredMessageAdditionalKwargs(data),
      _gyshellMessageId: messageId,
    },
  };
  return hasNestedPayload ? { ...data, data: updatedPayload } : updatedPayload;
};

/** What the repair needs of the store besides its connection. */
export interface ReadFileImageRepairStore {
  /** A new transcript epoch (inside the session's transaction): the rewrite is authoritative. */
  nextChatSessionEpoch(): number;
  /** Drops the native records of messages the session no longer holds (inside the session's transaction). */
  pruneNativeRecords(sessionId: string): void;
}

export function readFileImageSupplementRepairDone(db: DatabaseHandle): boolean {
  const marker = db
    .prepare(
      `SELECT value
       FROM history_meta
       WHERE key = ?`,
    )
    .get(READ_FILE_IMAGE_SUPPLEMENT_REPAIR_KEY) as
    | { value: string }
    | undefined;
  return Number(marker?.value) >= READ_FILE_IMAGE_SUPPLEMENT_REPAIR_VERSION;
}

/** Records the repair as done, at this release's version. */
export function markReadFileImageSupplementRepairDone(db: DatabaseHandle): void {
  db.prepare(
    `INSERT INTO history_meta (key, value)
     VALUES (?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
  ).run(READ_FILE_IMAGE_SUPPLEMENT_REPAIR_KEY, String(READ_FILE_IMAGE_SUPPLEMENT_REPAIR_VERSION));
}

/** Runs the repair (the caller has checked that it is not done yet) and writes its mark. */
export function runReadFileImageSupplementRepair(
  db: DatabaseHandle,
  store: ReadFileImageRepairStore,
  report: (done: number, total: number) => void,
): ReadFileImageSupplementRepairResult {
  // the candidate scan below reads every stored message (seconds on a large history)
  report(0, 0);
  // sessions are found by the supplement's text; each row's stored type decides (not the message_type column)
  const selectCandidateSessions = db.prepare(
    `SELECT DISTINCT session_id
     FROM chat_session_messages
     WHERE message_data_json LIKE '%This is the image of the file that was read. Please Continue.%'
       AND message_data_json LIKE '%"image_url"%'`,
  );
  const selectMessages = db.prepare(
    `SELECT position, message_id, message_type, message_data_json,
            is_compaction_marker
     FROM chat_session_messages
     WHERE session_id = ?
     ORDER BY position ASC`,
  );
  const deleteMessages = db.prepare(
    `DELETE FROM chat_session_messages WHERE session_id = ?`,
  );
  const insertMessage = db.prepare(
    `INSERT INTO chat_session_messages (
       session_id, position, message_id, message_type, message_data_json,
       is_compaction_marker
     ) VALUES (?, ?, ?, ?, ?, ?)`,
  );
  // the repair rewrites the whole transcript: a new epoch, like any authoritative rewrite. The session's date moves
  // only when duplicates were removed: ids alone change nothing the user sees, so the chat keeps its place in the list
  const updateSession = db.prepare(
    `UPDATE chat_sessions SET updated_at = COALESCE(?, updated_at), revision = ? WHERE id = ?`,
  );

  // The scan finds the candidate sessions; each is then read, planned and, when its plan changes something, rewritten
  // in its own transaction
  const candidateSessions = selectCandidateSessions.all() as Array<{
    session_id: string;
  }>;
  // progress units: the scan counts as two per candidate session (it took 55-75% of the repair on a real 2.2 GB
  // history, which had 16 candidates), then one per candidate session
  const scanUnits = Math.max(1, 2 * candidateSessions.length);
  const progressTotal = scanUnits + candidateSessions.length;
  report(scanUnits, progressTotal);
  const planRepair = (rows: ChatSessionMessageRow[]) => {
    let removed = 0;
    let assigned = 0;
    const readFileImageToolCount = rows.reduce((count, row) => {
      const data = asStoredMessageData(
        parseJsonSafely(row.message_data_json),
      );
      if (storedRowRole(row, data) !== "tool") return count;
      return getStoredMessagePayload(data).name === "read_file" &&
        getStoredMessagePayload(data).content === "Image read successfully."
        ? count + 1
        : count;
    }, 0);
    const readFileImageSignatureCount = new Set(
      rows.flatMap((row) => {
        const data = asStoredMessageData(
          parseJsonSafely(row.message_data_json),
        );
        return data && isReadFileImageMessage(row, data)
          ? [readFileImageSignature(data)]
          : [];
      }),
    ).size;
    const repairedRows: Array<
      ChatSessionMessageRow & { data: StoredMessageData; rawData?: string }
    > = [];
    let changed = false;
    // a kept supplement gets its row's id; a row without one (GyShell never writes such a row) stays as it is, so
    // a session repaired before still plans to no change
    const keepSupplement = (row: ChatSessionMessageRow, data: StoredMessageData) => {
      if (row.message_id.trim().length === 0) {
        repairedRows.push({ ...row, data });
        return;
      }
      repairedRows.push({ ...row, data: assignStoredMessageId(data, row.message_id) });
      assigned += 1;
      changed = true;
    };

    const parseStoredData = (raw: string): StoredMessageData | null => {
      try {
        return asStoredMessageData(JSON.parse(raw));
      } catch {
        return null;
      }
    };
    const findSafeRepeatedSupplementCount = (
      signatures: string[],
    ): number => {
      if (readFileImageToolCount < 1 || signatures.length < 2) {
        return signatures.length;
      }
      const uniqueSignatures = new Set(signatures);
      if (
        readFileImageToolCount >= 1 &&
        readFileImageSignatureCount === readFileImageToolCount &&
        uniqueSignatures.size === 1 &&
        signatures.length >= 3
      ) {
        return 1;
      }
      if (uniqueSignatures.size !== readFileImageToolCount) {
        return signatures.length;
      }
      let runCount = 0;
      let shortestRun = Number.POSITIVE_INFINITY;
      let previous = signatures[0];
      let currentRunLength = 0;
      const seenRuns = new Set<string>();
      for (const signature of signatures) {
        if (signature !== previous) {
          seenRuns.add(previous);
          runCount += 1;
          shortestRun = Math.min(shortestRun, currentRunLength);
          previous = signature;
          currentRunLength = 0;
        }
        currentRunLength += 1;
      }
      seenRuns.add(previous);
      runCount += 1;
      shortestRun = Math.min(shortestRun, currentRunLength);
      // Block-shaped repetition is the historical save amplification
      // shape. A short run remains ambiguous with legitimate reads.
      return runCount === uniqueSignatures.size &&
        seenRuns.size === uniqueSignatures.size &&
        shortestRun >= 3
        ? uniqueSignatures.size
        : signatures.length;
    };

    for (let index = 0; index < rows.length; ) {
      const row = rows[index];
      let data: StoredMessageData;
      const parsed = parseStoredData(row.message_data_json);
      if (!parsed) {
        repairedRows.push({
          ...row,
          data: {},
          rawData: row.message_data_json,
        });
        index += 1;
        continue;
      }
      data = parsed;

      const imageRow = isReadFileImageMessage(row, data);
      if (isReadFileImageBridgeMessage(row, data)) {
        const pairs: Array<{
          bridgeRow: ChatSessionMessageRow;
          bridgeData: StoredMessageData;
          imageRow: ChatSessionMessageRow;
          imageData: StoredMessageData;
          signature: string;
        }> = [];
        let cursor = index;
        while (cursor + 1 < rows.length) {
          const bridgeRow = rows[cursor];
          const imageRowAtCursor = rows[cursor + 1];
          const bridgeData = parseStoredData(bridgeRow.message_data_json);
          const imageData = parseStoredData(
            imageRowAtCursor.message_data_json,
          );
          if (
            !bridgeData ||
            !imageData ||
            !isReadFileImageBridgeMessage(bridgeRow, bridgeData) ||
            !isReadFileImageMessage(imageRowAtCursor, imageData)
          ) {
            break;
          }
          pairs.push({
            bridgeRow,
            bridgeData,
            imageRow: imageRowAtCursor,
            imageData,
            signature: readFileImageSignature(imageData),
          });
          cursor += 2;
        }
        if (pairs.length === 0) {
          // a bridge text not followed by an image supplement is an ordinary answer
          repairedRows.push({ ...row, data });
          index += 1;
          continue;
        }
        const keptPairs = keptReadFileSupplements(
          pairs,
          findSafeRepeatedSupplementCount(
            pairs.map((pair) => pair.signature),
          ),
        );
        keptPairs.forEach((pair) => {
          keepSupplement(pair.bridgeRow, pair.bridgeData);
          keepSupplement(pair.imageRow, pair.imageData);
        });
        if (keptPairs.length < pairs.length) {
          removed += (pairs.length - keptPairs.length) * 2;
          changed = true;
        }
        index = cursor;
        continue;
      }

      if (imageRow) {
        const imageRows: Array<{
          row: ChatSessionMessageRow;
          data: StoredMessageData;
          signature: string;
        }> = [];
        let cursor = index;
        while (cursor < rows.length) {
          const imageRowAtCursor = rows[cursor];
          const imageData = parseStoredData(
            imageRowAtCursor.message_data_json,
          );
          if (
            !imageData ||
            !isReadFileImageMessage(imageRowAtCursor, imageData)
          ) {
            break;
          }
          imageRows.push({
            row: imageRowAtCursor,
            data: imageData,
            signature: readFileImageSignature(imageData),
          });
          cursor += 1;
        }
        const keptImages = keptReadFileSupplements(
          imageRows,
          findSafeRepeatedSupplementCount(
            imageRows.map((image) => image.signature),
          ),
        );
        keptImages.forEach((image) => keepSupplement(image.row, image.data));
        if (keptImages.length < imageRows.length) {
          removed += imageRows.length - keptImages.length;
          changed = true;
        }
        index = cursor;
        continue;
      }

      repairedRows.push({ ...row, data });
      index += 1;
    }
    return { changed, repairedRows, removed, assigned };
  };

  // A stop between two sessions leaves the mark unwritten: the next start repairs the rest, and a session already
  // rewritten plans to no change
  const rewriteSession = db.transaction(
    (sessionId: string, plan: ReturnType<typeof planRepair>) => {
      deleteMessages.run(sessionId);
      plan.repairedRows.forEach((row, position) => {
        insertMessage.run(
          sessionId,
          position,
          row.message_id,
          row.message_type,
          row.rawData ?? JSON.stringify(row.data),
          row.is_compaction_marker ?? null,
        );
      });
      updateSession.run(
        plan.removed > 0 ? Date.now() : null,
        store.nextChatSessionEpoch(),
        sessionId,
      );
      store.pruneNativeRecords(sessionId);
    },
  );
  let sessionsRepaired = 0;
  let removedMessages = 0;
  let assignedMessageIds = 0;
  for (const [index, candidate] of candidateSessions.entries()) {
    report(scanUnits + index, progressTotal);
    const plan = planRepair(selectMessages.all(candidate.session_id) as ChatSessionMessageRow[]);
    if (!plan.changed) continue;
    rewriteSession(candidate.session_id, plan);
    sessionsRepaired += 1;
    removedMessages += plan.removed;
    assignedMessageIds += plan.assigned;
  }
  report(progressTotal, progressTotal);
  markReadFileImageSupplementRepairDone(db);

  return {
    sessionsScanned: candidateSessions.length,
    sessionsRepaired,
    removedMessages,
    assignedMessageIds,
  };
}
