/**
 * Chromium integration tests for links and images in chat replies.
 *
 * Mounts the real ChatMarkdown with a fake store and a fake preload bridge,
 * then clicks links and images the way a user does.
 */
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
  console.log("SKIP chat markdown tests (electron binary unavailable)");
  process.exit(0);
}

const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "gyshell-chat-markdown-"));
const bundlePath = path.join(workDir, "chatMarkdown.js");

// The entry goes to esbuild on stdin, resolved from this folder: nothing is
// written into the source tree (a killed run leaves no stray file there).
const entrySource = [
  `import * as React from "react";`,
  `import { createRoot } from "react-dom/client";`,
  `import { flushSync } from "react-dom";`,
  `import { action, makeObservable, observable } from "mobx";`,
  `import { ChatMarkdown } from "./ChatMarkdown";`,
  `import { findChatRanges, revealChatRange } from "./chatFindRanges";`,
  `import { useChatFindHighlights } from "./useChatFindHighlights";`,
  `import { getChatSearchBlocks } from "@gyshell/shared/chatSearchProjection";`,
  `Object.assign(globalThis, { findChatRanges, revealChatRange, useChatFindHighlights, getChatSearchBlocks });`,
  `import { ChatImageLightboxHost } from "./ChatImageLightbox";`,
  `import { I18nStore } from "../../stores/I18nStore";`,
  `import { ChatMediaStore } from "../../stores/ChatMediaStore";`,
  `import { measureTextareaOffsetTop } from "../../lib/textareaMeasure";`,
  `(globalThis as any).ChatMarkdownModule = { ChatMarkdown, ChatImageLightboxHost, I18nStore, ChatMediaStore, React, createRoot, flushSync, action, makeObservable, observable, measureTextareaOffsetTop };`,
].join("\n");
const bundle = spawnSync(
  esbuildBin,
  [
    "--bundle",
    "--loader=tsx",
    "--sourcefile=chatMarkdownEntry.tsx",
    "--format=iife",
    `--outfile=${bundlePath}`,
    "--loader:.css=text",
    "--loader:.scss=text",
    "--loader:.svg=text",
    "--loader:.png=dataurl",
    '--define:process.env.NODE_ENV="production"',
    "--jsx=automatic",
  ],
  { cwd: here, encoding: "utf8", input: entrySource },
);
if (bundle.status !== 0) {
  console.error("FAIL could not bundle ChatMarkdown");
  console.error(bundle.stderr || bundle.stdout);
  process.exitCode = 1;
}

if (process.exitCode) {
  fs.rmSync(workDir, { recursive: true, force: true });
  process.exit(process.exitCode);
}

