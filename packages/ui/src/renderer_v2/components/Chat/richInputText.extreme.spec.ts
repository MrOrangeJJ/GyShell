/**
 * Extreme tests for what the composer sends: the lines a user sees in it, however they got there.
 *
 * Pasting, line breaks, deleting and undoing leave text with line feeds, breaks and blocks in mixtures that only the
 * browser's editor makes. The cases press real keys (through the debugger), paste with real paste events, and compare
 * what would be sent with the characters' places on the page, read from the layout.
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
  console.log("SKIP composer text tests (electron binary unavailable)");
  process.exit(0);
}

const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "gyshell-composer-text-"));
// Written next to the component so esbuild resolves the workspace node_modules.
const entryPath = path.join(here, `__composerTextEntry.${process.pid}.tsx`);
fs.writeFileSync(
  entryPath,
  [
    `import * as React from "react";`,
    `import { createRoot } from "react-dom/client";`,
    `import { RichInput } from "./RichInput";`,
    `import { ChatDraft } from "../../stores/ChatDraft";`,
    `import { encodeChatCiteMentionToken } from "@gyshell/shared";`,
    `(globalThis as any).ComposerModule = { React, createRoot, RichInput, ChatDraft, encodeChatCiteMentionToken };`,
  ].join("\n"),
);
const bundle = spawnSync(
  esbuildBin,
  [
    entryPath,
    "--bundle",
    "--format=iife",
    `--outfile=${path.join(workDir, "composer.js")}`,
    "--loader:.css=text",
    "--loader:.scss=text",
    "--loader:.svg=text",
    "--loader:.png=dataurl",
    '--define:process.env.NODE_ENV="production"',
    "--jsx=automatic",
  ],
  { cwd: repoRoot, encoding: "utf8" },
);
fs.rmSync(entryPath, { force: true });
if (bundle.status !== 0) {
  console.error("FAIL could not bundle the composer");
  console.error(bundle.stderr || bundle.stdout);
  process.exit(1);
}

const harness = () => {
  const { React, createRoot, RichInput, ChatDraft, encodeChatCiteMentionToken } = (window as any).ComposerModule;
  const ROW_PX = 20;
  const cite = { source: "assistant", text: "ls -la" };
  const token = encodeChatCiteMentionToken(cite);
  let handle: any = null;
  let draft: any = null;
  let sent: string[] = [];
  let readImage: () => Promise<any> = async () => ({ contentBase64: "eA==", path: "/a.png", mimeType: "image/png" });
  (window as any).gyshell = {
    system: { getPathForFile: (file: File) => `/native/${file.name}` },
    filesystem: { readFileBase64: () => readImage() },
  };
  const store = {
    terminalTabs: [{ id: "local", title: "Local", config: { type: "local" }, capabilities: { supportsFilesystem: true } }],
    getPreferredLocalTerminalId: () => "local",
    skills: [],
    settings: { tools: { skills: {} } },
    view: "main",
    i18n: { t: { chat: { draft: { unreadableImage: "unreadable" } } } },
    chat: { getAllChatHistory: async () => [] },
  };
  const root = createRoot(document.getElementById("root")!);
  const wait = (ms = 15) => new Promise((resolve) => setTimeout(resolve, ms));
  const show = async (next: any) => {
    draft = next;
    root.render(
      React.createElement(RichInput, {
        ref: (value: any) => { handle = value; },
        store,
        draft: next,
        onSend: () => {
          sent.push(next.body.text);
          void next.send(async (_message: unknown, claim: () => boolean) => void claim());
        },
      }),
    );
    await wait();
    editor().focus();
  };
  const editor = () => document.querySelector<HTMLElement>(".rich-input-editor")!;
  const fresh = async () => {
    sent = [];
    await show(new ChatDraft());
  };
  const cdp = (method: string, params: unknown) => (window as any).harnessBridge.cdp(method, params);
  const KEYS: Record<string, [string, number, string?]> = {
    Enter: ["Enter", 13, "\r"], Backspace: ["Backspace", 8], Delete: ["Delete", 46],
    ArrowLeft: ["ArrowLeft", 37], ArrowRight: ["ArrowRight", 39], ArrowUp: ["ArrowUp", 38], ArrowDown: ["ArrowDown", 40],
  };
  const COMMANDS: Record<string, string> = {
    Backspace: "deleteBackward", Delete: "deleteForward", ArrowLeft: "moveLeft", ArrowRight: "moveRight", ArrowUp: "moveUp", ArrowDown: "moveDown", Undo: "undo", Redo: "redo", SelectAll: "selectAll",
  };
  const press = async (name: string, shift = false) => {
    const [key, code, text] = KEYS[name] ?? ["z", 90];
    const command = COMMANDS[name];
    const modifiers = (shift ? 8 : 0) | (KEYS[name] ? 0 : 4);
    await cdp("Input.dispatchKeyEvent", { type: text ? "keyDown" : "rawKeyDown", key, code: key, windowsVirtualKeyCode: code, modifiers, ...(text ? { text } : {}), ...(command ? { commands: [command] } : {}) });
    await cdp("Input.dispatchKeyEvent", { type: "keyUp", key, code: key, windowsVirtualKeyCode: code, modifiers });
  };
  const type = (text: string) => cdp("Input.insertText", { text });
  const paste = (text: string) => {
    const data = new DataTransfer();
    data.setData("text/plain", text);
    editor().dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }));
  };
  const drop = (data: DataTransfer) => {
    const event = new DragEvent("drop", { bubbles: true, cancelable: true });
    Object.defineProperty(event, "dataTransfer", { value: data });
    editor().dispatchEvent(event);
  };

  /** The lines on the page, from where the layout put each character. A mention counts as its token. */
  const seen = (): string => {
    const box = editor().getBoundingClientRect();
    const rows: string[] = Array.from({ length: Math.round(box.height / ROW_PX) }, () => "");
    const put = (rect: DOMRect, text: string) => {
      const row = Math.floor((rect.top + rect.height / 2 - box.top) / ROW_PX);
      rows[row] = (rows[row] ?? "") + text;
    };
    const walk = (node: Node): void => {
      if (node instanceof HTMLElement && node.classList.contains("mention-tag")) {
        put(node.getBoundingClientRect(), node.dataset.citeToken ?? "?");
        return;
      }
      if (node.nodeType === Node.TEXT_NODE) {
        const text = node.textContent ?? "";
        for (let index = 0; index < text.length; index += 1) {
          if (text[index] === "\n" || text[index] === "\uFEFF") continue;
          const range = document.createRange();
          range.setStart(node, index);
          range.setEnd(node, index + 1);
          put(range.getBoundingClientRect(), text[index] === "\u00A0" ? " " : text[index]);
        }
        return;
      }
      node.childNodes.forEach(walk);
    };
    walk(editor());
    return rows.join("\n").replace(/^(?:[^\S\n]*\n)+/, "").trimEnd();
  };
  const both = () => ({ draft: draft.body.text, page: seen() });
  const same = () => (draft.body.text === seen() ? draft.body.text : both());

  const cases: Record<string, () => Promise<unknown>> = {
    async pastedLines() {
      const results = [];
      for (const text of ["for f in *.txt\ndo echo $f\ndone", "a\n\nb\n\n\nc", "a\r\nb\r\n\r\nc", "  indented:\n    - item", "\n\nafter empty lines\n\n"]) {
        await fresh();
        paste(text);
        results.push(same());
      }
      return results;
    },
    async pastedIntoALine() {
      await fresh();
      await type("leftright");
      for (let index = 0; index < 5; index += 1) await press("ArrowLeft");
      paste("one\n\ntwo");
      const once = same();
      paste("X\nY");
      return [once, same()];
    },
    async shiftEnter() {
      await fresh();
      await type("a");
      await press("Enter", true);
      await type("b");
      await press("Enter", true);
      await press("Enter", true);
      await type("c");
      await press("Enter", true);
      paste("d\ne");
      const text = same();
      await press("Enter");
      await wait();
      return { text, sent, after: both() };
    },
    async mentionsAtLineEdges() {
      await fresh();
      handle.insertCite(cite);
      await type("one");
      await press("Enter", true);
      await type("two ");
      handle.insertCite(cite);
      await press("Enter", true);
      handle.insertCite(cite);
      await press("Enter", true);
      await press("Enter", true);
      await type("end");
      const text = same();
      // into and after pasted lines, where the editor chooses the line itself
      paste("\nthree\nfour");
      handle.insertCite(cite);
      const after = typeof same() === "string";
      await press("ArrowUp");
      handle.insertCite(cite);
      return { text: typeof text === "string" ? text.split(token).join("<cite>") : text, after, into: typeof same() === "string" };
    },
    async undoneAndRedone() {
      await fresh();
      await type("start");
      paste("\none\ntwo");
      const pasted = same();
      await press("Undo");
      const undone = same();
      await press("Redo");
      return [pasted, undone, same()];
    },
    async anyMixture() {
      let seed = 20261227;
      const random = (limit: number) => {
        seed = (seed * 1103515245 + 12345) % 2147483648;
        return Math.floor((seed / 2147483648) * limit);
      };
      const pastes = ["x\ny", "\n", "p\n\nq\n", "  in\n    dent", "one line", "\n\nz"];
      const actions: [string, () => unknown][] = [
        ["type", () => type(["a", "bc", " d ", "e  f"][random(4)])],
        ["type", () => type("w")],
        ["break", () => press("Enter", true)],
        ["paste", () => paste(pastes[random(pastes.length)])],
        ["paste", () => paste(pastes[random(pastes.length)])],
        ["backspace", () => press("Backspace")],
        ["delete", () => press("Delete")],
        ["left", () => press("ArrowLeft")],
        ["up", () => press("ArrowUp")],
        ["down", () => press("ArrowDown")],
        ["select", async () => { await press("ArrowLeft", true); await press("ArrowUp", true); }],
        ["cite", () => handle.insertCite(cite)],
        ["undo", () => press("Undo")],
        ["redo", () => press("Redo")],
      ];
      const different: unknown[] = [];
      let compared = 0;
      for (let round = 0; round < 120 && different.length < 3; round += 1) {
        await fresh();
        const done: string[] = [];
        for (let step = 0; step < 10; step += 1) {
          const [name, act] = actions[random(actions.length)];
          await act();
          done.push(name);
          compared += 1;
          const result = both();
          if (result.draft !== result.page) {
            different.push({ done: done.join(" "), ...result, html: editor().innerHTML });
            break;
          }
        }
      }
      return { different, compared };
    },
    async undoStaysWithItsDraft() {
      const one = new ChatDraft();
      const two = new ChatDraft();
      await show(one);
      await type("hello");
      await show(two);
      await type("other");
      await show(one);
      const history = [];
      for (const key of ["Undo", "Redo", "Redo"]) {
        await press(key);
        history.push(one.body.text);
      }
      editor().focus();
      getSelection()!.selectAllChildren(editor());
      getSelection()!.collapseToEnd();
      await type("!");
      await press("Undo");
      const own = one.body.text;
      await press("Redo");
      const again = one.body.text;
      sent = [];
      await press("Enter");
      await wait();
      for (const key of ["Undo", "Redo", "Redo"]) await press(key);
      return { history, own, again, sent, afterSending: { text: one.body.text, page: seen() }, two: two.body.text, focused: document.activeElement === editor() };
    },
    async droppedOnItsDraft() {
      const one = new ChatDraft();
      const two = new ChatDraft();
      let finish: (value: any) => void = () => undefined;
      readImage = () => new Promise((resolve) => { finish = resolve; });
      const describe = (which: any) => `${which.body.text.replace(/\[MENTION_FILE:#(?:.*[/#])?([^/#]+)#\]/g, "@$1")} | ${which.images.map((image: any) => `${image.fileName}${image.reading ? " (being read)" : ""}`).join()}`;
      await show(one);
      const files = new DataTransfer();
      files.setData("application/x-gyshell-filesystem-items", JSON.stringify({ version: 1, sourceTerminalId: "local", sourceBasePath: "/base", entries: [{ name: "photo.png", path: "/base/photo.png", isDirectory: false }, { name: "notes.txt", path: "/base/notes.txt", isDirectory: false }] }));
      drop(files);
      await show(two);
      finish({ contentBase64: "eA==", path: "/base/photo.png", mimeType: "image/png" });
      await wait(60);
      const fromPanel = { one: describe(one), two: describe(two) };
      const native = new DataTransfer();
      native.items.add(new File(["x"], "shot.png", { type: "image/png" }));
      native.items.add(new File(["x"], "log.txt"));
      drop(native);
      await show(one);
      await wait(60);
      return { fromPanel, native: { one: describe(one), two: describe(two) } };
    },
  };
  (window as any).__cases = cases;
};

