import fs from "node:fs";
import path from "node:path";
import { createHash, randomBytes, type Hash } from "node:crypto";
import {
  MigrationIntegrityError,
  type MigrationBackupRef,
  type MigrationJournalState,
  type MigrationPlan,
  type MigrationProgressReporter,
  type MigrationTarget,
} from "./migrationJournal";
import type { GyTurnMetaV2 } from "../model/turnMeta";
import { GY_TURN_META_KEY } from "../model/turnMetaKey";
import {
  applyStandardSqlitePragmas,
  openBetterSqlite3Database,
  type DatabaseHandle,
} from "./betterSqlite3Runtime";

/**
 * History database schema v2, and its journaled upgrade from v1 (backup, one transaction per step, verification,
 * restore of the backup when a step fails or a crash interrupts it).
 *
 * v1 is the schema every earlier release created (no recorded version). v2 adds:
 * - chat_sessions.revision: the transcript epoch used to fence stale writes;
 * - chat_session_claims: the epoch a run claimed for a session that has no stored row yet (its first save takes it);
 * - native_sidecars: provider-native material kept beside the messages it belongs to;
 * - data repairs: one generated system prompt row per session (with its own id), dense positions, and an explicit
 *   "historical, never replayed" marker on older assistant rows that carry provider reasoning without turn metadata.
 *
 * Existing databases are upgraded by a journaled migration (backup first, one transaction per step, verify, then the
 * version; any failure restores the backup). New databases are created at v2 directly.
 */

export const HISTORY_SCHEMA_VERSION = 2;
export const HISTORY_SCHEMA_VERSION_KEY = "history_schema_version";
export const HISTORY_MIGRATION_JOURNAL_KEY = "history_migration_journal";
export const HISTORY_V2_MIGRATION_ID = "history-v2";

/** Text that opens every generated GyShell system prompt (pinned to GYSHELL_BASE_SYSTEM_MARKER by spec). */
export const GENERATED_SYSTEM_PROMPT_MARKER = "# Role: GyShell Assistant";

export class HistorySchemaTooNewError extends Error {
  constructor(
    readonly version: number,
    readonly supportedVersion: number,
  ) {
    super(
      `The conversation history database uses schema version ${version}, but this GyShell version supports up to ${supportedVersion}. Update GyShell to open it.`,
    );
    this.name = "HistorySchemaTooNewError";
  }
}

// native_sidecars is keyed per session: a branch copies a message together with the sidecar ids its gyshell_turn
// references, so the same sidecar id exists once in each session that holds the message.
const V2_ADDITIONS_DDL = `
  CREATE TABLE IF NOT EXISTS native_sidecars (
    sidecar_id TEXT NOT NULL,
    session_id TEXT NOT NULL,
    message_id TEXT NOT NULL,
    turn_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    redaction TEXT NOT NULL,
    target_fingerprint TEXT NOT NULL,
    replay_key TEXT NOT NULL,
    prefix_digest TEXT NOT NULL,
    content_hash TEXT NOT NULL,
    schema INTEGER NOT NULL,
    payload_json TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (session_id, sidecar_id),
    FOREIGN KEY (session_id) REFERENCES chat_sessions(id) ON DELETE CASCADE
  );

  CREATE INDEX IF NOT EXISTS idx_native_sidecars_message
  ON native_sidecars(session_id, message_id);

  CREATE TABLE IF NOT EXISTS chat_session_claims (
    session_id TEXT PRIMARY KEY,
    revision INTEGER NOT NULL
  );
`;

const hasColumn = (db: DatabaseHandle, table: string, column: string) =>
  (db.pragma(`table_info(${table})`) as Array<{ name: string }>).some(
    (entry) => entry.name === column,
  );

const hasTable = (db: DatabaseHandle, table: string): boolean =>
  Boolean(
    db
      .prepare(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?",
      )
      .get(table),
  );

/** True before the v1 tables exist, i.e. for a database GyShell has never initialized. */
export function isUninitializedHistoryDatabase(db: DatabaseHandle): boolean {
  return !hasTable(db, "chat_sessions");
}

/** Schema objects v2 adds to v1. Idempotent. */
export function applyHistorySchemaV2Additions(db: DatabaseHandle): void {
  if (!hasColumn(db, "chat_sessions", "revision")) {
    db.exec(
      "ALTER TABLE chat_sessions ADD COLUMN revision INTEGER NOT NULL DEFAULT 0",
    );
  }
  db.exec(V2_ADDITIONS_DDL);
}

const parseHistorySchemaVersion = (value: string): number => {
  if (!/^[1-9][0-9]{0,8}$/.test(value)) {
    throw new MigrationIntegrityError(
      `History schema version is unreadable: ${JSON.stringify(value)}`,
    );
  }
  return Number(value);
};

const readVersionRow = (db: DatabaseHandle): { value: string } | undefined =>
  db
    .prepare("SELECT value FROM history_meta WHERE key = ?")
    .get(HISTORY_SCHEMA_VERSION_KEY) as { value: string } | undefined;

/** Schema version of an initialized database (no recorded version is v1, the schema of every earlier release). */
export function readHistorySchemaVersion(db: DatabaseHandle): number {
  const row = readVersionRow(db);
  return row ? parseHistorySchemaVersion(row.value) : 1;
}

/**
 * The schema version recorded in any database file, read without writing: undefined when none is recorded (no
 * history_meta table, or no version row). Unreadable values throw MigrationIntegrityError. Used before the first
 * write, so that a database written by a newer release is refused exactly as it is found.
 */
export function readRecordedHistorySchemaVersion(db: DatabaseHandle): number | undefined {
  if (!hasTable(db, "history_meta")) return undefined;
  const row = readVersionRow(db);
  return row ? parseHistorySchemaVersion(row.value) : undefined;
}