const harnessHtml = String.raw`<!doctype html>
<html><body><div id="root"></div>
<script src="./chatMarkdown.js"></script>
<script>
const { ChatMarkdown, ChatImageLightboxHost, I18nStore, ChatMediaStore, React, createRoot, flushSync, action, makeObservable, observable, measureTextareaOffsetTop } = ChatMarkdownModule;
// 1x1 transparent PNG
const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";

const calls = { stat: [], read: [], openExternal: [], fetchRemote: [], openTarget: [], reveal: [], revealPanel: [] };
const reset = () => Object.keys(calls).forEach((key) => { calls[key] = []; });
let clipboardText;
Object.defineProperty(navigator, "clipboard", { value: { writeText: async (text) => { clipboardText = text; } } });
// every file read since mount; reset() does not clear it
const allReads = [];

const files = {
  "local-1": { "/Users/me/a.ts": 100, "/Users/me/pic.png": 70, "/Users/me/src": "dir" },
  "ssh-1": { "/srv/app.ts": 50, "/srv/src/rel.ts": 5 },
};
const cwd = { "local-1": "/Users/me", "ssh-1": "/srv" };

window.gyshell = {
  system: {
    platform: "darwin",
    openExternal: async (url) => { calls.openExternal.push(url); },
    fetchRemoteImage: async (url) => { calls.fetchRemote.push(url); return { ok: true, contentBase64: PNG, mimeType: "image/png" }; },
  },
  filesystem: {
    stat: async (terminalId, filePath) => {
      calls.stat.push([terminalId, filePath]);
      const absolute = filePath.startsWith("/") ? filePath : cwd[terminalId] + "/" + filePath;
      const entry = files[terminalId] && files[terminalId][absolute];
      return entry === undefined
        ? { path: absolute, exists: false, isDirectory: false }
        : entry === "dir"
          ? { path: absolute, exists: true, isDirectory: true }
          : { path: absolute, exists: true, isDirectory: false, size: entry };
    },
    readFileBase64: async (terminalId, filePath) => {
      calls.read.push([terminalId, filePath]);
      allReads.push([terminalId, filePath]);
      return { path: filePath, contentBase64: PNG, size: 70, mimeType: "image/png" };
    },
  },
};

const tab = (id, type, title) => ({ id, title, config: { type }, capabilities: { supportsFilesystem: true } });
const session = { messageIds: ["c1"], messagesById: new Map([["c1", { type: "command", metadata: { commandOutput: { terminalId: "ssh-1" } } }]]) };
const store = {
  i18n: new I18nStore(),
  terminalTabs: [tab("local-1", "local", "Local"), tab("ssh-1", "ssh", "prod")],
  getPreferredLocalTerminalId: () => "local-1",
  chat: { getSessionById: () => session },
  chatRemoteImages: "ask",
  chatMedia: new ChatMediaStore(),
  openFileTarget: async (target, options) => { calls.openTarget.push({ target, options: options || {} }); return { ok: true }; },
  revealFileInOS: async (target) => { calls.reveal.push(target); return { ok: true }; },
  revealInFileSystemPanel: (terminalId, dir, select) => { calls.revealPanel.push([terminalId, dir, select]); return { ok: true }; },
  chatImageLightbox: null,
  releaseLightbox: null,
  openChatImageLightbox(request) {
    const release = this.chatMedia.retain(request.mediaKey);
    if (this.releaseLightbox) this.releaseLightbox();
    this.releaseLightbox = release;
    this.chatImageLightbox = request;
  },
  closeChatImageLightbox() {
    this.chatImageLightbox = null;
    if (this.releaseLightbox) this.releaseLightbox();
    this.releaseLightbox = null;
  },
};
makeObservable(store, {
  chatImageLightbox: observable.ref,
  openChatImageLightbox: action,
  closeChatImageLightbox: action,
});

const CONTENT = [
  "Web [site](https://example.com/x) mail [mail](mailto:a@b.c)",
  "",
  "Local [a.ts](</Users/me/a.ts#L42>) remote [app.ts](<@terminal(ssh-1):/srv/app.ts:7>) relative [rel](src/rel.ts) folder [src](</Users/me/src>) missing [nope](</nope.txt>) closed [gone](<@terminal(ssh-9):/x>)",
  "",
  "Inert [js](javascript:alert(1)) [anchor](#sec)",
  "",
  "![pic](</Users/me/pic.png>) ![web](https://img.test/a.png)",
  "",
  "Before ![图表说明](data:image/png;base64,AAAA)![](DATA:image/png;base64,BBBB) after",
  "",
  "[![badge](https://img.test/badge.svg)](https://ci.test/run)",
  "",
  "A claim[^1] and another[^v1.2].",
  "",
  "[^1]: The source.",
  "[^v1.2]: The version note.",
].join("\n");

const container = document.getElementById("root");
const root = createRoot(container);
const render = (streaming, content = CONTENT) => flushSync(() => {
  root.render(React.createElement(React.Fragment, null,
    React.createElement("div", { className: "markdown-body" },
      content === null ? null : React.createElement(ChatMarkdown, { store, sessionId: "s1", content, streaming, copyCodeLabel: "Copy" })),
    React.createElement(ChatImageLightboxHost, { store }),
  ));
});

const wait = (ms = 30) => new Promise((resolve) => setTimeout(resolve, ms));
const link = (text) => Array.from(container.querySelectorAll("a")).find((a) => a.textContent.trim() === text);
const click = (element, init = {}) => element.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, ...init }));
const contextMenu = (element) => element.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 50, clientY: 50 }));
const menuLabels = () => Array.from(document.querySelectorAll(".floating-context-menu [role=menuitem]")).map((item) => item.textContent);
const closeMenu = async () => { document.body.dispatchEvent(new MouseEvent("mousedown", { bubbles: true })); await wait(); };
let alerts = [];
window.alert = (message) => { alerts.push(String(message)); };

window.__cases = {
  async webLinks() {
    reset();
    const href = location.href;
    const prevented = !click(link("site"));
    click(link("mail"));
    await wait();
    return { openExternal: calls.openExternal, prevented, sameLocation: location.href === href };
  },
  async localFileLink() {
    reset();
    click(link("a.ts"));
    await wait();
    const plain = calls.openTarget.slice();
    click(link("a.ts"), { metaKey: true });
    await wait();
    return { stat: calls.stat, plain, withMeta: calls.openTarget[1], hasIcon: !!link("a.ts").querySelector(".chat-file-link-icon"), title: link("a.ts").title };
  },
  async scopedRemoteLink() {
    reset();
    click(link("app.ts"));
    await wait();
    return { stat: calls.stat, openTarget: calls.openTarget, title: link("app.ts").title };
  },
  async relativeLink() {
    reset();
    click(link("rel"));
    await wait();
    return { stat: calls.stat, openTarget: calls.openTarget };
  },
  async folderMissingAndClosed() {
    reset();
    alerts = [];
    click(link("src"));
    await wait();
    click(link("nope"));
    await wait();
    click(link("gone"));
    await wait();
    return { openTarget: calls.openTarget.slice(), alerts: alerts.slice() };
  },
  async inertLinks() {
    const spans = Array.from(container.querySelectorAll(".chat-link-inert")).map((span) => span.textContent);
    return { spans, jsAnchor: !!link("js") };
  },
  async footnoteJump() {
    reset();
    alerts = [];
    const href = location.href;
    const ref = Array.from(container.querySelectorAll("a")).find((a) => (a.getAttribute("href") || "").includes("fn-1") && a.textContent.trim() === "1");
    const target = ref && container.querySelector('[id="' + decodeURIComponent(ref.getAttribute("href").slice(1)) + '"]');
    let scrolled = false;
    if (target) target.scrollIntoView = () => { scrolled = true; };
    const prevented = ref ? !click(ref) : false;
    await wait();
    const dotted = Array.from(container.querySelectorAll("a")).find((a) => (a.getAttribute("href") || "").includes("fn-v1.2") && a.textContent.trim() === "2");
    const dottedTarget = dotted && container.querySelector('[id="' + decodeURIComponent(dotted.getAttribute("href").slice(1)) + '"]');
    let dottedScrolled = false;
    if (dottedTarget) dottedTarget.scrollIntoView = () => { dottedScrolled = true; };
    if (dotted) click(dotted);
    await wait();
    return { found: !!ref, hasTarget: !!target, prevented, scrolled, dottedScrolled, dottedIsFileLink: !!(dotted && dotted.classList.contains("chat-file-link")), sameLocation: location.href === href, openExternal: calls.openExternal, openTarget: calls.openTarget, alerts: alerts.slice() };
  },
  async menuKeyboardAndFocus() {
    const fileLink = link("a.ts");
    fileLink.focus();
    contextMenu(fileLink);
    await wait();
    const firstFocused = document.activeElement && document.activeElement.textContent;
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
    const secondFocused = document.activeElement && document.activeElement.textContent;
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    await wait();
    const fileResult = { firstFocused, secondFocused, focusBack: document.activeElement === fileLink, closed: !document.querySelector(".floating-context-menu") };
    // a web link's menu is complete at once: focus must still move in
    const webLink = link("site");
    webLink.focus();
    contextMenu(webLink);
    await wait();
    const webFocused = document.activeElement && document.activeElement.textContent;
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    await wait();
    return { ...fileResult, webFocused, webFocusBack: document.activeElement === webLink };
  },
  async fileLinkMenu() {
    reset();
    contextMenu(link("a.ts"));
    await wait();
    const local = menuLabels();
    const reveal = Array.from(document.querySelectorAll(".floating-context-menu [role=menuitem]"))
      .find((item) => item.textContent === "Reveal in Finder");
    if (reveal) click(reveal);
    await wait();
    alerts = [];
    const afterReveal = { reveal: calls.reveal.slice(), menuOpen: !!document.querySelector(".floating-context-menu") };
    contextMenu(link("app.ts"));
    await wait();
    const remote = menuLabels();
    const panelItem = Array.from(document.querySelectorAll(".floating-context-menu [role=menuitem]"))
      .find((item) => item.textContent === "Show in Files Panel");
    if (panelItem) click(panelItem);
    await wait();
    contextMenu(link("nope"));
    await wait();
    const missing = menuLabels();
    await closeMenu();
    contextMenu(link("site"));
    await wait();
    const web = menuLabels();
    await closeMenu();
    return { local, remote, missing, web, afterReveal, revealPanel: calls.revealPanel.slice(), alerts: alerts.slice(), closed: !document.querySelector(".floating-context-menu") };
  },
  async images() {
    await wait(120);
    const imgs = Array.from(container.querySelectorAll(".chat-image img")).map((img) => img.getAttribute("src"));
    const placeholders = Array.from(container.querySelectorAll(".chat-image-placeholder")).map((node) => node.textContent);
    const dataLine = Array.from(container.querySelectorAll("p")).find((p) => p.textContent.startsWith("Before "));
    return { imgs, placeholders, dataText: dataLine?.textContent, dataElements: dataLine?.childElementCount, read: allReads.slice(), fetchRemote: calls.fetchRemote.slice() };
  },
  async webImageOnClick() {
    reset();
    const button = Array.from(container.querySelectorAll(".chat-image-placeholder-action")).find((node) => node.textContent === "Load image");
    if (button) click(button);
    await wait(120);
    return { fetchRemote: calls.fetchRemote, imgs: container.querySelectorAll(".chat-image img").length };
  },
  async imageInsideLink() {
    reset();
    const badgeLink = Array.from(container.querySelectorAll("a")).find((a) => a.getAttribute("href") === "https://ci.test/run");
    const load = badgeLink && badgeLink.querySelector(".chat-image-placeholder-action");
    if (load) click(load);
    await wait(120);
    const afterLoad = { fetchRemote: calls.fetchRemote.slice(), openExternal: calls.openExternal.slice() };
    const img = badgeLink && badgeLink.querySelector(".chat-image.is-link-content img");
    const hasLightboxButton = !!(badgeLink && badgeLink.querySelector(".chat-image-button"));
    if (img) click(img);
    await wait();
    return { afterLoad, hasImg: !!img, hasLightboxButton, openExternal: calls.openExternal, lightbox: !!document.querySelector(".chat-image-lightbox") };
  },
  async lightbox() {
    const button = container.querySelector(".chat-image-button");
    click(button);
    await wait();
    const dialog = document.querySelector(".chat-image-lightbox[role=dialog]");
    const labels = dialog ? Array.from(dialog.querySelectorAll("button")).map((b) => b.getAttribute("aria-label")) : [];
    click(dialog.querySelector('button[aria-label="Copy Path"]'));
    await wait();
    const imageUrl = dialog && dialog.querySelector("img") && dialog.querySelector("img").getAttribute("src");
    // the chat row scrolls away (virtualization unmounts it): the lightbox stays
    render(false, null);
    await wait();
    const survivesRowUnmount = !!document.querySelector(".chat-image-lightbox");
    const stillLoads = await new Promise((resolve) => {
      const probe = new Image();
      probe.onload = () => resolve(true);
      probe.onerror = () => resolve(false);
      probe.src = imageUrl;
    });
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    await wait();
    render(false);
    await wait(120);
    return { opened: !!dialog, labels, clipboardText, survivesRowUnmount, stillLoads, closed: !document.querySelector(".chat-image-lightbox") };
  },
  async textareaLinePosition() {
    // the file editor's textarea: soft-wrapped, padded, monospace
    const textarea = document.createElement("textarea");
    Object.assign(textarea.style, { width: "300px", height: "200px", padding: "10px", border: "0", fontFamily: "monospace", fontSize: "11px", lineHeight: "16px", boxSizing: "border-box" });
    const long = "word ".repeat(60);
    const lines = ["a", long, long, "target", "b"];
    for (let i = 0; i < 40; i += 1) lines.push("filler " + i);
    textarea.value = lines.join("\n");
    document.body.appendChild(textarea);
    const start = textarea.value.indexOf("target");
    const measured = measureTextareaOffsetTop(textarea, textarea.value, start);
    const naive = 3 * 16;
    textarea.remove();
    return { measured, naive };
  },
  async doubleClickOpensOnce() {
    reset();
    click(link("a.ts"), { detail: 1 });
    click(link("a.ts"), { detail: 2 });
    click(link("site"), { detail: 1 });
    click(link("site"), { detail: 2 });
    await wait();
    return { openTarget: calls.openTarget.length, openExternal: calls.openExternal.length };
  },
  async findRanges() {
    const tick = String.fromCharCode(96);
    const source = [
      'bra**ided**! BRAIDED [braided](https://hidden.invalid)  two   words',
      '', 'left ![hidden alt](https://img.test/a.png) right',
      '', 'two', 'soft lines', '', 'hard  ', 'break',
      '', tick.repeat(3), '   code   braided', tick.repeat(3), '',
      '|cell1|cell2|', '|---|---|', '|one|two|',
    ].join('\n');
    render(false, source);
    const body = container.querySelector('.markdown-body');
    const queries = ['braided', 'hidden.invalid', 'hidden alt', 'two words', 'two soft lines', 'hard break', 'code   braided', 'cell1cell2', 'left right'];
    const blocks = getChatSearchBlocks('assistant', source);
    const actual = queries.map(q => findChatRanges(body, q, 100).length);
    const indexed = queries.map(q => blocks.reduce((n, b) => n + b.toLowerCase().split(q).length - 1, 0));
    const hits = findChatRanges(body, 'braided', 2);
    return {actual, indexed, raw: hits.map(r => r.toString()), crosses: hits[0].startContainer !== hits[0].endContainer};
  },
  async revealGlyph() {
    const viewport = document.createElement('div');
    viewport.style.cssText = 'height:90px;width:220px;overflow:auto;position:fixed;inset:0 auto auto 0';
    const code = document.createElement('pre');
    code.style.cssText = 'overflow:auto;white-space:pre;margin:600px 0';
    code.textContent = 'prefix'.repeat(90) + 'needle';
    viewport.append(code); document.body.append(viewport);
    const range = findChatRanges(code, 'needle', 1)[0];
    const revealed = revealChatRange(viewport, range);
    const glyph = range.getBoundingClientRect();
    const frame = viewport.getBoundingClientRect();
    const scrolledBoth = code.scrollLeft > 0 && viewport.scrollTop > 0;
    const fullyVisible = glyph.left >= frame.left && glyph.right <= frame.left + viewport.clientWidth + 1 &&
      glyph.top >= frame.top && glyph.bottom <= frame.top + viewport.clientHeight + 1;
    viewport.remove();
    return { revealed, scrolledBoth, fullyVisible };
  },
  async findRegistration() {
    const host = document.createElement('div');
    document.body.append(host);
    const testRoot = createRoot(host);
    const report = () => {};
    function Row({ count, occurrence }) {
      const ref = useChatFindHighlights('a a', 'a', count, occurrence, report);
      return React.createElement('div', {ref, className: 'plain-text'}, 'a a');
    }
    const mount = (a, b) => flushSync(() => testRoot.render(React.createElement(React.Fragment, null,
      React.createElement(Row, {count:a, occurrence:1}), React.createElement(Row, {count:b, occurrence:0}))));
    const counts = () => ['chat-find','chat-find-active'].map(k => CSS.highlights.get(k)?.size ?? 0);
    mount(2, 2);
    const both = counts();
    mount(0, 2);
    const one = counts();
    testRoot.unmount(); host.remove();
    return { both, one, closed: counts() };
  },
  async streaming() {
    store.chatMedia = new ChatMediaStore();
    render(true);
    reset();
    await wait(80);
    click(link("a.ts"));
    click(link("site"));
    await wait();
    const result = { openTarget: calls.openTarget.length, openExternal: calls.openExternal.length, read: calls.read.length, pending: link("a.ts").className };
    contextMenu(link("a.ts"));
    await wait();
    result.menu = menuLabels();
    result.statDuringMenu = calls.stat.length;
    await closeMenu();
    render(false);
    await wait(120);
    result.readAfter = calls.read.length;
    return result;
  },
};

(async () => {
  render(false);
  await wait();
  window.__ready = !!link("a.ts");
})();
</script>
</body></html>`;

