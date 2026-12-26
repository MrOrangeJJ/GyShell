import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { AgentService_v2 } from "../AgentService_v2";
import { ChatHistoryService } from "../ChatHistoryService";
import { UIHistoryService } from "../UIHistoryService";
import { HistorySqliteStore } from "./HistorySqliteStore";
import { buildHistoryExport, projectUiMessagesForExport } from "./historyExport";
import type { StoredChatMessageRecord } from "./historyTypes";
import type { ChatMessage } from "../../types/ui-chat";

// The history export (never opaque provider payloads or credentials): one builder for the save dialog and
// both gateway bridges. Three kinds of material are planted and checked separately: readable content must stay
// (exactly once), provider-opaque material must go, and an error row's diagnostics (the provider's raw error body,
// a stack trace, a fake API key) must not leave the chat view, which itself still shows them.

const runCase = async (name: string, fn: () => Promise<void> | void): Promise<void> => {
  await fn();
  console.log(`PASS ${name}`);
};

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "gyshell-history-export-"));
process.on("exit", () => fs.rmSync(tempRoot, { recursive: true, force: true }));
let counter = 0;

const SIGNATURE = "OPAQUE-SIGNATURE";
const ENCRYPTED = "OPAQUE-ENCRYPTED";
const REDACTED_DATA = "OPAQUE-REDACTED-DATA";
const DETAIL_DATA = "OPAQUE-DETAIL-DATA";
const THOUGHT_SIGNATURE = "OPAQUE-THOUGHT-SIGNATURE";
const RAW_DEBUG = "DEBUG-RAW-RESPONSE";
const OPAQUE = [SIGNATURE, ENCRYPTED, REDACTED_DATA, DETAIL_DATA, THOUGHT_SIGNATURE];

const DIAGNOSTIC = "DIAGNOSTIC-PROVIDER-BODY";
const FAKE_KEY = "sk-FAKE-KEY-FOR-THE-EXPORT-SPEC";
const DIAGNOSTICS = [DIAGNOSTIC, FAKE_KEY];

const BACKEND_READABLE = [
  "READABLE-BE-USER",
  "READABLE-BE-THINKING",
  "READABLE-BE-STANDARD-REASONING",
  "READABLE-BE-SUMMARY",
  "READABLE-BE-DETAIL",
  "READABLE-BE-ANSWER",
  "READABLE-BE-TOOL-SIGNATURE",
  "READABLE-BE-REASONING-CONTENT",
];
const UI_READABLE = ["READABLE-UI-USER", "READABLE-UI-ANSWER", "READABLE-UI-ERROR"];

const occurrences = (text: string, needle: string): number => text.split(needle).length - 1;
const serialize = (value: unknown): string =>
  JSON.stringify(value, (_key, entry) => (entry instanceof Map ? { __map: Array.from(entry) } : entry));

const humanRow = (id: string, text: string): StoredChatMessageRecord => ({
  id,
  type: "human",
  data: { type: "human", data: { content: text, additional_kwargs: { _gyshellMessageId: id } } },
});

/** An assistant row with every kind of inline native material older rows or debug payloads may hold. */
const answerRow = (id: string): StoredChatMessageRecord => ({
  id,
  type: "ai",
  data: {
    type: "ai",
    data: {
      content: [
        { type: "thinking", thinking: "READABLE-BE-THINKING", signature: SIGNATURE },
        { type: "reasoning", reasoning: "READABLE-BE-STANDARD-REASONING", signature: SIGNATURE, extras: { data: DETAIL_DATA } },
        { type: "redacted_thinking", data: REDACTED_DATA },
        { type: "web_search_result", title: "result", encrypted_content: ENCRYPTED },
        { type: "text", text: "READABLE-BE-ANSWER", thoughtSignature: THOUGHT_SIGNATURE },
      ],
      tool_calls: [{ id: "call-1", name: "edit", args: { signature: "READABLE-BE-TOOL-SIGNATURE" }, type: "tool_call" }],
      invalid_tool_calls: [],
      additional_kwargs: {
        _gyshellMessageId: id,
        reasoning_content: "READABLE-BE-REASONING-CONTENT",
        reasoning: {
          type: "reasoning",
          id: "rs_1",
          summary: [{ type: "summary_text", text: "READABLE-BE-SUMMARY" }],
          encrypted_content: ENCRYPTED,
          nested: { signature: SIGNATURE },
        },
        reasoning_details: [
          { type: "reasoning.text", text: "READABLE-BE-DETAIL", signature: SIGNATURE },
          { type: "reasoning.encrypted", data: DETAIL_DATA },
        ],
        __raw_response: { body: RAW_DEBUG, output: [{ type: "reasoning", encrypted_content: ENCRYPTED }] },
      },
      response_metadata: {},
    },
  },
});