const writeMeta = (db: DatabaseHandle, key: string, value: string): void => {
  db.prepare(
    `INSERT INTO history_meta (key, value)
     VALUES (?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
  ).run(key, value);
};

export function writeHistorySchemaVersion(
  db: DatabaseHandle,
  version: number,
): void {
  writeMeta(db, HISTORY_SCHEMA_VERSION_KEY, String(version));
}

// --- stored message helpers --------------------------------------------------------------------------------------

const contentText = (content: unknown): string => {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) =>
      typeof part === "string"
        ? part
        : part && typeof (part as any).text === "string"
          ? (part as any).text
          : "",
    )
    .join("\n");
};

/**
 * Parsed stored message, or undefined when the row is not valid JSON. Every row GyShell writes is JSON.stringify
 * output; a row that does not parse predates this migration (disk damage) and is left exactly as it is.
 */
const parseStored = (json: string): any => {
  try {
    return JSON.parse(json);
  } catch {
    return undefined;
  }
};

/** The stored message body (`{type, data: {...}}` form, or a bare body). */
const storedBody = (stored: any): any =>
  stored && typeof stored === "object" && stored.data && typeof stored.data === "object"
    ? stored.data
    : stored;

/**
 * Role of a stored row: the stored message's own type. It is the only role the runtime reads (LangChain's mapping of
 * stored messages, which every chat run uses to load its history), so to the runtime a row without one is never a
 * system prompt or an assistant message; the store's loaded record type and its read_file repair fall back to the
 * message_type column for such a row. The column is not used here: releases before 2.0.0 that kept history in SQLite
 * wrote "unknown" there for every row they saved.
 */
const storedRole = (stored: any): string | undefined =>
  stored && typeof stored === "object" && typeof stored.type === "string"
    ? stored.type
    : undefined;

const isGeneratedSystemPromptRow = (stored: any): boolean =>
  storedRole(stored) === "system" &&
  contentText(storedBody(stored)?.content).includes(GENERATED_SYSTEM_PROMPT_MARKER);

const hasLegacyNativeMaterial = (stored: any): boolean => {
  const body = storedBody(stored);
  const kwargs = body?.additional_kwargs;
  const reasoning = kwargs?.reasoning_content;
  const output = body?.response_metadata?.output;
  return (
    (typeof reasoning === "string" && reasoning.length > 0) ||
    (Array.isArray(output) && output.length > 0)
  );
};

const hasTurnMeta = (stored: any): boolean =>
  storedBody(stored)?.additional_kwargs?.[GY_TURN_META_KEY] != null;

/*
 * The rows the repair steps read, chosen by their stored text (the steps select them with the same tests in SQL), and
 * verify checks only these rows. Every release writes rows with JSON.stringify, which never escapes the marker's or
 * the key names' characters; a row written with other escapes (\u0023 for "#") is neither repaired nor checked: it is
 * left as it was, instead of failing the upgrade on every start.
 */
const isPromptCandidateText = (json: string): boolean =>
  json.includes(GENERATED_SYSTEM_PROMPT_MARKER);
const isNativeMaterialCandidateText = (json: string): boolean =>
  json.includes('"reasoning_content"') || json.includes('"output"');

/** Marker for assistant rows written before turn metadata existed: readable history only, never replayed. */
export function buildLegacyTurnMarker(messageId: string, stored: any) {
  const metadata = storedBody(stored)?.response_metadata;
  const model =
    typeof metadata?.model_name === "string"
      ? metadata.model_name
      : typeof metadata?.model === "string"
        ? metadata.model
        : "";
  return {
    v: 2 as const,
    turnId: messageId,
    messageId,
    provenance: { api: "unknown" as const, provider: "", model },
    replayable: false,
    legacy: { reasoning: "historical" as const },
  } satisfies GyTurnMetaV2;
}

const withPatchedKwargs = (stored: any, patch: Record<string, unknown>): any => {
  const wrapped =
    stored && typeof stored === "object" && stored.data && typeof stored.data === "object";
  const body = wrapped ? stored.data : stored;
  const kwargs =
    body?.additional_kwargs && typeof body.additional_kwargs === "object"
      ? body.additional_kwargs
      : {};
  const nextBody = { ...body, additional_kwargs: { ...kwargs, ...patch } };
  return wrapped ? { ...stored, data: nextBody } : nextBody;
};

// --- migration steps ---------------------------------------------------------------------------------------------

export interface HistoryMigrationContext {
  readonly db: DatabaseHandle;
}

const noProgress: MigrationProgressReporter = () => {};

interface StoredRow {
  position: number;
  message_id: string;
  message_type: string;
  message_data_json: string;
  is_compaction_marker: number | null;
}

/**
 * Per session: keep the first generated system prompt row (naming its own id), drop later ones, and renumber
 * positions densely. Only the rows that change are written:
 * - a session already in that shape is not touched;
 * - a session whose only defect is the system row's missing id (v1 wrote that row without `_gyshellMessageId`) gets
 *   that one row updated in place;
 * - a session with extra generated rows or position gaps is rewritten (its positions all move). v1 added a generated
 *   row on every run, so this is every chat continued after its first run (105 of 277 in one real 2.2 GB history).
 * Progress is reported in message rows of the sessions passed (sessions differ in size by four orders of magnitude).
 */
function repairSystemRowsAndPositions(
  db: DatabaseHandle,
  report: MigrationProgressReporter = noProgress,
): void {
  const sessions = db
    .prepare(
      `SELECT session_id, COUNT(*) AS count, MIN(position) AS min_position, MAX(position) AS max_position
       FROM chat_session_messages
       GROUP BY session_id`,
    )
    .all() as Array<{
    session_id: string;
    count: number;
    min_position: number;
    max_position: number;
  }>;
  // candidates hold the marker text (isPromptCandidateText); the parsed row decides, by its own type
  const systemRows = db.prepare(
    `SELECT position, message_id, message_data_json
     FROM chat_session_messages
     WHERE session_id = ? AND instr(message_data_json, ?) > 0
     ORDER BY position ASC`,
  );
  const allRows = db.prepare(
    `SELECT position, message_id, message_type, message_data_json, is_compaction_marker
     FROM chat_session_messages
     WHERE session_id = ?
     ORDER BY position ASC`,
  );
  const deleteRows = db.prepare(
    "DELETE FROM chat_session_messages WHERE session_id = ?",
  );
  const insertRow = db.prepare(
    `INSERT INTO chat_session_messages (
       session_id, position, message_id, message_type, message_data_json, is_compaction_marker
     ) VALUES (?, ?, ?, ?, ?, ?)`,
  );
  const updateRow = db.prepare(
    `UPDATE chat_session_messages
     SET message_data_json = ?
     WHERE session_id = ? AND position = ?`,
  );

  const totalRows = sessions.reduce((sum, session) => sum + session.count, 0);
  let rowsPassed = 0;
  for (const session of sessions) {
    report(rowsPassed, totalRows);
    rowsPassed += session.count;
    // each candidate is parsed once: system prompts are the largest rows, and almost every v1 session has one
    const generated = (
      systemRows.all(session.session_id, GENERATED_SYSTEM_PROMPT_MARKER) as Array<{
        position: number;
        message_id: string;
        message_data_json: string;
      }>
    )
      .map((row) => ({ ...row, stored: parseStored(row.message_data_json) }))
      .filter((row) => isGeneratedSystemPromptRow(row.stored));
    const primary = generated[0];
    // the kept system row's stored text when it must start naming its own id, else null (absent or already named)
    const primaryStamped =
      primary &&
      storedBody(primary.stored)?.additional_kwargs?._gyshellMessageId !== primary.message_id
        ? JSON.stringify(
            withPatchedKwargs(primary.stored, {
              _gyshellMessageId: primary.message_id,
            }),
          )
        : null;
    const dense =
      session.min_position === 0 && session.max_position === session.count - 1;
    if (generated.length <= 1 && dense) {
      if (primary && primaryStamped !== null) {
        updateRow.run(primaryStamped, session.session_id, primary.position);
      }
      continue;
    }

    const dropped = new Set(generated.slice(1).map((row) => row.position));
    const rows = (allRows.all(session.session_id) as StoredRow[]).filter(
      (row) => !dropped.has(row.position),
    );
    deleteRows.run(session.session_id);
    rows.forEach((row, index) => {
      const json =
        primary && row.position === primary.position && primaryStamped !== null
          ? primaryStamped
          : row.message_data_json;
      insertRow.run(
        session.session_id,
        index,
        row.message_id,
        row.message_type,
        json,
        row.is_compaction_marker,
      );
    });
  }
  report(totalRows, totalRows);
}

/** Candidate rows read per page by markLegacyNativeMaterial. */
const MARK_PAGE_ROWS = 256;

interface MarkCandidateRow {
  row_key: number;
  session_id: string;
  position: number;
  message_id: string;
  message_data_json: string;
}

/**
 * Older assistant rows with provider reasoning/output but no turn metadata become explicit historical rows.
 * The SQL only narrows candidates by key names (isNativeMaterialCandidateText); the parsed message decides, by its
 * own type, so text or tool arguments that merely mention a key cannot hide a row from the repair.
 * Candidates are read in rowid pages, so only one page of these large rows is in memory at a time (26,517 rows were
 * marked in one real 2.2 GB history); an update does not change a row's rowid, and the step is one transaction.
 * Progress is reported as the rowid reached, of the largest rowid.
 */
function markLegacyNativeMaterial(
  db: DatabaseHandle,
  report: MigrationProgressReporter = noProgress,
): void {
  const lastRowid =
    (db.prepare("SELECT MAX(rowid) AS last FROM chat_session_messages").get() as { last: number | null })
      .last ?? 0;
  const selectPage = (afterRowid: string) =>
    db.prepare(
      `SELECT rowid AS row_key, session_id, position, message_id, message_data_json
       FROM chat_session_messages
       WHERE ${afterRowid}(
         instr(message_data_json, '"reasoning_content"') > 0 OR instr(message_data_json, '"output"') > 0
       )
       ORDER BY rowid
       LIMIT ?`,
    );
  const firstPage = selectPage("");
  const nextPage = selectPage("rowid > ? AND ");
  const update = db.prepare(
    `UPDATE chat_session_messages
     SET message_data_json = ?
     WHERE session_id = ? AND position = ?`,
  );
  let page = firstPage.all(MARK_PAGE_ROWS) as MarkCandidateRow[];
  while (page.length > 0) {
    for (const row of page) {
      const stored = parseStored(row.message_data_json);
      if (
        stored === undefined ||
        storedRole(stored) !== "ai" ||
        !hasLegacyNativeMaterial(stored) ||
        hasTurnMeta(stored)
      ) {
        continue;
      }
      const next = withPatchedKwargs(stored, {
        [GY_TURN_META_KEY]: buildLegacyTurnMarker(row.message_id, stored),
      });
      update.run(JSON.stringify(next), row.session_id, row.position);
    }
    if (page.length < MARK_PAGE_ROWS) break;
    const reached = page[page.length - 1].row_key;
    report(Math.min(reached, lastRowid), lastRowid);
    page = nextPage.all(reached, MARK_PAGE_ROWS) as MarkCandidateRow[];
  }
  report(lastRowid, lastRowid);
}

/** Rows verifyHistorySchemaV2 reads between two progress reports. */
const VERIFY_REPORT_ROWS = 1024;

/** Throws when the database does not satisfy the v2 invariants. Progress is reported in message rows read. */
export function verifyHistorySchemaV2(
  db: DatabaseHandle,
  report: MigrationProgressReporter = noProgress,
): void {
  if (!hasColumn(db, "chat_sessions", "revision")) {
    throw new Error("chat_sessions.revision is missing");
  }
  if (!hasTable(db, "native_sidecars")) throw new Error("native_sidecars table is missing");
  if (!hasTable(db, "chat_session_claims")) throw new Error("chat_session_claims table is missing");
  const sparse = db
    .prepare(
      `SELECT session_id
       FROM chat_session_messages
       GROUP BY session_id
       HAVING MIN(position) != 0 OR MAX(position) != COUNT(*) - 1
       LIMIT 1`,
    )
    .get() as { session_id: string } | undefined;
  if (sparse) {
    throw new Error(`session ${sparse.session_id} has non-dense message positions`);
  }
  const generatedPerSession = new Map<string, number>();
  let unreadableRows = 0;
  const totalRows = (
    db.prepare("SELECT COUNT(*) AS count FROM chat_session_messages").get() as { count: number }
  ).count;
  let readRows = 0;
  report(0, totalRows);
  for (const row of db
    .prepare(
      `SELECT session_id, message_id, message_data_json
       FROM chat_session_messages`,
    )
    .iterate() as IterableIterator<{
    session_id: string;
    message_id: string;
    message_data_json: string;
  }>) {
    readRows += 1;
    if (readRows % VERIFY_REPORT_ROWS === 0) report(Math.min(readRows, totalRows), totalRows);
    const stored = parseStored(row.message_data_json);
    if (stored === undefined) {
      unreadableRows += 1;
      continue;
    }
    if (isPromptCandidateText(row.message_data_json) && isGeneratedSystemPromptRow(stored)) {
      const count = (generatedPerSession.get(row.session_id) ?? 0) + 1;
      generatedPerSession.set(row.session_id, count);
      if (count > 1) {
        throw new Error(`session ${row.session_id} has more than one system prompt row`);
      }
      if (storedBody(stored)?.additional_kwargs?._gyshellMessageId !== row.message_id) {
        throw new Error(
          `system prompt row ${row.message_id} of session ${row.session_id} does not carry its id`,
        );
      }
    }
    if (
      isNativeMaterialCandidateText(row.message_data_json) &&
      storedRole(stored) === "ai" &&
      hasLegacyNativeMaterial(stored) &&
      !hasTurnMeta(stored)
    ) {
      throw new Error(
        `assistant row ${row.message_id} of session ${row.session_id} has unmarked native material`,
      );
    }
  }
  report(totalRows, totalRows);
  if (unreadableRows > 0) {
    console.warn(
      `[HistorySchemaV2] ${unreadableRows} stored message row(s) are not valid JSON; they were left unchanged.`,
    );
  }
}

export const HISTORY_V2_PLAN: MigrationPlan<HistoryMigrationContext> = {
  migrationId: HISTORY_V2_MIGRATION_ID,
  fromVersion: 1,
  // literal versions: a later schema adds its own plan from 2 instead of stretching this one
  toVersion: 2,
  steps: [
    {
      id: "add-session-revision-and-native-tables",
      description: "chat_sessions.revision, native_sidecars",
      apply: ({ db }) => applyHistorySchemaV2Additions(db),
    },
    {
      id: "single-system-row-dense-positions",
      description:
        "one generated system prompt row per session, carrying its id; dense positions",
      apply: ({ db }, report) => repairSystemRowsAndPositions(db, report),
    },
    {
      id: "mark-legacy-native-material",
      description:
        "assistant rows with provider reasoning/output and no turn metadata are marked historical",
      apply: ({ db }, report) => markLegacyNativeMaterial(db, report),
    },
  ],
  verify: ({ db }, report) => verifyHistorySchemaV2(db, report),
};

// --- SQLite migration target -------------------------------------------------------------------------------------

/**
 * Canonical content checksum of every table (schema and rows, in primary-key order), excluding the migration
 * journal itself. A backup and its restore have equal checksums; physical layout (VACUUM, rowids) does not matter.
 * Progress is reported in tables.
 */
export function computeHistoryChecksum(
  db: DatabaseHandle,
  report: MigrationProgressReporter = noProgress,
): string {
  const hash = createHash("sha256");
  const tables = db
    .prepare(
      `SELECT name FROM sqlite_master
       WHERE type = 'table' AND name NOT LIKE 'sqlite_%'
       ORDER BY name`,
    )
    .all() as Array<{ name: string }>;
  for (const [index, { name }] of tables.entries()) {
    report(index, tables.length);
    const columns = db.pragma(`table_info("${name.replace(/"/g, '""')}")`) as Array<{
      name: string;
      pk: number;
    }>;
    const quoted = (column: string) => `"${column.replace(/"/g, '""')}"`;
    const keyColumns = columns
      .filter((column) => column.pk > 0)
      .sort((left, right) => left.pk - right.pk)
      .map((column) => column.name);
    const order = (keyColumns.length > 0 ? keyColumns : columns.map((column) => column.name))
      .map(quoted)
      .join(", ");
    hash.update(JSON.stringify(["table", name, columns.map((column) => column.name)]));
    hash.update("\n");
    const statement = db
      .prepare(`SELECT ${columns.map((column) => quoted(column.name)).join(", ")} FROM ${quoted(name)} ORDER BY ${order}`)
      .raw(true);
    for (const row of statement.iterate() as IterableIterator<unknown[]>) {
      if (name === "history_meta" && row[0] === HISTORY_MIGRATION_JOURNAL_KEY) continue;
      hash.update(JSON.stringify(row));
      hash.update("\n");
    }
  }
  report(tables.length, tables.length);
  return hash.digest("hex");
}