fs.writeFileSync(path.join(workDir, "harness.html"), harnessHtml);

const mainJs = String.raw`
const { app, BrowserWindow } = require("electron");
const path = require("path");
app.disableHardwareAcceleration();
app.commandLine.appendSwitch("no-sandbox");
app.whenReady().then(async () => {
  const win = new BrowserWindow({
    show: false,
    width: 1200,
    height: 900,
    webPreferences: { contextIsolation: true, nodeIntegration: false },
  });
  const errors = [];
  win.webContents.on("console-message", (_event, level, message) => {
    if (level >= 2) errors.push(message);
  });
  await win.loadFile(path.join(__dirname, "harness.html"));
  const out = await win.webContents.executeJavaScript(` + "`" + `(async () => {
    for (let attempt = 0; attempt < 100 && !window.__ready; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    if (!window.__ready) throw new Error("ChatMarkdown did not mount");
    const results = {};
    for (const [name, fn] of Object.entries(window.__cases)) {
      try { results[name] = { ok: true, value: await fn() }; }
      catch (error) { results[name] = { ok: false, error: String(error && error.stack || error) }; }
    }
    return results;
  })()` + "`" + `);
  console.log("__RESULT__" + JSON.stringify({ results: out, errors }));
  app.exit(0);
});
`;
fs.writeFileSync(path.join(workDir, "main.js"), mainJs);
fs.writeFileSync(
  path.join(workDir, "package.json"),
  JSON.stringify({ name: "chat-markdown-harness", main: "main.js" }),
);

