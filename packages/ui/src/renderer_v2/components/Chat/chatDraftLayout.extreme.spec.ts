/**
 * Extreme tests for the message being written: it belongs to its chat and survives whatever happens to the panel that
 * shows it.
 *
 * What is lost in a remount (the content of an editable element, its caret, the focus) needs a real page, so the cases
 * run the real workspace, chat panel and AppStore inside a Chromium renderer (Electron), with only the preload API
 * replaced.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "../../../../../..");
const electronBin = path.join(repoRoot, "node_modules/.bin/electron");
const esbuildBin = path.join(repoRoot, "node_modules/.bin/esbuild");

if (!fs.existsSync(electronBin)) {
  console.log("SKIP chat draft layout tests (electron binary unavailable)");
  process.exit(0);
}

const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "gyshell-chat-draft-"));
// Written next to the component so esbuild resolves the workspace node_modules.
const entryPath = path.join(here, `__chatDraftEntry.${process.pid}.tsx`);
fs.writeFileSync(
  entryPath,
  [
    `import * as React from "react";`,
    `import { createRoot } from "react-dom/client";`,
    `import { AppStore } from "../../stores/AppStore";`,
    `import { LayoutWorkspace } from "../Layout/LayoutWorkspace";`,
    `(globalThis as any).ChatDraftModule = { React, createRoot, AppStore, LayoutWorkspace };`,
  ].join("\n"),
);
const bundle = spawnSync(
  esbuildBin,
  [
    entryPath,
    "--bundle",
    "--format=iife",
    `--outfile=${path.join(workDir, "chatDraft.js")}`,
    "--loader:.css=text",
    "--loader:.scss=text",
    "--loader:.svg=text",
    "--loader:.png=dataurl",
    "--loader:.mjs=js",
    '--define:process.env.NODE_ENV="production"',
    '--define:import.meta.url="https://gyshell.invalid/"',
    "--jsx=automatic",
  ],
  { cwd: repoRoot, encoding: "utf8" },
);
fs.rmSync(entryPath, { force: true });
if (bundle.status !== 0) {
  console.error("FAIL could not bundle the workspace");
  console.error(bundle.stderr || bundle.stdout);
  process.exit(1);
}

const harness = () => {
  const { React, createRoot, AppStore, LayoutWorkspace } = (window as any).ChatDraftModule;
  const wait = (ms = 60) => new Promise((resolve) => setTimeout(resolve, ms));

  /** Every call the workspace makes is answered; `answers` are the ones that matter. */
  const sent: any[] = [];
  let storeImage: () => Promise<any> = async () => ({ attachmentId: "stored-1" });
  const answers: Record<string, any> = {
    "agent.startTask": async (sessionId: string, input: any) => void sent.push({ sessionId, text: input?.text ?? input, images: input?.images?.length ?? 0 }),
    "agent.getSessionMetadata": async (id: string) => ({ metadata: { id, title: id, messagesCount: 0 } }),
    "agent.getAllChatHistory": async () => [],
    "agent.listSessionSummaries": async () => [],
    "agent.getUiMessages": async () => [],
    "terminal.list": async () => ({ terminals: [] }),
    "terminal.getBufferDelta": async () => ({ data: "", offset: 0 }),
    "terminal.getActivities": async () => ({ activities: [] }),
    "terminal.getSessionBoundaries": async () => ({ boundaries: [] }),
    "terminal.attachOutputConsumer": async () => ({ data: "", offset: 0 }),
    "system.saveImageAttachment": () => storeImage(),
    "windowing.showTab": async () => ({ ok: false }),
    "windowing.collectChatDrafts": async () => [],
    "windowing.updateTabOwnership": async () => ({ ok: true, registered: true }),
  };
  (window as any).gyshell = new Proxy(
    {},
    {
      get: (_target, group: string) =>
        group === "system" ? new Proxy({ platform: "darwin" } as any, { get: (own, name: string) => own[name] ?? answers[`system.${name}`] ?? (async () => undefined) })
        : new Proxy({}, { get: (_own, name: string) => answers[`${group}.${name}`] ?? (/^on[A-Z]/.test(name) ? () => () => undefined : async () => undefined) }),
    },
  );

  let root: any = null;
  let store: any = null;
  /** A window whose only panel shows these chats, with two terminals that have no panel. */
  const setUp = async (chats = ["one", "two"]) => {
    root?.unmount();
    sent.length = 0;
    storeImage = async () => ({ attachmentId: "stored-1" });
    store = new AppStore();
    chats.forEach((id) => store.chat.ensureSession(id, `Chat ${id}`));
    store.chat.sessions.filter((session: any) => !chats.includes(session.id)).forEach((session: any) => store.chat.closeSession(session.id));
    store.chat.sessions.forEach((session: any) => { session.hasLoadedMessagePage = true; });
    store.chat.sessionInventoryHydrated = true;
    store.chat.setActiveSession(chats[0]);
    store.reconcileTerminalTabs({ terminals: ["t1", "t2"].map((id) => ({ id, title: id, type: "local", cols: 80, rows: 24, runtimeState: "ready" })) });
    store.isBootstrapped = true;
    store.layout.isReady = true;
    store.layout.setViewport(1600, 900);
    store.layout.ensurePrimaryPanelForKind("chat");
    for (const node of [...store.layout.panelNodes]) if (node.panel.kind !== "chat") store.layout.removePanel(node.panel.id);
    root = createRoot(document.getElementById("root")!);
    root.render(React.createElement(LayoutWorkspace, { store }));
    await wait(150);
    store.layout.setPanelActiveTab(chatPanel(), chats[0]);
    await wait();
  };
  const chatPanel = (): string => store.layout.getPrimaryPanelId("chat");
  const kinds = () => store.layout.panelNodes.map((node: any) => node.panel.kind).join();
  const editor = () => document.querySelector<HTMLElement>(".rich-input-editor")!;
  const text = () => editor().innerText.replace(/\uFEFF/g, "");
  const images = () => document.querySelectorAll(".rich-input-image-chip").length;
  const write = async (value: string) => {
    editor().focus();
    document.execCommand("insertText", false, value);
    await wait(10);
  };
  const moveCaret = async (steps: number) => {
    for (let index = 0; index < Math.abs(steps); index += 1) getSelection()!.modify("move", steps < 0 ? "backward" : "forward", "character");
    await wait(10);
  };
  const press = (key: string) => editor().dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
  /** What a typed letter does now: it goes where the caret is, if the composer has the keyboard. */
  const typeHere = async (letter: string) => {
    const has = document.activeElement === editor();
    if (has) document.execCommand("insertText", false, letter);
    await wait(10);
    return has ? text() : `(the keyboard is in ${document.activeElement?.className || document.activeElement?.tagName})`;
  };
  const png = async (name: string) => {
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = 4;
    canvas.getContext("2d")!.fillRect(0, 0, 4, 4);
    const blob: Blob = await new Promise((resolve) => canvas.toBlob((value) => resolve(value!), "image/png"));
    return new File([blob], name, { type: "image/png" });
  };
  const paste = (files: File[]) => {
    const data = new DataTransfer();
    files.forEach((file) => data.items.add(file));
    editor().dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }));
  };
  const mention = "[MENTION_SKILL:#deploy#]";

  (window as any).__cases = {
    async openingATerminalWithoutFocus() {
      await setUp();
      await write("hello big  world");
      await moveCaret(-5);
      const before = editor();
      const outcome = await store.openTab("terminal", "t1", { focus: false });
      await wait();
      return { outcome, kinds: kinds(), remounted: editor() !== before, text: text(), typed: await typeHere("X") };
    },
    async openingATerminalWithFocus() {
      await setUp();
      await write("for later");
      await store.openTab("terminal", "t1");
      await wait(200);
      const terminalHasIt = !!document.activeElement?.closest(".panel-terminal");
      await store.openTab("chat", "one");
      await wait();
      return { terminalHasIt, text: text(), typed: await typeHere("!") };
    },
    async everythingInIt() {
      await setUp();
      store.chat.getSessionById("one").draft.replace({ text: `see ${mention} and` });
      editor().focus();
      getSelection()!.selectAllChildren(editor());
      getSelection()!.collapseToEnd();
      await write("  \u00A0two lines");
      document.execCommand("insertLineBreak");
      await write("<b>&amp;");
      paste([await png("a.png"), await png("b.png")]);
      await wait(120);
      const shape = () => ({ text: text(), mentions: [...editor().querySelectorAll<HTMLElement>(".mention-tag")].map((tag) => `${tag.dataset.type}:${tag.dataset.name}:${tag.contentEditable}`), images: images(), sendable: store.chat.getSessionById("one").draft.body.text });
      const before = shape();
      const results: unknown[] = [];
      // a panel from the rail, the panel moved to the other side, both gone again
      const list = store.layout.ensurePrimaryPanelForKind("listPanel");
      await wait();
      results.push(shape());
      store.layout.swapPanels(chatPanel(), list);
      await wait();
      results.push(shape());
      store.layout.removePanel(list);
      await wait();
      results.push(shape());
      return { before, same: results.map((entry) => JSON.stringify(entry) === JSON.stringify(before)) };
    },
    async panelKeepsTheKeyboard() {
      await setUp();
      const panel = () => document.querySelector<HTMLElement>(".panel-chat")!;
      panel().focus();
      store.layout.ensurePrimaryPanelForKind("listPanel");
      await wait();
      const inPanel = document.activeElement === panel();
      // a keyboard that was elsewhere is left alone
      const other = document.body.appendChild(document.createElement("textarea"));
      other.focus();
      store.layout.removePanel(store.layout.getPrimaryPanelId("listPanel"));
      await wait();
      const leftAlone = document.activeElement === other;
      other.remove();
      return { inPanel, leftAlone };
    },
    async shownChatsAreLoaded() {
      const unload = (...ids: string[]) => ids.forEach((id) => { store.chat.getSessionById(id).hasLoadedMessagePage = false; });
      const loaded = () => store.chat.sessions.filter((session: any) => session.hasLoadedMessagePage).map((session: any) => session.id);
      const panels = () => store.layout.getPanelIdsByKind("chat");
      const shown = () => panels().map((id: string) => store.layout.getPanelActiveTabId(id));
      await setUp(["one", "two", "three"]);
      store.layout.setPanelActiveTab(chatPanel(), "three");
      await wait();
      unload("one", "two");
      store.chat.closeSession("three");
      await wait();
      const lastClosed = { shown: shown(), loaded: loaded() };

      await setUp(["one", "two", "three"]);
      unload("two", "three");
      store.layout.splitTabToDirection({ kind: "chat", tabId: "one", sourcePanelId: chatPanel() }, chatPanel(), "right");
      await wait(150);
      const movedAway = { shown: shown().sort(), loaded: loaded() };

      // closed again before its messages are there
      await setUp(["one", "two", "three"]);
      store.layout.setPanelActiveTab(chatPanel(), "three");
      await wait();
      unload("one", "two");
      const quick = answers["agent.getSessionMetadata"];
      answers["agent.getSessionMetadata"] = async (id: string) => { await wait(100); return quick(id); };
      store.chat.closeSession("three");
      await wait(20);
      store.chat.closeSession("two");
      await wait(400);
      answers["agent.getSessionMetadata"] = quick;
      return { lastClosed, movedAway, closedWhileLoading: store.chat.sessions.map((session: any) => session.id) };
    },
    async eachChatHasItsOwn() {
      await setUp();
      await write("for one");
      await moveCaret(-3);
      store.layout.setPanelActiveTab(chatPanel(), "two");
      await wait();
      const two = text();
      await write("for two");
      store.layout.setPanelActiveTab(chatPanel(), "one");
      await wait();
      const one = await typeHere("X");
      press("Enter");
      await wait();
      store.layout.setPanelActiveTab(chatPanel(), "two");
      await wait();
      return { two, one, sent: [...sent], twoAfter: text() };
    },
    async sentOnce() {
      await setUp();
      let finish: (value: any) => void = () => undefined;
      storeImage = () => new Promise((resolve) => { finish = resolve; });
      await write("with an image");
      paste([await png("a.png")]);
      await wait(120);
      press("Enter");
      press("Enter");
      const atOnce = { text: text(), empty: store.chat.getSessionById("one").draft.isEmpty };
      await wait(10);
      // the panel is built anew while the image is uploaded
      store.layout.ensurePrimaryPanelForKind("listPanel");
      await wait();
      const uploading = { text: text(), images: images(), sent: sent.length };
      await write("next");
      finish({ attachmentId: "stored-1" });
      await wait();
      return { atOnce, uploading, sent: [...sent], after: text(), images: images() };
    },
    async failedSend() {
      await setUp();
      let fail: (error: Error) => void = () => undefined;
      storeImage = () => new Promise((_resolve, reject) => { fail = reject; });
      await write("does not go");
      paste([await png("a.png")]);
      await wait(120);
      press("Enter");
      await wait(10);
      store.layout.setPanelActiveTab(chatPanel(), "two");
      await wait();
      await write("other chat");
      const error = console.error;
      console.error = () => undefined;
      fail(new Error("disk full"));
      await wait();
      console.error = error;
      const two = { text: text(), images: images() };
      store.layout.setPanelActiveTab(chatPanel(), "one");
      await wait();
      return { sent: sent.length, two, one: { text: text(), images: images(), why: document.querySelector<HTMLElement>(".chat-draft-status")?.innerText.trim() } };
    },
    async enterRightAfterAnImage() {
      await setUp();
      const status = () => [...document.querySelectorAll(".chat-draft-status")].map((line) => `${line.getAttribute("role")}: ${(line as HTMLElement).innerText.trim()}`);
      const file = await png("a.png");
      let finish: () => void = () => undefined;
      const read = file.arrayBuffer.bind(file);
      Object.defineProperty(file, "arrayBuffer", { value: () => new Promise((resolve) => { finish = () => resolve(read()); }) });
      await write("look at this");
      paste([file]);
      press("Enter");
      press("Enter");
      await wait();
      const waiting = { text: text(), images: images(), status: status(), sent: sent.length };
      await write("next");
      finish();
      await wait(150);
      const done = { text: text(), images: images(), status: status(), sent: [...sent] };
      const broken = await png("broken.png");
      Object.defineProperty(broken, "arrayBuffer", { value: async () => { throw new Error("no longer there"); } });
      paste([broken]);
      const { error } = console;
      console.error = () => undefined;
      press("Enter");
      await wait();
      console.error = error;
      const failed = { text: text(), images: images(), status: status(), sent: sent.length };
      document.querySelector<HTMLElement>(".rich-input-image-remove")!.click();
      await wait();
      press("Enter");
      await wait();
      return { waiting, done, failed, after: { status: status(), sent: sent.slice(1) } };
    },
    async imageArrivesLate() {
      await setUp();
      paste([await png("late.png")]);
      store.layout.setPanelActiveTab(chatPanel(), "two");
      await wait(150);
      const two = images();
      store.layout.setPanelActiveTab(chatPanel(), "one");
      await wait();
      return { two, one: images() };
    },
    async deletedAndClosed() {
      await setUp(["one", "two", "three"]);
      await write("secret");
      store.layout.setPanelActiveTab(chatPanel(), "two");
      await wait();
      await write("closed");
      await store.chat.deleteChatSessions(["one"]);
      store.chat.closeSession("two");
      await wait();
      const third = text();
      store.chat.ensureSession("one", "again");
      store.chat.ensureSession("two", "again");
      return { third, one: store.chat.getSessionById("one").draft.isEmpty, two: store.chat.getSessionById("two").draft.isEmpty };
    },
    async queueMode() {
      await setUp();
      store.chat.setQueueMode("one", true);
      await wait();
      await write("queued");
      press("Enter");
      press("Enter");
      await wait();
      const queue = () => store.chat.queue.getQueue("one").map((item: any) => item.content);
      const queued = { queue: queue(), text: text() };
      store.layout.ensurePrimaryPanelForKind("listPanel");
      await wait();
      return { queued, afterRemount: { queue: queue(), text: text() } };
    },
  };
};

