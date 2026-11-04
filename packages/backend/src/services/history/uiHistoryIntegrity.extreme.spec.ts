import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AgentEvent } from "../../types";
import type { ChatMessage, UIChatSession } from "../../types/ui-chat";
import { UIHistoryService } from "../UIHistoryService";
import {
  HistorySqliteStore,
  StaleUiSessionWriteError,
} from "./HistorySqliteStore";
import { buildUiSessionSummary } from "./uiHistoryHelpers";

// What a UI history (chat view) write accepts: a write that lists
// one UI message id twice, or an id stored under another session, is refused instead of keeping one message and
// leaving a gap, or changing the other session; and a save based on an older read is refused instead of putting
// older rows back. Two HistorySqliteStore connections on one file stand for two GyShell processes.

const runCase = async (name: string, fn: () => Promise<void> | void): Promise<void> => {
  await fn();
  console.log(`PASS ${name}`);
};

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "gyshell-ui-integrity-"));
process.on("exit", () => fs.rmSync(tempRoot, { recursive: true, force: true }));
let counter = 0;
const nextPath = (): string => path.join(tempRoot, `store-${(counter += 1)}.sqlite3`);
const openStore = (filePath = nextPath()): HistorySqliteStore => new HistorySqliteStore({ filePath });
const dbOf = (store: HistorySqliteStore): any => (store as any).db;

const uiMessage = (id: string, content = `text of ${id}`, extra: Partial<ChatMessage> = {}): ChatMessage => ({
  id,
  role: "user",
  type: "text",
  content,
  timestamp: 1,
  streaming: false,
  ...extra,
});

const uiSession = (id: string, messages: ChatMessage[], uiRevision = 0): UIChatSession => ({
  id,
  title: `Title ${id}`,
  updatedAt: 2,
  uiRevision,
  messages,
});

const summaryOf = (session: UIChatSession) => buildUiSessionSummary(session);

/** Every table a UI write can touch, for "nothing was written" comparisons. */
const uiState = (store: HistorySqliteStore): string => {
  const db = dbOf(store);
  return JSON.stringify({
    sessions: db.prepare("SELECT * FROM ui_sessions ORDER BY id").all(),
    messages: db.prepare("SELECT * FROM ui_session_messages ORDER BY session_id, position").all(),
    meta: db.prepare("SELECT * FROM history_meta ORDER BY key").all(),
  });
};

const rows = (store: HistorySqliteStore, sessionId: string): string[] =>
  (
    dbOf(store)
      .prepare(
        "SELECT position, ui_message_id, content FROM ui_session_messages WHERE session_id = ? ORDER BY position",
      )
      .all(sessionId) as Array<{ position: number; ui_message_id: string; content: string }>
  ).map((row) => `${row.position}:${row.ui_message_id}=${row.content}`);

const storedIds = (store: HistorySqliteStore, sessionId: string): string[] =>
  (store.loadUiSession(sessionId)?.messages || []).map((message) => message.id);

const save = (store: HistorySqliteStore, session: UIChatSession): number =>
  store.saveUiSessionWindow(session, summaryOf(session), 0);

/** Runs fn with console.warn captured; returns what it printed. */
const capturingWarnings = (fn: () => void): string[] => {
  const printed: string[] = [];
  const original = console.warn;
  console.warn = (...args: unknown[]) => {
    printed.push(args.map(String).join(" "));
  };
  try {
    fn();
  } finally {
    console.warn = original;
  }
  return printed;
};

/** Renames with console.warn captured: whether the service reports the title stored, and what it printed. */
const renaming = (service: UIHistoryService, sessionId: string, title: string): { stored: unknown; warnings: string[] } => {
  let stored: unknown = "not called";
  const warnings = capturingWarnings(() => {
    stored = service.renameSession(sessionId, title);
  });
  return { stored, warnings };
};

const userInput = (messageId: string, content: string): AgentEvent =>
  ({ type: "user_input", messageId, content }) as unknown as AgentEvent;
/** A run asking to approve a command: shown as a live "ask" row, which is never stored. */
const commandAsk = (approvalId: string, messageId: string, command: string): AgentEvent =>
  ({ type: "command_ask", approvalId, messageId, command, toolName: "Command" }) as unknown as AgentEvent;
const commandStarted = (messageId: string, commandId: string, command: string): AgentEvent =>
  ({ type: "command_started", messageId, commandId, command }) as unknown as AgentEvent;

const LISTED_TWICE = /message "same" is listed more than once; nothing was written\./;
const FOREIGN = /message "shared" belongs to another session; nothing was written\./;
const STALE = (error: unknown): boolean => error instanceof StaleUiSessionWriteError;