// a parent Electron process (for example an agent host) may export this, which would run the harness as Node
const env: NodeJS.ProcessEnv = { ...process.env, ELECTRON_DISABLE_SECURITY_WARNINGS: "1" };
delete env.ELECTRON_RUN_AS_NODE;
const run = spawnSync(electronBin, [workDir], { cwd: repoRoot, encoding: "utf8", env });
const marker = (run.stdout || "").split("__RESULT__")[1];
if (!marker) {
  console.error("FAIL harness produced no result");
  console.error(run.stdout);
  console.error(run.stderr);
  fs.rmSync(workDir, { recursive: true, force: true });
  process.exit(1);
}

const { results, errors } = JSON.parse(marker.trim());
let failures = 0;
const assert = (condition: unknown, message: string): void => {
  if (!condition) throw new Error(message);
};
const same = (actual: unknown, expected: unknown, message: string): void => {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  if (a !== e) throw new Error(`${message}: expected ${e}, got ${a}`);
};
const check = (caseName: string, label: string, verify: (value: any) => void) => {
  const entry = results[caseName];
  if (!entry?.ok) {
    failures += 1;
    console.error(`FAIL ${label}`);
    console.error(entry?.error || "case did not run");
    return;
  }
  try {
    verify(entry.value);
    console.log(`PASS ${label}`);
  } catch (error) {
    failures += 1;
    console.error(`FAIL ${label}`);
    console.error(error);
  }
};