const BACKUP_INFIX = ".backup-v1-";
const RESTORE_INFIX = ".restoring-";

/**
 * Prefix of the checksum of a byte-copy backup: the SHA-256 of the backup file's bytes. Any other checksum is a
 * computeHistoryChecksum of the content (the VACUUM INTO backup taken when a byte copy is not possible).
 */
export const HISTORY_FILE_CHECKSUM_PREFIX = "sha256-file:";

const isFileChecksum = (ref: MigrationBackupRef | undefined): boolean =>
  typeof ref?.checksum === "string" && ref.checksum.startsWith(HISTORY_FILE_CHECKSUM_PREFIX);

/** Bytes read or written per call while copying or hashing a database file. */
const FILE_CHUNK_BYTES = 8 * 1024 * 1024;

/** Feeds the bytes of the open file `fd` to `consume`, start to end, reporting bytes done of the file's size. */
const readFileChunks = (
  fd: number,
  consume: (chunk: Buffer) => void,
  report: MigrationProgressReporter,
): void => {
  const total = fs.fstatSync(fd).size;
  const buffer = Buffer.allocUnsafe(FILE_CHUNK_BYTES);
  let done = 0;
  report(0, total);
  for (;;) {
    const read = fs.readSync(fd, buffer, 0, FILE_CHUNK_BYTES, null);
    if (read === 0) break;
    consume(buffer.subarray(0, read));
    done += read;
    report(Math.min(done, total), total);
  }
};