fs.writeFileSync(
  path.join(workDir, "harness.html"),
  `<!doctype html><html><head><meta charset="utf-8"><style>
    .rich-input-editor { white-space: pre-wrap; min-height: 20px; } .mention-tag { display: inline-block; }
    #root { width: 1200px; height: 800px; }
  </style></head><body><div id="root"></div><script>var __name = (value) => value;</script><script src="./chatDraft.js"></script><script>(${harness.toString()})()</script></body></html>`,
);
fs.writeFileSync(
  path.join(workDir, "main.js"),
  `
const { app, BrowserWindow } = require("electron");
const path = require("path");
app.disableHardwareAcceleration();
app.commandLine.appendSwitch("no-sandbox");
app.whenReady().then(async () => {
  const win = new BrowserWindow({ show: false, width: 1200, height: 900,
    webPreferences: { contextIsolation: true, nodeIntegration: false, backgroundThrottling: false } });
  const errors = [];
  win.webContents.on("console-message", (_e, level, message) => { if (level >= 3) errors.push(message); });
  // a case that never ends is a failure, not a hanging run
  setTimeout(() => { console.error("the cases did not end"); app.exit(1); }, 60000).unref();
  await win.loadFile(path.join(__dirname, "harness.html"));
  // the window is hidden: without this the page never has the focus, and no focus event fires
  win.webContents.debugger.attach();
  await win.webContents.debugger.sendCommand("Emulation.setFocusEmulationEnabled", { enabled: true });
  const out = await win.webContents.executeJavaScript(\`(async () => {
    const results = {};
    for (const [name, fn] of Object.entries(window.__cases)) {
      try { results[name] = { ok: true, value: await fn() }; }
      catch (error) { results[name] = { ok: false, error: String(error && error.stack || error) }; }
    }
    return JSON.stringify(results);
  })()\`);
  console.log("__RESULT__" + JSON.stringify({ results: JSON.parse(out), errors }));
  app.exit(0);
});
`,
);
fs.writeFileSync(
  path.join(workDir, "package.json"),
  JSON.stringify({ name: "chat-draft-harness", main: "main.js" }),
);

