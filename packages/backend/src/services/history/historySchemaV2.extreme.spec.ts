import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { openBetterSqlite3Database } from "./betterSqlite3Runtime";
import { HistorySqliteStore } from "./HistorySqliteStore";
import { HistoryStorageMigration } from "./HistoryStorageMigration";
import { resolveHistoryStoragePaths } from "./historyStoragePaths";
import {
  GENERATED_SYSTEM_PROMPT_MARKER,
  HISTORY_FILE_CHECKSUM_PREFIX,
  HISTORY_MIGRATION_JOURNAL_KEY,
  HISTORY_SCHEMA_VERSION,
  HISTORY_V2_PLAN,
  HistorySchemaTooNewError,
  SqliteHistoryMigrationTarget,
  computeHistoryChecksum,
  readHistorySchemaVersion,
  verifyHistorySchemaV2,
  type HistoryMigrationContext,
} from "./historySchemaV2";
import {
  MigrationIntegrityError,
  MigrationRolledBackError,
  createMigrationCrash,
  isMigrationCrash,
  runJournaledMigration,
  type MigrationBackupRef,
  type MigrationPlan,
  type MigrationProgressReporter,
} from "../model/migrationJournal";
import { GY_TURN_META_KEY, validateTurnMeta } from "../model/turnMeta";
import { GYSHELL_BASE_SYSTEM_MARKER, isGeneratedSystemPromptMessage } from "../AgentHelper/prompts";
import { mapStoredMessagesToChatMessages } from "@langchain/core/messages";

// History schema v2 and its journaled migration: fresh databases start at v2,
// older ones are upgraded with a backup, per-step transactions, verification and restore on failure; newer ones are
// refused. Every case works on temporary database files only.

type DatabaseHandle = InstanceType<typeof import("better-sqlite3")>;

const runCase = async (
  name: string,
  fn: () => Promise<void> | void,
): Promise<void> => {
  await fn();
  console.log(`PASS ${name}`);
};

const mulberry32 = (seed: number) => () => {
  seed |= 0;
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};

const tempDirs: string[] = [];
const tempDir = (): string => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gyshell-history-v2-"));
  tempDirs.push(dir);
  return dir;
};

// --- v1 fixtures ---------------------------------------------------------------------------------------------------

interface FixtureRow {
  position: number;
  id: string;
  type: string;
  /** stored message object, or a raw (possibly invalid) JSON string */
  data: any;
  marker?: 1 | 0 | null;
}

interface FixtureSession {
  id: string;
  rows: FixtureRow[];
}

const generatedPrompt = (variant: string) =>
  `Today is 2025-0${(variant.length % 9) + 1}-01.\n${GENERATED_SYSTEM_PROMPT_MARKER}\nrules ${variant}`;

const stored = (type: string, content: unknown, kwargs: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({
  type,
  data: { content, additional_kwargs: kwargs, response_metadata: {}, ...extra },
});

/** Creates a database exactly as releases before v2 did: v1 tables, no recorded version. */
const createV1Database = (filePath: string, sessions: FixtureSession[]): void => {
  const db = openBetterSqlite3Database(filePath);
  try {
    HistorySqliteStore.initializeDatabase(db);
    const insertSession = db.prepare(
      `INSERT INTO chat_sessions (id, title, last_checkpoint_offset, last_profile_max_tokens, created_at, updated_at)
       VALUES (?, ?, 0, NULL, 1000, 2000)`,
    );
    const insertMessage = db.prepare(
      `INSERT INTO chat_session_messages (session_id, position, message_id, message_type, message_data_json, is_compaction_marker)
       VALUES (?, ?, ?, ?, ?, ?)`,
    );
    db.transaction(() => {
      for (const session of sessions) {
        insertSession.run(session.id, `Title ${session.id}`);
        for (const row of session.rows) {
          insertMessage.run(
            session.id,
            row.position,
            row.id,
            row.type,
            typeof row.data === "string" ? row.data : JSON.stringify(row.data),
            row.marker ?? null,
          );
        }
      }
      db.prepare(
        `INSERT INTO ui_sessions (id, title, updated_at, messages_count, last_message_preview, ui_revision)
         VALUES ('ui-1', 'UI', 3000, 1, 'hello', 4)`,
      ).run();
      db.prepare(
        `INSERT INTO ui_session_messages (session_id, position, ui_message_id, backend_message_id, role, message_type, content, metadata_json, timestamp, streaming)
         VALUES ('ui-1', 0, 'ui-m1', 'u1', 'user', 'text', 'hello', '{"a":1}', 3000, 0)`,
      ).run();
      db.prepare("INSERT INTO history_meta (key, value) VALUES ('storage_format', 'sqlite')").run();
    })();
  } finally {
    db.close();
  }
};

/** SHA-256 (hex) of a file's bytes, computed here independently of the target's own hashing. */
const sha256Of = (filePath: string): string => createHash("sha256").update(fs.readFileSync(filePath)).digest("hex");

const readonlyChecksum = (filePath: string): string => {
  const db = openBetterSqlite3Database(filePath, { readonly: true, fileMustExist: true });
  try {
    return computeHistoryChecksum(db);
  } finally {
    db.close();
  }
};

const withDb = <T>(filePath: string, fn: (db: DatabaseHandle) => T): T => {
  const db = openBetterSqlite3Database(filePath);
  try {
    return fn(db);
  } finally {
    db.close();
  }
};

const readMeta = (filePath: string, key: string): string | null =>
  withDb(filePath, (db) => {
    const row = db.prepare("SELECT value FROM history_meta WHERE key = ?").get(key) as { value: string } | undefined;
    return row?.value ?? null;
  });

const readRows = (filePath: string, sessionId: string) =>
  withDb(filePath, (db) =>
    db
      .prepare(
        `SELECT position, message_id, message_type, message_data_json, is_compaction_marker
         FROM chat_session_messages WHERE session_id = ? ORDER BY position`,
      )
      .all(sessionId) as Array<{
      position: number;
      message_id: string;
      message_type: string;
      message_data_json: string;
      is_compaction_marker: number | null;
    }>,
  );

/**
 * True when no other connection has the file open: closing a connection that has read the database deletes the WAL
 * only when it is the last connection (a readonly open alone may leave an empty WAL file behind, so the file's
 * existence by itself proves nothing).
 */
const connectionsReleased = (filePath: string): boolean => {
  withDb(filePath, (db) => db.prepare("SELECT count(*) FROM history_meta").get());
  return !fs.existsSync(`${filePath}-wal`);
};

const backupsIn = (filePath: string): string[] =>
  fs.readdirSync(path.dirname(filePath)).filter((name) => name.startsWith(`${path.basename(filePath)}.backup-v1-`));

// --- other programs ------------------------------------------------------------------------------------------------
// Children run the real runtime module under the same TypeScript loader as this spec (tsx puts it in execArgv).

const here = path.dirname(fileURLToPath(import.meta.url));
const RUNTIME_MODULE = JSON.stringify(path.join(here, "betterSqlite3Runtime.ts"));

/** Opens the database in exclusive locking mode and reads it, as a program that takes a database over does. */
const EXCLUSIVE_READER = `
import { openBetterSqlite3Database } from ${RUNTIME_MODULE};
const db = openBetterSqlite3Database(process.argv[2], { timeout: 0 });
let out: string;
try {
  db.pragma("locking_mode = EXCLUSIVE");
  out = String((db.prepare("SELECT count(*) AS n FROM history_meta").get() as { n: number }).n);
} catch (error) {
  out = "ERR " + String((error as { code?: unknown }).code);
} finally {
  db.close();
}
console.log(out);
`;

/** Opens the database, reads it once, then keeps it open, idle, until its input ends. */
const IDLE_READER = `
import { openBetterSqlite3Database } from ${RUNTIME_MODULE};
const db = openBetterSqlite3Database(process.argv[2]);
db.prepare("SELECT count(*) FROM history_meta").get();
console.log("ready");
process.stdin.resume();
process.stdin.on("end", () => {
  db.close();
  process.exit(0);
});
`;

const scriptFile = (name: string, source: string): string => {
  const filePath = path.join(tempDir(), `${name}.mts`);
  fs.writeFileSync(filePath, source);
  return filePath;
};

/** What EXCLUSIVE_READER, run as another program, prints for the database: its history_meta rows, or the error. */
const exclusiveReadFromAnotherProgram = (filePath: string): string => {
  const script = scriptFile("exclusive-reader", EXCLUSIVE_READER);
  const result = spawnSync(process.execPath, [...process.execArgv, script, filePath], {
    encoding: "utf8",
    timeout: 60000,
  });
  assert.equal(result.status, 0, `the reader ran: ${result.stderr}`);
  return result.stdout.trim().split("\n").pop() ?? "";
};

/** Another program holding the database open, idle after one read; `release` closes it and waits for its end. */
const idleReaderInAnotherProgram = async (filePath: string): Promise<{ release: () => Promise<void> }> => {
  const script = scriptFile("idle-reader", IDLE_READER);
  const child = spawn(process.execPath, [...process.execArgv, script, filePath], { stdio: ["pipe", "pipe", "pipe"] });
  const exited = new Promise<number | null>((resolve) => child.on("exit", resolve));
  let err = "";
  child.stderr!.on("data", (chunk) => (err += chunk));
  try {
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`the reader did not start: ${err}`)), 60000);
      let out = "";
      child.stdout!.on("data", (chunk) => {
        out += chunk;
        if (!out.includes("ready")) return;
        clearTimeout(timer);
        resolve();
      });
      child.on("exit", (code) => {
        clearTimeout(timer);
        reject(new Error(`the reader ended (${code}): ${err}`));
      });
    });
  } catch (error) {
    child.kill("SIGKILL");
    throw error;
  }
  return {
    release: async () => {
      child.stdin!.end();
      assert.equal(await exited, 0, `the reader closed: ${err}`);
    },
  };
};

/** Runs `fn` with console.log silenced and console.warn collected into `warnings`. */
const collectingWarnings = <T>(warnings: string[], fn: () => T): T => {
  const { log, warn } = console;
  console.log = () => {};
  console.warn = (...args: unknown[]) => warnings.push(args.map(String).join(" "));
  try {
    return fn();
  } finally {
    console.log = log;
    console.warn = warn;
  }
};

/** Independent expectation of what history-v2 must make of one v1 session. */
const expectedSession = (session: FixtureSession) => {
  const ordered = [...session.rows].sort((left, right) => left.position - right.position);
  const parse = (row: FixtureRow) => {
    if (typeof row.data !== "string") return row.data;
    try {
      return JSON.parse(row.data);
    } catch {
      return undefined;
    }
  };
  const text = (content: unknown) =>
    typeof content === "string"
      ? content
      : Array.isArray(content)
        ? content.map((part: any) => (typeof part === "string" ? part : part?.text ?? "")).join("\n")
        : "";
  // the role is the stored message's own type, never the column (which may say "unknown", or anything else)
  const role = (row: FixtureRow) => (typeof parse(row)?.type === "string" ? parse(row).type : undefined);
  const isGenerated = (row: FixtureRow) => role(row) === "system" && text(parse(row)?.data?.content).includes(GENERATED_SYSTEM_PROMPT_MARKER);
  // the oracle's classification is the runtime's: the message the agent loads from the row, judged by the agent's own
  // prompt test (so a rule shared by the oracle and the migration cannot be wrong unnoticed)
  for (const row of ordered) {
    const parsed = parse(row);
    if (parsed === undefined) continue;
    // (on a copy: the loader fills in fields of the object it is given)
    let loaded;
    try {
      loaded = mapStoredMessagesToChatMessages([structuredClone(parsed)])[0];
    } catch {
      // a row the loader rejects is no role at all
      assert.equal(role(row), undefined, `${session.id}/${row.id}: unloadable row has no role`);
      continue;
    }
    assert.equal(isGenerated(row), isGeneratedSystemPromptMessage(loaded), `${session.id}/${row.id}: prompt classification`);
    assert.equal(role(row) === "ai", loaded.getType() === "ai", `${session.id}/${row.id}: assistant classification`);
  }
  let seenGenerated = false;
  const kept: Array<{ id: string; type: string; json?: string; object?: any; marker: number | null }> = [];
  for (const row of ordered) {
    const json = typeof row.data === "string" ? row.data : JSON.stringify(row.data);
    const parsed = parse(row);
    if (isGenerated(row)) {
      if (seenGenerated) continue;
      seenGenerated = true;
      if (parsed.data.additional_kwargs?._gyshellMessageId !== row.id) {
        kept.push({
          id: row.id,
          type: row.type,
          object: { ...parsed, data: { ...parsed.data, additional_kwargs: { ...(parsed.data.additional_kwargs || {}), _gyshellMessageId: row.id } } },
          marker: row.marker ?? null,
        });
        continue;
      }
    }
    const reasoning = parsed?.data?.additional_kwargs?.reasoning_content;
    const output = parsed?.data?.response_metadata?.output;
    const material = (typeof reasoning === "string" && reasoning.length > 0) || (Array.isArray(output) && output.length > 0);
    if (role(row) === "ai" && parsed && material && parsed.data.additional_kwargs?.[GY_TURN_META_KEY] == null) {
      kept.push({
        id: row.id,
        type: row.type,
        object: {
          ...parsed,
          data: {
            ...parsed.data,
            additional_kwargs: {
              ...(parsed.data.additional_kwargs || {}),
              [GY_TURN_META_KEY]: {
                v: 2,
                turnId: row.id,
                messageId: row.id,
                provenance: { api: "unknown", provider: "", model: parsed.data.response_metadata?.model_name ?? "" },
                replayable: false,
                legacy: { reasoning: "historical" },
              },
            },
          },
        },
        marker: row.marker ?? null,
      });
      continue;
    }
    kept.push({ id: row.id, type: row.type, json, marker: row.marker ?? null });
  }
  return kept;
};

const assertMigratedLike = (filePath: string, sessions: FixtureSession[], label: string) => {
  for (const session of sessions) {
    const actual = readRows(filePath, session.id);
    const expected = expectedSession(session);
    assert.deepEqual(actual.map((row) => row.position), expected.map((_, index) => index), `${label} ${session.id}: dense positions`);
    assert.deepEqual(actual.map((row) => row.message_id), expected.map((row) => row.id), `${label} ${session.id}: rows and order`);
    actual.forEach((row, index) => {
      const want = expected[index];
      assert.equal(row.message_type, want.type);
      assert.equal(row.is_compaction_marker, want.marker, `${label} ${session.id}/${row.message_id}: marker column kept`);
      if (want.json !== undefined) {
        assert.equal(row.message_data_json, want.json, `${label} ${session.id}/${row.message_id}: untouched rows keep their bytes`);
      } else {
        assert.deepEqual(JSON.parse(row.message_data_json), want.object, `${label} ${session.id}/${row.message_id}`);
      }
    });
  }
};