/** SHA-256 (hex) of the bytes of the open file `fd`. */
const hashDescriptor = (fd: number, report: MigrationProgressReporter): string => {
  const hash = createHash("sha256");
  readFileChunks(fd, (chunk) => hash.update(chunk), report);
  return hash.digest("hex");
};

/**
 * SHA-256 (hex) of a file's bytes. Never for the database itself (see readSettledDatabaseFile): closing a descriptor
 * of it would release this process's SQLite locks on it.
 */
const hashFile = (filePath: string, report: MigrationProgressReporter): string => {
  const fd = fs.openSync(filePath, "r");
  try {
    return hashDescriptor(fd, report);
  } finally {
    fs.closeSync(fd);
  }
};

const removeIfPresent = (filePath: string): void => {
  try {
    fs.unlinkSync(filePath);
  } catch {
    // absent already, or not removable: a leftover only wastes space
  }
};

/**
 * Copies the bytes of the open file `input` into `to`, a new file (an existing one is an error, and is left alone),
 * and syncs it; `hash`, when given, receives every byte copied. A copy that fails part way (a full disk) is removed
 * when it can be (on Windows another program, a virus scanner say, may hold it open): it holds no usable data.
 */
const copyDescriptorSynced = (
  input: number,
  to: string,
  report: MigrationProgressReporter,
  hash?: Hash,
): void => {
  const output = fs.openSync(to, "wx");
  let copied = false;
  try {
    readFileChunks(
      input,
      (chunk) => {
        hash?.update(chunk);
        let written = 0;
        while (written < chunk.length) {
          written += fs.writeSync(output, chunk, written, chunk.length - written);
        }
      },
      report,
    );
    fs.fsyncSync(output);
    copied = true;
  } finally {
    try {
      fs.closeSync(output);
    } finally {
      // closed first: Windows cannot remove a file that is still open
      if (!copied) removeIfPresent(to);
    }
  }
};