check("webLinks", "web and mailto links open externally without navigating", (value) => {
  same(value.openExternal, ["https://example.com/x", "mailto:a@b.c"], "openExternal calls");
  assert(value.prevented, "the click default is prevented");
  assert(value.sameLocation, "the window does not navigate");
});

check("localFileLink", "a local file link opens at its line; Cmd inverts", (value) => {
  // an unscoped absolute path means this computer, even though the chat works on ssh-1
  same(value.stat, [["local-1", "/Users/me/a.ts"], ["local-1", "/Users/me/a.ts"]], "stat on the local terminal");
  // activateTerminal: false: a file a chat link opens in the editor leaves the active terminal alone
  same(value.plain, [{ target: { terminalId: "local-1", path: "/Users/me/a.ts", isDirectory: false, size: 100, line: 42 }, options: { invert: false, activateTerminal: false } }], "plain click");
  same(value.withMeta.options, { invert: true, activateTerminal: false }, "Cmd-click inverts");
  assert(value.hasIcon, "file links show a file icon");
  same(value.title, "/Users/me/a.ts:42", "the tooltip names the file and line");
});

check("scopedRemoteLink", "a terminal-scoped link resolves on that terminal only", (value) => {
  same(value.stat, [["ssh-1", "/srv/app.ts"]], "stat only on the scoped terminal");
  same(value.openTarget[0].target, { terminalId: "ssh-1", path: "/srv/app.ts", isDirectory: false, size: 50, line: 7 }, "opened target");
  same(value.title, "prod: /srv/app.ts:7", "the tooltip names the tab");
});

