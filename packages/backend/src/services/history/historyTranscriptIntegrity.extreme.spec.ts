import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ChatHistoryService } from "../ChatHistoryService";
import { openBetterSqlite3Database } from "./betterSqlite3Runtime";
import { HistorySqliteStore } from "./HistorySqliteStore";
import type {
  StoredChatMessageRecord,
  StoredChatSessionRecord,
} from "./historyTypes";

// What a transcript write accepts and what a read survives:
// a write that lists one message id twice with different content is refused instead of silently keeping one of
// them, and one unreadable stored message is skipped (reported by position only) instead of making the session,
// or the history list, fail to load.

const runCase = async (name: string, fn: () => Promise<void> | void): Promise<void> => {
  await fn();
  console.log(`PASS ${name}`);
};

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "gyshell-transcript-integrity-"));
process.on("exit", () => fs.rmSync(tempRoot, { recursive: true, force: true }));
let counter = 0;
const nextPath = (): string => path.join(tempRoot, `store-${(counter += 1)}.sqlite3`);
const openStore = (): HistorySqliteStore => new HistorySqliteStore({ filePath: nextPath() });
const dbOf = (store: HistorySqliteStore): any => (store as any).db;

const roleOf = (id: string): string =>
  id.startsWith("sys") ? "system" : id.startsWith("a") ? "ai" : "human";

const message = (id: string, content = `text of ${id}`, type = roleOf(id)): StoredChatMessageRecord => ({
  id,
  type,
  data: { type, data: { content, additional_kwargs: { _gyshellMessageId: id } } },
});

const record = (id: string, messages: StoredChatMessageRecord[]): StoredChatSessionRecord => ({
  id,
  title: `Title ${id}`,
  messages,
  lastCheckpointOffset: 0,
  createdAt: 1000,
  updatedAt: 2000,
});

const messages = (...ids: string[]) => ids.map((id) => message(id));

interface RawRow {
  position: number;
  message_id: string;
  message_type: string;
  message_data_json: string;
  is_compaction_marker: number | null;
}

const rawRows = (store: HistorySqliteStore, sessionId: string): RawRow[] =>
  dbOf(store)
    .prepare(
      `SELECT position, message_id, message_type, message_data_json, is_compaction_marker
       FROM chat_session_messages WHERE session_id = ? ORDER BY position`,
    )
    .all(sessionId);

/** Every table a transcript write can touch, for "nothing was written" comparisons. */
const fullState = (store: HistorySqliteStore): string => {
  const db = dbOf(store);
  return JSON.stringify({
    sessions: db.prepare("SELECT * FROM chat_sessions ORDER BY id").all(),
    messages: db.prepare("SELECT * FROM chat_session_messages ORDER BY session_id, position").all(),
    claims: db.prepare("SELECT * FROM chat_session_claims ORDER BY session_id").all(),
    sidecars: db.prepare("SELECT * FROM native_sidecars ORDER BY session_id, sidecar_id").all(),
    meta: db.prepare("SELECT * FROM history_meta ORDER BY key").all(),
  });
};

const contentOf = (stored: StoredChatMessageRecord): string => stored.data.data.content;

const DIFFERENT_REPEAT = /message "a" is listed more than once with different content; nothing was written\./;
const ANY_REPEAT = /message "a" is listed more than once; nothing was written\./;

/** Runs fn with console.warn captured (and silenced). */
const captureWarnings = <T>(fn: () => T): { result: T; warnings: string[] } => {
  const warnings: string[] = [];
  const original = console.warn;
  console.warn = (...args: unknown[]) => {
    warnings.push(args.map(String).join(" "));
  };
  try {
    return { result: fn(), warnings };
  } finally {
    console.warn = original;
  }
};

const quietly = <T>(fn: () => T): T => {
  const log = console.log;
  const warn = console.warn;
  console.log = () => undefined;
  console.warn = () => undefined;
  try {
    return fn();
  } finally {
    console.log = log;
    console.warn = warn;
  }
};

const DAMAGE = "{ DAMAGED-ROW-SENTINEL not json";