/** copyDescriptorSynced from the file `from`. Never from the database itself (see hashFile). */
const copyFileSynced = (from: string, to: string, report: MigrationProgressReporter): void => {
  const input = fs.openSync(from, "r");
  try {
    copyDescriptorSynced(input, to, report);
  } finally {
    fs.closeSync(input);
  }
};

interface WalCheckpointResult {
  busy: number;
  log: number;
  checkpointed: number;
}

/**
 * Checkpoints the WAL into the database file and empties it. True when the file then holds every committed change:
 * the checkpoint finished (busy 0: in TRUNCATE mode it copied every frame and emptied the WAL), or the database has no
 * WAL (not in WAL mode: the pragma reports busy 0 and log -1). False when another connection's read or write keeps it
 * from finishing (the pragma reports busy 1 rather than failing), or when this connection has a read open (SQLite
 * refuses the checkpoint as locked).
 */
const checkpointAndEmptyWal = (db: DatabaseHandle): boolean => {
  try {
    const [result] = db.pragma("wal_checkpoint(TRUNCATE)") as WalCheckpointResult[];
    return Boolean(result) && result.busy === 0;
  } catch (error) {
    if (isBusyError(error)) return false;
    throw error;
  }
};

/** SQLITE_BUSY or SQLITE_LOCKED, extended codes included (better-sqlite3 reports e.g. SQLITE_BUSY_SNAPSHOT). */
const isBusyError = (error: unknown): boolean => {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "string" && /^SQLITE_(BUSY|LOCKED)(_|$)/.test(code);
};

/**
 * A read that failed because another handle holds the range locked (Windows ERROR_LOCK_VIOLATION, which Node reports
 * as EBUSY). Only reads: the writes and syncs of a copy fail for their own reasons.
 */
const isLockedRangeRead = (error: unknown): boolean => {
  const { code, syscall } = (error ?? {}) as NodeJS.ErrnoException;
  return code === "EBUSY" && syscall === "read";
};

/** The disk, or the user's share of it, has no room left. */
const isNoSpace = (error: unknown): boolean => {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return code === "ENOSPC" || code === "EDQUOT";
};

/** Units of a phase that continueFrom reports as a share of the whole. */
const SHARE_UNITS = 1000;

/**
 * A reporter for work that finishes a phase of which `reached` (0 to 1) was already reported in other units (a byte
 * copy replaced part way by a full copy): its done of total fills the rest, so the phase's report never moves back.
 */
const continueFrom = (reached: number, report: MigrationProgressReporter): MigrationProgressReporter => {
  if (!(reached > 0)) return report;
  const base = Math.min(SHARE_UNITS, Math.ceil(reached * SHARE_UNITS));
  return (done, total) => {
    const share = total > 0 ? Math.min(Math.max(done, 0), total) / total : 0;
    report(base + Math.floor((SHARE_UNITS - base) * share), SHARE_UNITS);
  };
};