check("relativeLink", "a relative link resolves against the chat's terminal first", (value) => {
  same(value.stat, [["ssh-1", "src/rel.ts"]], "the chat terminal is tried first");
  same(value.openTarget[0].target.path, "/srv/src/rel.ts", "resolved absolute path");
});

check("folderMissingAndClosed", "folders, missing files, and closed terminals", (value) => {
  same(value.openTarget[0].target, { terminalId: "local-1", path: "/Users/me/src", isDirectory: true }, "folder target");
  same(value.openTarget.length, 1, "a missing file and a closed terminal open nothing");
  same(value.alerts.length, 2, `both are reported (${JSON.stringify(value.alerts)})`);
  assert(/not found: \/nope\.txt/.test(value.alerts[0]), "the missing file is named");
  assert(/closed/.test(value.alerts[1]), "the closed terminal is reported");
});

check("findRanges", "each displayed occurrence has a DOM range, matching the history projection", (value) => {
  same(value.actual, [4, 0, 0, 1, 1, 0, 1, 0, 0], "visible occurrence counts");
  same(value.actual, value.indexed, "history and Chromium counts agree");
  same(value.raw, ["braided", "BRAIDED"], "range endpoints and per-row cap");
  assert(value.crosses, "one occurrence spans regular and bold glyphs");
});