interface Stack {
  store: HistorySqliteStore;
  uiHistory: UIHistoryService;
  agent: AgentService_v2;
  sessionId: string;
}

const createStack = (options: { debugMode: boolean; withUi?: boolean }): Stack => {
  counter += 1;
  const dir = path.join(tempRoot, `stack-${counter}`);
  fs.mkdirSync(dir, { recursive: true });
  const store = new HistorySqliteStore({ filePath: path.join(dir, "history.sqlite3") });
  const chatHistory = new ChatHistoryService({ store });
  const uiHistory = new UIHistoryService({ store });
  const agent = new AgentService_v2(
    { setRawEventPublisher: () => {}, getAllTerminals: () => [], getRecentOutput: () => "" } as any,
    {} as any,
    { getActiveTools: () => [], isMcpToolName: () => false } as any,
    { reload: async () => {}, getEnabledSkills: async () => [] } as any,
    { getMemorySnapshot: async () => ({ enabled: false, filePath: "", content: "" }) } as any,
    uiHistory,
    chatHistory,
  );
  (agent as any).core.settings.current = { memory: { enabled: false }, debugMode: options.debugMode };
  const sessionId = `export-session-${counter}`;
  store.saveChatSession({
    id: sessionId,
    title: "Stored title",
    messages: [humanRow("be-user", "READABLE-BE-USER"), answerRow("be-answer")],
    lastCheckpointOffset: 0,
    createdAt: 1000,
    updatedAt: 2000,
  });
  if (options.withUi !== false) {
    uiHistory.recordEvent(sessionId, { type: "user_input", content: "READABLE-UI-USER" } as any);
    uiHistory.recordEvent(sessionId, { type: "say", content: "READABLE-UI-ANSWER", messageId: "be-answer" } as any);
    uiHistory.recordEvent(sessionId, {
      type: "error",
      message: "READABLE-UI-ERROR",
      details: `Provider Error:\n${JSON.stringify({ error: DIAGNOSTIC, apiKey: FAKE_KEY, encrypted_content: ENCRYPTED })}\n\nStack Trace:\nError: ${DIAGNOSTIC}`,
    } as any);
    uiHistory.recordEvent(sessionId, { type: "done" } as any);
    uiHistory.flush(sessionId);
  }
  return { store, uiHistory, agent, sessionId };
};

