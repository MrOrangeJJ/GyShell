import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AgentEvent } from "../../types";
import type { ChatMessage, UIChatSession } from "../../types/ui-chat";
import { UIHistoryService } from "../UIHistoryService";
import { HistorySqliteStore } from "./HistorySqliteStore";
import { buildUiSessionSummary } from "./uiHistoryHelpers";

// What a UI history (chat view) write accepts: a write that lists
// one UI message id twice, or an id stored under another session, is refused instead of keeping one message and
// leaving a gap, or changing the other session.

const runCase = async (name: string, fn: () => Promise<void> | void): Promise<void> => {
  await fn();
  console.log(`PASS ${name}`);
};

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "gyshell-ui-integrity-"));
process.on("exit", () => fs.rmSync(tempRoot, { recursive: true, force: true }));
let counter = 0;
const nextPath = (): string => path.join(tempRoot, `store-${(counter += 1)}.sqlite3`);
const openStore = (): HistorySqliteStore => new HistorySqliteStore({ filePath: nextPath() });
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

const save = (store: HistorySqliteStore, session: UIChatSession): void =>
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

const userInput = (messageId: string, content: string): AgentEvent =>
  ({ type: "user_input", messageId, content }) as unknown as AgentEvent;
/** A run asking to approve a command: shown as a live "ask" row, which is never stored. */
const commandAsk = (approvalId: string, messageId: string, command: string): AgentEvent =>
  ({ type: "command_ask", approvalId, messageId, command, toolName: "Command" }) as unknown as AgentEvent;
const commandStarted = (messageId: string, commandId: string, command: string): AgentEvent =>
  ({ type: "command_started", messageId, commandId, command }) as unknown as AgentEvent;

const LISTED_TWICE = /message "same" is listed more than once; nothing was written\./;
const FOREIGN = /message "shared" belongs to another session; nothing was written\./;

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
      assert.equal(store.upsertUiMessagesIncremental(patched, { ...summaryOf(patched), messagesCount: 4 }, 2, new Set(["w"])), true);
      store.appendUiSessionTail(patched, { ...summaryOf(patched), messagesCount: 4 }, 2);
      assert.deepEqual(rows(store, "S"), ["0:x=text of x", "1:y=text of y", "2:z=Z3", "3:w=W3"]);
    } finally {
      store.close();
    }
  });

  await runCase("a rename while a run waits on an approval request is stored, and the request stays shown, is decided, then replaced by its command", () => {
    const typed = (messages: ChatMessage[]) => messages.map((message) => `${message.type}:${message.content}`);
    const store = openStore();
    try {
      const service = new UIHistoryService({ store });
      service.recordEvent("S", userInput("u1", "question"));
      service.flush("S");
      service.recordEvent("S", commandAsk("ap-1", "m-ask", "ls -la"));
      assert.deepEqual(capturingWarnings(() => service.renameSession("S", "Renamed")), []);
      assert.equal(store.loadUiSession("S")!.title, "Renamed");
      assert.equal(service.getAllSessionSummaries().find((summary) => summary.id === "S")?.title, "Renamed");
      assert.deepEqual(
        typed(service.getMessagePage("S")!.entries.map((entry) => entry.message)),
        ["text:question", "ask:ls -la"],
        "the request is still shown",
      );
      assert.equal(service.recordFeedbackDecision("ap-1", "allow")?.type, "UPDATE_MESSAGE", "and decided");
      service.recordEvent("S", commandStarted("m-ask", "cmd-1", "ls -la"));
      service.flush("S");
      assert.deepEqual(typed(store.loadUiSession("S")!.messages), ["text:question", "command:ls -la"]);
      assert.equal(store.loadUiSession("S")!.title, "Renamed", "later saves keep the rename");
    } finally {
      store.close();
    }
  });

  await runCase("a branch is stored under its own id, with its own message ids", () => {
    const store = openStore();
    try {
      save(store, uiSession("S", [uiMessage("s1", "question", { backendMessageId: "bs1" })]));
      const service = new UIHistoryService({ store });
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