check("revealGlyph", "reveal an offscreen occurrence inside a wide code block", (value) => {
  assert(value.revealed && value.scrolledBoth && value.fullyVisible, JSON.stringify(value));
});

check("findRegistration", "paint and clear only the calling panel's glyphs", (value) => {
  same(value, { both:[4,2], one:[2,1], closed:[0,0] }, "independent mounted rows/panels");
});

check("inertLinks", "javascript: links are plain text", (value) => {
  same(value.spans, ["js"], "inert spans");
  assert(!value.jsAnchor, "no anchor is rendered for it");
});

check("footnoteJump", "footnote links jump within the reply without navigating", (value) => {
  assert(value.found && value.hasTarget, "the footnote reference and its note exist");
  assert(value.prevented, "the default is prevented");
  assert(value.scrolled, "the note is scrolled into view");
  assert(value.dottedScrolled && !value.dottedIsFileLink, "a footnote label with a dot jumps too, and is no file link");
  assert(value.sameLocation, "the window does not navigate");
  same(value.openExternal, [], "nothing opens externally");
  same(value.openTarget, [], "no file opens");
  same(value.alerts, [], "nothing is reported");
});

check("menuKeyboardAndFocus", "the link menu takes focus, moves with arrows, and gives focus back", (value) => {
  same(value.firstFocused, "Open in GyShell", "the first item is focused once the menu is filled in");
  same(value.secondFocused, "Open with Default App", "ArrowDown moves to the next item");
  assert(value.closed, "Escape closes the menu");
  assert(value.focusBack, "focus returns to the link");
  same(value.webFocused, "Open Link", "a web link's menu takes focus too");
  assert(value.webFocusBack, "and gives it back to the web link");
});