const fsyncFile = (filePath: string): void => {
  const fd = fs.openSync(filePath, "r+");
  try {
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
};

const fsyncDirectory = (directory: string): void => {
  try {
    const fd = fs.openSync(directory, "r");
    try {
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    // Directory fsync is not available on every platform; the file itself is synced.
  }
};

export interface SqliteHistoryMigrationTargetOptions {
  now?: () => number;
  /** Opens the database file again (the byte copy, the check of restored data and restore close it); specs wrap it. */
  open?: (filePath: string) => DatabaseHandle;
}

/** Why readSettledDatabaseFile could not read the file now. */
interface SettledFileUnavailable {
  readonly unavailable: string;
}

/**
 * MigrationTarget for the history database: the journal and the version live in history_meta (inside the data the
 * backup covers), the backup is a copy next to the database, and restore replaces the database file.
 *
 * The backup is a byte copy of the database file when the file can be read settled (see readSettledDatabaseFile: the
 * database in WAL mode, and no other connection that has it open, writes to it or holds part of the file locked);
 * its checksum is the SHA-256 of those bytes (HISTORY_FILE_CHECKSUM_PREFIX), so checking it reads the file once
 * instead of every row. On a 2.2 GB history this backup and its check take about 4 s, where VACUUM INTO and the
 * content checksums took about 83 s. Otherwise, or when the disk has no room for a copy of the whole file (free pages
 * included), the backup is a VACUUM INTO copy (compacted) with a content checksum; unless the database did not open
 * again after the byte copy closed it: the backup then fails (see readSettledDatabaseFile, 1. and 4.).
 *
 * The byte copy, the check of restored data against one (checksum) and restore close the connection and open the
 * database again: handle() and context() return the current one.
 */
export class SqliteHistoryMigrationTarget
  implements MigrationTarget<HistoryMigrationContext>
{
  private db: DatabaseHandle;

  constructor(
    private readonly filePath: string,
    db: DatabaseHandle,
    private readonly options: SqliteHistoryMigrationTargetOptions = {},
  ) {
    this.db = db;
  }

  /** Current connection (the byte copy, the check of restored data against one and restore() replace it). */
  handle(): DatabaseHandle {
    return this.db;
  }

  readVersion(): number {
    return readHistorySchemaVersion(this.db);
  }

  writeVersion(version: number): void {
    writeHistorySchemaVersion(this.db, version);
  }

  readJournal(): MigrationJournalState | null {
    const row = this.db
      .prepare("SELECT value FROM history_meta WHERE key = ?")
      .get(HISTORY_MIGRATION_JOURNAL_KEY) as { value: string } | undefined;
    if (!row) return null;
    try {
      const parsed = JSON.parse(row.value);
      if (parsed && parsed.v === 1 && typeof parsed.migrationId === "string") {
        return parsed as MigrationJournalState;
      }
    } catch {
      // fall through
    }
    throw new MigrationIntegrityError("History migration journal is unreadable");
  }

  writeJournal(state: MigrationJournalState): void {
    writeMeta(this.db, HISTORY_MIGRATION_JOURNAL_KEY, JSON.stringify(state));
  }

  /**
   * For a byte-copy backup (`like`), the SHA-256 of the database file read as readSettledDatabaseFile reads it (its
   * WAL checkpointed into it and emptied); when the file cannot be read so now, a checksum that matches no backup and
   * says why. Else the content checksum. A connection left closed (a restore, or a read of the file, after which the
   * database did not open again) is opened here, and a failure to is thrown (the restore is not confirmed).
   */
  checksum(like?: MigrationBackupRef, report: MigrationProgressReporter = noProgress): string {
    if (!this.db.open) this.db = this.reopen();
    if (!isFileChecksum(like)) return computeHistoryChecksum(this.db, report);
    const hashed = this.readSettledDatabaseFile((fd) => hashDescriptor(fd, report));
    if (typeof hashed !== "string") return `${HISTORY_FILE_CHECKSUM_PREFIX}(${hashed.unavailable})`;
    return `${HISTORY_FILE_CHECKSUM_PREFIX}${hashed}`;
  }

  /**
   * Takes the backup of a new attempt. It first removes the backups of earlier attempts, each as large as the
   * database: the runner takes one only when no recorded backup is still needed (no unfinished upgrade; an
   * interrupted restore finished first), so none of them is. For example: a rolled-back attempt's (the data was
   * restored from it and checked; or its check could not confirm it and the mark to restore again went with the
   * replaced data, see finishRollback); one an attempt took but never recorded (it quit, the backup's check failed,
   * the journal could not be written, or the database did not open again after a finished byte copy); a full copy
   * that failed part way; a byte copy that stopped part way and could not be removed then; or the kept copy of an
   * earlier, finished upgrade (older data). Never while the journal still needs its backup.
   */
  backup(report: MigrationProgressReporter = noProgress): MigrationBackupRef {
    const status = this.readJournal()?.status;
    const needed = status === "backed_up" || status === "applying" || status === "rolling_back";
    if (!needed) this.removeStaleBackups(undefined);
    const directory = path.dirname(this.filePath);
    const copyName = this.newBackupName();
    let copied = 0;
    const digest = this.copyDatabaseFile(path.join(directory, copyName), (done, total) => {
      if (total > 0) copied = Math.max(copied, Math.min(Math.max(done, 0), total) / total);
      report(done, total);
    });
    if (digest !== null) return { ref: copyName, checksum: `${HISTORY_FILE_CHECKSUM_PREFIX}${digest}` };
    // VACUUM INTO writes a consistent, compacted snapshot; it cannot run inside a transaction. It writes a file of its
    // own: it refuses one that is not empty, and a byte copy that stopped part way may still be there (when it could
    // not be removed; it is then a stale backup). That copy reported its share of the phase: the full copy's checksum
    // reports the rest.
    const name = this.newBackupName();
    const backupPath = path.join(directory, name);
    this.db.prepare("VACUUM INTO ?").run(backupPath);
    fsyncFile(backupPath);
    fsyncDirectory(directory);
    return { ref: name, checksum: computeHistoryChecksum(this.db, continueFrom(copied, report)) };
  }

  /** The file name of a new backup, next to the database: unique to it (the time, and random bytes). */
  private newBackupName(): string {
    return `${path.basename(this.filePath)}${BACKUP_INFIX}${this.now()}-${randomBytes(4).toString("hex")}.sqlite3`;
  }

  backupChecksum(
    ref: MigrationBackupRef,
    report: MigrationProgressReporter = noProgress,
  ): string | null {
    const backupPath = this.resolveBackup(ref);
    if (!backupPath || !fs.existsSync(backupPath)) return null;
    if (isFileChecksum(ref)) {
      try {
        return `${HISTORY_FILE_CHECKSUM_PREFIX}${hashFile(backupPath, report)}`;
      } catch (error) {
        // removed since the check above. Any other failure (no permission, a read error) is reported as itself: the
        // backup may well be intact
        if ((error as NodeJS.ErrnoException | null)?.code === "ENOENT") return null;
        throw error;
      }
    }
    let backupDb: DatabaseHandle | null = null;
    try {
      backupDb = openBetterSqlite3Database(backupPath, {
        readonly: true,
        fileMustExist: true,
      });
      return computeHistoryChecksum(backupDb, report);
    } catch {
      return null;
    } finally {
      backupDb?.close();
    }
  }

  /**
   * The fast backup: a byte copy of the database file into `backupPath` (about 2 s for 2.2 GB), read as
   * readSettledDatabaseFile reads it, returning the SHA-256 of the bytes copied. The copy must then open on its own
   * (its -wal and -shm side files from that check are removed). Returns null when the file cannot be read so now
   * (readSettledDatabaseFile says why: another connection has the database open, say), or when the disk has no room
   * for the copy (it needs the whole file's size, free pages included), having removed what it copied when it could
   * (see copyDescriptorSynced): the caller then takes a VACUUM INTO backup, which is compacted, into a file of its own.
   * Except when the database did not open again after readSettledDatabaseFile closed it (1. and 4. there): the full
   * copy needs it, so the failure to open, or the full disk, is thrown instead.
   */
  private copyDatabaseFile(backupPath: string, report: MigrationProgressReporter): string | null {
    let digest: string | SettledFileUnavailable;
    try {
      digest = this.readSettledDatabaseFile((fd) => {
        const hash = createHash("sha256");
        // a copy that fails removes itself when it can. A read refused by a lock (see readSettledDatabaseFile, 4.) or
        // a full disk means a full copy instead; any other failure fails the backup (the upgrade starts no step)
        copyDescriptorSynced(fd, backupPath, report, hash);
        fsyncDirectory(path.dirname(backupPath));
        return hash.digest("hex");
      });
    } catch (error) {
      // the full copy needs the connection: when the database did not open again after this failed copy (see
      // readSettledDatabaseFile), the full disk is the failure reported
      if (!isNoSpace(error) || !this.db.open) throw error;
      digest = { unavailable: "the disk has no room for a copy of the whole file" };
    }
    if (typeof digest !== "string") {
      console.warn(
        `[HistorySchemaV2] The fast backup is not possible now (${digest.unavailable});`,
        "taking a full copy instead (slower).",
      );
      return null;
    }
    this.assertBackupOpens(backupPath);
    return digest;
  }

  /**
   * Runs `read` on a descriptor open on the database file at a moment the file alone holds every committed change and
   * nothing can change it, and returns its result; or returns why that is not possible now: before `read` runs, or
   * after a lock stopped it part way (see 4.: what it read is then not used, though its progress was reported).
   *
   * 1. The database must be in WAL mode. Its WAL is checkpointed into the file and emptied. This connection is then
   *    closed, and must take the WAL with it (as in restore(): SQLite deletes it when the last connection that holds a
   *    lock on the database closes); a WAL that is still there means another connection has the database open, in
   *    another program or in this process. The database is opened again; a failure to open it is thrown, and the
   *    connection stays closed (checksum() opens it first).
   * 2. The write lock is taken (BEGIN IMMEDIATE) and the WAL is checked to be still empty: from then on no connection
   *    can commit, so nothing reaches the file through a checkpoint either. Readers are not held up. The descriptor is
   *    opened and `read` runs; the lock is then released.
   * 3. POSIX releases every lock a process holds on a file when the process closes any descriptor of that file,
   *    SQLite's included. So the descriptor is closed only after this connection is closed (the database is then
   *    opened again), at a moment no connection of this process holds a lock on the file (step 1 found none, and
   *    nothing else in this process opens the database while it is upgraded). A connection that lost its locks would
   *    not keep another program from, for example, taking the database in exclusive locking mode and deleting its WAL.
   * 4. On Windows a read of a range another program holds locked fails (SQLite's lock bytes, at 1 GiB, while it takes
   *    its read lock): the file cannot be read now either. Any other failure of `read` (a full disk) is thrown, with
   *    the connection open again. A database that does not open again is thrown as such after a `read` that finished
   *    or was refused by a lock (the caller cannot go on without it: the full copy it would take instead needs it);
   *    after one that failed otherwise it is only warned about, the read's failure is thrown, and the connection
   *    stays closed (checksum() opens it first).
   */
  private readSettledDatabaseFile(read: (fd: number) => string): string | SettledFileUnavailable {
    const journalMode = String(this.db.pragma("journal_mode", { simple: true })).toLowerCase();
    if (journalMode !== "wal") return { unavailable: `journal mode ${journalMode}` };
    if (!checkpointAndEmptyWal(this.db)) return { unavailable: "the WAL could not be checkpointed" };
    const walPath = `${this.filePath}-wal`;
    this.db.close();
    const shared = fs.existsSync(walPath);
    this.db = this.reopen();
    if (shared) return { unavailable: "another connection has the database open" };
    try {
      this.db.exec("BEGIN IMMEDIATE");
    } catch (error) {
      if (isBusyError(error)) return { unavailable: "another connection is writing" };
      throw error;
    }
    let fd: number | null = null;
    let readFailed = false;
    try {
      const walBytes = fs.existsSync(walPath) ? fs.statSync(walPath).size : 0;
      if (walBytes !== 0) return { unavailable: `another connection wrote ${walBytes} WAL bytes` };
      fd = fs.openSync(this.filePath, "r");
      try {
        return read(fd);
      } catch (error) {
        if (isLockedRangeRead(error)) return { unavailable: "another program has part of the file locked" };
        readFailed = true;
        throw error;
      }
    } finally {
      try {
        // nothing was written: this only releases the write lock
        this.db.exec("ROLLBACK");
      } finally {
        if (fd !== null) {
          this.db.close();
          fs.closeSync(fd);
          try {
            this.db = this.reopen();
          } catch (error) {
            // after a read that failed (not one refused by a lock), the read's failure is the one thrown (see 4.)
            if (!readFailed) throw error;
            const detail = error instanceof Error ? error.message : String(error);
            console.warn(
              `[HistorySchemaV2] The database did not open again (${detail}) after its file could not be copied or`,
              "checked; that failure is reported.",
            );
          }
        }
      }
    }
  }

  /** A byte-copy backup must open as a database on its own; one that does not is removed. */
  private assertBackupOpens(backupPath: string): void {
    let copy: DatabaseHandle | null = null;
    try {
      copy = openBetterSqlite3Database(backupPath, { readonly: true, fileMustExist: true });
      readRecordedHistorySchemaVersion(copy);
    } catch (error) {
      copy?.close();
      copy = null;
      removeIfPresent(backupPath);
      const detail = error instanceof Error ? error.message : String(error);
      throw new MigrationIntegrityError(`History backup ${path.basename(backupPath)} does not open: ${detail}`);
    } finally {
      copy?.close();
      // opening a WAL-mode file creates these; the backup is the database file alone
      removeIfPresent(`${backupPath}-wal`);
      removeIfPresent(`${backupPath}-shm`);
    }
  }

  restore(ref: MigrationBackupRef, report: MigrationProgressReporter = noProgress): void {
    const backupPath = this.resolveBackup(ref);
    if (!backupPath || !fs.existsSync(backupPath)) {
      throw new MigrationIntegrityError(`History backup ${ref.ref} is missing`);
    }
    try {
      this.db.pragma("wal_checkpoint(TRUNCATE)");
    } catch {
      // close() below checkpoints as well
    }
    this.db.close();
    const walPath = `${this.filePath}-wal`;
    // Closing the last connection (this one has read the database) checkpoints and deletes the WAL. A WAL that is
    // still there means another connection has the database open (it would keep using the replaced file, and its
    // WAL frames would be applied to the restored one), so stop here: the journal stays "rolling_back" and the next
    // start retries.
    if (fs.existsSync(walPath)) {
      this.db = this.reopen();
      throw new MigrationIntegrityError(
        "The conversation history could not be restored because another program has it open. Close it and restart GyShell.",
      );
    }
    for (const leftover of [walPath, `${this.filePath}-shm`]) {
      if (fs.existsSync(leftover)) fs.unlinkSync(leftover);
    }
    // A restore killed before its rename left its temp copy (as large as the database); this restore replaces it.
    this.removeRestoreLeftovers();
    const tempPath = `${this.filePath}${RESTORE_INFIX}${randomBytes(4).toString("hex")}`;
    copyFileSynced(backupPath, tempPath, report);
    fs.renameSync(tempPath, this.filePath);
    fsyncDirectory(path.dirname(this.filePath));
    // The data is replaced: the restore has happened, and only its check can confirm it. A database that does not
    // open again just now is left closed for that check, which opens it once more or says why it cannot. Throwing
    // here would report the restore as not done and to be retried, while its mark went with the replaced file.
    try {
      this.db = this.reopen();
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      console.warn(`[HistorySchemaV2] The restored database did not open again (${detail}); its check opens it again.`);
    }
  }

  transaction<T>(fn: () => T): T {
    return this.db.transaction(fn)();
  }

  context(): HistoryMigrationContext {
    return { db: this.db };
  }

  now(): number {
    return this.options.now ? this.options.now() : Date.now();
  }

  /**
   * Remove every file next to the database named as a backup (earlier attempts' backups and a copy this attempt left,
   * see backup(); their -wal and -shm side files too, the kept one's included) but the one named by `keep`. A removal
   * that fails is tried again only by the next call: the store's once this upgrade succeeds (for one that failed in
   * backup()), or the backup of a later attempt.
   */
  removeStaleBackups(keep: MigrationBackupRef | undefined): void {
    const directory = path.dirname(this.filePath);
    const prefix = `${path.basename(this.filePath)}${BACKUP_INFIX}`;
    for (const entry of fs.readdirSync(directory)) {
      if (!entry.startsWith(prefix) || entry === keep?.ref) continue;
      try {
        fs.unlinkSync(path.join(directory, entry));
      } catch {
        // a leftover backup is harmless
      }
    }
  }

  private removeRestoreLeftovers(): void {
    const directory = path.dirname(this.filePath);
    const prefix = `${path.basename(this.filePath)}${RESTORE_INFIX}`;
    for (const entry of fs.readdirSync(directory)) {
      if (!entry.startsWith(prefix)) continue;
      try {
        fs.unlinkSync(path.join(directory, entry));
      } catch {
        // a leftover temp copy only wastes space
      }
    }
  }

  private resolveBackup(ref: MigrationBackupRef): string | null {
    // refs are plain file names next to the database
    if (!ref?.ref || ref.ref !== path.basename(ref.ref)) return null;
    return path.join(path.dirname(this.filePath), ref.ref);
  }

  private reopen(): DatabaseHandle {
    const db = this.options.open ? this.options.open(this.filePath) : openBetterSqlite3Database(this.filePath);
    try {
      applyStandardSqlitePragmas(db);
    } catch (error) {
      // a connection that could not be set up is not used: closed, it holds no lock and no file open
      db.close();
      throw error;
    }
    return db;
  }
}