const run = async (): Promise<void> => {
  await runCase("a write listing one UI message id twice is refused by every window write, and nothing is written", () => {
    const store = openStore();
    try {
      save(store, uiSession("kept", [uiMessage("k1")]));
      // the reviewer's case: same=one, same=two, b=three
      const session = uiSession("u", [uiMessage("same", "one"), uiMessage("same", "two"), uiMessage("b", "three")]);
      const summary = summaryOf(session);
      const before = uiState(store);
      assert.throws(() => store.upsertUiMessagesIncremental(session, summary, 0), LISTED_TWICE);
      assert.throws(() => store.upsertUiMessagesIncremental(session, summary, 0, new Set(["b"])), LISTED_TWICE);
      assert.throws(() => store.saveUiSessionWindow(session, summary, 0), LISTED_TWICE);
      assert.throws(() => store.appendUiSessionTail(session, summary, 0), LISTED_TWICE);
      assert.throws(
        () => store.saveUiSessions([{ session: uiSession("other", [uiMessage("o1")]), summary: summaryOf(uiSession("other", [uiMessage("o1")])) }, { session, summary }]),
        LISTED_TWICE,
      );
      assert.equal(uiState(store), before, "nothing was written, not even the other entry of saveUiSessions");
      assert.equal(store.loadUiSession("u"), null);
      // an existing session is not changed by a refused write either
      save(store, uiSession("u", [uiMessage("x")]));
      const existing = uiState(store);
      assert.throws(() => store.saveUiSessionWindow(session, summary, 0), LISTED_TWICE);
      assert.equal(uiState(store), existing);
    } finally {
      store.close();
    }
  });

  await runCase("a UI message id stored under another session is refused, and neither session changes", () => {
    const store = openStore();
    try {
      save(store, uiSession("A", [uiMessage("shared", "A-content"), uiMessage("a2", "A2")]));
      save(store, uiSession("C", [uiMessage("c1", "C1", { backendMessageId: "bc1" })]));
      const before = uiState(store);
      // the reviewer's case: session B appends a message under A's id
      const b = uiSession("B", [uiMessage("shared", "B-content")]);
      assert.throws(() => store.appendUiSessionTail(b, summaryOf(b), 0), FOREIGN);
      assert.throws(() => store.saveUiSessionWindow(b, summaryOf(b), 0), FOREIGN);
      assert.throws(() => store.upsertUiMessagesIncremental(b, summaryOf(b), 0), FOREIGN);
      assert.throws(() => store.saveUiSessions([{ session: b, summary: summaryOf(b) }]), FOREIGN);
      const c = uiSession("C", [uiMessage("c1", "C1", { backendMessageId: "bc1" }), uiMessage("shared", "C-content")]);
      assert.throws(
        () => store.insertUiMessageRelativeToBackendId("C", uiMessage("shared", "C-content"), "bc1", "after", summaryOf(c)),
        FOREIGN,
      );
      assert.equal(uiState(store), before, "nothing was written");
      assert.deepEqual(rows(store, "A"), ["0:shared=A-content", "1:a2=A2"]);
      assert.equal(store.loadUiSession("B"), null);
      assert.equal(store.getUiSessionSummary("B"), null, "no summary claims a message B does not have");
    } finally {
      store.close();
    }
  });

  await runCase("a window cannot list a message the session keeps before the window; ids inside the window may be written again", () => {
    const store = openStore();
    try {
      save(store, uiSession("S", [uiMessage("x"), uiMessage("y"), uiMessage("z", "Z", { backendMessageId: "bz" })]));
      const before = uiState(store);
      const kept = (id: string, position: number, from: number) =>
        new RegExp(`message "${id}" is already stored at position ${position}, before the written range \\(from ${from}\\); nothing was written\\.`);
      const reuse = uiSession("S", [uiMessage("x"), uiMessage("w")]);
      assert.throws(() => store.saveUiSessionWindow(reuse, summaryOf(reuse), 2), kept("x", 0, 2));
      const moved = uiSession("S", [uiMessage("y", "moved")]);
      assert.throws(() => store.upsertUiMessagesIncremental(moved, summaryOf(moved), 2, new Set(["y"])), kept("y", 1, 2));
      const appended = uiSession("S", [uiMessage("x", "again")]);
      assert.throws(() => store.appendUiSessionTail(appended, summaryOf(appended), 1), kept("x", 0, 1));
      assert.throws(
        () => store.insertUiMessageRelativeToBackendId("S", uiMessage("y", "inserted"), "bz", "after", summaryOf(reuse)),
        /message "y" is already stored in this session; nothing was written\./,
      );
      assert.equal(uiState(store), before, "nothing was written");
      // rows from the window start on may be listed again
      const window = uiSession("S", [uiMessage("z", "Z2", { backendMessageId: "bz" }), uiMessage("w", "W")]);
      store.saveUiSessionWindow(window, { ...summaryOf(window), messagesCount: 4 }, 2);
      assert.deepEqual(rows(store, "S"), ["0:x=text of x", "1:y=text of y", "2:z=Z2", "3:w=W"]);
      const patched = uiSession("S", [uiMessage("z", "Z3", { backendMessageId: "bz" }), uiMessage("w", "W3")]);
      assert.equal(typeof store.upsertUiMessagesIncremental(patched, { ...summaryOf(patched), messagesCount: 4 }, 2, new Set(["w"])), "number");
      store.appendUiSessionTail(patched, { ...summaryOf(patched), messagesCount: 4 }, 2);
      assert.deepEqual(rows(store, "S"), ["0:x=text of x", "1:y=text of y", "2:z=Z3", "3:w=W3"]);
    } finally {
      store.close();
    }
  });

  await runCase("every UI write gives the session a new version from one store-wide counter; raising ui_revision keeps it", () => {
    const store = openStore();
    try {
      const columns = (dbOf(store).pragma("table_info(ui_sessions)") as Array<{ name: string }>).map((column) => column.name);
      assert.ok(columns.includes("write_version"), "a new store has the column");
      assert.equal(store.getUiSessionWriteVersion("S"), null);
      const versions: number[] = [];
      const wrote = (version: number | false | null | undefined): void => {
        assert.equal(typeof version, "number");
        versions.push(version as number);
        assert.equal(store.getUiSessionWriteVersion("S"), version);
        assert.equal(store.getMeta("ui_session_write_version"), String(version));
      };
      const s = uiSession("S", [uiMessage("m1", "one", { backendMessageId: "bm1" }), uiMessage("m2", "two", { backendMessageId: "bm2" })]);
      wrote(save(store, s));
      const changed = uiSession("S", [uiMessage("m1", "one", { backendMessageId: "bm1" }), uiMessage("m2", "two!", { backendMessageId: "bm2" })]);
      wrote(store.upsertUiMessagesIncremental(changed, summaryOf(changed), 0, new Set(["m2"])));
      const grown = uiSession("S", [...changed.messages, uiMessage("m3", "three", { backendMessageId: "bm3" })]);
      wrote(store.appendUiSessionTail(grown, summaryOf(grown), 0));
      wrote(store.renameUiSession("S", "Renamed", 3));
      wrote(store.updateUiMessage("S", uiMessage("m1", "one!", { backendMessageId: "bm1" }), 4));
      wrote(store.insertUiMessageRelativeToBackendId("S", uiMessage("m0", "zero"), "bm1", "before", { ...summaryOf(grown), messagesCount: 4 }));
      wrote(store.deleteUiMessage("S", "m0", 5));
      const truncated = store.truncateUiSessionBeforeBackendMessage("S", "bm2", 6);
      assert.deepEqual(truncated && { removedCount: truncated.removedCount, remainingCount: truncated.remainingCount }, { removedCount: 2, remainingCount: 1 });
      wrote(truncated?.writeVersion);
      assert.deepEqual(versions, versions.map((_, index) => versions[0] + index), "each write takes the next version");
      const last = versions[versions.length - 1];
      // raising ui_revision moves no content: the version stays
      assert.equal(store.updateUiSessionRevision("S", 99), true);
      assert.equal(store.getUiSessionWriteVersion("S"), last);
      assert.equal(store.getUiSessionSummary("S")?.uiRevision, 99);
      // a write that finds nothing to change writes nothing
      const unchanged = uiState(store);
      assert.equal(store.updateUiMessage("S", uiMessage("missing"), 7), false);
      assert.equal(store.deleteUiMessage("S", "missing", 7), false);
      assert.equal(store.insertUiMessageRelativeToBackendId("S", uiMessage("m9"), "no-anchor", "after", summaryOf(grown)), false);
      assert.equal(store.truncateUiSessionBeforeBackendMessage("S", "no-anchor", 7), null);
      assert.equal(store.renameUiSession("missing", "x", 7), false);
      assert.equal(uiState(store), unchanged);
      // store-wide: another session takes the next version, and a session deleted and saved again never gets an old one
      assert.equal(save(store, uiSession("T", [uiMessage("t1")])), last + 1);
      store.deleteUiSessions(["S"]);
      assert.equal(store.getUiSessionWriteVersion("S"), null);
      assert.equal(save(store, uiSession("S", [uiMessage("m1")])), last + 2);
      // the counter outlives the session that holds the highest version
      store.deleteUiSessions(["S"]);
      assert.equal(save(store, uiSession("S", [uiMessage("m1")])), last + 3);
      // the version is a store fence, not client data
      assert.equal("writeVersion" in (store.loadUiSession("S") as object), false);
      assert.equal("writeVersion" in (store.getUiSessionSummary("S") as object), false);
      assert.equal(store.listUiSessionSummaries().some((summary) => "writeVersion" in summary), false);
      assert.equal(store.loadUiSessionTail("S")?.writeVersion, last + 3);
    } finally {
      store.close();
    }
  });

  await runCase("a fenced UI write is refused when another connection wrote, deleted or created the session since its read", () => {
    const filePath = nextPath();
    const a = openStore(filePath);
    const b = openStore(filePath);
    try {
      const base = (content: string, uiRevision: number) =>
        uiSession("S", [uiMessage("u", "base", { backendMessageId: "bu" }), uiMessage("a", content, { role: "assistant", backendMessageId: "ba" })], uiRevision);
      save(a, base("A-old", 1));
      const readByA = a.loadUiSessionTail("S")!.writeVersion;
      const readByB = b.loadUiSessionTail("S")!.writeVersion;
      assert.equal(readByA, readByB);
      // the reviewer's case: A saves revision 2, then B saves its older copy, revision 1
      const newer = base("A-new", 2);
      const written = a.saveUiSessionWindow(newer, summaryOf(newer), 0, { expectedWriteVersion: readByA });
      const stale = base("B-stale", 1);
      const fence = { expectedWriteVersion: readByB };
      const refusedAs = (expected: number | null, actual: number | null, text: RegExp) => (error: unknown) => {
        assert.ok(STALE(error), String(error));
        const refused = error as StaleUiSessionWriteError;
        assert.equal(refused.sessionId, "S");
        assert.equal(refused.expectedWriteVersion, expected);
        assert.equal(refused.actualWriteVersion, actual);
        assert.match(refused.message, text);
        return true;
      };
      const isStale = refusedAs(readByB, written, new RegExp(`is at version ${written}, not ${readByB}; the write was dropped\\.`));
      const before = uiState(a);
      assert.throws(() => b.saveUiSessionWindow(stale, summaryOf(stale), 0, fence), isStale);
      assert.throws(() => b.upsertUiMessagesIncremental(stale, summaryOf(stale), 0, new Set(["a"]), fence), isStale);
      assert.throws(() => b.appendUiSessionTail(stale, summaryOf(stale), 0, fence), isStale);
      assert.throws(() => b.saveUiSessions([{ session: stale, summary: summaryOf(stale), ...fence }]), isStale);
      assert.throws(() => b.renameUiSession("S", "B title", 9, fence), isStale);
      assert.throws(() => b.updateUiMessage("S", stale.messages[1], 9, fence), isStale);
      assert.throws(() => b.deleteUiMessage("S", "a", 9, fence), isStale);
      assert.throws(() => b.truncateUiSessionBeforeBackendMessage("S", "ba", 9, fence), isStale);
      assert.throws(() => b.insertUiMessageRelativeToBackendId("S", uiMessage("n"), "ba", "after", summaryOf(stale), fence), isStale);
      assert.equal(uiState(a), before, "nothing was written");
      assert.equal(a.loadUiSession("S")!.messages[1].content, "A-new");
      assert.equal(a.getUiSessionSummary("S")!.uiRevision, 2);
      // a writer that expects no session refuses to replace one; the current version is accepted
      const isExisting = refusedAs(null, written, /already exists \(version \d+\); the write was dropped\./);
      assert.throws(() => b.saveUiSessionWindow(stale, summaryOf(stale), 0, { expectedWriteVersion: null }), isExisting);
      const current = b.saveUiSessionWindow(stale, summaryOf(stale), 0, { expectedWriteVersion: written });
      assert.ok(current > written);
      // saveUiSessions is all or none: a stale entry refuses the whole call
      const t = uiSession("T", [uiMessage("t1")]);
      assert.throws(
        () => b.saveUiSessions([{ session: t, summary: summaryOf(t), expectedWriteVersion: null }, { session: stale, summary: summaryOf(stale), expectedWriteVersion: written }]),
        refusedAs(written, current, /is at version/),
      );
      assert.equal(a.loadUiSession("T"), null);
      // a deleted session refuses a writer that read it; one that expects no session may create it
      a.deleteUiSessions(["S"]);
      const isDeleted = refusedAs(current, null, new RegExp(`no longer exists \\(expected version ${current}\\); the write was dropped\\.`));
      assert.throws(() => b.saveUiSessionWindow(stale, summaryOf(stale), 0, { expectedWriteVersion: current }), isDeleted);
      assert.throws(() => b.upsertUiMessagesIncremental(stale, summaryOf(stale), 0, undefined, { expectedWriteVersion: current }), isDeleted);
      assert.equal(a.loadUiSession("S"), null, "not recreated");
      assert.ok(b.saveUiSessionWindow(stale, summaryOf(stale), 0, { expectedWriteVersion: null }) > current);
      for (const invalid of [-1, 1.5, Number.NaN]) {
        assert.throws(() => b.renameUiSession("S", "x", 1, { expectedWriteVersion: invalid }), /Invalid expected UI session write version/);
      }
    } finally {
      a.close();
      b.close();
    }
  });

  await runCase("chat view of two processes: a save over the other's newer write is refused, and later events build on that write", () => {
    const filePath = nextPath();
    const storeA = openStore(filePath);
    const storeB = openStore(filePath);
    try {
      const serviceA = new UIHistoryService({ store: storeA });
      serviceA.recordEvent("S", userInput("ua1", "from A, first"));
      serviceA.flush("S");
      const serviceB = new UIHistoryService({ store: storeB });
      serviceB.recordEvent("S", userInput("ub1", "from B"));
      // A's cached copy predates B's message
      serviceA.recordEvent("S", userInput("ua2", "from A, second"));
      serviceA.noteUiRevision("S", 50);
      serviceB.flush("S");
      const contents = () => (storeA.loadUiSession("S")?.messages || []).map((message) => message.content);
      assert.deepEqual(contents(), ["from A, first", "from B"]);
      const warnings = capturingWarnings(() => assert.doesNotThrow(() => serviceA.flush("S")));
      assert.deepEqual(contents(), ["from A, first", "from B"], "B's write is kept, not replaced by A's older copy");
      assert.equal(warnings.length, 1);
      assert.match(warnings[0], /The UI history of session "S" is at version \d+, not \d+; the write was dropped\. Another GyShell process changed this chat's stored history/);
      assert.equal(storeA.getUiSessionSummary("S")?.messagesCount, 2, "the summary matches the rows");
      assert.equal(storeA.getUiSessionSummary("S")?.uiRevision, 50, "the newest revision A sent its clients is kept");
      // A reads the stored copy again and continues on top of it (its unsaved second message is the conflict's loss)
      serviceA.recordEvent("S", userInput("ua3", "from A, third"));
      assert.deepEqual(capturingWarnings(() => serviceA.flush("S")), []);
      assert.deepEqual(contents(), ["from A, first", "from B", "from A, third"]);
      // a save after A's own save is accepted (the cache adopts the version it wrote)
      serviceA.recordEvent("S", userInput("ua4", "from A, fourth"));
      assert.deepEqual(capturingWarnings(() => serviceA.flush("S")), []);
      const expected = ["from A, first", "from B", "from A, third", "from A, fourth"];
      assert.deepEqual(contents(), expected);
      assert.deepEqual(serviceA.getMessages("S").map((message) => message.content), expected);
      // and B, whose copy is now the older one, is refused in turn
      serviceB.recordEvent("S", userInput("ub2", "from B, second"));
      assert.equal(capturingWarnings(() => assert.doesNotThrow(() => serviceB.flush("S"))).length, 1);
      assert.deepEqual(contents(), expected);
    } finally {
      storeA.close();
      storeB.close();
    }
  });

  await runCase("chat view of two processes: a session deleted by the other is not recorded again", () => {
    const filePath = nextPath();
    const storeA = openStore(filePath);
    const storeB = openStore(filePath);
    try {
      const serviceA = new UIHistoryService({ store: storeA });
      serviceA.recordEvent("S", userInput("ua1", "from A"));
      serviceA.flush("S");
      const serviceB = new UIHistoryService({ store: storeB });
      serviceB.deleteSessions(["S"]);
      serviceA.recordEvent("S", userInput("ua2", "late"));
      const warnings = capturingWarnings(() => assert.doesNotThrow(() => serviceA.flush("S")));
      assert.equal(warnings.length, 1);
      assert.match(warnings[0], /no longer exists/);
      assert.equal(storeA.loadUiSession("S"), null, "the late save did not recreate it");
      assert.deepEqual(serviceA.recordEvent("S", userInput("ua3", "later")), []);
      serviceA.flush("S");
      assert.deepEqual(renaming(serviceA, "S", "renamed late"), { stored: false, warnings: [] }, "a rename is refused");
      serviceA.flush();
      assert.equal(storeA.loadUiSession("S"), null);
      assert.equal(storeA.getUiSessionSummary("S"), null);
      assert.equal(serviceA.getAllSessionSummaries().some((summary) => summary.id === "S"), false);

      // a chat this process lists but has not read, deleted by the other: its rename finds no stored row, is refused,
      // and the chat is no longer listed nor recorded again
      save(storeA, uiSession("L", [uiMessage("l1", "listed")]));
      const listing = new UIHistoryService({ store: storeA });
      assert.equal(listing.getAllSessionSummaries().find((summary) => summary.id === "L")?.title, "Title L", "precondition: listed");
      serviceB.deleteSessions(["L"]);
      assert.deepEqual(renaming(listing, "L", "renamed late"), { stored: false, warnings: [] }, "the rename is refused");
      assert.equal(storeA.loadUiSession("L"), null, "and creates nothing");
      assert.equal(listing.getAllSessionSummaries().some((summary) => summary.id === "L"), false, "no longer listed");
      assert.deepEqual(listing.recordEvent("L", userInput("la1", "late")), [], "nor recorded again");
      listing.flush();
      assert.deepEqual(renaming(listing, "L", "renamed again"), { stored: false, warnings: [] });
      assert.equal(storeA.loadUiSession("L"), null);

      // a decision on a pending request of a session deleted by the other: its save finds the session gone, and
      // nothing is reported or written
      serviceA.recordEvent("T", userInput("ta1", "from A"));
      serviceA.flush("T");
      serviceA.recordEvent("T", commandAsk("ap-gone", "m-gone", "rm x"));
      serviceB.deleteSessions(["T"]);
      let update: unknown = "not called";
      const gone = capturingWarnings(() => {
        update = serviceA.recordFeedbackDecision("ap-gone", "deny");
      });
      assert.equal(update, null);
      assert.equal(gone.length, 1);
      assert.match(gone[0], /no longer exists/);
      assert.equal(storeA.loadUiSession("T"), null);

      // a save that meets the other process's write while a run waits on an approval request, the other process
      // deleting the chat right after (before this process reads its summary again, or before it reads the copy
      // again): the chat is no longer listed, and neither the run's later events nor its decision create it again
      for (const [id, method] of [["U", "getUiSessionSummary"], ["V", "loadUiSessionTail"]] as const) {
        serviceA.recordEvent(id, userInput(`${id}-a1`, "from A"));
        serviceA.flush(id);
        serviceA.recordEvent(id, commandAsk(`ap-${id}`, `m-${id}`, "ls"));
        const writer = new UIHistoryService({ store: storeB });
        writer.recordEvent(id, userInput(`${id}-b1`, "from B"));
        writer.flush(id);
        const original = (storeA as any)[method].bind(storeA);
        let armed = true;
        (storeA as any)[method] = (...args: unknown[]) => {
          if (armed) {
            armed = false;
            writer.deleteSession(id);
          }
          return original(...args);
        };
        const warnings = capturingWarnings(() => serviceA.flush(id));
        (storeA as any)[method] = original;
        assert.equal(armed, false, `${method}: precondition: deleted while the conflict was handled`);
        assert.equal(warnings.length, 1, `${method}: the conflict is reported`);
        assert.equal(storeA.loadUiSession(id), null, `${method}: precondition: deleted`);
        assert.equal(serviceA.getAllSessionSummaries().some((summary) => summary.id === id), false, `${method}: no longer listed`);
        assert.deepEqual(serviceA.recordEvent(id, commandStarted(`m-${id}`, `cmd-${id}`, "ls")), [], `${method}: a later event is not recorded`);
        assert.equal(serviceA.recordFeedbackDecision(`ap-${id}`, "allow"), null, `${method}: nor the decision`);
        serviceA.flush();
        assert.equal(storeA.loadUiSession(id), null, `${method}: nothing created it again`);
      }
    } finally {
      storeA.close();
      storeB.close();
    }
  });

  await runCase("this process's own write outside the cached window does not make its next save fail; a rename after a conflict is kept", () => {
    const filePath = nextPath();
    const storeA = openStore(filePath);
    const storeB = openStore(filePath);
    try {
      // an approval request stored far before the newest 500 messages, which are all a service caches
      const ask = uiMessage("ask-1", "", { role: "assistant", type: "ask", backendMessageId: "ask-backend", metadata: { approvalId: "ap-1" } as ChatMessage["metadata"] });
      const older = Array.from({ length: 520 }, (_, index) => uiMessage(`t${index}`, `older ${index}`));
      save(storeA, uiSession("S", [ask, ...older]));
      const serviceA = new UIHistoryService({ store: storeA });
      serviceA.recordEvent("S", userInput("un1", "newest"));
      const decision = serviceA.recordFeedbackDecision("ap-1", "allow");
      assert.equal(decision?.type, "UPDATE_MESSAGE");
      assert.deepEqual(capturingWarnings(() => serviceA.flush("S")), [], "the cache adopted the version of its own decision write");
      const stored = storeA.loadUiSession("S")!;
      assert.equal(stored.messages[0].metadata?.decision, "allow");
      assert.equal(stored.messages[stored.messages.length - 1].content, "newest");
      assert.equal(stored.messages.length, 522);

      // rename: A's cached copy is stale (B wrote since); the rename still applies, to B's newer copy
      const serviceB = new UIHistoryService({ store: storeB });
      serviceB.recordEvent("S", userInput("ub1", "from B"));
      serviceB.flush("S");
      const { stored: renameStored, warnings } = renaming(serviceA, "S", "Renamed by A");
      assert.equal(warnings.length, 1);
      assert.equal(renameStored, true, "reported stored");
      const renamed = storeA.loadUiSession("S")!;
      assert.equal(renamed.title, "Renamed by A");
      assert.equal(renamed.messages[renamed.messages.length - 1].content, "from B");
      assert.equal(serviceA.getAllSessionSummaries().find((summary) => summary.id === "S")?.title, "Renamed by A");
    } finally {
      storeA.close();
      storeB.close();
    }
  });

  await runCase("a rename while a run waits on an approval request is kept with the request, also when its save meets the other process's write", () => {
    const typed = (messages: ChatMessage[]) => messages.map((message) => `${message.type}:${message.content}`);
    const pageOf = (service: UIHistoryService) => typed(service.getMessagePage("S")!.entries.map((entry) => entry.message));
    const titleIn = (service: UIHistoryService) => service.getAllSessionSummaries().find((summary) => summary.id === "S")?.title;
    // the save meets the other process's write: the copy read again keeps the request, and is renamed in turn
    {
      const filePath = nextPath();
      const storeA = openStore(filePath);
      const storeB = openStore(filePath);
      try {
        const serviceA = new UIHistoryService({ store: storeA });
        serviceA.recordEvent("S", userInput("ua1", "from A"));
        serviceA.flush("S");
        serviceA.recordEvent("S", commandAsk("ap-live", "m-ask", "ls -la"));
        const serviceB = new UIHistoryService({ store: storeB });
        serviceB.recordEvent("S", userInput("ub1", "from B"));
        serviceB.flush("S");
        const { stored, warnings } = renaming(serviceA, "S", "Renamed by A");
        assert.equal(warnings.length, 1, "one save met the other process's write");
        assert.match(warnings[0], /is at version \d+, not \d+/);
        assert.equal(stored, true, "reported stored");
        assert.equal(storeA.loadUiSession("S")!.title, "Renamed by A", "the rename is stored");
        assert.deepEqual(typed(storeA.loadUiSession("S")!.messages), ["text:from A", "text:from B"], "on the other process's copy");
        assert.equal(titleIn(serviceA), "Renamed by A", "the chat list shows the rename");
        assert.deepEqual(capturingWarnings(() => {
          assert.deepEqual(pageOf(serviceA), ["text:from A", "text:from B", "ask:ls -la"], "the request is still shown");
        }), []);
        // the decision's save is the first after the rename: refused (and recovered quietly) unless the cache took the
        // rename's version
        assert.deepEqual(capturingWarnings(() => {
          assert.equal(serviceA.recordFeedbackDecision("ap-live", "allow")?.type, "UPDATE_MESSAGE", "and decided");
        }), [], "the cache adopted the version of the rename");
        assert.deepEqual(capturingWarnings(() => {
          serviceA.recordEvent("S", commandStarted("m-ask", "cmd-1", "ls -la"));
          serviceA.flush("S");
        }), []);
        assert.deepEqual(typed(storeA.loadUiSession("S")!.messages), ["text:from A", "text:from B", "command:ls -la"]);
        assert.equal(storeA.loadUiSession("S")!.title, "Renamed by A", "later saves keep the rename");
      } finally {
        storeA.close();
        storeB.close();
      }
    }
    // the other process writes again between the copy read again and its rename: the rename is refused over that
    // write, then applies to the newer copy read again in turn, which keeps the request
    {
      const filePath = nextPath();
      const storeA = openStore(filePath);
      const storeB = openStore(filePath);
      try {
        const serviceA = new UIHistoryService({ store: storeA });
        serviceA.recordEvent("S", userInput("ua1", "from A"));
        serviceA.flush("S");
        serviceA.recordEvent("S", commandAsk("ap-live", "m-ask", "ls -la"));
        const serviceB = new UIHistoryService({ store: storeB });
        serviceB.recordEvent("S", userInput("ub1", "from B"));
        serviceB.flush("S");
        const rename = storeA.renameUiSession.bind(storeA);
        let renames = 0;
        (storeA as any).renameUiSession = (...args: Parameters<typeof rename>) => {
          renames += 1;
          if (renames === 1) {
            serviceB.recordEvent("S", userInput("ub2", "again from B"));
            serviceB.flush("S");
          }
          return rename(...args);
        };
        const { stored, warnings } = renaming(serviceA, "S", "Renamed by A");
        assert.equal(warnings.length, 2, "the save and then the first rename met the other process's writes");
        assert.equal(renames, 2, "the rename was tried once more");
        assert.equal(stored, true, "reported stored");
        assert.equal(storeA.loadUiSession("S")!.title, "Renamed by A", "the rename is stored");
        assert.equal(titleIn(serviceA), "Renamed by A", "the chat list shows the rename");
        assert.deepEqual(capturingWarnings(() => {
          assert.deepEqual(pageOf(serviceA), ["text:from A", "text:from B", "text:again from B", "ask:ls -la"], "the request is still shown");
        }), []);
        assert.deepEqual(capturingWarnings(() => {
          assert.equal(serviceA.recordFeedbackDecision("ap-live", "allow")?.type, "UPDATE_MESSAGE", "and decided");
        }), [], "the cache adopted the version of the rename");
        assert.deepEqual(capturingWarnings(() => {
          serviceA.recordEvent("S", commandStarted("m-ask", "cmd-1", "ls -la"));
          serviceA.flush("S");
        }), []);
        assert.deepEqual(typed(storeA.loadUiSession("S")!.messages), ["text:from A", "text:from B", "text:again from B", "command:ls -la"], "the other process's writes are kept");
        assert.equal(storeA.loadUiSession("S")!.title, "Renamed by A", "later saves keep the rename");
      } finally {
        storeA.close();
        storeB.close();
      }
    }
    // the other process writes again at both attempts: the rename is given up (as an approval decision is) and
    // reported not stored; the chat list shows the stored title, the request stays shown, and a later rename is stored
    {
      const filePath = nextPath();
      const storeA = openStore(filePath);
      const storeB = openStore(filePath);
      try {
        const serviceA = new UIHistoryService({ store: storeA });
        serviceA.recordEvent("S", userInput("ua1", "from A"));
        serviceA.flush("S");
        serviceA.recordEvent("S", commandAsk("ap-live", "m-ask", "ls -la"));
        const serviceB = new UIHistoryService({ store: storeB });
        serviceB.recordEvent("S", userInput("ub1", "from B"));
        serviceB.flush("S");
        const rename = storeA.renameUiSession.bind(storeA);
        let renames = 0;
        (storeA as any).renameUiSession = (...args: Parameters<typeof rename>) => {
          renames += 1;
          serviceB.recordEvent("S", userInput(`ub-at-${renames}`, `B at rename ${renames}`));
          serviceB.flush("S");
          return rename(...args);
        };
        const { stored, warnings } = renaming(serviceA, "S", "Renamed by A");
        assert.equal(renames, 2, "tried twice");
        assert.equal(warnings.length, 3, "the save and both renames met the other process's writes");
        assert.equal(stored, false, "reported not stored");
        const storedTitle = storeA.loadUiSession("S")!.title;
        assert.notEqual(storedTitle, "Renamed by A", "precondition: not stored");
        assert.equal(titleIn(serviceA), storedTitle, "the chat list shows the stored title");
        (storeA as any).renameUiSession = rename;
        assert.deepEqual(capturingWarnings(() => {
          assert.deepEqual(pageOf(serviceA), ["text:from A", "text:from B", "text:B at rename 1", "text:B at rename 2", "ask:ls -la"], "the request is still shown");
        }), []);
        assert.deepEqual(renaming(serviceA, "S", "Renamed again"), { stored: true, warnings: [] }, "a later rename is stored");
        assert.equal(storeA.loadUiSession("S")!.title, "Renamed again");
        assert.deepEqual(capturingWarnings(() => {
          assert.equal(serviceA.recordFeedbackDecision("ap-live", "allow")?.type, "UPDATE_MESSAGE", "and decided");
        }), []);
      } finally {
        storeA.close();
        storeB.close();
      }
    }
    // the other process deletes the chat while the rename is retried, or between the refused save and the read of
    // its stored summary: the rename writes nothing, is reported not stored, and does not create the chat again; the
    // run's later events and renames do not either
    for (const deleteWhen of ["at the rename", "at the summary read"] as const) {
      const filePath = nextPath();
      const storeA = openStore(filePath);
      const storeB = openStore(filePath);
      try {
        const serviceA = new UIHistoryService({ store: storeA });
        serviceA.recordEvent("S", userInput("ua1", "from A"));
        serviceA.flush("S");
        serviceA.recordEvent("S", commandAsk("ap-live", "m-ask", "ls -la"));
        const serviceB = new UIHistoryService({ store: storeB });
        serviceB.recordEvent("S", userInput("ub1", "from B"));
        serviceB.flush("S");
        const method = deleteWhen === "at the rename" ? "renameUiSession" : "getUiSessionSummary";
        const original = (storeA as any)[method].bind(storeA);
        let armed = true;
        (storeA as any)[method] = (...args: unknown[]) => {
          if (armed) {
            armed = false;
            serviceB.deleteSession("S");
          }
          return original(...args);
        };
        const { stored, warnings } = renaming(serviceA, "S", "Renamed by A");
        assert.equal(armed, false, `${deleteWhen}: precondition: deleted during the rename`);
        assert.equal(warnings.length, deleteWhen === "at the rename" ? 2 : 1, `${deleteWhen}: conflicts reported`);
        assert.equal(stored, false, `${deleteWhen}: reported not stored`);
        assert.equal(storeA.loadUiSession("S"), null, `${deleteWhen}: the chat deleted elsewhere is not created again`);
        assert.equal(titleIn(serviceA), undefined, `${deleteWhen}: nor listed`);
        assert.deepEqual(serviceA.recordEvent("S", commandStarted("m-ask", "cmd-1", "ls -la")), [], `${deleteWhen}: a later event is not recorded`);
        assert.equal(serviceA.recordFeedbackDecision("ap-live", "allow"), null, `${deleteWhen}: nor a decision`);
        assert.deepEqual(renaming(serviceA, "S", "Renamed again"), { stored: false, warnings: [] }, `${deleteWhen}: a later rename is refused`);
        serviceA.flush();
        assert.equal(storeA.loadUiSession("S"), null, `${deleteWhen}: nothing created it again`);
        assert.equal(titleIn(serviceA), undefined, `${deleteWhen}: nor lists it`);
      } finally {
        storeA.close();
        storeB.close();
      }
    }
    // no other write: the rename is stored and the request stays shown and can be decided
    {
      const store = openStore();
      try {
        const service = new UIHistoryService({ store });
        service.recordEvent("S", userInput("u1", "question"));
        service.flush("S");
        service.recordEvent("S", commandAsk("ap-1", "m-ask", "rm -rf build"));
        assert.deepEqual(renaming(service, "S", "Renamed"), { stored: true, warnings: [] });
        assert.equal(store.loadUiSession("S")!.title, "Renamed");
        assert.equal(titleIn(service), "Renamed");
        assert.deepEqual(pageOf(service), ["text:question", "ask:rm -rf build"], "the request is still shown");
        assert.equal(service.recordFeedbackDecision("ap-1", "deny")?.type, "UPDATE_MESSAGE", "and decided");
      } finally {
        store.close();
      }
    }
  });

  await runCase("a rename of a chat with no stored UI history, which the other process stores right after this process looked: the other process's chat is kept and renamed, and listed so", () => {
    const filePath = nextPath();
    const storeA = openStore(filePath);
    const storeB = openStore(filePath);
    try {
      const serviceA = new UIHistoryService({ store: storeA });
      const serviceB = new UIHistoryService({ store: storeB });
      const original = storeA.loadUiSessionTail.bind(storeA);
      let armed = true;
      (storeA as any).loadUiSessionTail = (...args: Parameters<typeof original>) => {
        const loaded = original(...args);
        if (armed) {
          armed = false;
          serviceB.recordEvent("N", userInput("nb1", "from B"));
          serviceB.flush("N");
        }
        return loaded;
      };
      const { stored, warnings } = renaming(serviceA, "N", "Renamed by A");
      (storeA as any).loadUiSessionTail = original;
      assert.equal(armed, false, "precondition: B stored the chat right after A found none");
      assert.equal(stored, true, "reported stored");
      assert.equal(warnings.length, 1, "the save met the other process's write");
      const kept = storeA.loadUiSession("N")!;
      assert.equal(kept.title, "Renamed by A", "B's stored chat is renamed");
      assert.deepEqual(kept.messages.map((message) => message.content), ["from B"], "B's chat is kept");
      assert.equal(serviceA.getAllSessionSummaries().find((summary) => summary.id === "N")?.title, "Renamed by A", "and listed so");
      assert.deepEqual(renaming(serviceA, "N", "Renamed again"), { stored: true, warnings: [] }, "a later rename is stored");
      assert.equal(storeA.loadUiSession("N")!.title, "Renamed again");
      assert.deepEqual(storeA.loadUiSession("N")!.messages.map((message) => message.content), ["from B"]);
    } finally {
      storeA.close();
      storeB.close();
    }
  });

  await runCase("an approval decision outside the cached window after the other process wrote: kept on its newer copy, which the stale cache does not overwrite", () => {
    const filePath = nextPath();
    const storeA = openStore(filePath);
    const storeB = openStore(filePath);
    try {
      const ask = uiMessage("ask-1", "", { role: "assistant", type: "ask", backendMessageId: "ask-backend", metadata: { approvalId: "ap-1" } as ChatMessage["metadata"] });
      const older = Array.from({ length: 520 }, (_, index) => uiMessage(`t${index}`, `older ${index}`));
      save(storeA, uiSession("S", [ask, ...older]));
      const serviceA = new UIHistoryService({ store: storeA });
      serviceA.recordEvent("S", userInput("un1", "A, not saved yet"));
      const serviceB = new UIHistoryService({ store: storeB });
      serviceB.recordEvent("S", userInput("ub1", "from B"));
      serviceB.flush("S");
      const warnings = capturingWarnings(() => {
        assert.equal(serviceA.recordFeedbackDecision("ap-1", "allow")?.type, "UPDATE_MESSAGE");
        assert.doesNotThrow(() => serviceA.flush("S"));
      });
      assert.equal(warnings.length, 1, "A's stale cache was dropped, not saved");
      const stored = storeA.loadUiSession("S")!;
      assert.equal(stored.messages[0].metadata?.decision, "allow");
      assert.equal(stored.messages[stored.messages.length - 1].content, "from B");
      assert.equal(stored.messages.length, 522);
    } finally {
      storeA.close();
      storeB.close();
    }
  });

  await runCase("a run's pending approval request outlives a save refused over the other process's write: still shown, decided, then replaced by its command", () => {
    const filePath = nextPath();
    const storeA = openStore(filePath);
    const storeB = openStore(filePath);
    try {
      const serviceA = new UIHistoryService({ store: storeA });
      serviceA.recordEvent("S", userInput("ua1", "from A"));
      serviceA.flush("S");
      serviceA.recordEvent("S", commandAsk("ap-live", "m-ask", "ls -la"));
      const serviceB = new UIHistoryService({ store: storeB });
      serviceB.recordEvent("S", userInput("ub1", "from B"));
      serviceB.flush("S");
      const typed = (messages: ChatMessage[]) => messages.map((message) => `${message.type}:${message.content}`);
      // a page read saves A's cache first: refused, and the request is still at the tail, after B's message
      const warnings = capturingWarnings(() => {
        const page = serviceA.getMessagePage("S")!;
        assert.deepEqual(typed(page.entries.map((entry) => entry.message)), ["text:from A", "text:from B", "ask:ls -la"]);
      });
      assert.equal(warnings.length, 1);
      assert.match(warnings[0], /is at version \d+, not \d+/);
      const listed = serviceA.getAllSessionSummaries().find((summary) => summary.id === "S");
      assert.deepEqual([listed?.messagesCount, listed?.lastMessagePreview], [2, "ls -la"], "the chat list shows the request, as before the conflict");
      // the decision is reported for it, and A's saves on top of B's copy are accepted
      const update = serviceA.recordFeedbackDecision("ap-live", "allow");
      assert.equal(update?.type, "UPDATE_MESSAGE");
      assert.equal(update?.type === "UPDATE_MESSAGE" ? update.patch.metadata?.decision : undefined, "allow");
      assert.deepEqual(typed(storeA.loadUiSession("S")!.messages), ["text:from A", "text:from B"], "a request is never stored");
      assert.deepEqual(capturingWarnings(() => {
        serviceA.recordEvent("S", commandStarted("m-ask", "cmd-1", "ls -la"));
        serviceA.flush("S");
      }), []);
      assert.deepEqual(typed(storeA.loadUiSession("S")!.messages), ["text:from A", "text:from B", "command:ls -la"]);
      assert.deepEqual(typed(serviceA.getMessages("S")), ["text:from A", "text:from B", "command:ls -la"]);
    } finally {
      storeA.close();
      storeB.close();
    }
  });

  await runCase("two processes starting one new chat: the later first save is refused, not written over the first", () => {
    const filePath = nextPath();
    const storeA = openStore(filePath);
    const storeB = openStore(filePath);
    try {
      const serviceA = new UIHistoryService({ store: storeA });
      const serviceB = new UIHistoryService({ store: storeB });
      serviceA.recordEvent("N", userInput("na1", "from A"));
      serviceB.recordEvent("N", userInput("nb1", "from B"));
      serviceA.flush("N");
      const warnings = capturingWarnings(() => assert.doesNotThrow(() => serviceB.flush("N")));
      assert.equal(warnings.length, 1);
      assert.match(warnings[0], /already exists/);
      assert.deepEqual(storeA.loadUiSession("N")!.messages.map((message) => message.content), ["from A"]);
    } finally {
      storeA.close();
      storeB.close();
    }
  });

  await runCase("a branch is not saved over a stored session with its id", () => {
    const store = openStore();
    try {
      save(store, uiSession("S", [uiMessage("s1", "question", { backendMessageId: "bs1" })]));
      save(store, uiSession("X", [uiMessage("x1", "kept")]));
      const before = uiState(store);
      const service = new UIHistoryService({ store });
      const warnings = capturingWarnings(() => {
        const result = service.branchFromMessage("S", "X", "bs1", "Branch");
        assert.deepEqual(result, { ok: false, reason: "The branch could not be saved. Try again." });
      });
      assert.equal(warnings.length, 1);
      assert.match(warnings[0], /already exists/);
      assert.equal(uiState(store), before, "nothing was written");
      assert.equal(service.getAllSessionSummaries().find((summary) => summary.id === "X")?.title, "Title X");
      // a new id branches as before
      const branched = service.branchFromMessage("S", "Y", "bs1", "Branch");
      assert.equal(branched.ok, true);
      assert.deepEqual(store.loadUiSession("Y")!.messages.map((message) => message.content), ["question"]);
      assert.notDeepEqual(storedIds(store, "Y"), storedIds(store, "S"), "a branch gets its own message ids");
    } finally {
      store.close();
    }
  });
};

run().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