const run = async (): Promise<void> => {
  for (const debugMode of [false, true]) {
    await runCase(`detailed export: readable content stays once, opaque material and diagnostics go (debug mode ${debugMode ? "on" : "off"})`, () => {
      const s = createStack({ debugMode });
      const storedBefore = serialize(s.store.loadChatSession(s.sessionId));
      const uiBefore = serialize(s.uiHistory.getMessages(s.sessionId));
      const exported = s.agent.exportHistory(s.sessionId, "detailed");
      assert.ok(exported && exported.mode === "detailed");
      const frontend = serialize(exported.frontendMessages);
      const backend = serialize(exported.backendMessages);
      const whole = serialize(exported);

      for (const readable of BACKEND_READABLE) assert.equal(occurrences(backend, readable), 1, `backend: ${readable}`);
      for (const readable of UI_READABLE) assert.equal(occurrences(frontend, readable), 1, `frontend: ${readable}`);
      for (const opaque of OPAQUE) assert.equal(whole.includes(opaque), false, `opaque: ${opaque}`);
      for (const diagnostic of DIAGNOSTICS) assert.equal(whole.includes(diagnostic), false, `diagnostic: ${diagnostic}`);
      assert.equal(backend.includes(RAW_DEBUG), debugMode, "the debug payload follows debug mode");
      assert.equal(frontend.includes(RAW_DEBUG), false);

      const error = exported.frontendMessages.find((message) => message.type === "error");
      assert.ok(error, "the error row is exported");
      assert.equal(error.content, "READABLE-UI-ERROR");
      assert.equal(error.metadata !== undefined && "details" in error.metadata, false, "the details field is gone, not emptied");
      assert.deepEqual(
        exported.frontendMessages.map((message) => [message.role, message.type]),
        [["user", "text"], ["assistant", "text"], ["system", "error"]],
      );
      assert.deepEqual(exported.backendMessages.map((message) => message.messageId), ["be-user", "be-answer"]);
      assert.equal(exported.sessionId, s.sessionId);
      assert.equal(exported.createdAt, new Date(1000).toISOString());
      assert.equal(exported.updatedAt, new Date(2000).toISOString());
      assert.equal(exported.lastCheckpointOffset, 0);

      // controls: the material was really there, and neither copy changed
      assert.equal(serialize(s.store.loadChatSession(s.sessionId)), storedBefore, "the stored transcript is unchanged");
      assert.equal(serialize(s.uiHistory.getMessages(s.sessionId)), uiBefore, "the chat view is unchanged");
      for (const opaque of OPAQUE) assert.ok(storedBefore.includes(opaque), `control: stored ${opaque}`);
      for (const diagnostic of DIAGNOSTICS) assert.ok(uiBefore.includes(diagnostic), `control: the chat view shows ${diagnostic}`);
    });
  }

  await runCase("simple export: the Markdown holds user and assistant text only", () => {
    const s = createStack({ debugMode: true });
    const exported = s.agent.exportHistory(s.sessionId, "simple");
    assert.ok(exported && exported.mode === "simple");
    assert.equal(exported.sessionId, s.sessionId);
    assert.ok(exported.content.startsWith(`# ${exported.title}\n`));
    assert.equal(occurrences(exported.content, "READABLE-UI-USER"), 1 + occurrences(exported.title, "READABLE-UI-USER"));
    assert.equal(occurrences(exported.content, "READABLE-UI-ANSWER"), 1);
    assert.equal(exported.content.includes("READABLE-UI-ERROR"), false, "error rows are not part of the Markdown");
    for (const secret of [...OPAQUE, ...DIAGNOSTICS, RAW_DEBUG]) assert.equal(serialize(exported).includes(secret), false, secret);
  });

  await runCase("the chat view's title wins; without chat view history the stored title and no rows", () => {
    const withUi = createStack({ debugMode: false });
    const uiTitle = withUi.uiHistory.getSession(withUi.sessionId)!.title;
    assert.notEqual(uiTitle, "Stored title");
    assert.equal(withUi.agent.exportHistory(withUi.sessionId, "detailed")!.title, uiTitle);

    const bare = createStack({ debugMode: false, withUi: false });
    assert.equal(bare.uiHistory.getSession(bare.sessionId), null);
    const detailed = bare.agent.exportHistory(bare.sessionId, "detailed");
    assert.ok(detailed && detailed.mode === "detailed");
    assert.equal(detailed.title, "Stored title");
    assert.deepEqual(detailed.frontendMessages, []);
    assert.equal(detailed.backendMessages.length, 2);
    const simple = bare.agent.exportHistory(bare.sessionId, "simple");
    assert.ok(simple && simple.mode === "simple");
    assert.ok(simple.content.startsWith("# Stored title\n"));
  });

  await runCase("an unknown mode is the detailed export; a missing or malformed session is null", () => {
    const s = createStack({ debugMode: false });
    const exported = s.agent.exportHistory(s.sessionId, "verbose" as any);
    assert.ok(exported);
    assert.equal(exported.mode, "detailed");
    assert.ok("backendMessages" in exported);
    assert.equal(s.agent.exportHistory("missing-session", "detailed"), null);
    assert.equal(s.agent.exportHistory("", "simple"), null);
    assert.equal(s.agent.exportHistory(42 as any, "detailed"), null);
  });

  await runCase("the builder projects what it is given and changes none of it", () => {
    const storedSession = {
      id: "s",
      title: "t",
      messages: [answerRow("a")],
      lastCheckpointOffset: 3,
      createdAt: 1,
      updatedAt: 2,
    };
    const uiMessages: ChatMessage[] = [
      { id: "u1", role: "system", type: "error", content: "READABLE-UI-ERROR", metadata: { details: DIAGNOSTIC, subToolLevel: "error" }, timestamp: 1 },
      { id: "u2", role: "assistant", type: "reasoning", content: "READABLE-UI-REASONING", metadata: { output: "READABLE-UI-OUTPUT" }, timestamp: 2 },
      // no chat view field holds provider-opaque material today; one that did would be projected like the transcript
      { id: "u3", role: "assistant", type: "text", content: "READABLE-UI-TEXT", metadata: { output: "o", encrypted_content: ENCRYPTED } as any, timestamp: 3 },
    ];
    const before = serialize({ storedSession, uiMessages });
    const markdownInputs: ChatMessage[][] = [];
    const exported = buildHistoryExport("detailed", {
      storedSession,
      uiSession: { id: "s", title: "", messages: uiMessages, updatedAt: 0 },
      toReadableMarkdown: (messages) => {
        markdownInputs.push(messages);
        return "";
      },
      redaction: { keepRawResponse: false },
    });
    assert.equal(serialize({ storedSession, uiMessages }), before, "the inputs are unchanged");
    assert.ok(exported.mode === "detailed");
    assert.equal(exported.title, "t", "an empty chat view title falls back to the stored one");
    assert.equal(exported.lastCheckpointOffset, 3);
    assert.deepEqual(exported.frontendMessages[0].metadata, { subToolLevel: "error" });
    assert.deepEqual(exported.frontendMessages[1], uiMessages[1], "a readable row is copied as it is");
    assert.notEqual(exported.frontendMessages[1], uiMessages[1]);
    assert.deepEqual(exported.frontendMessages[2].metadata, { output: "o" });
    assert.equal(exported.frontendMessages[2].content, "READABLE-UI-TEXT");
    assert.equal(serialize(exported).includes(RAW_DEBUG), false);
    assert.equal(markdownInputs.length, 0, "the detailed export renders no Markdown");

    buildHistoryExport("simple", {
      storedSession,
      uiSession: { id: "s", title: "ui", messages: uiMessages, updatedAt: 0 },
      toReadableMarkdown: (messages) => {
        markdownInputs.push(messages);
        return "";
      },
      redaction: { keepRawResponse: false },
    });
    assert.equal(markdownInputs.length, 1);
    assert.equal(serialize(markdownInputs[0]).includes(DIAGNOSTIC), false, "the Markdown is rendered from the projected rows");
    assert.equal(markdownInputs[0].length, 3);
    assert.equal(serialize(markdownInputs[0]).includes(ENCRYPTED), false);

    assert.deepEqual(projectUiMessagesForExport([]), []);
    const noMetadata: ChatMessage = { id: "n", role: "user", type: "text", content: "x", timestamp: 1 };
    assert.deepEqual(projectUiMessagesForExport([noMetadata]), [noMetadata]);
  });

  await runCase("every export site builds through AgentService_v2.exportHistory", () => {
    const here = path.dirname(fileURLToPath(import.meta.url));
    const sites: Array<[string, string, string, string]> = [
      // the one bridge of both runtimes (gybackend and the desktop app)
      [path.resolve(here, "../Gateway/webSocketBridges.ts"), "exportHistory: async", "getAllChatHistory", "WebSocket bridge"],
      [path.resolve(here, "../../../../electron/src/gateway/ipcHandlers/agentIpcHandlers.ts"), '"agent:exportHistory"', "\n    },", "window handler"],
    ];
    for (const [file, startMarker, endMarker, label] of sites) {
      const source = fs.readFileSync(file, "utf8");
      const start = source.indexOf(startMarker);
      assert.ok(start >= 0, `${label}: export handler found`);
      assert.equal(source.indexOf(startMarker, start + 1), -1, `${label}: one export handler`);
      const end = source.indexOf(endMarker, start + startMarker.length);
      assert.ok(end > start, `${label}: handler end found`);
      const handler = source.slice(start, end);
      assert.ok(handler.includes("exportHistory(sessionId, mode)"), `${label}: builds through exportHistory`);
      for (const forbidden of ["frontendMessages", "getSession(", "toReadableMarkdown(", "exportChatSession(", "writeFile"]) {
        assert.equal(handler.includes(forbidden), false, `${label}: no ${forbidden}`);
      }
      if (label === "window handler") assert.ok(handler.includes("saveConversationExport(exported)"), "a window's export goes to the save dialog");
    }
    const saveDialog = fs.readFileSync(path.resolve(here, "../../../../electron/src/gateway/ipcHandlers/conversationExport.ts"), "utf8");
    assert.ok(saveDialog.includes("writePrivateFileAtomic("), "the save dialog writes privately");
    for (const forbidden of ["frontendMessages", "getSession(", "toReadableMarkdown(", "exportChatSession(", "writeFile"]) {
      assert.equal(saveDialog.includes(forbidden), false, `save dialog: no ${forbidden}`);
    }
  });
};

run()
  .then(() => process.exit(0))
  .catch((error) => {
    process.stderr.write(`${error?.stack || error}\n`);
    process.exit(1);
  });