const standardSessions = (): FixtureSession[] => [
  {
    // three generated prompts (no ids), one other system note, gaps in positions
    id: "s-dupes",
    rows: [
      { position: 0, id: "sys-a", type: "system", data: stored("system", generatedPrompt("a"), {}) },
      { position: 1, id: "u1", type: "human", data: stored("human", "USER_REQUEST_IS:\nhi", { _gyshellMessageId: "u1" }) },
      { position: 2, id: "a1", type: "ai", data: stored("ai", "hello", { _gyshellMessageId: "a1" }) },
      { position: 5, id: "sys-b", type: "system", data: stored("system", generatedPrompt("bb"), {}) },
      { position: 6, id: "note", type: "system", data: stored("system", "An unrelated system note.", { _gyshellMessageId: "note" }) },
      { position: 9, id: "sys-c", type: "system", data: stored("system", [{ type: "text", text: generatedPrompt("ccc") }], {}) },
      { position: 10, id: "u2", type: "human", data: stored("human", "WHAT_HAVE_DONE_IN_THE_PAST:\nsummary", { _gyshellMessageId: "u2", last_compaction: true }), marker: 1 },
      { position: 11, id: "a2", type: "ai", data: stored("ai", "ok", { _gyshellMessageId: "a2" }) },
    ],
  },
  {
    // already in v2 shape: must stay byte-identical
    id: "s-clean",
    rows: [
      { position: 0, id: "gyshell-system-prompt", type: "system", data: stored("system", generatedPrompt("clean"), { _gyshellMessageId: "gyshell-system-prompt" }) },
      { position: 1, id: "cu1", type: "human", data: stored("human", "USER_REQUEST_IS:\nq", { _gyshellMessageId: "cu1" }) },
      { position: 2, id: "ca1", type: "ai", data: stored("ai", "r", { _gyshellMessageId: "ca1", reasoning_content: "" }) },
    ],
  },
  {
    // native material: reasoning, Responses output, already marked, empty
    id: "s-native",
    rows: [
      { position: 0, id: "n-u", type: "human", data: stored("human", "USER_REQUEST_IS:\nq", { _gyshellMessageId: "n-u" }) },
      { position: 1, id: "n-r", type: "ai", data: { type: "ai", data: { content: "x", additional_kwargs: { _gyshellMessageId: "n-r", reasoning_content: "thought" }, response_metadata: { model_name: "deepseek-reasoner" } } } },
      { position: 2, id: "n-o", type: "ai", data: { type: "ai", data: { content: "y", additional_kwargs: { _gyshellMessageId: "n-o" }, response_metadata: { output: [{ type: "reasoning", id: "rs_1" }] } } } },
      {
        position: 3,
        id: "n-m",
        type: "ai",
        data: {
          type: "ai",
          data: {
            content: "z",
            additional_kwargs: { _gyshellMessageId: "n-m", reasoning_content: "t", [GY_TURN_META_KEY]: { v: 2, turnId: "n-m", messageId: "n-m", provenance: { api: "openai-chat", provider: "p", model: "m" } } },
            response_metadata: {},
          },
        },
      },
      { position: 4, id: "n-h", type: "human", data: stored("human", "the word reasoning_content and \"output\" in text", { _gyshellMessageId: "n-h" }) },
      {
        // a tool argument that happens to use the metadata key name must not hide the row from the repair
        position: 6,
        id: "n-t",
        type: "ai",
        data: { type: "ai", data: { content: "", additional_kwargs: { _gyshellMessageId: "n-t", reasoning_content: "t2" }, tool_calls: [{ id: "call_1", name: "note", args: { [GY_TURN_META_KEY]: "mention" } }], response_metadata: {} } },
      },
      { position: 7, id: "n-bad", type: "human", data: "{not json" },
      // empty reasoning and an empty Responses output are not native material: the row keeps its bytes
      { position: 8, id: "n-e", type: "ai", data: { type: "ai", data: { content: "e", additional_kwargs: { _gyshellMessageId: "n-e", reasoning_content: "" }, response_metadata: { output: [] } } } },
    ],
  },
  {
    // rows saved by releases that wrote "unknown" in message_type (those before 2.0.0 that kept history in SQLite),
    // then rows saved with the real type after an update: the stored message's own type decides; columns stay as
    // they are
    id: "s-unknown",
    rows: [
      { position: 0, id: "k-sys", type: "unknown", data: stored("system", generatedPrompt("k"), {}) },
      { position: 1, id: "k-u", type: "unknown", data: stored("human", "USER_REQUEST_IS:\nq", { _gyshellMessageId: "k-u" }) },
      { position: 2, id: "k-r", type: "unknown", data: { type: "ai", data: { content: "x", additional_kwargs: { _gyshellMessageId: "k-r", reasoning_content: "thought" }, response_metadata: { model_name: "deepseek-reasoner" } } } },
      { position: 3, id: "k-t", type: "unknown", data: { type: "tool", data: { content: "done", tool_call_id: "call_k", name: "run", additional_kwargs: {}, response_metadata: {} } } },
      { position: 4, id: "k-note", type: "unknown", data: stored("system", "An unrelated system note.", { _gyshellMessageId: "k-note" }) },
      { position: 5, id: "k-sys2", type: "system", data: stored("system", generatedPrompt("kk"), {}) },
      { position: 6, id: "k-o", type: "ai", data: { type: "ai", data: { content: "y", additional_kwargs: { _gyshellMessageId: "k-o" }, response_metadata: { output: [{ type: "reasoning", id: "rs_k" }] } } } },
      { position: 7, id: "k-sys3", type: "system", data: stored("system", generatedPrompt("kkk"), {}) },
      // a user message quoting a generated prompt is not a system prompt
      { position: 8, id: "k-quote", type: "unknown", data: stored("human", `USER_REQUEST_IS:\nwhy ${generatedPrompt("q")}`, { _gyshellMessageId: "k-quote" }) },
      // provider material keys on rows that are not assistant messages: not marked
      { position: 9, id: "k-tn", type: "unknown", data: { type: "tool", data: { content: "ok", tool_call_id: "call_n", name: "run", additional_kwargs: { reasoning_content: "r" }, response_metadata: { output: [{ type: "reasoning", id: "rs_t" }] } } } },
      // the column disagrees with the stored type: the stored type decides (a user message, not a prompt or a reply)
      { position: 10, id: "k-cs", type: "system", data: stored("human", generatedPrompt("cs"), { _gyshellMessageId: "k-cs" }) },
      { position: 11, id: "k-ca", type: "ai", data: stored("human", "USER_REQUEST_IS:\nq", { _gyshellMessageId: "k-ca", reasoning_content: "r" }) },
      // valid JSON without a stored type: the loader cannot read it as any message, so it is neither a prompt nor a reply
      { position: 12, id: "k-nt", type: "system", data: { data: { content: generatedPrompt("nt"), additional_kwargs: { reasoning_content: "r" } } } },
    ],
  },
  { id: "s-empty", rows: [] },
];

// --- migration helpers ----------------------------------------------------------------------------------------------

const withTarget = <T>(filePath: string, fn: (target: SqliteHistoryMigrationTarget) => T): T => {
  const target = new SqliteHistoryMigrationTarget(filePath, openBetterSqlite3Database(filePath));
  try {
    return fn(target);
  } finally {
    const handle = target.handle();
    if (handle.open) handle.close();
  }
};

const planWith = (
  patch: (steps: MigrationPlan<HistoryMigrationContext>["steps"]) => MigrationPlan<HistoryMigrationContext>["steps"],
  verify: MigrationPlan<HistoryMigrationContext>["verify"] = HISTORY_V2_PLAN.verify,
): MigrationPlan<HistoryMigrationContext> => ({ ...HISTORY_V2_PLAN, steps: patch(HISTORY_V2_PLAN.steps), verify });

/** The database with its rowid-paged statements recording the rowids (`row_key`) each `.all()` returns. */
const recordingPages = (db: DatabaseHandle, pages: number[][]): DatabaseHandle =>
  new Proxy(db, {
    get(target, property) {
      const value: unknown = Reflect.get(target, property, target);
      if (property !== "prepare") return typeof value === "function" ? value.bind(target) : value;
      return (sql: string) => {
        const statement = target.prepare(sql);
        if (!sql.includes("ORDER BY rowid")) return statement;
        return new Proxy(statement, {
          get(inner, name) {
            const member: unknown = Reflect.get(inner, name, inner);
            if (name !== "all") return typeof member === "function" ? member.bind(inner) : member;
            return (...args: unknown[]) => {
              const rows = inner.all(...args) as Array<{ row_key: number }>;
              pages.push(rows.map((row) => row.row_key));
              return rows;
            };
          },
        });
      };
    },
  });

const crashAt = (index: number, afterWrites: boolean): MigrationPlan<HistoryMigrationContext> =>
  planWith((steps) =>
    steps.map((step, position) =>
      position === index
        ? {
            ...step,
            apply: (ctx: HistoryMigrationContext, report: MigrationProgressReporter) => {
              if (afterWrites) step.apply(ctx, report);
              throw createMigrationCrash(`crash in ${step.id}`);
            },
          }
        : step,
    ),
  );

const cleanMigratedChecksum = (sessions: FixtureSession[]): string => {
  const filePath = path.join(tempDir(), "clean.sqlite");
  createV1Database(filePath, sessions);
  openStore(filePath, "clean upgrade");
  return readonlyChecksum(filePath);
};

const randomSessions = (seed: number): FixtureSession[] => {
  const random = mulberry32(seed);
  const sessions: FixtureSession[] = [];
  const sessionCount = 1 + Math.floor(random() * 4);
  for (let s = 0; s < sessionCount; s += 1) {
    const rows: FixtureRow[] = [];
    let position = Math.floor(random() * 3);
    const rowCount = Math.floor(random() * 14);
    for (let r = 0; r < rowCount; r += 1) {
      const id = `r${seed}-${s}-${r}`;
      const roll = random();
      let row: FixtureRow;
      if (roll < 0.22) {
        const kwargs: Record<string, unknown> = random() < 0.4 ? { _gyshellMessageId: random() < 0.8 ? id : "someone-else" } : {};
        row = { position, id, type: "system", data: stored("system", generatedPrompt(id), kwargs) };
      } else if (roll < 0.3) {
        row = { position, id, type: "system", data: stored("system", `note ${id}`, { _gyshellMessageId: id }) };
      } else if (roll < 0.55) {
        row = { position, id, type: "human", data: stored("human", `USER_REQUEST_IS:\n${id}`, { _gyshellMessageId: id }), marker: random() < 0.15 ? 1 : random() < 0.5 ? 0 : null };
      } else if (roll < 0.95) {
        const kwargs: Record<string, unknown> = { _gyshellMessageId: id };
        const meta: Record<string, unknown> = {};
        if (random() < 0.4) kwargs.reasoning_content = random() < 0.8 ? `thinking ${id}` : "";
        if (random() < 0.2) meta.output = random() < 0.8 ? [{ type: "reasoning", id: `rs_${id}` }] : [];
        if (random() < 0.2) meta.model_name = "legacy-model";
        if (random() < 0.15) kwargs[GY_TURN_META_KEY] = { v: 2, turnId: id, messageId: id, provenance: { api: "openai-chat", provider: "p", model: "m" } };
        row = { position, id, type: "ai", data: { type: "ai", data: { content: `answer ${id}`, additional_kwargs: kwargs, response_metadata: meta } } };
      } else {
        row = { position, id, type: "human", data: `{"broken": ${id}` };
      }
      // releases before 2.0.0 that kept history in SQLite saved every row with "unknown" in message_type
      if (random() < 0.25) row = { ...row, type: "unknown" };
      rows.push(row);
      position += 1 + (random() < 0.2 ? Math.floor(random() * 4) : 0);
    }
    sessions.push({ id: `rs-${seed}-${s}`, rows });
  }
  return sessions;
};

const quietly = <T>(fn: () => T): T => {
  const log = console.log;
  const warn = console.warn;
  console.log = () => {};
  console.warn = () => {};
  try {
    return fn();
  } finally {
    console.log = log;
    console.warn = warn;
  }
};

const quietlyAsync = async <T>(fn: () => Promise<T>): Promise<T> => {
  const log = console.log;
  const warn = console.warn;
  console.log = () => {};
  console.warn = () => {};
  try {
    return await fn();
  } finally {
    console.log = log;
    console.warn = warn;
  }
};

/** Starts the store on a file that must open (upgrading it when needed); a failure is an assertion, not a crash. */
const openStore = (filePath: string, label: string): void => {
  assert.doesNotThrow(() => quietly(() => new HistorySqliteStore({ filePath }).close()), label);
};