check("fileLinkMenu", "file and web link context menus", (value) => {
  same(value.local, ["Open in GyShell", "Open with Default App", "Reveal in Finder", "Show in Files Panel", "Copy Path"], "local file menu");
  same(value.afterReveal.reveal.length, 1, "reveal ran");
  assert(!value.afterReveal.menuOpen, "choosing an item closes the menu");
  same(value.remote, ["Open in GyShell", "Open with Default App", "Show in Files Panel", "Copy Path"], "remote file menu has no reveal");
  same(value.revealPanel, [["ssh-1", "/srv", "/srv/app.ts"]], "show in Files panel lists the parent folder and selects the file");
  same(value.missing, ["Copy Path"], "a file found nowhere offers nothing to open");
  same(value.web, ["Open Link", "Copy Link"], "web link menu");
  same(value.alerts, [], "showing the file in the Files panel reports nothing");
  assert(value.closed, "an outside press closes the menu");
});

check("images", "terminal images load as blobs; web images wait; data images are omitted", (value) => {
  same(value.imgs.length, 1, "one image is shown");
  assert(/^blob:/.test(value.imgs[0]), "the image is a blob URL");
  same(value.read, [["local-1", "/Users/me/pic.png"]], "the file was read once, from the local terminal, despite re-renders");
  same(value.fetchRemote, [], "web images do not load on their own");
  assert(value.placeholders.some((text: string) => text.includes("img.test")), "the web image shows its host");
  same(value.dataText, "Before 图表说明 after", "only literal alt text remains; empty alt adds nothing");
  same(value.dataElements, 0, "no data image, placeholder or action was rendered");
});

check("webImageOnClick", "a web image loads after a click", (value) => {
  same(value.fetchRemote, ["https://img.test/a.png"], "fetched through the main process");
  same(value.imgs, 2, "both images are shown");
});

check("imageInsideLink", "an image inside a link: loading it does not follow the link; clicking it does", (value) => {
  same(value.afterLoad.fetchRemote, ["https://img.test/badge.svg"], "the badge image loaded");
  same(value.afterLoad.openExternal, [], "pressing Load image did not open the link");
  assert(value.hasImg, "the badge is shown inside the link");
  assert(!value.hasLightboxButton, "an image inside a link has no lightbox button");
  same(value.openExternal, ["https://ci.test/run"], "clicking the badge follows the link");
  assert(!value.lightbox, "no lightbox for a linked image");
});

check("lightbox", "clicking an image opens a lightbox that Escape closes", (value) => {
  assert(value.opened, "lightbox opened");
  same(value.labels, ["Open in GyShell", "Open with Default App", "Reveal in Finder", "Copy Path", "Copy Image", "Save Image As...", "Close"], "lightbox actions");
  same(value.clipboardText, "/Users/me/pic.png", "Copy Path writes the terminal path, not the preview blob URL");
  assert(value.survivesRowUnmount, "the lightbox stays open when its chat row unmounts");
  assert(value.stillLoads, "its image URL stays valid meanwhile");
  assert(value.closed, "Escape closed it");
});

check("textareaLinePosition", "an editor line is located with soft-wrapped lines above it counted", (value) => {
  // two 300-character lines wrap into several rows each at 280px of 11px monospace
  assert(value.measured > value.naive + 5 * 16, `wrapped rows are counted (measured ${value.measured}, unwrapped ${value.naive})`);
  assert(value.measured % 16 === 10, `the line starts on a row boundary after the 10px padding (measured ${value.measured})`);
});

check("doubleClickOpensOnce", "double-clicking a link opens it once", (value) => {
  same(value.openTarget, 1, "the file opened once");
  same(value.openExternal, 1, "the page opened once");
});

check("streaming", "while a reply streams, file links and images wait", (value) => {
  same(value.openTarget, 0, "file links do nothing");
  same(value.openExternal, 1, "web links still open");
  same(value.read, 0, "no image is read");
  assert(/is-pending/.test(value.pending), "file links look pending");
  same(value.menu, ["Copy Path"], "the context menu offers only Copy Path");
  same(value.statDuringMenu, 0, "nothing is resolved while the reply streams");
  same(value.readAfter, 1, "the image loads once the reply is complete");
});

fs.rmSync(workDir, { recursive: true, force: true });
if (errors.length > 0) {
  failures += 1;
  console.error(`Renderer reported ${errors.length} error(s):`);
  errors.forEach((message: string) => console.error(`  ${message}`));
}
if (failures > 0) {
  console.error(`${failures} chat markdown test(s) failed.`);
  process.exit(1);
}
console.log("All chat markdown extreme tests passed.");