fs.writeFileSync(
  path.join(workDir, "harness.html"),
  `<!doctype html><html><head><meta charset="utf-8"><style>
    .rich-input-editor { white-space: pre-wrap; width: 6000px; min-height: 20px; font: 13px/20px monospace; outline: none; }
    .rich-input-image-strip { display: none; }
  </style></head><body><div id="root"></div><script>var __name = (value) => value;</script><script src="./composer.js"></script><script>(${harness.toString()})()</script></body></html>`,
);
fs.writeFileSync(
  path.join(workDir, "preload.js"),
  `const { contextBridge, ipcRenderer } = require("electron");
contextBridge.exposeInMainWorld("harnessBridge", { cdp: (method, params) => ipcRenderer.invoke("cdp", method, params) });`,
);
fs.writeFileSync(
  path.join(workDir, "main.js"),
  `
const { app, BrowserWindow, ipcMain } = require("electron");
const path = require("path");
app.disableHardwareAcceleration();
app.commandLine.appendSwitch("no-sandbox");
app.whenReady().then(async () => {
  const win = new BrowserWindow({ show: false, width: 1200, height: 900,
    webPreferences: { preload: path.join(__dirname, "preload.js"), sandbox: false, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false } });
  const errors = [];
  win.webContents.on("console-message", (_e, level, message) => { if (level >= 3) errors.push(message); });
  // a case that never ends is a failure, not a hanging run
  setTimeout(() => { console.error("the cases did not end"); app.exit(1); }, 90000).unref();
  await win.loadFile(path.join(__dirname, "harness.html"));
  win.webContents.debugger.attach();
  ipcMain.handle("cdp", (_event, method, params) => win.webContents.debugger.sendCommand(method, params));
  // the window is hidden: without this the page never has the focus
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
  JSON.stringify({ name: "composer-text-harness", main: "main.js" }),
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
    console.error(JSON.stringify(entry?.value)?.slice(0, 3000));
  }
};

// each text is what is sent; it is only reported as text when the page shows the same
check("pastedLines", "pasted lines are sent as they are, whatever their line ends, empty lines and indentation", [
  "for f in *.txt\ndo echo $f\ndone",
  "a\n\nb\n\n\nc",
  "a\nb\n\nc",
  "  indented:\n    - item",
  "after empty lines",
]);
check("pastedIntoALine", "lines pasted into the middle of a line split it where the caret was", [
  "leftone\n\ntworight",
  "leftone\n\ntwoX\nYright",
]);
check("shiftEnter", "typed line breaks and pasted lines mix", {
  text: "a\nb\n\nc\nd\ne",
  sent: ["a\nb\n\nc\nd\ne"],
  after: { draft: "", page: "" },
});
check("mentionsAtLineEdges", "mentions stay on their lines, at the start and at the end", {
  text: "<cite>one\ntwo <cite>\n<cite>\n\nend",
  after: true,
  into: true,
});
check("undoneAndRedone", "undoing and redoing a paste changes what is sent with it", [
  "start\none\ntwo",
  "start",
  "start\none\ntwo",
]);
check("anyMixture", "after any mixture of edits, what is sent is what the page shows", { different: [], compared: 1200 });
check("undoStaysWithItsDraft", "undo and redo know only what was written in the shown draft since it is shown", {
  history: ["hello", "hello", "hello"],
  own: "hello",
  again: "hello!",
  sent: ["hello!"],
  afterSending: { text: "", page: "" },
  two: "other",
  focused: true,
});
check("droppedOnItsDraft", "everything of a drop belongs to the draft it was dropped on", {
  fromPanel: { one: "@notes.txt | photo.png", two: " | " },
  native: { one: "@notes.txt | photo.png", two: "@log.txt | shot.png" },
});

if (errors.length > 0) {
  console.error(`Renderer reported ${errors.length} error(s):`);
  errors.forEach((message: string) => console.error(`  ${message}`));
  failures += 1;
}
if (failures > 0) {
  console.error(`${failures} composer text test(s) failed.`);
  process.exit(1);
}
console.log("All composer text extreme tests passed.");