const run = async (): Promise<void> => {
  await runCase("the history constants match the app's prompt marker and turn metadata key", () => {
    assert.equal(GENERATED_SYSTEM_PROMPT_MARKER, GYSHELL_BASE_SYSTEM_MARKER);
    assert.equal(GY_TURN_META_KEY, "gyshell_turn");
  });

  await runCase("a new database starts at v2 with the new column and tables, without a migration", () => {
    const filePath = path.join(tempDir(), "fresh.sqlite");
    new HistorySqliteStore({ filePath }).close();
    assert.equal(readMeta(filePath, "history_schema_version"), String(HISTORY_SCHEMA_VERSION));
    assert.equal(readMeta(filePath, HISTORY_MIGRATION_JOURNAL_KEY), null);
    assert.deepEqual(backupsIn(filePath), []);
    assert.doesNotThrow(() => withDb(filePath, (db) => verifyHistorySchemaV2(db)), "a new database satisfies v2");
    const store = new HistorySqliteStore({ filePath });
    try {
      store.saveChatSession({ id: "x", title: "X", messages: [{ id: "m1", type: "human", data: stored("human", "hi", { _gyshellMessageId: "m1" }) }], lastCheckpointOffset: 0, createdAt: 1, updatedAt: 2 } as any);
      assert.equal(store.loadChatSession("x")?.messages.length, 1);
    } finally {
      store.close();
    }
    // an authoritative save opens the transcript's first epoch (write fencing)
    assert.equal(withDb(filePath, (db) => (db.prepare("SELECT revision FROM chat_sessions WHERE id = 'x'").get() as any).revision), 1);
  });

  await runCase("opening a current database adds a missing object of the current schema and keeps its content", () => {
    const filePath = path.join(tempDir(), "current-without-claims.sqlite");
    const store = new HistorySqliteStore({ filePath });
    try {
      store.saveChatSession({ id: "x", title: "X", messages: [{ id: "m1", type: "human", data: stored("human", "hi", { _gyshellMessageId: "m1" }) }], lastCheckpointOffset: 0, createdAt: 1, updatedAt: 2 } as any);
    } finally {
      store.close();
    }
    withDb(filePath, (db) => db.exec("DROP TABLE chat_session_claims"));
    const rows = () => withDb(filePath, (db) => JSON.stringify([db.prepare("SELECT * FROM chat_sessions").all(), db.prepare("SELECT * FROM chat_session_messages").all()]));
    const before = rows();
    assert.throws(() => withDb(filePath, (db) => verifyHistorySchemaV2(db)), /chat_session_claims table is missing/);
    new HistorySqliteStore({ filePath }).close();
    assert.doesNotThrow(() => withDb(filePath, (db) => quietly(() => verifyHistorySchemaV2(db))), "the open restored the table");
    assert.equal(rows(), before, "the open changed nothing else");
    assert.equal(readMeta(filePath, HISTORY_MIGRATION_JOURNAL_KEY), null, "no migration ran");
    assert.deepEqual(backupsIn(filePath), []);
  });

  await runCase("an older database is upgraded: one system row with its id, dense positions, historical markers; the rest untouched", () => {
    const filePath = path.join(tempDir(), "v1.sqlite");
    const sessions = standardSessions();
    createV1Database(filePath, sessions);
    const before = readonlyChecksum(filePath);
    const uiBefore = withDb(filePath, (db) => JSON.stringify([db.prepare("SELECT * FROM ui_sessions").all(), db.prepare("SELECT * FROM ui_session_messages").all()]));
    openStore(filePath, "standard upgrade");
    assert.equal(readMeta(filePath, "history_schema_version"), "2");
    const journalText = readMeta(filePath, HISTORY_MIGRATION_JOURNAL_KEY);
    assert.ok(journalText, "the upgrade is journaled");
    const journal = JSON.parse(journalText);
    assert.equal(journal.status, "verified");
    assert.equal(journal.migrationId, "history-v2");
    assert.deepEqual(journal.completedSteps, HISTORY_V2_PLAN.steps.map((step) => step.id));
    // the backup is the exact pre-migration content: a byte copy of the database file, recorded with the SHA-256 of
    // its bytes, with no side files of its own
    const backups = backupsIn(filePath);
    assert.deepEqual(backups, [journal.backup.ref]);
    const backupPath = path.join(path.dirname(filePath), backups[0]);
    assert.equal(fs.existsSync(`${backupPath}-wal`) || fs.existsSync(`${backupPath}-shm`), false, "no backup side files");
    assert.equal(journal.backup.checksum, `${HISTORY_FILE_CHECKSUM_PREFIX}${sha256Of(backupPath)}`);
    // opening the copy (a WAL-mode file), even read-only, leaves side files next to it: this check removes its own
    assert.equal(readonlyChecksum(backupPath), before);
    for (const side of ["-wal", "-shm"]) fs.rmSync(`${backupPath}${side}`, { force: true });
    assert.equal(journal.backup.checksum, `${HISTORY_FILE_CHECKSUM_PREFIX}${sha256Of(backupPath)}`, "opening it changed nothing");
    assertMigratedLike(filePath, sessions, "standard");
    // specific expectations, independent of the oracle
    const dupes = readRows(filePath, "s-dupes");
    assert.deepEqual(dupes.map((row) => row.message_id), ["sys-a", "u1", "a1", "note", "u2", "a2"]);
    assert.equal(JSON.parse(dupes[0].message_data_json).data.additional_kwargs._gyshellMessageId, "sys-a");
    const native = readRows(filePath, "s-native");
    const meta = (id: string) => JSON.parse(native.find((row) => row.message_id === id)!.message_data_json).data.additional_kwargs[GY_TURN_META_KEY];
    for (const id of ["n-r", "n-o", "n-t"]) {
      assert.equal(validateTurnMeta(meta(id)).ok, true, id);
      assert.equal(meta(id).replayable, false);
      assert.deepEqual(meta(id).legacy, { reasoning: "historical" });
    }
    assert.equal(meta("n-r").provenance.model, "deepseek-reasoner");
    assert.equal(meta("n-m").provenance.api, "openai-chat", "existing metadata is kept");
    assert.equal(native.find((row) => row.message_id === "n-bad")!.message_data_json, "{not json");
    assert.equal(meta("n-e"), undefined, "empty reasoning/output is not marked");
    // rows whose column says "unknown" are repaired by their stored type; the column keeps its value
    const unknown = readRows(filePath, "s-unknown");
    assert.deepEqual(unknown.map((row) => row.message_id), ["k-sys", "k-u", "k-r", "k-t", "k-note", "k-o", "k-quote", "k-tn", "k-cs", "k-ca", "k-nt"]);
    assert.deepEqual(unknown.map((row) => row.message_type), ["unknown", "unknown", "unknown", "unknown", "unknown", "ai", "unknown", "unknown", "system", "ai", "system"]);
    const unknownFixture = standardSessions().find((session) => session.id === "s-unknown")!;
    for (const id of ["k-tn", "k-cs", "k-ca", "k-nt", "k-quote", "k-note"]) {
      const original = unknownFixture.rows.find((row) => row.id === id)!;
      assert.equal(unknown.find((row) => row.message_id === id)!.message_data_json, JSON.stringify(original.data), `${id} keeps its bytes`);
    }
    assert.equal(JSON.parse(unknown[0].message_data_json).data.additional_kwargs._gyshellMessageId, "k-sys");
    const unknownMeta = (id: string) => JSON.parse(unknown.find((row) => row.message_id === id)!.message_data_json).data.additional_kwargs[GY_TURN_META_KEY];
    for (const id of ["k-r", "k-o"]) {
      assert.equal(validateTurnMeta(unknownMeta(id)).ok, true, id);
      assert.equal(unknownMeta(id).replayable, false, id);
    }
    assert.equal(unknownMeta("k-r").provenance.model, "deepseek-reasoner");
    // UI rows are kept as they were; the upgrade only adds ui_sessions.write_version, at 0 (never written since)
    const uiAfter = withDb(filePath, (db) => {
      const uiSessions = db.prepare("SELECT * FROM ui_sessions").all() as Array<Record<string, unknown>>;
      assert.ok(uiSessions.length > 0);
      assert.deepEqual(uiSessions.map((row) => row.write_version), uiSessions.map(() => 0));
      const withoutVersion = uiSessions.map(({ write_version: _version, ...row }) => row);
      return JSON.stringify([withoutVersion, db.prepare("SELECT * FROM ui_session_messages").all()]);
    });
    assert.equal(uiAfter, uiBefore);
    // the store reads the upgraded data, and the runtime window follows the renumbered marker
    const store = new HistorySqliteStore({ filePath });
    try {
      const header = store.loadChatSessionHeader("s-dupes")!;
      assert.equal(header.runtimeStartPosition, 4);
      assert.equal(header.runtimeMarkerMessageId, "u2");
      assert.equal(store.loadChatSession("s-dupes")!.messages.length, 6);
      // a loaded row's type is its stored type, whatever the column says (the column stands in only when there is none)
      assert.deepEqual(
        store.loadChatSession("s-unknown")!.messages.map((message) => [message.id, message.type]),
        [
          ["k-sys", "system"], ["k-u", "human"], ["k-r", "ai"], ["k-t", "tool"], ["k-note", "system"], ["k-o", "ai"],
          ["k-quote", "human"], ["k-tn", "tool"], ["k-cs", "human"], ["k-ca", "human"], ["k-nt", "system"],
        ],
      );
    } finally {
      store.close();
    }
    // a second start is a no-op
    const after = readonlyChecksum(filePath);
    openStore(filePath, "second start");
    assert.equal(readonlyChecksum(filePath), after);
    assert.deepEqual(backupsIn(filePath), backups);
  });

  await runCase("the repair writes only what changes: an id stamp is one update in place, a v2-shaped session is not written", () => {
    const filePath = path.join(tempDir(), "repair-writes.sqlite");
    const sessions: FixtureSession[] = [
      {
        // the common v1 shape: one generated prompt without its id, dense positions, no native material
        id: "s-stamp",
        rows: [
          { position: 0, id: "st-sys", type: "system", data: stored("system", generatedPrompt("stamp"), {}) },
          { position: 1, id: "st-u", type: "human", data: stored("human", "USER_REQUEST_IS:\nq", { _gyshellMessageId: "st-u" }), marker: 1 },
          { position: 2, id: "st-a", type: "ai", data: stored("ai", "a", { _gyshellMessageId: "st-a" }) },
          { position: 3, id: "st-note", type: "system", data: stored("system", "A system note.", { _gyshellMessageId: "st-note" }) },
        ],
      },
      {
        // the same shape saved with "unknown" in message_type
        id: "s-stamp-unknown",
        rows: [
          { position: 0, id: "su-sys", type: "unknown", data: stored("system", generatedPrompt("stamp-unknown"), {}) },
          { position: 1, id: "su-u", type: "unknown", data: stored("human", "USER_REQUEST_IS:\nq", { _gyshellMessageId: "su-u" }) },
          { position: 2, id: "su-a", type: "unknown", data: stored("ai", "a", { _gyshellMessageId: "su-a" }) },
        ],
      },
      ...standardSessions().filter((session) => session.id === "s-clean" || session.id === "s-dupes"),
    ];
    createV1Database(filePath, sessions);
    // every row write the upgrade makes is recorded by triggers on the v1 table
    withDb(filePath, (db) =>
      db.exec(`
        CREATE TABLE message_writes (op TEXT NOT NULL, session_id TEXT NOT NULL, position INTEGER NOT NULL);
        CREATE TRIGGER message_writes_insert AFTER INSERT ON chat_session_messages
          BEGIN INSERT INTO message_writes VALUES ('insert', NEW.session_id, NEW.position); END;
        CREATE TRIGGER message_writes_update AFTER UPDATE ON chat_session_messages
          BEGIN INSERT INTO message_writes VALUES ('update', NEW.session_id, NEW.position); END;
        CREATE TRIGGER message_writes_delete AFTER DELETE ON chat_session_messages
          BEGIN INSERT INTO message_writes VALUES ('delete', OLD.session_id, OLD.position); END;
      `),
    );
    const rowIds = (sessionId: string) =>
      withDb(
        filePath,
        (db) =>
          db.prepare("SELECT rowid, message_id FROM chat_session_messages WHERE session_id = ? ORDER BY position").all(sessionId) as Array<{
            rowid: number;
            message_id: string;
          }>,
      );
    const writes = (sessionId: string): string[] =>
      withDb(filePath, (db) =>
        (db.prepare("SELECT op, position FROM message_writes WHERE session_id = ? ORDER BY rowid").all(sessionId) as Array<{ op: string; position: number }>).map(
          (row) => `${row.op}@${row.position}`,
        ),
      );
    const before = { stamp: rowIds("s-stamp"), clean: rowIds("s-clean"), dupes: rowIds("s-dupes") };
    openStore(filePath, "upgrade with write triggers");
    assertMigratedLike(filePath, sessions, "repair writes");
    assert.deepEqual(writes("s-stamp"), ["update@0"], "one in-place update of the system row");
    assert.deepEqual(writes("s-stamp-unknown"), ["update@0"], "also when the column says unknown");
    assert.deepEqual(writes("s-clean"), [], "a session already in v2 shape is not written");
    assert.deepEqual(rowIds("s-stamp"), before.stamp, "the stamped session keeps its rows");
    assert.deepEqual(rowIds("s-clean"), before.clean);
    // negative control: a session with extra prompts and gaps is rewritten, and both probes see it (its rows were
    // inserted before s-clean's, so a re-inserted row cannot get its old rowid back)
    const dupes = writes("s-dupes");
    assert.ok(dupes.some((write) => write.startsWith("delete@")), JSON.stringify(dupes));
    assert.ok(dupes.some((write) => write.startsWith("insert@")), JSON.stringify(dupes));
    const rowIdOf = (rows: Array<{ rowid: number; message_id: string }>, id: string) => rows.find((row) => row.message_id === id)?.rowid;
    assert.notEqual(rowIdOf(rowIds("s-dupes"), "u1"), rowIdOf(before.dupes, "u1"));
  });

  await runCase("seeded random v1 databases migrate exactly as the independent expectation says", () => {
    for (let seed = 1; seed <= 30; seed += 1) {
      const filePath = path.join(tempDir(), `random-${seed}.sqlite`);
      const sessions = randomSessions(seed);
      createV1Database(filePath, sessions);
      openStore(filePath, `seed ${seed}`);
      assert.equal(readMeta(filePath, "history_schema_version"), "2", `seed ${seed}`);
      assertMigratedLike(filePath, sessions, `seed ${seed}`);
      withDb(filePath, (db) => quietly(() => verifyHistorySchemaV2(db)));
    }
  });

  await runCase("the marking step reads its candidates in pages and marks every one, across page ends", () => {
    // candidates: assistant rows with reasoning (some already marked), tool rows with the same key (never marked); the
    // session also has two generated prompts, so the first step re-inserts its rows after those of the session written
    // later (rowids no longer follow the order of writing). 511 + 1 candidates end exactly on a page end (256 rows);
    // 775 + 3 do not.
    for (const [count, later] of [[511, 1], [775, 3]]) {
      const reasoning = (id: string, column: string, extraKwargs: Record<string, unknown> = {}): FixtureRow => ({
        position: 0,
        id,
        type: column,
        data: { type: "ai", data: { content: id, additional_kwargs: { _gyshellMessageId: id, reasoning_content: `t ${id}`, ...extraKwargs }, response_metadata: {} } },
      });
      const rows: FixtureRow[] = [
        { position: 0, id: "pg-sys", type: "system", data: stored("system", generatedPrompt("pg"), {}) },
        { position: 1, id: "pg-sys2", type: "unknown", data: stored("system", generatedPrompt("pg2"), {}) },
      ];
      for (let index = 0; index < count; index += 1) {
        const id = `pg-${index}`;
        const kind = index % 4;
        const row =
          kind === 3
            ? { position: 0, id, type: "unknown", data: { type: "tool", data: { content: "ok", tool_call_id: `call_${index}`, name: "run", additional_kwargs: { reasoning_content: "r" }, response_metadata: {} } } }
            : kind === 2 && index % 8 === 2
              ? reasoning(id, "ai", { [GY_TURN_META_KEY]: { v: 2, turnId: id, messageId: id, provenance: { api: "openai-chat", provider: "p", model: "m" } } })
              : reasoning(id, kind === 0 ? "unknown" : "ai");
        rows.push({ ...row, position: rows.length });
      }
      const sessions: FixtureSession[] = [
        { id: "s-pages", rows },
        { id: "s-later", rows: Array.from({ length: later }, (_, index) => ({ ...reasoning(`lt-${index}`, "unknown"), position: index })) },
      ];
      const filePath = path.join(tempDir(), `pages-${count}.sqlite`);
      createV1Database(filePath, sessions);
      openStore(filePath, `${count + later} candidates`);
      assert.equal(readMeta(filePath, "history_schema_version"), "2", `${count}`);
      assertMigratedLike(filePath, sessions, `pages ${count}`);
      const historical = (sessionId: string) =>
        readRows(filePath, sessionId).filter((row) => JSON.parse(row.message_data_json).data?.additional_kwargs?.[GY_TURN_META_KEY]?.legacy?.reasoning === "historical").length;
      const alreadyMarked = rows.filter((row) => row.data?.data?.additional_kwargs?.[GY_TURN_META_KEY]).length;
      const tools = rows.filter((row) => row.data?.type === "tool").length;
      assert.equal(historical("s-pages"), count - alreadyMarked - tools, `${count}: every unmarked assistant row is marked`);
      assert.equal(historical("s-later"), later, `${count}: the other session's rows are marked too`);

      // the pages themselves, on a second copy: at most 256 rows each, every candidate read once, and the step ends
      // at the first page shorter than 256 rows (an exact multiple reads one empty page)
      const spiedPath = path.join(tempDir(), `pages-${count}-spied.sqlite`);
      createV1Database(spiedPath, sessions);
      const pages: number[][] = [];
      const reports: string[] = [];
      const spied = planWith((steps) =>
        steps.map((step) =>
          step.id === "mark-legacy-native-material"
            ? {
                ...step,
                apply: (ctx: HistoryMigrationContext, report: MigrationProgressReporter) =>
                  step.apply({ ...ctx, db: recordingPages(ctx.db, pages) }, (done, total) => {
                    reports.push(`${done}/${total}`);
                    report(done, total);
                  }),
              }
            : step,
        ),
      );
      withTarget(spiedPath, (target) => quietly(() => runJournaledMigration(target, spied)));
      const read = pages.flat();
      const candidates = withDb(spiedPath, (db) =>
        db
          .prepare(
            `SELECT COUNT(*) FROM chat_session_messages
             WHERE instr(message_data_json, '"reasoning_content"') > 0 OR instr(message_data_json, '"output"') > 0`,
          )
          .pluck()
          .get() as number,
      );
      assert.equal(candidates, count + later, `${count}: candidates in the fixture`);
      assert.ok(pages.every((page) => page.length <= 256), `${count}: pages of at most 256 rows (${pages.map((page) => page.length)})`);
      assert.equal(new Set(read).size, read.length, `${count}: no row is read twice`);
      assert.equal(read.length, candidates, `${count}: every candidate is read`);
      assert.equal(pages.length, Math.floor(candidates / 256) + 1, `${count}: pages read`);
      // its progress: after each full page the rowid reached, of the largest rowid (an update keeps rowids); then done
      const lastRowid = withDb(spiedPath, (db) =>
        db.prepare("SELECT MAX(rowid) FROM chat_session_messages").pluck().get() as number,
      );
      const fullPages = pages.filter((page) => page.length === 256);
      assert.deepEqual(
        reports,
        [...fullPages.map((page) => `${page[page.length - 1]}/${lastRowid}`), `${lastRowid}/${lastRowid}`],
        `${count}: progress by rowid`,
      );
      assert.equal(readMeta(spiedPath, "history_schema_version"), "2", `${count}: spied run`);
    }
  });

  await runCase("verify rejects data the steps did not repair (each step is needed)", () => {
    const sessions = standardSessions();
    const cases: Array<[number, RegExp]> = [
      [0, /chat_sessions\.revision is missing/],
      [1, /non-dense message positions|more than one system prompt row|does not carry its id/],
      [2, /unmarked native material/],
    ];
    for (const [skipped, pattern] of cases) {
      const filePath = path.join(tempDir(), `skip-${skipped}.sqlite`);
      createV1Database(filePath, sessions);
      const before = readonlyChecksum(filePath);
      const plan = planWith((steps) => steps.filter((_, index) => index !== skipped));
      const error = withTarget(filePath, (target) => {
        try {
          quietly(() => runJournaledMigration(target, plan));
          return null;
        } catch (caught) {
          return caught;
        }
      });
      assert.ok(error instanceof MigrationRolledBackError, `skip ${skipped}: ${String(error)}`);
      assert.match(String((error as MigrationRolledBackError).cause), pattern);
      assert.equal(readonlyChecksum(filePath), before, `skip ${skipped}: restored`);
      assert.equal(withDb(filePath, (db) => readHistorySchemaVersion(db)), 1);
      assert.equal(JSON.parse(readMeta(filePath, HISTORY_MIGRATION_JOURNAL_KEY)!).status, "rolled_back");
    }
  });

  await runCase("rows written with escapes no release writes are left as they were, and the upgrade completes", () => {
    // the marker and a key name written with \u escapes (JSON.stringify never writes them): the steps do not select
    // these rows, so verify does not check them either; before, verify rejected them and every start rolled back
    const escapedPrompt = JSON.stringify(stored("system", generatedPrompt("esc"), {})).replace("# Role", "\\u0023 Role");
    const escapedReasoning = JSON.stringify(stored("ai", "x", { _gyshellMessageId: "x-ai", reasoning_content: "r" })).replace(
      '"reasoning_content"',
      '"reasoning\\u005fcontent"',
    );
    assert.ok(!escapedPrompt.includes(GENERATED_SYSTEM_PROMPT_MARKER) && !escapedReasoning.includes('"reasoning_content"'), "fixture: escaped");
    const loaded = mapStoredMessagesToChatMessages([JSON.parse(escapedPrompt)])[0];
    assert.ok(isGeneratedSystemPromptMessage(loaded), "fixture: to the agent the escaped row is a generated prompt");
    assert.equal(JSON.parse(escapedReasoning).data.additional_kwargs.reasoning_content, "r", "fixture: escaped key");
    const sessions: FixtureSession[] = [
      {
        id: "s-esc",
        rows: [
          { position: 0, id: "x-sys", type: "system", data: stored("system", generatedPrompt("x"), {}) },
          { position: 2, id: "x-esc", type: "unknown", data: escapedPrompt },
          { position: 3, id: "x-u", type: "unknown", data: stored("human", "USER_REQUEST_IS:\nq", { _gyshellMessageId: "x-u" }) },
          { position: 4, id: "x-ai", type: "unknown", data: escapedReasoning },
        ],
      },
    ];
    const filePath = path.join(tempDir(), "escaped.sqlite");
    createV1Database(filePath, sessions);
    openStore(filePath, "escaped rows");
    assert.equal(readMeta(filePath, "history_schema_version"), "2");
    assert.equal(JSON.parse(readMeta(filePath, HISTORY_MIGRATION_JOURNAL_KEY)!).status, "verified");
    const rows = readRows(filePath, "s-esc");
    assert.deepEqual(rows.map((row) => [row.position, row.message_id]), [[0, "x-sys"], [1, "x-esc"], [2, "x-u"], [3, "x-ai"]]);
    assert.equal(JSON.parse(rows[0].message_data_json).data.additional_kwargs._gyshellMessageId, "x-sys", "the plain prompt is stamped");
    assert.equal(rows[1].message_data_json, escapedPrompt, "the escaped prompt keeps its bytes");
    assert.equal(rows[3].message_data_json, escapedReasoning, "the escaped reasoning row keeps its bytes");
    withDb(filePath, (db) => quietly(() => verifyHistorySchemaV2(db)));
  });

  await runCase("verify names each violated invariant, and accepts a database that satisfies them", () => {
    const plain = (id: string, position: number): FixtureRow => ({ position, id, type: "human", data: stored("human", `USER_REQUEST_IS:\n${id}`, { _gyshellMessageId: id }) });
    const named = (id: string, position: number): FixtureRow => ({ position, id, type: "system", data: stored("system", generatedPrompt(id), { _gyshellMessageId: id }) });
    const cases: Array<[string, FixtureSession[], RegExp | null, (db: DatabaseHandle) => void]> = [
      ["valid", [{ id: "v", rows: [named("v0", 0), plain("v1", 1), { position: 2, id: "v2", type: "ai", data: stored("ai", "a", { _gyshellMessageId: "v2", reasoning_content: "" }) }] }], null, () => {}],
      // a user message quoting a prompt is not a second prompt, also with "unknown" in the column
      ["valid, unknown column", [{ id: "w", rows: [{ ...named("w0", 0), type: "unknown" }, { ...plain("w1", 1), type: "unknown", data: stored("human", generatedPrompt("quoted"), { _gyshellMessageId: "w1" }) }] }], null, () => {}],
      ["unknown column: two prompts", [{ id: "c2", rows: [{ ...named("c20", 0), type: "unknown" }, named("c21", 1)] }], /session c2 has more than one system prompt row/, () => {}],
      ["unknown column: prompt without id", [{ id: "d2", rows: [{ position: 0, id: "d20", type: "unknown", data: stored("system", generatedPrompt("d2"), {}) }] }], /system prompt row d20 of session d2 does not carry its id/, () => {}],
      ["unknown column: unmarked reasoning", [{ id: "e2", rows: [{ position: 0, id: "e20", type: "unknown", data: stored("ai", "x", { _gyshellMessageId: "e20", reasoning_content: "r" }) }] }], /assistant row e20 of session e2 has unmarked native material/, () => {}],
      // only the stored type counts: provider keys on a tool row, prompt text in a user row the column calls system,
      // reasoning on a user row the column calls ai
      ["stored type decides", [{ id: "h", rows: [
        named("h0", 0),
        { position: 1, id: "h1", type: "unknown", data: { type: "tool", data: { content: "ok", tool_call_id: "c", name: "run", additional_kwargs: { reasoning_content: "r" }, response_metadata: { output: [{ type: "reasoning" }] } } } },
        { position: 2, id: "h2", type: "system", data: stored("human", generatedPrompt("h2"), { _gyshellMessageId: "h2" }) },
        { position: 3, id: "h3", type: "ai", data: stored("human", "q", { _gyshellMessageId: "h3", reasoning_content: "r" }) },
      ] }], null, () => {}],
      ["sparse", [{ id: "a", rows: [plain("a0", 0), plain("a2", 2)] }], /session a has non-dense message positions/, () => {}],
      ["offset", [{ id: "b", rows: [plain("b1", 1), plain("b2", 2)] }], /session b has non-dense message positions/, () => {}],
      ["negative", [{ id: "g", rows: [plain("g-1", -1), plain("g1", 1), plain("g2", 2)] }], /session g has non-dense message positions/, () => {}],
      ["two prompts", [{ id: "c", rows: [named("c0", 0), plain("c1", 1), named("c2", 2)] }], /session c has more than one system prompt row/, () => {}],
      ["prompt without id", [{ id: "d", rows: [{ position: 0, id: "d0", type: "system", data: stored("system", generatedPrompt("d"), {}) }] }], /system prompt row d0 of session d does not carry its id/, () => {}],
      ["unmarked reasoning", [{ id: "e", rows: [{ position: 0, id: "e0", type: "ai", data: stored("ai", "x", { _gyshellMessageId: "e0", reasoning_content: "r" }) }] }], /assistant row e0 of session e has unmarked native material/, () => {}],
      ["unmarked output", [{ id: "f", rows: [{ position: 0, id: "f0", type: "ai", data: stored("ai", "x", { _gyshellMessageId: "f0" }, { response_metadata: { output: [{ type: "reasoning" }] } }) }] }], /assistant row f0 of session f has unmarked native material/, () => {}],
      ["no native_sidecars", [], /native_sidecars table is missing/, (db) => db.exec("DROP TABLE native_sidecars")],
      ["no chat_session_claims", [], /chat_session_claims table is missing/, (db) => db.exec("DROP TABLE chat_session_claims")],
      ["no ui write version", [], /ui_sessions\.write_version is missing/, (db) => db.exec("ALTER TABLE ui_sessions DROP COLUMN write_version")],
    ];
    for (const [label, sessions, pattern, damage] of cases) {
      const filePath = path.join(tempDir(), `verify-${label.replace(/ /g, "-")}.sqlite`);
      createV1Database(filePath, sessions);
      withDb(filePath, (db) => {
        assert.throws(() => verifyHistorySchemaV2(db), /chat_sessions\.revision is missing/, `${label}: v1 has no revision column`);
        db.exec("ALTER TABLE chat_sessions ADD COLUMN revision INTEGER NOT NULL DEFAULT 0");
        assert.throws(() => verifyHistorySchemaV2(db), /ui_sessions\.write_version is missing/, `${label}: v1 has no UI write version`);
        db.exec("ALTER TABLE ui_sessions ADD COLUMN write_version INTEGER NOT NULL DEFAULT 0");
        db.exec("CREATE TABLE native_sidecars (sidecar_id TEXT PRIMARY KEY)");
        db.exec("CREATE TABLE chat_session_claims (session_id TEXT PRIMARY KEY, revision INTEGER NOT NULL)");
        damage(db);
        if (pattern) assert.throws(() => quietly(() => verifyHistorySchemaV2(db)), pattern, label);
        else assert.doesNotThrow(() => quietly(() => verifyHistorySchemaV2(db)), label);
      });
    }
  });

  await runCase("a failing step rolls back to the exact v1 content; the next start upgrades and drops the stale backup", () => {
    const filePath = path.join(tempDir(), "fail.sqlite");
    const sessions = standardSessions();
    createV1Database(filePath, sessions);
    const before = readonlyChecksum(filePath);
    const plan = planWith((steps) =>
      steps.map((step, index) =>
        index === 2
          ? {
              ...step,
              apply: (ctx: HistoryMigrationContext, report: MigrationProgressReporter) => {
                step.apply(ctx, report);
                throw new Error("disk full (simulated)");
              },
            }
          : step,
      ),
    );
    assert.throws(() => withTarget(filePath, (target) => quietly(() => runJournaledMigration(target, plan))), MigrationRolledBackError);
    assert.equal(readonlyChecksum(filePath), before);
    assert.equal(withDb(filePath, (db) => readHistorySchemaVersion(db)), 1);
    assert.equal(withDb(filePath, (db) => (db.pragma("table_info(chat_sessions)") as any[]).some((column) => column.name === "revision")), false);
    assert.equal(connectionsReleased(filePath), true, "no connection left open");
    const failedBackups = backupsIn(filePath);
    assert.equal(failedBackups.length, 1);
    // a second failed attempt takes its own backup in place of the first one's (each is as large as the database)
    assert.throws(
      () => withTarget(filePath, (target) => quietly(() => runJournaledMigration(target, plan))),
      MigrationRolledBackError,
    );
    assert.equal(readonlyChecksum(filePath), before, "the second attempt is rolled back as well");
    const secondBackups = backupsIn(filePath);
    assert.equal(secondBackups.length, 1, "one backup after two failed attempts");
    assert.notEqual(secondBackups[0], failedBackups[0], "the second attempt's");
    openStore(filePath, "after rollback");
    assert.equal(readMeta(filePath, "history_schema_version"), "2");
    assertMigratedLike(filePath, sessions, "after rollback");
    const remaining = backupsIn(filePath);
    assert.equal(remaining.length, 1);
    assert.notEqual(remaining[0], secondBackups[0], "the next attempt's backup replaces the failed attempt's");
  });

  await runCase("a backup keeps the one an unfinished upgrade or restore needs, and replaces the others", () => {
    const cases: Array<[string, boolean]> = [
      ["backed_up", true],
      ["applying", true],
      ["rolling_back", true],
      ["rolled_back", false],
      ["verified", false],
    ];
    for (const [status, kept] of cases) {
      const filePath = path.join(tempDir(), `needed-${status}.sqlite`);
      createV1Database(filePath, standardSessions());
      try {
        withTarget(filePath, (target) => quietly(() => runJournaledMigration(target, crashAt(1, false))));
      } catch {
        // crash after one step: an unfinished upgrade with its backup
      }
      const [earlier] = backupsIn(filePath);
      withDb(filePath, (db) => {
        const row = db.prepare("SELECT value FROM history_meta WHERE key = ?").get(HISTORY_MIGRATION_JOURNAL_KEY) as {
          value: string;
        };
        const journal = JSON.stringify({ ...JSON.parse(row.value), status });
        db.prepare("UPDATE history_meta SET value = ? WHERE key = ?").run(journal, HISTORY_MIGRATION_JOURNAL_KEY);
      });
      const ref = withTarget(filePath, (target) => quietly(() => target.backup()));
      const expected = kept ? [earlier, ref.ref].sort() : [ref.ref];
      const earlierIs = kept ? "kept" : "gone";
      assert.deepEqual(backupsIn(filePath).sort(), expected, `${status}: the earlier backup is ${earlierIs}`);
    }
  });

  await runCase("a crash at any step or in verify resumes to the same result as a clean upgrade", () => {
    const sessions = standardSessions();
    const clean = cleanMigratedChecksum(sessions);
    const points: Array<[number, boolean]> = [
      [0, false],
      [0, true],
      [1, false],
      [1, true],
      [2, true],
    ];
    for (const [index, afterWrites] of points) {
      const filePath = path.join(tempDir(), `crash-${index}-${afterWrites}.sqlite`);
      createV1Database(filePath, sessions);
      let crashed = false;
      try {
        withTarget(filePath, (target) => quietly(() => runJournaledMigration(target, crashAt(index, afterWrites))));
      } catch (error) {
        crashed = isMigrationCrash(error);
      }
      assert.ok(crashed, `crash ${index}/${afterWrites}`);
      const journal = JSON.parse(readMeta(filePath, HISTORY_MIGRATION_JOURNAL_KEY)!);
      assert.deepEqual(journal.completedSteps, HISTORY_V2_PLAN.steps.slice(0, index).map((step) => step.id), "a crashed step is not recorded");
      const outcome = withTarget(filePath, (target) => quietly(() => runJournaledMigration(target, HISTORY_V2_PLAN)));
      assert.equal(outcome.status, "migrated");
      assert.equal((outcome as any).resumed, true);
      assert.deepEqual((outcome as any).appliedSteps, HISTORY_V2_PLAN.steps.slice(index).map((step) => step.id));
      assert.equal(readonlyChecksum(filePath), clean, `crash ${index}/${afterWrites}: same result`);
    }
    // crash inside the final verify/version transaction
    const filePath = path.join(tempDir(), "crash-verify.sqlite");
    createV1Database(filePath, sessions);
    const verifyCrash = planWith((steps) => steps, () => {
      throw createMigrationCrash("crash in verify");
    });
    assert.throws(() => withTarget(filePath, (target) => quietly(() => runJournaledMigration(target, verifyCrash))), (error) => isMigrationCrash(error));
    assert.equal(withDb(filePath, (db) => readHistorySchemaVersion(db)), 1, "the version moves last");
    openStore(filePath, "after verify crash");
    assert.equal(readonlyChecksum(filePath), clean);
  });

  await runCase("an interrupted rollback is finished from the backup before upgrading again", () => {
    const sessions = standardSessions();
    const clean = cleanMigratedChecksum(sessions);
    const filePath = path.join(tempDir(), "rolling-back.sqlite");
    createV1Database(filePath, sessions);
    try {
      withTarget(filePath, (target) => quietly(() => runJournaledMigration(target, crashAt(2, false))));
    } catch {
      // crash after two steps
    }
    withDb(filePath, (db) => {
      const journal = JSON.parse((db.prepare("SELECT value FROM history_meta WHERE key = ?").get(HISTORY_MIGRATION_JOURNAL_KEY) as any).value);
      db.prepare("UPDATE history_meta SET value = ? WHERE key = ?").run(JSON.stringify({ ...journal, status: "rolling_back", error: "crash during restore" }), HISTORY_MIGRATION_JOURNAL_KEY);
    });
    // the killed restore had begun its temp copy; a temp copy of another database in the same folder is not ours
    const directory = path.dirname(filePath);
    const tornCopy = `${filePath}.restoring-0badc0de`;
    const backupBytes = fs.readFileSync(path.join(directory, backupsIn(filePath)[0]));
    fs.writeFileSync(tornCopy, backupBytes.subarray(0, Math.floor(backupBytes.length / 2)));
    const otherCopy = path.join(directory, "other-history.sqlite.restoring-0badc0de");
    fs.writeFileSync(otherCopy, "not ours");
    const store = quietly(() => new HistorySqliteStore({ filePath }));
    try {
      assert.doesNotThrow(() => store.loadChatSession("s-dupes"), "the store uses the connection opened after the restore");
      assert.equal(store.loadChatSession("s-dupes")?.messages.length, 6);
    } finally {
      store.close();
    }
    assert.equal(connectionsReleased(filePath), true, "no connection left open");
    assert.equal(readonlyChecksum(filePath), clean);
    assert.equal(JSON.parse(readMeta(filePath, HISTORY_MIGRATION_JOURNAL_KEY)!).status, "verified");
    assert.equal(fs.existsSync(tornCopy), false, "the torn temp copy of the killed restore is removed");
    assert.deepEqual(fs.readdirSync(directory).filter((entry) => entry.includes(".restoring-")), ["other-history.sqlite.restoring-0badc0de"]);
  });

  await runCase("a rollback is postponed while another connection has the database open, then finished on the next start", () => {
    const sessions = standardSessions();
    const clean = cleanMigratedChecksum(sessions);
    const filePath = path.join(tempDir(), "busy.sqlite");
    createV1Database(filePath, sessions);
    const failing = planWith((steps) =>
      steps.map((step, index) =>
        index === 2
          ? {
              ...step,
              apply: () => {
                throw new Error("disk full (simulated)");
              },
            }
          : step,
      ),
    );
    const other = openBetterSqlite3Database(filePath);
    let error: unknown = null;
    try {
      const sessionCount = (other.prepare("SELECT count(*) AS n FROM chat_sessions").get() as { n: number }).n;
      assert.equal(connectionsReleased(filePath), false, "the check sees the other connection");
      try {
        withTarget(filePath, (target) => quietly(() => runJournaledMigration(target, failing)));
      } catch (caught) {
        error = caught;
      }
      assert.ok(error instanceof MigrationIntegrityError, String(error));
      // the file was not replaced under the other connection
      assert.equal((other.prepare("SELECT count(*) AS n FROM chat_sessions").get() as { n: number }).n, sessionCount);
    } finally {
      other.close();
    }
    assert.match((error as Error).message, /another program has it open/);
    assert.equal(JSON.parse(readMeta(filePath, HISTORY_MIGRATION_JOURNAL_KEY)!).status, "rolling_back");
    openStore(filePath, "after the other connection closed");
    assert.equal(readonlyChecksum(filePath), clean);
    assert.equal(JSON.parse(readMeta(filePath, HISTORY_MIGRATION_JOURNAL_KEY)!).status, "verified");
    assert.equal(backupsIn(filePath).length, 1);
  });

  await runCase("an unfinished upgrade with a missing or damaged backup fails closed and writes nothing", () => {
    for (const damage of ["missing", "corrupt"] as const) {
      const filePath = path.join(tempDir(), `nobackup-${damage}.sqlite`);
      createV1Database(filePath, standardSessions());
      try {
        withTarget(filePath, (target) => quietly(() => runJournaledMigration(target, crashAt(1, false))));
      } catch {
        // crash after one step
      }
      const backup = path.join(path.dirname(filePath), backupsIn(filePath)[0]);
      if (damage === "missing") fs.unlinkSync(backup);
      else fs.writeFileSync(backup, Buffer.from("not a database"));
      const before = readonlyChecksum(filePath);
      assert.throws(() => quietly(() => new HistorySqliteStore({ filePath })), MigrationIntegrityError);
      assert.equal(readonlyChecksum(filePath), before, damage);
      assert.equal(connectionsReleased(filePath), true, `${damage}: no connection left open`);
    }
  });

  await runCase("a byte-copy backup that cannot be read is reported as such; only a missing one is missing", () => {
    for (const code of ["EACCES", "ENOENT"] as const) {
      // (the file names must not hold the code: the errors name the backup)
      const filePath = path.join(tempDir(), "unreadable.sqlite");
      createV1Database(filePath, standardSessions());
      try {
        withTarget(filePath, (target) => quietly(() => runJournaledMigration(target, crashAt(1, false))));
      } catch {
        // crash after one step: the next start checks the backup, then resumes
      }
      const backupPath = path.join(path.dirname(filePath), backupsIn(filePath)[0]);
      const before = readonlyChecksum(filePath);
      // the content checksum leaves the journal out: it is compared on its own
      const journalBefore = readMeta(filePath, HISTORY_MIGRATION_JOURNAL_KEY);
      // the backup is there, but opening it fails (no permission; or removed just after it was found)
      const { openSync } = fs;
      fs.openSync = ((file: fs.PathLike, ...rest: unknown[]) => {
        if (file === backupPath) {
          throw Object.assign(new Error(`${code}: simulated, open '${backupPath}'`), { code, syscall: "open" });
        }
        return (openSync as (...args: unknown[]) => number)(file, ...rest);
      }) as typeof fs.openSync;
      let error: unknown = null;
      try {
        quietly(() => new HistorySqliteStore({ filePath }).close());
      } catch (caught) {
        error = caught;
      } finally {
        fs.openSync = openSync;
      }
      if (code === "EACCES") {
        assert.equal((error as NodeJS.ErrnoException | null)?.code, "EACCES", `reported as itself: ${error}`);
      } else {
        const missing = error instanceof MigrationIntegrityError && /missing or corrupted/.test(error.message);
        assert.ok(missing, `a backup gone when it is read is missing: ${error}`);
      }
      assert.equal(readonlyChecksum(filePath), before, `${code}: nothing written`);
      assert.equal(readMeta(filePath, HISTORY_MIGRATION_JOURNAL_KEY), journalBefore, `${code}: the journal as it was`);
      assert.equal(connectionsReleased(filePath), true, `${code}: no connection left open`);
      openStore(filePath, `${code}: once the backup can be read`);
      assert.equal(readMeta(filePath, "history_schema_version"), "2", `${code}: upgraded`);
      // resumed from that backup: an upgrade done again (after a rollback) would have taken a new one instead
      const journal = JSON.parse(readMeta(filePath, HISTORY_MIGRATION_JOURNAL_KEY) ?? "null");
      assert.equal(journal?.status, "verified", `${code}: verified`);
      assert.equal(journal?.backup?.ref, path.basename(backupPath), `${code}: resumed with the same backup`);
      assert.deepEqual(backupsIn(filePath), [path.basename(backupPath)], `${code}: no other backup taken`);
    }
  });

  await runCase("a restore whose check cannot read the file stays marked; the next start finishes it", () => {
    const filePath = path.join(tempDir(), "restored.sqlite");
    createV1Database(filePath, standardSessions());
    const before = readonlyChecksum(filePath);
    // the last step fails; from then on every read of a descriptor opened on the database file fails (the check of the
    // restored file: the backup's check and the restore itself read the backup)
    let failing = false;
    const watched = new Set<number>();
    const plan = planWith((steps) =>
      steps.map((step, index) =>
        index === 2
          ? {
              ...step,
              apply: () => {
                failing = true;
                throw new Error("step 3 failed (simulated)");
              },
            }
          : step,
      ),
    );
    const { openSync, readSync } = fs;
    fs.openSync = ((file: fs.PathLike, ...rest: unknown[]) => {
      const fd = (openSync as (...args: unknown[]) => number)(file, ...rest);
      if (failing && file === filePath) watched.add(fd);
      return fd;
    }) as typeof fs.openSync;
    fs.readSync = ((fd: number, ...rest: unknown[]) => {
      if (watched.has(fd)) throw Object.assign(new Error("EIO: i/o error, read"), { code: "EIO", syscall: "read" });
      return (readSync as (...args: unknown[]) => number)(fd, ...rest);
    }) as typeof fs.readSync;
    let error: unknown = null;
    try {
      withTarget(filePath, (target) => quietly(() => runJournaledMigration(target, plan)));
    } catch (caught) {
      error = caught;
    } finally {
      fs.openSync = openSync;
      fs.readSync = readSync;
    }
    assert.ok(watched.size > 0, "the restored file was opened for its check");
    assert.ok(error instanceof MigrationIntegrityError, `an integrity error: ${error}`);
    assert.equal((error.cause as NodeJS.ErrnoException | undefined)?.code, "EIO", "caused by the read error");
    assert.match(error.message, /could not be confirmed to match backup \S+ \(the check failed: /);
    assert.match(error.message, /\(the check failed: EIO: i\/o error, read\); the restore is retried/);
    assert.match(error.message, /It was rolled back because: step 3 failed \(simulated\)$/);
    const journal = JSON.parse(readMeta(filePath, HISTORY_MIGRATION_JOURNAL_KEY) ?? "null");
    assert.equal(journal?.status, "rolling_back", "the restore stays marked: the next start restores again");
    assert.equal(journal?.error, "step 3 failed (simulated)", "with the reason it rolled back");
    assert.deepEqual(backupsIn(filePath), [journal?.backup?.ref], "its backup is kept");
    assert.equal(readonlyChecksum(filePath), before, "the restore itself happened");
    assert.equal(connectionsReleased(filePath), true, "no connection left open");
    openStore(filePath, "the next start finishes the restore, then upgrades");
    assert.equal(readMeta(filePath, "history_schema_version"), "2");
    assert.equal(JSON.parse(readMeta(filePath, HISTORY_MIGRATION_JOURNAL_KEY) ?? "null")?.status, "verified");
  });

  await runCase("a backup unreadable when the rollback starts stays marked, says why; the next start finishes", () => {
    const filePath = path.join(tempDir(), "unrolled.sqlite");
    createV1Database(filePath, standardSessions());
    const before = readonlyChecksum(filePath);
    // the last step fails; from then on every read of a descriptor opened on the backup fails (the rollback's check
    // of the backup is the first to read it)
    let failing = false;
    const watched = new Set<number>();
    const plan = planWith((steps) =>
      steps.map((step, index) =>
        index === 2
          ? {
              ...step,
              apply: () => {
                failing = true;
                throw new Error("step 3 failed (simulated)");
              },
            }
          : step,
      ),
    );
    /** a start (this plan) while the backup cannot be read; its error */
    const startWithUnreadableBackup = (): unknown => {
      const { openSync, readSync } = fs;
      fs.openSync = ((file: fs.PathLike, ...rest: unknown[]) => {
        const fd = (openSync as (...args: unknown[]) => number)(file, ...rest);
        if (failing && String(file).startsWith(`${filePath}.backup-`)) watched.add(fd);
        return fd;
      }) as typeof fs.openSync;
      fs.readSync = ((fd: number, ...rest: unknown[]) => {
        if (watched.has(fd)) throw Object.assign(new Error("EIO: i/o error, read"), { code: "EIO", syscall: "read" });
        return (readSync as (...args: unknown[]) => number)(fd, ...rest);
      }) as typeof fs.readSync;
      try {
        withTarget(filePath, (target) => quietly(() => runJournaledMigration(target, plan)));
        return null;
      } catch (caught) {
        return caught;
      } finally {
        fs.openSync = openSync;
        fs.readSync = readSync;
      }
    };
    const error = startWithUnreadableBackup();
    assert.ok(watched.size > 0, "the backup was opened for the rollback's check");
    assert.ok(error instanceof MigrationIntegrityError, `an integrity error: ${error}`);
    assert.equal((error.cause as NodeJS.ErrnoException | undefined)?.code, "EIO", "caused by the read error");
    assert.match(error.message, /cannot roll back now, backup \S+ could not be checked \(EIO: i\/o error, read\); /);
    assert.match(error.message, /the rollback is retried on the next start\. It is being rolled back because: step 3 /);
    const journal = JSON.parse(readMeta(filePath, HISTORY_MIGRATION_JOURNAL_KEY) ?? "null");
    assert.equal(journal?.status, "rolling_back", "still marked: the next start rolls back");
    assert.equal(journal?.error, "step 3 failed (simulated)", "with the reason it rolls back");
    assert.deepEqual(backupsIn(filePath), [journal?.backup?.ref], "its backup is kept");
    const halfUpgraded = readonlyChecksum(filePath);
    assert.notEqual(halfUpgraded, before, "nothing restored yet");
    assert.equal(connectionsReleased(filePath), true, "no connection left open");
    // a next start that still cannot read the backup says the same and writes nothing
    const marked = readMeta(filePath, HISTORY_MIGRATION_JOURNAL_KEY);
    const again = startWithUnreadableBackup();
    assert.ok(
      again instanceof MigrationIntegrityError && /backup \S+ could not be checked \(EIO: /.test(again.message),
      `the same error: ${again}`,
    );
    assert.equal(readMeta(filePath, HISTORY_MIGRATION_JOURNAL_KEY), marked, "again: the journal as it was");
    assert.equal(readonlyChecksum(filePath), halfUpgraded, "again: nothing written");
    assert.deepEqual(backupsIn(filePath), [journal?.backup?.ref], "again: still only its backup");
    assert.equal(connectionsReleased(filePath), true, "again: no connection left open");
    openStore(filePath, "the next start finishes the rollback, then upgrades");
    assert.equal(readMeta(filePath, "history_schema_version"), "2");
    assert.equal(JSON.parse(readMeta(filePath, HISTORY_MIGRATION_JOURNAL_KEY) ?? "null")?.status, "verified");
  });

  await runCase("a restore stopped by a full disk stays marked, says why; the next start finishes it", () => {
    const filePath = path.join(tempDir(), "unrestored.sqlite");
    createV1Database(filePath, standardSessions());
    const before = readonlyChecksum(filePath);
    // the last step fails; from then on every write to the restore's temporary copy fails (the disk is full)
    let failing = false;
    const watched = new Set<number>();
    const plan = planWith((steps) =>
      steps.map((step, index) =>
        index === 2
          ? {
              ...step,
              apply: () => {
                failing = true;
                throw new Error("step 3 failed (simulated)");
              },
            }
          : step,
      ),
    );
    const restoreCopies = () => fs.readdirSync(path.dirname(filePath)).filter((name) => name.includes(".restoring-"));
    const startWithFullDisk = (): unknown => {
      const { openSync, writeSync } = fs;
      fs.openSync = ((file: fs.PathLike, ...rest: unknown[]) => {
        const fd = (openSync as (...args: unknown[]) => number)(file, ...rest);
        if (failing && String(file).startsWith(`${filePath}.restoring-`)) watched.add(fd);
        return fd;
      }) as typeof fs.openSync;
      fs.writeSync = ((fd: number, ...rest: unknown[]) => {
        if (watched.has(fd)) {
          throw Object.assign(new Error("ENOSPC: no space left on device, write"), { code: "ENOSPC", syscall: "write" });
        }
        return (writeSync as (...args: unknown[]) => number)(fd, ...rest);
      }) as typeof fs.writeSync;
      try {
        withTarget(filePath, (target) => quietly(() => runJournaledMigration(target, plan)));
        return null;
      } catch (caught) {
        return caught;
      } finally {
        fs.openSync = openSync;
        fs.writeSync = writeSync;
      }
    };
    const error = startWithFullDisk();
    assert.ok(watched.size > 0, "the restore began its copy");
    assert.ok(error instanceof MigrationIntegrityError, `an integrity error: ${error}`);
    assert.equal((error.cause as NodeJS.ErrnoException | undefined)?.code, "ENOSPC", "caused by the full disk");
    assert.match(error.message, /restoring backup \S+ did not finish \(ENOSPC: no space left on device, write\); /);
    assert.match(error.message, /the rollback is retried on the next start\. It is being rolled back because: step 3 /);
    const journal = JSON.parse(readMeta(filePath, HISTORY_MIGRATION_JOURNAL_KEY) ?? "null");
    assert.equal(journal?.status, "rolling_back", "still marked: the next start rolls back");
    assert.equal(journal?.error, "step 3 failed (simulated)", "with the reason it rolls back");
    assert.deepEqual(backupsIn(filePath), [journal?.backup?.ref], "its backup is kept");
    assert.deepEqual(restoreCopies(), [], "the partial copy is removed");
    const halfUpgraded = readonlyChecksum(filePath);
    assert.notEqual(halfUpgraded, before, "nothing restored");
    assert.equal(connectionsReleased(filePath), true, "no connection left open");
    // a next start on the still full disk says the same and writes nothing
    const marked = readMeta(filePath, HISTORY_MIGRATION_JOURNAL_KEY);
    const again = startWithFullDisk();
    assert.ok(
      again instanceof MigrationIntegrityError && /restoring backup \S+ did not finish \(ENOSPC: /.test(again.message),
      `the same error: ${again}`,
    );
    assert.equal(readMeta(filePath, HISTORY_MIGRATION_JOURNAL_KEY), marked, "again: the journal as it was");
    assert.equal(readonlyChecksum(filePath), halfUpgraded, "again: nothing written");
    assert.deepEqual(restoreCopies(), [], "again: no partial copy left");
    openStore(filePath, "the next start finishes the rollback, then upgrades");
    assert.equal(readMeta(filePath, "history_schema_version"), "2");
    assert.equal(JSON.parse(readMeta(filePath, HISTORY_MIGRATION_JOURNAL_KEY) ?? "null")?.status, "verified");
  });

  await runCase("a restored file that will not open: the check opens it, or the error keeps why and the reason", () => {
    // after the step fails, the restore opens the restored file again (open 1), then its check closes it and opens it
    // again (open 2; when open 1 failed, the check opens it first). A failure of open 1 alone is left to the check,
    // which opens the file and confirms the restore; one of open 2 leaves the target no connection to write its mark
    // with
    const scenarios: Array<[string, number[]]> = [
      ["the check's open fails", [2]],
      ["the restore's open fails", [1]],
      ["both opens fail", [1, 2]],
    ];
    for (const [label, failingOpens] of scenarios) {
      const filePath = path.join(tempDir(), "unreopened.sqlite");
      createV1Database(filePath, standardSessions());
      const before = readonlyChecksum(filePath);
      let failing = false;
      let opens = 0;
      const cannotOpen = Object.assign(new Error("SQLITE_IOERR: disk I/O error"), { code: "SQLITE_IOERR" });
      const plan = planWith((steps) =>
        steps.map((step, index) =>
          index === 2
            ? {
                ...step,
                apply: () => {
                  failing = true;
                  throw new Error("step 3 failed (simulated)");
                },
              }
            : step,
        ),
      );
      const target = new SqliteHistoryMigrationTarget(filePath, openBetterSqlite3Database(filePath), {
        open: (file) => {
          if (failing && failingOpens.includes(++opens)) throw cannotOpen;
          return openBetterSqlite3Database(file);
        },
      });
      let error: unknown = null;
      const warnings: string[] = [];
      try {
        collectingWarnings(warnings, () => runJournaledMigration(target, plan));
      } catch (caught) {
        error = caught;
      } finally {
        const handle = target.handle();
        if (handle.open) handle.close();
      }
      assert.ok(opens >= 2, `${label}: the check opened the file (${opens} opens)`);
      // the restore's own failed open is left to the check, and only said in a warning
      assert.deepEqual(
        warnings.filter((line) => line.includes("did not open again")),
        failingOpens.includes(1)
          ? [
              "[HistorySchemaV2] The restored database did not open again (SQLITE_IOERR: disk I/O error); " +
                "its check opens it again.",
            ]
          : [],
        `${label}: the restore's warning`,
      );
      assert.equal(readonlyChecksum(filePath), before, `${label}: the data is the backup's`);
      if (failingOpens.includes(2)) {
        assert.ok(error instanceof MigrationIntegrityError, `${label}: an integrity error: ${error}`);
        assert.equal(error.cause, cannotOpen, `${label}: caused by the check's own failure`);
        assert.match(
          error.message,
          /could not be confirmed to match backup \S+ \(the check failed: SQLITE_IOERR: disk /,
          `${label}: the check's failure`,
        );
        assert.match(
          error.message,
          /, and the mark to restore it again could not be written \([^)]*not open[^)]*\)\. /,
          `${label}: the mark's failure`,
        );
        assert.match(error.message, /It was rolled back because: step 3 failed \(simulated\)$/, `${label}: the reason`);
        // the restore itself happened (its rename); the journal inside the data went back with it (the accepted loss
        // of the mark when the database cannot be opened), so the next start upgrades the restored data afresh
        const journal = readMeta(filePath, HISTORY_MIGRATION_JOURNAL_KEY);
        assert.equal(journal, null, `${label}: the journal went back with the data`);
      } else {
        // never "did not finish": the restore happened, and its check confirmed it
        assert.ok(error instanceof MigrationRolledBackError, `${label}: rolled back: ${error}`);
        const journal = JSON.parse(readMeta(filePath, HISTORY_MIGRATION_JOURNAL_KEY) ?? "null");
        assert.equal(journal?.status, "rolled_back", `${label}: the confirmed restore is recorded`);
      }
      assert.equal(connectionsReleased(filePath), true, `${label}: no connection left open`);
      openStore(filePath, `${label}: the next start upgrades the restored data`);
      assert.equal(readMeta(filePath, "history_schema_version"), "2", label);
      assert.equal(JSON.parse(readMeta(filePath, HISTORY_MIGRATION_JOURNAL_KEY) ?? "null")?.status, "verified", label);
    }
  });

  await runCase("when a byte copy is not possible the backup is a full copy with a content checksum, and it works", () => {
    const sessions = standardSessions();
    const failing = planWith((steps) =>
      steps.map((step, index) =>
        index === 2
          ? {
              ...step,
              apply: () => {
                throw new Error("disk full (simulated)");
              },
            }
          : step,
      ),
    );
    interface Prepared {
      db: DatabaseHandle;
      release: () => void;
      /** how the target opens the database again (the byte copy closes the connection) */
      open?: (filePath: string) => DatabaseHandle;
    }
    const scenarios: Array<[string, RegExp, (filePath: string) => Prepared]> = [
      [
        "the database is not in WAL mode",
        /journal mode delete/,
        (filePath) => {
          withDb(filePath, (db) => db.pragma("journal_mode = DELETE"));
          return { db: openBetterSqlite3Database(filePath), release: () => {} };
        },
      ],
      [
        "another connection's read keeps the WAL",
        /the WAL could not be checkpointed/,
        (filePath) => {
          const reader = openBetterSqlite3Database(filePath);
          reader.exec("BEGIN");
          reader.prepare("SELECT count(*) FROM chat_sessions").get();
          // a commit after the reader's snapshot: its frames stay in the WAL while the reader reads
          withDb(filePath, (db) => db.prepare("INSERT INTO history_meta (key, value) VALUES ('other', '1')").run());
          return {
            db: openBetterSqlite3Database(filePath, { timeout: 50 }),
            release: () => {
              reader.exec("COMMIT");
              reader.close();
            },
          };
        },
      ],
      [
        "another connection of this process has the database open (idle)",
        /another connection has the database open/,
        (filePath) => {
          const other = openBetterSqlite3Database(filePath);
          other.prepare("SELECT count(*) FROM chat_sessions").get();
          return { db: openBetterSqlite3Database(filePath), release: () => other.close() };
        },
      ],
      [
        "another connection is writing when the lock is taken",
        /another connection is writing/,
        (filePath) => {
          let writer: DatabaseHandle | null = null;
          // the other write starts just before the lock, on the connection opened again after the checkpoint
          const writeBeforeTheLock = (db: DatabaseHandle): DatabaseHandle =>
            new Proxy(db, {
              get(target, property) {
                const value: unknown = Reflect.get(target, property, target);
                if (property !== "exec") return typeof value === "function" ? value.bind(target) : value;
                return (sql: string) => {
                  if (sql === "BEGIN IMMEDIATE" && !writer) {
                    const other = openBetterSqlite3Database(filePath);
                    writer = other;
                    other.exec("BEGIN IMMEDIATE");
                    other.prepare("INSERT INTO history_meta (key, value) VALUES ('other', '3')").run();
                  }
                  return target.exec(sql);
                };
              },
            });
          const open = (file: string) => writeBeforeTheLock(openBetterSqlite3Database(file, { timeout: 50 }));
          return {
            db: open(filePath),
            open,
            release: () => {
              const other: DatabaseHandle | null = writer;
              assert.ok(other, "the other write started");
              other.exec("ROLLBACK");
              other.close();
            },
          };
        },
      ],
      [
        "another connection commits between the checkpoint and the lock",
        /another connection wrote \d+ WAL bytes/,
        (filePath) => {
          let wrote = false;
          // the commit comes just before the lock, on the connection opened again after the checkpoint
          const commitBeforeTheLock = (db: DatabaseHandle): DatabaseHandle =>
            new Proxy(db, {
              get(target, property) {
                const value: unknown = Reflect.get(target, property, target);
                if (property !== "exec") return typeof value === "function" ? value.bind(target) : value;
                return (sql: string) => {
                  if (sql === "BEGIN IMMEDIATE" && !wrote) {
                    wrote = true;
                    withDb(filePath, (other) =>
                      other.prepare("INSERT INTO history_meta (key, value) VALUES ('other', '2')").run(),
                    );
                  }
                  return target.exec(sql);
                };
              },
            });
          const open = (file: string) => commitBeforeTheLock(openBetterSqlite3Database(file));
          return { db: open(filePath), open, release: () => assert.ok(wrote, "the other commit happened") };
        },
      ],
    ];
    for (const [label, reason, prepare] of scenarios) {
      const filePath = path.join(tempDir(), "fallback.sqlite");
      createV1Database(filePath, sessions);
      const { db, release, open } = prepare(filePath);
      const target = new SqliteHistoryMigrationTarget(filePath, db, { open });
      const warnings: string[] = [];
      const warn = console.warn;
      console.warn = (...args: unknown[]) => warnings.push(args.map(String).join(" "));
      let ref;
      try {
        ref = target.backup();
      } finally {
        console.warn = warn;
        release();
      }
      assert.ok(
        warnings.some((line) => /The fast backup is not possible now/.test(line) && reason.test(line)),
        `${label}: ${warnings}`,
      );
      assert.ok(!ref.checksum.startsWith(HISTORY_FILE_CHECKSUM_PREFIX), `${label}: a content checksum`);
      // the backup holds everything committed, the other connection's commit included
      const content = readonlyChecksum(filePath);
      const backupPath = path.join(path.dirname(filePath), ref.ref);
      assert.equal(ref.checksum, content, `${label}: the backup's checksum is the database's content`);
      assert.equal(readonlyChecksum(backupPath), content, `${label}: the backup holds it`);
      assert.equal(target.backupChecksum(ref), ref.checksum, `${label}: the check reads the same`);
      for (const side of ["-wal", "-shm"]) fs.rmSync(`${backupPath}${side}`, { force: true });
      fs.rmSync(backupPath);
      // then a whole migration that fails rolls back to the exact content (its own backup is a full copy again only
      // while the condition lasts: here, the database not in WAL mode)
      assert.throws(() => quietly(() => runJournaledMigration(target, failing)), MigrationRolledBackError, label);
      assert.equal(readonlyChecksum(filePath), content, `${label}: restored`);
      target.handle().close();
    }
  });

  await runCase("a byte copy that does not open as a database is removed, and the upgrade stops before any write", () => {
    const filePath = path.join(tempDir(), "torn-copy.sqlite");
    createV1Database(filePath, standardSessions());
    const before = readonlyChecksum(filePath);
    const directory = path.dirname(filePath);
    let damaged = false;
    // the copy is damaged after it was written (and hashed), before it is opened to check it (on the connection
    // opened again for the copy)
    const damageAtRollback = (db: DatabaseHandle): DatabaseHandle =>
      new Proxy(db, {
        get(target, property) {
          const value: unknown = Reflect.get(target, property, target);
          if (property !== "exec") return typeof value === "function" ? value.bind(target) : value;
          return (sql: string) => {
            if (sql === "ROLLBACK" && !damaged) {
              damaged = true;
              const [copy] = backupsIn(filePath);
              const fd = fs.openSync(path.join(directory, copy), "r+");
              fs.writeSync(fd, Buffer.alloc(100, 0x41), 0, 100, 0);
              fs.closeSync(fd);
            }
            return target.exec(sql);
          };
        },
      });
    const target = new SqliteHistoryMigrationTarget(filePath, damageAtRollback(openBetterSqlite3Database(filePath)), {
      open: (file) => damageAtRollback(openBetterSqlite3Database(file)),
    });
    try {
      assert.throws(() => quietly(() => runJournaledMigration(target, HISTORY_V2_PLAN)), (error: unknown) =>
        error instanceof MigrationIntegrityError && /does not open/.test(error.message),
      );
    } finally {
      target.handle().close();
    }
    assert.ok(damaged);
    assert.deepEqual(backupsIn(filePath), [], "the damaged copy and its side files are removed");
    assert.equal(readonlyChecksum(filePath), before, "the database is unchanged");
    assert.equal(readMeta(filePath, HISTORY_MIGRATION_JOURNAL_KEY), null, "no journal: the next start begins again");
    openStore(filePath, "the next start");
    assert.equal(readMeta(filePath, "history_schema_version"), "2");
  });

  await runCase("a byte copy the disk has no room for is removed and a full copy taken instead; the bar never goes back", () => {
    // more than one read of the copy (8 MB each), so that the copy reports part of the backup before the disk is full
    const withLargeRow = (filePath: string): void => {
      createV1Database(filePath, standardSessions());
      withDb(filePath, (db) =>
        db.prepare("INSERT INTO history_meta (key, value) VALUES ('large', ?)").run("x".repeat(20 * 1024 * 1024)),
      );
    };
    const reference = path.join(tempDir(), "reference.sqlite");
    withLargeRow(reference);
    openStore(reference, "an upgrade with room for the fast backup");
    const filePath = path.join(tempDir(), "full-disk.sqlite");
    withLargeRow(filePath);
    const before = readonlyChecksum(filePath);
    // the copy's writes go through until 12 MB and then find the disk full (fds 1 and 2: this spec's output)
    const { writeSync } = fs;
    let written = 0;
    let refused = 0;
    fs.writeSync = ((fd: number, ...rest: unknown[]) => {
      if (fd <= 2) return (writeSync as (...args: unknown[]) => number)(fd, ...rest);
      const [buffer, offset, length] = rest as [Buffer, number, number];
      if (written + length > 12 * 1024 * 1024) {
        refused += 1;
        throw Object.assign(new Error("ENOSPC: no space left on device, write (simulated)"), { code: "ENOSPC" });
      }
      written += length;
      return writeSync(fd, buffer, offset, length);
    }) as typeof fs.writeSync;
    const reports: Array<[number, number]> = [];
    const warnings: string[] = [];
    let outcome;
    try {
      outcome = withTarget(filePath, (target) =>
        collectingWarnings(warnings, () =>
          runJournaledMigration(target, HISTORY_V2_PLAN, {
            onProgress: ({ phase, done, total }) => {
              if (phase === "backup" && total > 0) reports.push([done, total]);
            },
          }),
        ),
      );
    } finally {
      fs.writeSync = writeSync;
    }
    assert.equal(refused, 1, "the copy found the disk full once");
    assert.ok(written > 0, "after writing part of it");
    assert.ok(warnings.some((line) => /not possible now \(the disk has no room for a copy/.test(line)), String(warnings));
    assert.equal(outcome.status, "migrated");
    const { backup } = outcome as { backup: MigrationBackupRef };
    assert.ok(!backup.checksum.startsWith(HISTORY_FILE_CHECKSUM_PREFIX), "a full copy, with a content checksum");
    assert.equal(backup.checksum, before, "of the database before the upgrade");
    assert.deepEqual(backupsIn(filePath), [backup.ref], "the partial copy is removed: only the full copy is left");
    assert.equal(readonlyChecksum(path.join(path.dirname(filePath), backup.ref)), before, "which holds it");
    assert.equal(readonlyChecksum(filePath), readonlyChecksum(reference), "the same result as with the fast backup");
    // the copy reported bytes, then the full copy's checksum filled the rest: never back, to the end
    const fractions = reports.map(([done, total]) => done / total);
    const copyReports = reports.filter(([, total]) => total === reports[0][1]).length;
    const reached = fractions[copyReports - 1];
    assert.ok(reached > 0 && reached < 1, `the copy got part way: ${fractions.join(",")}`);
    assert.ok(reports.length > copyReports + 1, "the full copy's checksum reported after it");
    assert.ok(fractions.every((value, index) => index === 0 || value >= fractions[index - 1]), fractions.join(","));
    assert.equal(fractions[fractions.length - 1], 1);
  });

  await runCase("when the full copy fails as well (a full disk or quota), the upgrade stops before any write", () => {
    // VACUUM INTO writes natively: the connections the target opens again refuse it as a full disk
    const refusingFullCopy = (db: DatabaseHandle): DatabaseHandle =>
      new Proxy(db, {
        get(target, property) {
          const value: unknown = Reflect.get(target, property, target);
          if (property !== "prepare") return typeof value === "function" ? value.bind(target) : value;
          return (sql: string) => {
            if (sql.startsWith("VACUUM INTO")) {
              throw Object.assign(new Error("database or disk is full (simulated)"), { code: "SQLITE_FULL" });
            }
            return target.prepare(sql);
          };
        },
      });
    for (const code of ["ENOSPC", "EDQUOT"] as const) {
      const filePath = path.join(tempDir(), "full-disk-both.sqlite");
      createV1Database(filePath, standardSessions());
      const before = readonlyChecksum(filePath);
      const { writeSync } = fs;
      fs.writeSync = ((fd: number, ...rest: unknown[]) => {
        if (fd <= 2) return (writeSync as (...args: unknown[]) => number)(fd, ...rest);
        throw Object.assign(new Error(`${code}: no room left, write (simulated)`), { code });
      }) as typeof fs.writeSync;
      const target = new SqliteHistoryMigrationTarget(filePath, openBetterSqlite3Database(filePath), {
        open: (file) => refusingFullCopy(openBetterSqlite3Database(file)),
      });
      try {
        assert.throws(
          () => quietly(() => runJournaledMigration(target, HISTORY_V2_PLAN)),
          /disk is full \(simulated\)/,
          `${code}: the full copy was tried, and its failure is reported`,
        );
      } finally {
        fs.writeSync = writeSync;
        const handle = target.handle();
        if (handle.open) handle.close();
      }
      assert.deepEqual(backupsIn(filePath), [], `${code}: no backup is left`);
      assert.equal(readonlyChecksum(filePath), before, `${code}: the database is unchanged`);
      const journal = readMeta(filePath, HISTORY_MIGRATION_JOURNAL_KEY);
      assert.equal(journal, null, `${code}: no journal: the next start begins again`);
      assert.equal(connectionsReleased(filePath), true, `${code}: no connection left open`);
    }
  });

  await runCase("a connection opened again whose setup fails is closed, not left open", () => {
    const filePath = path.join(tempDir(), "setup-fails.sqlite");
    createV1Database(filePath, standardSessions());
    const before = readonlyChecksum(filePath);
    const opened: DatabaseHandle[] = [];
    const failingSetup = (db: DatabaseHandle): DatabaseHandle =>
      new Proxy(db, {
        get(target, property) {
          const value: unknown = Reflect.get(target, property, target);
          if (property !== "pragma") return typeof value === "function" ? value.bind(target) : value;
          return (source: string, ...rest: unknown[]) => {
            if (source === "journal_mode = WAL") {
              throw Object.assign(new Error("disk I/O error (simulated)"), { code: "SQLITE_IOERR" });
            }
            return (target.pragma as (...args: unknown[]) => unknown)(source, ...rest);
          };
        },
      });
    const target = new SqliteHistoryMigrationTarget(filePath, openBetterSqlite3Database(filePath), {
      open: (file) => {
        const db = openBetterSqlite3Database(file);
        opened.push(db);
        return failingSetup(db);
      },
    });
    let failure: unknown;
    try {
      quietly(() => target.backup());
    } catch (error) {
      failure = error;
    } finally {
      const handle = target.handle();
      if (handle.open) handle.close();
    }
    assert.match(String(failure), /disk I\/O error \(simulated\)/, "the failure is reported");
    assert.equal(opened.length, 1, "the database was opened again once");
    assert.equal(opened[0].open, false, "and that connection is closed");
    assert.deepEqual(backupsIn(filePath), [], "no backup is left");
    assert.equal(readonlyChecksum(filePath), before, "the database is unchanged");
  });

  await runCase("a byte copy's check of the database counts what is only in its WAL, and fails while it cannot empty it", () => {
    const filePath = path.join(tempDir(), "wal-checksum.sqlite");
    createV1Database(filePath, standardSessions());
    withTarget(filePath, (target) => {
      const ref = target.backup();
      assert.ok(ref.checksum.startsWith(HISTORY_FILE_CHECKSUM_PREFIX), "a byte copy");
      assert.equal(target.checksum(ref), ref.checksum, "nothing changed since the copy");
      // a commit far below the automatic checkpoint stays in the WAL: the file alone still has the copy's bytes (the
      // check opened the database again: the target's current connection)
      target.handle().prepare("INSERT INTO history_meta (key, value) VALUES ('after-the-copy', '1')").run();
      assert.ok(fs.statSync(`${filePath}-wal`).size > 0, "precondition: the commit is in the WAL only");
      const changed = target.checksum(ref);
      assert.match(changed, /^sha256-file:[0-9a-f]{64}$/, "the file was read (its WAL emptied into it)");
      assert.notEqual(changed, ref.checksum, "the commit counts");
      // this connection's own open read keeps the WAL from being checkpointed (SQLite refuses it as locked)
      const db = target.handle();
      db.prepare("INSERT INTO history_meta (key, value) VALUES ('after-the-check', '1')").run();
      db.exec("BEGIN");
      db.prepare("SELECT count(*) FROM history_meta").get();
      try {
        assert.equal(target.checksum(ref), `${HISTORY_FILE_CHECKSUM_PREFIX}(the WAL could not be checkpointed)`);
        assert.equal(target.handle(), db, "nothing was read: the connection is the same");
      } finally {
        db.exec("COMMIT");
      }
      // another connection that has the database open keeps the file from being read as well
      const other = openBetterSqlite3Database(filePath);
      try {
        other.prepare("SELECT count(*) FROM history_meta").get();
        const unavailable = `${HISTORY_FILE_CHECKSUM_PREFIX}(another connection has the database open)`;
        assert.equal(target.checksum(ref), unavailable);
      } finally {
        other.close();
      }
      assert.match(target.checksum(ref), /^sha256-file:[0-9a-f]{64}$/, "and once it is closed the file is read");
      fs.rmSync(path.join(path.dirname(filePath), ref.ref));
    });
  });

  await runCase("a byte copy keeps other connections from committing while it reads the database", () => {
    const filePath = path.join(tempDir(), "write-lock.sqlite");
    createV1Database(filePath, standardSessions());
    const { readSync } = fs;
    let tried = false;
    let attempt = "";
    // the first read of the copy: another connection tries to commit (SQLite reads the file natively, not here)
    fs.readSync = ((...args: unknown[]) => {
      if (!tried) {
        tried = true;
        const other = openBetterSqlite3Database(filePath, { timeout: 0 });
        try {
          other.prepare("INSERT INTO history_meta (key, value) VALUES ('during-the-copy', '1')").run();
          attempt = "committed";
        } catch (error) {
          attempt = String((error as { code?: unknown }).code);
        } finally {
          other.close();
        }
      }
      return (readSync as (...params: unknown[]) => number)(...args);
    }) as typeof fs.readSync;
    let ref: MigrationBackupRef;
    try {
      ref = withTarget(filePath, (target) => quietly(() => target.backup()));
    } finally {
      fs.readSync = readSync;
    }
    assert.ok(tried, "the copy read the file");
    assert.match(attempt, /^SQLITE_BUSY/, "the other connection's commit is refused while the file is read");
    assert.ok(ref.checksum.startsWith(HISTORY_FILE_CHECKSUM_PREFIX), "a byte copy");
    const backupPath = path.join(path.dirname(filePath), ref.ref);
    const copied = `${HISTORY_FILE_CHECKSUM_PREFIX}${sha256Of(backupPath)}`;
    assert.equal(copied, ref.checksum, "the copy is the bytes hashed");
    assert.equal(readonlyChecksum(backupPath), readonlyChecksum(filePath), "and holds the database's content");
  });

  await runCase("after a byte copy or its check, this process still holds its locks on the database", () => {
    const filePath = path.join(tempDir(), "locks.sqlite");
    createV1Database(filePath, standardSessions());
    withTarget(filePath, (target) => {
      const ref = target.backup();
      assert.ok(ref.checksum.startsWith(HISTORY_FILE_CHECKSUM_PREFIX), "a byte copy");
      const fileRead = /^sha256-file:[0-9a-f]{64}$/;
      const moments: Array<[string, () => void]> = [
        ["after the copy", () => {}],
        ["after its check", () => assert.match(target.checksum(ref), fileRead, "the file was read")],
      ];
      for (const [label, act] of moments) {
        act();
        // a commit since stays in the WAL; a program that took the database over would checkpoint and delete it
        target.handle().prepare("INSERT INTO history_meta (key, value) VALUES (?, '1')").run(label);
        assert.match(exclusiveReadFromAnotherProgram(filePath), /^ERR SQLITE_BUSY/, `${label}: refused`);
        assert.ok(fs.existsSync(`${filePath}-wal`), `${label}: the WAL is kept`);
        const value = target.handle().prepare("SELECT value FROM history_meta WHERE key = ?").pluck().get(label);
        assert.equal(value, "1", `${label}: the commit is still there`);
      }
      fs.rmSync(path.join(path.dirname(filePath), ref.ref));
    });
    // control: with no connection open the same program takes the database (and reads both commits)
    const rows = withDb(filePath, (db) => db.prepare("SELECT count(*) FROM history_meta").pluck().get());
    assert.equal(exclusiveReadFromAnotherProgram(filePath), String(rows));
  });

  await runCase("another program holding the database open means a full-copy backup; the upgrade works", async () => {
    const sessions = standardSessions();
    const clean = cleanMigratedChecksum(sessions);
    const filePath = path.join(tempDir(), "other-program.sqlite");
    createV1Database(filePath, sessions);
    const before = readonlyChecksum(filePath);
    const reader = await idleReaderInAnotherProgram(filePath);
    const warnings: string[] = [];
    let outcome;
    try {
      outcome = withTarget(filePath, (target) =>
        collectingWarnings(warnings, () => runJournaledMigration(target, HISTORY_V2_PLAN)),
      );
    } finally {
      await reader.release();
    }
    const reason = /fast backup is not possible now \(another connection has the database open\)/;
    assert.ok(warnings.some((line) => reason.test(line)), String(warnings));
    assert.equal(outcome.status, "migrated");
    const { backup } = outcome as { backup: MigrationBackupRef };
    assert.ok(!backup.checksum.startsWith(HISTORY_FILE_CHECKSUM_PREFIX), "a content checksum");
    assert.equal(backup.checksum, before, "of the database before the upgrade");
    assert.equal(readonlyChecksum(path.join(path.dirname(filePath), backup.ref)), before, "which the backup holds");
    assert.equal(readonlyChecksum(filePath), clean, "the same result as a clean upgrade");
  });

  await runCase("a read refused by another program's lock (Windows) means a full copy; other read errors fail", () => {
    for (const [code, fallsBack] of [
      ["EBUSY", true],
      ["EIO", false],
    ] as const) {
      const filePath = path.join(tempDir(), `read-${code}.sqlite`);
      createV1Database(filePath, standardSessions());
      const content = readonlyChecksum(filePath);
      const { readSync } = fs;
      let refused = 0;
      fs.readSync = ((...args: unknown[]) => {
        if (refused > 0) return (readSync as (...params: unknown[]) => number)(...args);
        refused += 1;
        throw Object.assign(new Error(`${code}: simulated, read`), { code, syscall: "read" });
      }) as typeof fs.readSync;
      const warnings: string[] = [];
      let outcome: { ref?: MigrationBackupRef; error?: unknown };
      try {
        outcome = withTarget(filePath, (target) => {
          try {
            return { ref: collectingWarnings(warnings, () => target.backup()) };
          } catch (error) {
            return { error };
          }
        });
      } finally {
        fs.readSync = readSync;
      }
      assert.equal(refused, 1, `${code}: the copy's read was refused`);
      if (fallsBack) {
        const ref = outcome.ref!;
        assert.ok(warnings.some((line) => /part of the file locked/.test(line)), `${code}: ${warnings}`);
        assert.equal(ref.checksum, content, `${code}: a full copy with a content checksum`);
        assert.deepEqual(backupsIn(filePath), [ref.ref], `${code}: only the full copy`);
        assert.equal(readonlyChecksum(path.join(path.dirname(filePath), ref.ref)), content, `${code}: holds it`);
      } else {
        assert.match(String(outcome.error), /EIO/, `${code}: the failure is reported`);
        assert.deepEqual(backupsIn(filePath), [], `${code}: the partial copy is removed`);
      }
      assert.equal(readonlyChecksum(filePath), content, `${code}: the database is unchanged`);
      assert.equal(connectionsReleased(filePath), true, `${code}: no connection left open`);
    }
  });

  await runCase("the full copy has a file of its own: a byte copy that stopped part way may not be removable", () => {
    // on Windows another program (a virus scanner, a sync client) may hold the new copy open, so that its removal
    // fails; VACUUM INTO refuses a file that is not empty. The copy reads 8 MB at a time: the first chunk is written
    const scenarios = [
      ["another program has part of the file locked", "read", "EBUSY", /part of the file locked/],
      ["the disk is full", "write", "ENOSPC", /the disk has no room for a copy/],
    ] as const;
    for (const [label, syscall, code, reason] of scenarios) {
      const filePath = path.join(tempDir(), "unremovable-copy.sqlite");
      createV1Database(filePath, standardSessions());
      withDb(filePath, (db) =>
        db.prepare("INSERT INTO history_meta (key, value) VALUES ('large', ?)").run("x".repeat(20 * 1024 * 1024)),
      );
      const before = readonlyChecksum(filePath);
      const { readSync, writeSync, unlinkSync } = fs;
      const failure = Object.assign(new Error(`${code}: simulated, ${syscall}`), { code, syscall });
      let calls = 0;
      // the copy's second read, or its second write (fds 1 and 2: this spec's output), fails
      if (syscall === "read") {
        fs.readSync = ((...args: unknown[]) => {
          if (++calls === 2) throw failure;
          return (readSync as (...params: unknown[]) => number)(...args);
        }) as typeof fs.readSync;
      } else {
        fs.writeSync = ((fd: number, ...rest: unknown[]) => {
          if (fd > 2 && ++calls === 2) throw failure;
          return (writeSync as (...args: unknown[]) => number)(fd, ...rest);
        }) as typeof fs.writeSync;
      }
      const unremoved: string[] = [];
      fs.unlinkSync = ((file: fs.PathLike) => {
        if (unremoved.length === 0 && path.basename(String(file)).startsWith(`${path.basename(filePath)}.backup-v1-`)) {
          unremoved.push(path.basename(String(file)));
          throw Object.assign(new Error(`EPERM: simulated, unlink '${file}'`), { code: "EPERM", syscall: "unlink" });
        }
        return unlinkSync(file);
      }) as typeof fs.unlinkSync;
      const warnings: string[] = [];
      let ref: MigrationBackupRef;
      try {
        ref = withTarget(filePath, (target) => collectingWarnings(warnings, () => target.backup()));
      } finally {
        fs.readSync = readSync;
        fs.writeSync = writeSync;
        fs.unlinkSync = unlinkSync;
      }
      assert.equal(calls, 2, `${label}: the copy's ${syscall} failed part way`);
      assert.equal(unremoved.length, 1, `${label}: its removal failed`);
      const [leftover] = unremoved;
      assert.ok(fs.statSync(path.join(path.dirname(filePath), leftover)).size > 0, `${label}: it is not empty`);
      assert.ok(warnings.some((line) => reason.test(line)), `${label}: ${warnings}`);
      assert.notEqual(ref.ref, leftover, `${label}: the full copy is another file`);
      assert.equal(ref.checksum, before, `${label}: a full copy with a content checksum`);
      assert.equal(readonlyChecksum(path.join(path.dirname(filePath), ref.ref)), before, `${label}: which holds it`);
      assert.deepEqual(backupsIn(filePath).sort(), [leftover, ref.ref].sort(), `${label}: the copy is left beside it`);
      assert.equal(readonlyChecksum(filePath), before, `${label}: the database is unchanged`);
      assert.equal(connectionsReleased(filePath), true, `${label}: no connection left open`);
      openStore(filePath, `${label}: the next start upgrades`);
      assert.equal(readMeta(filePath, "history_schema_version"), "2", label);
      const kept = backupsIn(filePath);
      assert.equal(kept.length, 1, `${label}: the stale backups are removed: ${kept}`);
      assert.ok(!kept.includes(leftover) && !kept.includes(ref.ref), `${label}: the upgrade's own backup is kept`);
    }
    // in a whole upgrade, its success removes the copy that same run left (the next backup is not needed for it)
    const filePath = path.join(tempDir(), "unremovable-copy-upgrade.sqlite");
    createV1Database(filePath, standardSessions());
    withDb(filePath, (db) =>
      db.prepare("INSERT INTO history_meta (key, value) VALUES ('large', ?)").run("x".repeat(20 * 1024 * 1024)),
    );
    const before = readonlyChecksum(filePath);
    const { readSync, unlinkSync } = fs;
    let reads = 0;
    fs.readSync = ((...args: unknown[]) => {
      if (++reads === 2) throw Object.assign(new Error("EBUSY: simulated, read"), { code: "EBUSY", syscall: "read" });
      return (readSync as (...params: unknown[]) => number)(...args);
    }) as typeof fs.readSync;
    const unremoved: string[] = [];
    fs.unlinkSync = ((file: fs.PathLike) => {
      if (unremoved.length === 0 && path.basename(String(file)).startsWith(`${path.basename(filePath)}.backup-v1-`)) {
        unremoved.push(path.basename(String(file)));
        throw Object.assign(new Error(`EPERM: simulated, unlink '${file}'`), { code: "EPERM", syscall: "unlink" });
      }
      return unlinkSync(file);
    }) as typeof fs.unlinkSync;
    const warnings: string[] = [];
    try {
      collectingWarnings(warnings, () => new HistorySqliteStore({ filePath }).close());
    } finally {
      fs.readSync = readSync;
      fs.unlinkSync = unlinkSync;
    }
    assert.equal(reads, 2, "the copy's second read was refused");
    assert.equal(unremoved.length, 1, "the copy's removal failed");
    assert.ok(warnings.some((line) => /part of the file locked/.test(line)), String(warnings));
    assert.equal(readMeta(filePath, "history_schema_version"), "2");
    const journal = JSON.parse(readMeta(filePath, HISTORY_MIGRATION_JOURNAL_KEY) ?? "null");
    assert.equal(journal?.status, "verified");
    assert.equal(journal?.backup?.checksum, before, "the full copy, with a content checksum");
    assert.notEqual(journal?.backup?.ref, unremoved[0], "in a file of its own");
    assert.deepEqual(backupsIn(filePath), [journal?.backup?.ref], "the copy this run left is removed: only its backup");
  });

  await runCase("a byte copy after which the database does not open again reports the copy's own failure", () => {
    // the target's second open (after the copy; the first is the one before it) fails. After a copy that failed,
    // the copy's failure is reported and the open's only warned about; after a finished copy, or one refused by a lock
    // (whose full copy needs the database), the open's failure is (the upgrade cannot go on without the database).
    // The cases above, where it opens, are the controls
    const cannotOpen = Object.assign(new Error("SQLITE_IOERR: disk I/O error"), { code: "SQLITE_IOERR" });
    const errno = (code: string, text: string, syscall: string): NodeJS.ErrnoException =>
      Object.assign(new Error(`${code}: ${text}, ${syscall} (simulated)`), { code, syscall });
    // [label, the copy's failure, whether that failure is the one reported]
    const scenarios: Array<[string, NodeJS.ErrnoException | null, boolean]> = [
      ["the copy's read fails", errno("EIO", "i/o error", "read"), true],
      ["the disk is full", errno("ENOSPC", "no space left on device", "write"), true],
      ["another program has part of the file locked", errno("EBUSY", "resource busy or locked", "read"), false],
      ["the copy finished", null, false],
    ];
    for (const [label, failure, failureReported] of scenarios) {
      const filePath = path.join(tempDir(), "unreopened-copy.sqlite");
      createV1Database(filePath, standardSessions());
      const before = readonlyChecksum(filePath);
      let opens = 0;
      const target = new SqliteHistoryMigrationTarget(filePath, openBetterSqlite3Database(filePath), {
        open: (file) => {
          if (++opens === 2) throw cannotOpen;
          return openBetterSqlite3Database(file);
        },
      });
      const { readSync, writeSync } = fs;
      let injected = 0;
      if (failure?.syscall === "read") {
        // the first read of a descriptor is the copy's (SQLite reads the file natively, not here)
        fs.readSync = ((...args: unknown[]) => {
          if (injected > 0) return (readSync as (...params: unknown[]) => number)(...args);
          injected += 1;
          throw failure;
        }) as typeof fs.readSync;
      }
      if (failure?.syscall === "write") {
        // every write but this spec's output (fds 1 and 2) finds the disk full
        fs.writeSync = ((fd: number, ...rest: unknown[]) => {
          if (fd <= 2) return (writeSync as (...args: unknown[]) => number)(fd, ...rest);
          injected += 1;
          throw failure;
        }) as typeof fs.writeSync;
      }
      const warnings: string[] = [];
      let error: unknown = null;
      let leftOpen = true;
      try {
        collectingWarnings(warnings, () => target.backup());
      } catch (caught) {
        error = caught;
      } finally {
        fs.readSync = readSync;
        fs.writeSync = writeSync;
        const handle = target.handle();
        leftOpen = handle.open;
        if (handle.open) handle.close();
      }
      assert.equal(opens, 2, `${label}: opened again before the copy, and after it`);
      assert.equal(injected, failure ? 1 : 0, `${label}: the copy's failure (${injected})`);
      assert.equal(error, failureReported ? failure : cannotOpen, `${label}: the failure reported: ${error}`);
      assert.equal(leftOpen, false, `${label}: the connection is left closed`);
      assert.deepEqual(
        warnings.filter((line) => line.includes("did not open again")),
        failureReported
          ? [
              "[HistorySchemaV2] The database did not open again (SQLITE_IOERR: disk I/O error) after its file could " +
                "not be copied or checked; that failure is reported.",
            ]
          : [],
        `${label}: the open's failure is only a warning after a copy that failed (not one refused by a lock)`,
      );
      assert.equal(readonlyChecksum(filePath), before, `${label}: the database is unchanged`);
      // a failed copy removes itself; a finished one is a stale backup, which the next backup removes
      assert.equal(backupsIn(filePath).length, failure ? 0 : 1, `${label}: ${backupsIn(filePath)}`);
      assert.equal(connectionsReleased(filePath), true, `${label}: no connection left open`);
      openStore(filePath, `${label}: the next start upgrades`);
      assert.equal(readMeta(filePath, "history_schema_version"), "2", label);
      assert.equal(backupsIn(filePath).length, 1, `${label}: only the upgrade's own backup is kept`);
    }
  });

  await runCase("an earlier build's unfinished upgrade (full copy, content checksum) resumes or rolls back", () => {
    const sessions = standardSessions();
    const clean = cleanMigratedChecksum(sessions);
    for (const ending of ["resume", "rollback"] as const) {
      const filePath = path.join(tempDir(), `previous-${ending}.sqlite`);
      createV1Database(filePath, sessions);
      const before = readonlyChecksum(filePath);
      // what a build of this version from before the byte copy recorded (none was released; 2.0.0 has no journal): a
      // VACUUM INTO backup with the content checksum, then the first step applied
      const ref = `${path.basename(filePath)}.backup-v1-1700000000000-0badc0de.sqlite3`;
      withDb(filePath, (db) => db.prepare("VACUUM INTO ?").run(path.join(path.dirname(filePath), ref)));
      const journal = {
        v: 1,
        migrationId: "history-v2",
        fromVersion: 1,
        toVersion: 2,
        status: "applying",
        backup: { ref, checksum: before },
        completedSteps: [HISTORY_V2_PLAN.steps[0].id],
        startedAt: 1,
        updatedAt: 2,
      };
      withDb(filePath, (db) =>
        db.transaction(() => {
          HISTORY_V2_PLAN.steps[0].apply({ db }, () => {});
          db.prepare("INSERT INTO history_meta (key, value) VALUES (?, ?)").run(
            HISTORY_MIGRATION_JOURNAL_KEY,
            JSON.stringify(journal),
          );
        })(),
      );
      if (ending === "resume") {
        const outcome = withTarget(filePath, (target) => quietly(() => runJournaledMigration(target, HISTORY_V2_PLAN)));
        assert.equal(outcome.status, "migrated");
        assert.equal((outcome as any).resumed, true);
        assert.deepEqual((outcome as any).appliedSteps, HISTORY_V2_PLAN.steps.slice(1).map((step) => step.id));
        assert.equal(readonlyChecksum(filePath), clean, "the same result as a clean upgrade");
      } else {
        const plan = planWith((steps) =>
          steps.map((step, index) => (index === 2 ? { ...step, apply: () => { throw new Error("boom"); } } : step)),
        );
        assert.throws(
          () => withTarget(filePath, (target) => quietly(() => runJournaledMigration(target, plan))),
          MigrationRolledBackError,
        );
        assert.equal(readonlyChecksum(filePath), before, "restored from the full copy, checked by content");
        assert.equal(JSON.parse(readMeta(filePath, HISTORY_MIGRATION_JOURNAL_KEY)!).status, "rolled_back");
      }
    }
  });

  await runCase("a newer or unreadable schema version is refused without changes", () => {
    for (const [value, errorType] of [
      ["3", HistorySchemaTooNewError],
      ["two", MigrationIntegrityError],
      [" 2", MigrationIntegrityError],
    ] as const) {
      const filePath = path.join(tempDir(), `version-${value.trim()}-${value.length}.sqlite`);
      createV1Database(filePath, standardSessions());
      withDb(filePath, (db) => db.prepare("INSERT INTO history_meta (key, value) VALUES ('history_schema_version', ?)").run(value));
      const before = readonlyChecksum(filePath);
      assert.throws(() => new HistorySqliteStore({ filePath }), errorType as any);
      assert.equal(readonlyChecksum(filePath), before);
      assert.deepEqual(backupsIn(filePath), []);
      assert.equal(connectionsReleased(filePath), true, `${value}: no connection left open`);
    }
    const tooNew = new HistorySchemaTooNewError(3, 2);
    assert.match(tooNew.message, /version 3.*supports up to 2/);
  });

  await runCase("a newer database is refused before the first write, whatever tables it holds", async () => {
    const META = "CREATE TABLE history_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);";
    const layouts: Record<string, string> = {
      // the reviewer's repros: only the version record; v1 tables in part (no UI tables)
      "version record only": META,
      "partial v1 tables": `${META} CREATE TABLE chat_sessions (id TEXT PRIMARY KEY, title TEXT NOT NULL, last_checkpoint_offset INTEGER NOT NULL DEFAULT 0, last_profile_max_tokens INTEGER, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);`,
      "tables of a later release": `${META} CREATE TABLE later_release_things (id TEXT PRIMARY KEY);`,
    };
    // the whole file (header, journal mode, schema, rows) and its directory (no backup, no WAL)
    const snapshot = (filePath: string) => ({
      bytes: fs.readFileSync(filePath).toString("base64"),
      files: fs.readdirSync(path.dirname(filePath)).sort(),
    });
    for (const [label, ddl] of Object.entries(layouts)) {
      const baseDir = tempDir();
      const filePath = resolveHistoryStoragePaths(baseDir).sqliteDbPath;
      withDb(filePath, (db) => {
        db.exec(ddl);
        db.prepare("INSERT INTO history_meta (key, value) VALUES ('history_schema_version', '9')").run();
      });
      const before = snapshot(filePath);
      assert.throws(() => quietly(() => HistorySqliteStore.openAtCurrentSchema(filePath)), HistorySchemaTooNewError, label);
      assert.deepEqual(snapshot(filePath), before, `${label}: store open`);
      // the startup path refuses it the same way
      const migration = new HistoryStorageMigration({ baseDir });
      await assert.rejects(quietlyAsync(() => migration.run()), HistorySchemaTooNewError, label);
      assert.equal(migration.getState().status, "error", label);
      assert.deepEqual(snapshot(filePath), before, `${label}: startup`);
      assert.equal(connectionsReleased(filePath), true, `${label}: no connection left open`);
    }

    // controls: a file holding no tables but a current, v1 or no recorded version is a new database, created at v2
    for (const version of [String(HISTORY_SCHEMA_VERSION), "1", null]) {
      const filePath = path.join(tempDir(), "meta-only.sqlite");
      withDb(filePath, (db) => {
        db.exec(META);
        if (version !== null) db.prepare("INSERT INTO history_meta (key, value) VALUES ('history_schema_version', ?)").run(version);
      });
      const store = quietly(() => new HistorySqliteStore({ filePath }));
      store.close();
      assert.equal(readMeta(filePath, "history_schema_version"), String(HISTORY_SCHEMA_VERSION), String(version));
      assert.doesNotThrow(() => withDb(filePath, (db) => quietly(() => verifyHistorySchemaV2(db))), `${version}: complete v2 schema`);
    }
  });

  await runCase("startup history storage: an existing v1 database and a legacy JSON import both end at v2", async () => {
    // existing database
    const existingDir = tempDir();
    const existingPath = resolveHistoryStoragePaths(existingDir).sqliteDbPath;
    createV1Database(existingPath, standardSessions());
    const states: string[] = [];
    await assert.doesNotReject(quietlyAsync(() => new HistoryStorageMigration({ baseDir: existingDir, onStateChange: (state) => states.push(state.status) }).run()), "existing database");
    assert.equal(states[states.length - 1], "done");
    assert.equal(readMeta(existingPath, "history_schema_version"), "2");
    assertMigratedLike(existingPath, standardSessions(), "startup");

    // legacy JSON import with repeated system prompts
    const legacyDir = tempDir();
    const prompt = (variant: string) => ({ type: "system", data: { content: generatedPrompt(variant), additional_kwargs: {}, response_metadata: {} } });
    fs.writeFileSync(
      path.join(legacyDir, "gyshell-chat-history.json"),
      JSON.stringify({
        sessions: [
          {
            id: "legacy-1",
            title: "Legacy",
            messages: [
              { id: "p1", type: "system", data: prompt("1") },
              { id: "q1", type: "human", data: stored("human", "USER_REQUEST_IS:\nq", { _gyshellMessageId: "q1" }) },
              { id: "p2", type: "system", data: prompt("22") },
              { id: "r1", type: "ai", data: { type: "ai", data: { content: "r", additional_kwargs: { _gyshellMessageId: "r1", reasoning_content: "t" }, response_metadata: {} } } },
            ],
            lastCheckpointOffset: 0,
            createdAt: 1,
            updatedAt: 2,
          },
        ],
      }),
    );
    await assert.doesNotReject(quietlyAsync(() => new HistoryStorageMigration({ baseDir: legacyDir }).run()), "legacy import");
    const legacyPath = resolveHistoryStoragePaths(legacyDir).sqliteDbPath;
    assert.equal(readMeta(legacyPath, "history_schema_version"), "2");
    const rows = readRows(legacyPath, "legacy-1");
    assert.deepEqual(rows.map((row) => row.message_id), ["p1", "q1", "r1"]);
    assert.equal(JSON.parse(rows[2].message_data_json).data.additional_kwargs[GY_TURN_META_KEY].legacy.reasoning, "historical");

    // a newer database blocks startup with an error state
    const newerDir = tempDir();
    const newerPath = resolveHistoryStoragePaths(newerDir).sqliteDbPath;
    createV1Database(newerPath, []);
    withDb(newerPath, (db) => db.prepare("INSERT INTO history_meta (key, value) VALUES ('history_schema_version', '9')").run());
    const migration = new HistoryStorageMigration({ baseDir: newerDir });
    await assert.rejects(quietlyAsync(() => migration.run()), HistorySchemaTooNewError);
    assert.equal(migration.getState().status, "error");
    assert.equal(migration.getState().blocking, true);
    assert.match(migration.getState().error ?? "", /schema version 9/);
  });
};

run()
  .then(() => {
    for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true });
  })
  .catch((error) => {
    for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true });
    console.error(error);
    process.exit(1);
  });