const { ELECTRON_RUN_AS_NODE: _asNode, ...env } = process.env;
const run = spawnSync(electronBin, [workDir], {
  cwd: repoRoot,
  encoding: "utf8",
  env: { ...env, ELECTRON_DISABLE_SECURITY_WARNINGS: "1" },
});
fs.rmSync(workDir, { recursive: true, force: true });
const marker = (run.stdout || "").split("__RESULT__")[1];
if (!marker) {
  console.error("FAIL harness produced no result");
  console.error(run.stdout);
  console.error(run.stderr);
  process.exit(1);
}
const { results, errors } = JSON.parse(marker.trim());

let failures = 0;
const check = (caseName: string, name: string, expected: unknown): void => {
  const entry = results[caseName];
  try {
    if (!entry?.ok) throw new Error(entry?.error ?? "the case did not run");
    assert.deepEqual(entry.value, expected);
    console.log(`PASS ${name}`);
  } catch (error) {
    failures += 1;
    console.error(`FAIL ${name}`);
    console.error(error instanceof Error ? error.message : error);
  }
};

check("openingATerminalWithoutFocus", "a terminal panel opened next to the only chat leaves draft, caret and keyboard where they were", {
  outcome: "here",
  kinds: "chat,terminal",
  remounted: true,
  text: "hello big  world",
  typed: "hello big  Xworld",
});
check("openingATerminalWithFocus", "a terminal opened to work in takes the keyboard, and the draft is there when the user comes back", {
  terminalHasIt: true,
  text: "for later",
  typed: "for later!",
});
// a no-break space stays one in the composer and is sent as a plain one
const everything = "see @deploy and  \u00A0two lines\n<b>&amp;";
check("everythingInIt", "mentions, white space, line breaks and images survive a new panel, a moved one and a closed one", {
  before: {
    text: everything,
    mentions: ["skill:deploy:false"],
    images: 2,
    sendable: everything
      .replace("@deploy", "[MENTION_SKILL:#deploy#]")
      .replace("\u00A0", " "),
  },
  same: [true, true, true],
});
check("panelKeepsTheKeyboard", "a rebuilt panel keeps the keyboard it had, and takes it from nobody", {
  inPanel: true,
  leftAlone: true,
});
check("shownChatsAreLoaded", "a chat that comes to the front has its messages, and one closed meanwhile stays closed", {
  lastClosed: { shown: ["two"], loaded: ["two"] },
  movedAway: { shown: ["one", "two"], loaded: ["one", "two"] },
  closedWhileLoading: ["one"],
});
check("eachChatHasItsOwn", "every chat has its own draft and caret, and only the shown one is sent", {
  two: "",
  one: "for Xone",
  sent: [{ sessionId: "one", text: "for Xone", images: 0 }],
  twoAfter: "for two",
});
check("sentOnce", "a message is sent once, however often Enter is pressed and the panel rebuilt, and does not come back", {
  atOnce: { text: "", empty: true },
  uploading: { text: "", images: 0, sent: 0 },
  sent: [{ sessionId: "one", text: "with an image", images: 1 }],
  after: "next",
  images: 0,
});
check("failedSend", "a message that could not be sent is back in its own chat, whichever is shown", {
  sent: 0,
  two: { text: "other chat", images: 0 },
  one: { text: "does not go", images: 1, why: "Not sent: “a.png” could not be stored (disk full)." },
});
check("enterRightAfterAnImage", "a message waits for an image pasted right before Enter, says so, and stays when the image fails", {
  waiting: { text: "", images: 0, status: ["status: Sending as soon as the images are ready..."], sent: 0 },
  done: { text: "next", images: 0, status: [], sent: [{ sessionId: "one", text: "look at this", images: 1 }] },
  failed: {
    text: "next",
    images: 1,
    status: ["alert: Not sent: “broken.png” could not be read (no longer there). Remove it or attach it again."],
    sent: 1,
  },
  after: { status: [], sent: [{ sessionId: "one", text: "next", images: 0 }] },
});
check("imageArrivesLate", "an image that is ready after the chat was left is in the draft it was pasted into", {
  two: 0,
  one: 1,
});
check("deletedAndClosed", "the draft of a deleted or closed chat is gone", {
  third: "",
  one: true,
  two: true,
});
check("queueMode", "a message added to the queue is added once and leaves the draft", {
  queued: { queue: ["queued"], text: "" },
  afterRemount: { queue: ["queued"], text: "" },
});

if (errors.length > 0) {
  console.error(`Renderer reported ${errors.length} error(s):`);
  errors.forEach((message: string) => console.error(`  ${message}`));
  failures += 1;
}
if (failures > 0) {
  console.error(`${failures} chat draft layout test(s) failed.`);
  process.exit(1);
}
console.log("All chat draft layout extreme tests passed.");