/** Damages one stored row in place and resets every compaction flag of the session (as before the backfill). */
const damage = (store: HistorySqliteStore, sessionId: string, messageId: string): void => {
  const db = dbOf(store);
  const changed = db
    .prepare("UPDATE chat_session_messages SET message_data_json = ? WHERE session_id = ? AND message_id = ?")
    .run(DAMAGE, sessionId, messageId).changes;
  assert.equal(changed, 1, `damaged ${messageId}`);
  db.prepare("UPDATE chat_session_messages SET is_compaction_marker = NULL WHERE session_id = ?").run(sessionId);
};

const ids = (list: readonly StoredChatMessageRecord[]): string[] => list.map((item) => item.id);

const run = async (): Promise<void> => {
  // --- one message id listed twice ---

  await runCase("a merge that lists one message id twice with different content is refused and writes nothing", () => {
    const store = openStore();
    try {
      const empty = fullState(store);
      const conflicting = [message("a", "first"), message("a", "second"), message("b", "third")];
      assert.throws(() => store.mergeChatSessionTranscript(record("s", conflicting)), DIFFERENT_REPEAT);
      assert.equal(fullState(store), empty, "no session was created");
      assert.equal(store.loadChatSession("s"), null);

      store.mergeChatSessionTranscript(record("s", messages("u1", "a1")));
      const before = fullState(store);
      assert.throws(
        () =>
          store.mergeChatSessionTranscript(
            record("s", [...messages("u1", "a1"), message("a", "first"), message("a", "second")]),
          ),
        DIFFERENT_REPEAT,
      );
      assert.equal(fullState(store), before, "the existing session is unchanged");
      // the same refusal for a repeat of a message the session already holds
      assert.throws(
        () => store.mergeChatSessionTranscript(record("s", [message("u1"), message("a1"), message("a1", "edited")])),
        /message "a1" is listed more than once with different content; nothing was written\./,
      );
      assert.equal(fullState(store), before);
    } finally {
      store.close();
    }
  });

  await runCase("a merge accepts an exact repeat of a message and stores it once", () => {
    const store = openStore();
    try {
      store.mergeChatSessionTranscript(record("s", [message("a", "first"), message("a", "first"), message("b", "third")]));
      const rows = rawRows(store, "s");
      assert.deepEqual(rows.map((row) => [row.position, row.message_id]), [[0, "a"], [1, "b"]]);
      assert.deepEqual(store.loadChatSession("s")!.messages.map(contentOf), ["first", "third"]);
    } finally {
      store.close();
    }
  });

  await runCase("a repeat with the same data under another message type is not an exact repeat", () => {
    const store = openStore();
    try {
      const data = message("a", "same").data;
      assert.throws(
        () =>
          store.mergeChatSessionTranscript(
            record("s", [{ id: "a", type: "human", data }, { id: "a", type: "ai", data }]),
          ),
        DIFFERENT_REPEAT,
      );
      assert.equal(store.loadChatSession("s"), null);
    } finally {
      store.close();
    }
  });

  await runCase("a refused merge leaves a pending revision claim in place for its writer", () => {
    const store = openStore();
    try {
      const claim = store.claimChatSessionRevision("s");
      const before = fullState(store);
      assert.throws(
        () =>
          store.mergeChatSessionTranscript(record("s", [message("a", "first"), message("a", "second")]), {
            expectedRevision: claim,
          }),
        DIFFERENT_REPEAT,
      );
      assert.equal(fullState(store), before, "the claim was not consumed");
      store.mergeChatSessionTranscript(record("s", messages("a", "b")), { expectedRevision: claim });
      assert.equal(store.loadChatSessionRevision("s"), claim, "the first save took the claimed revision");
    } finally {
      store.close();
    }
  });

  await runCase("an authoritative rewrite refuses any repeat, even an exact one, and writes nothing", () => {
    const store = openStore();
    try {
      store.mergeChatSessionTranscript(record("s", messages("u1", "a1", "u2", "a2")));
      const before = fullState(store);
      const exact = [message("a", "same"), message("a", "same")];
      for (const write of [
        () => store.saveChatSession(record("s", exact)),
        () => store.saveChatSessionWindow(record("s", exact), { startPosition: 2 }),
        () => store.saveChatSession(record("s", [message("a", "first"), message("a", "second")])),
        () => store.saveChatSession(record("new", exact), { expectedRevision: null }),
      ]) {
        assert.throws(write, (error: unknown) => {
          assert.match(String((error as Error).message), ANY_REPEAT);
          assert.doesNotMatch(String((error as Error).message), /with different content/);
          return true;
        });
        assert.equal(fullState(store), before);
      }
    } finally {
      store.close();
    }
  });

  await runCase("a window rewrite whose new message reuses the id of a message kept before the window writes nothing", () => {
    const store = openStore();
    try {
      store.mergeChatSessionTranscript(record("s", messages("u1", "a1", "u2", "a2")));
      const before = fullState(store);
      // a1 stays at position 1 (before the window): writing another a1 inside the window must not happen
      assert.throws(() =>
        store.saveChatSessionWindow(record("s", [message("u2", "edited"), message("a1", "moved")]), {
          startPosition: 2,
        }),
      );
      assert.equal(fullState(store), before);
    } finally {
      store.close();
    }
  });

  // --- unreadable stored messages ---

  await runCase("one unreadable stored message does not stop any read: it is skipped and reported by position only", () => {
    const store = openStore();
    try {
      store.mergeChatSessionTranscript(record("s", messages("sys", "u1", "a1", "u2", "a2")));
      store.mergeChatSessionTranscript(record("t", messages("sysA", "sysB", "sysC", "u1")));
      damage(store, "s", "a1");
      damage(store, "t", "sysB");

      const { warnings } = captureWarnings(() => {
        // the header backfills the compaction flags of every row, the damaged one included
        const header = store.loadChatSessionHeader("s")!;
        assert.equal(header.messagesCount, 5, "the count is of stored rows");
        assert.ok(rawRows(store, "s").every((row) => row.is_compaction_marker === 0));
        assert.deepEqual(ids(store.loadChatSession("s")!.messages), ["sys", "u1", "u2", "a2"]);
        const tail = store.loadChatSessionTail("s", 3)!;
        assert.deepEqual(ids(tail.messages), ["u2", "a2"]);
        assert.equal(tail.startPosition, 2);
        assert.equal(tail.totalCount, 5);
        assert.deepEqual(ids(store.loadChatSessionMessagesFromPosition("s", 1)), ["u1", "u2", "a2"]);
        assert.deepEqual(ids(store.loadChatMessagesByIds("s", ["a1", "u2"])), ["u2"]);
        const snapshot = store.loadChatSessionSnapshot("s")!;
        assert.deepEqual(ids(snapshot.session.messages), ["sys", "u1", "u2", "a2"]);
        assert.equal(snapshot.revision, store.loadChatSessionRevision("s"));
        // an unreadable row is not a system prompt: the leading run ends there
        assert.deepEqual(ids(store.loadLeadingChatSystemMessages("t", 3)), ["sysA"]);
        // the history list and the services above the store
        const summaries = store.listChatSessionSummaries();
        assert.deepEqual(summaries.map((summary) => summary.id).sort(), ["s", "t"]);
        const listed = store.listChatSessions();
        assert.deepEqual(ids(listed.find((session) => session.id === "s")!.messages), ["sys", "u1", "u2", "a2"]);
        const history = new ChatHistoryService({ store });
        assert.deepEqual(Array.from(history.loadSession("s")!.messages.keys()), ["sys", "u1", "u2", "a2"]);
        const runtime = history.loadRuntimeSession("s")!;
        assert.equal(runtime.messages.has("a1"), false);
        assert.equal(runtime.messages.has("a2"), true);
      });

      assert.ok(warnings.length >= 7, `each read that met the row reported it (${warnings.length})`);
      for (const warning of warnings) {
        assert.match(warning, /Skipped 1 unreadable stored message\(s\) of chat session "(s|t)" \(positions [12]\)/);
        assert.equal(warning.includes("DAMAGED-ROW-SENTINEL"), false, "the row's content is never logged");
      }
      assert.ok(warnings.some((warning) => warning.includes('"s" (positions 2)')));
      // reading changed nothing but the compaction flags
      assert.equal(rawRows(store, "s")[2].message_data_json, DAMAGE);
    } finally {
      store.close();
    }
  });

  await runCase("an append-preserving save keeps an unreadable row in place and adds after it", () => {
    const store = openStore();
    try {
      store.mergeChatSessionTranscript(record("s", messages("sys", "u1", "a1", "u2", "a2")));
      damage(store, "s", "a1");
      // what a run saves after loading the session without the damaged row
      const loaded = quietly(() => store.loadChatSession("s")!);
      store.mergeChatSessionTranscript({ ...loaded, messages: [...loaded.messages, message("u3")] });
      const rows = rawRows(store, "s");
      assert.deepEqual(rows.map((row) => row.message_id), ["sys", "u1", "a1", "u2", "a2", "u3"]);
      assert.equal(rows[2].message_data_json, DAMAGE, "the damaged row is kept as it was");
      assert.deepEqual(rows.map((row) => row.position), [0, 1, 2, 3, 4, 5]);
    } finally {
      store.close();
    }
  });

  await runCase("an authoritative rewrite of a loaded snapshot leaves the unreadable row out", () => {
    const store = openStore();
    try {
      store.mergeChatSessionTranscript(record("s", messages("sys", "u1", "a1", "u2", "a2")));
      damage(store, "s", "a1");
      const snapshot = quietly(() => store.loadChatSessionSnapshot("s")!);
      // a rollback to u2
      store.saveChatSession(
        { ...snapshot.session, messages: snapshot.session.messages.slice(0, 3) },
        { expectedRevision: snapshot.revision },
      );
      assert.deepEqual(rawRows(store, "s").map((row) => row.message_id), ["sys", "u1", "u2"]);
      const { warnings } = captureWarnings(() => store.loadChatSession("s"));
      assert.deepEqual(warnings, [], "nothing unreadable is left");
    } finally {
      store.close();
    }
  });

  await runCase("an older database holding an unreadable row upgrades, keeps the row, and then loads", () => {
    const filePath = nextPath();
    const db = openBetterSqlite3Database(filePath);
    try {
      HistorySqliteStore.initializeDatabase(db);
      db.prepare(
        `INSERT INTO chat_sessions (id, title, last_checkpoint_offset, last_profile_max_tokens, created_at, updated_at)
         VALUES ('bad', 'Bad', 0, NULL, 1000, 2000)`,
      ).run();
      const insert = db.prepare(
        `INSERT INTO chat_session_messages (session_id, position, message_id, message_type, message_data_json, is_compaction_marker)
         VALUES ('bad', ?, ?, ?, ?, NULL)`,
      );
      insert.run(0, "m0", "human", JSON.stringify(message("m0").data));
      insert.run(1, "m1", "ai", DAMAGE);
      insert.run(2, "m2", "human", JSON.stringify(message("m2").data));
    } finally {
      db.close();
    }
    const store = quietly(() => new HistorySqliteStore({ filePath }));
    try {
      assert.equal(rawRows(store, "bad")[1].message_data_json, DAMAGE, "the upgrade kept the row as it was");
      const { warnings } = captureWarnings(() => {
        assert.equal(store.loadChatSessionHeader("bad")!.messagesCount, 3);
        assert.deepEqual(ids(store.loadChatSession("bad")!.messages), ["m0", "m2"]);
        assert.deepEqual(ids(store.listChatSessions()[0].messages), ["m0", "m2"]);
      });
      assert.ok(warnings.length >= 2);
      assert.ok(warnings.every((warning) => warning.includes('"bad" (positions 1)')));
    } finally {
      store.close();
    }
  });
};

run()
  .then(() => process.exit(0))
  .catch((error) => {
    process.stderr.write(`${error?.stack || error}\n`);
    process.exit(1);
  });
