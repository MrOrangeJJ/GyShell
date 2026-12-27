/**
 * The tool cards of the classic chat as they are really laid out: mounts MessageRow with the compiled stylesheets in
 * Electron Chromium. Row heights must equal their estimates (the virtual list relies on them), an approval must show
 * all of what will run, and a card must work with the keyboard and let its text be selected.
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { compile } from "sass";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "../../../../../..");
const electronBin = path.join(repoRoot, "node_modules/.bin/electron");
const esbuildBin = path.join(repoRoot, "node_modules/.bin/esbuild");

if (!fs.existsSync(electronBin)) {
  console.log("SKIP tool card tests (electron binary unavailable)");
  process.exit(0);
}

const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "gyshell-tool-card-"));
const entryPath = path.join(here, `__toolCardEntry.${process.pid}.tsx`);
fs.writeFileSync(
  entryPath,
  [
    `import * as React from "react";`,
    `import { createRoot } from "react-dom/client";`,
    `import { flushSync } from "react-dom";`,
    `import { MessageRow } from "./MessageRow";`,
    `import { ChatTerminalContext } from "./ToolCard";`,
    `import { createChatRowHeightEstimate, resolveChatRowHeightEstimate } from "./chatRowHeightEstimate";`,
    `import { en } from "../../translations/en";`,
    `(globalThis as any).Harness = { React, createRoot, flushSync, MessageRow, ChatTerminalContext, createChatRowHeightEstimate, resolveChatRowHeightEstimate, en };`,
  ].join("\n"),
);
const bundle = spawnSync(
  esbuildBin,
  [
    entryPath,
    "--bundle",
    "--format=iife",
    `--outfile=${path.join(workDir, "cards.js")}`,
    "--loader:.css=empty",
    "--loader:.scss=empty",
    "--loader:.svg=text",
    "--loader:.png=dataurl",
    '--define:process.env.NODE_ENV="production"',
    "--log-level=error",
  ],
  { cwd: repoRoot, encoding: "utf8" },
);
fs.rmSync(entryPath, { force: true });
if (bundle.status !== 0) {
  console.error("FAIL could not bundle MessageRow");
  console.error(bundle.stderr || bundle.stdout);
  fs.rmSync(workDir, { recursive: true, force: true });
  process.exit(1);
}
fs.writeFileSync(
  path.join(workDir, "cards.css"),
  ["../../styles/global.scss", "chat.scss", "chatBanner.scss", "toolCard.scss"]
    .map((file) => compile(path.join(here, file), { silenceDeprecations: ["import"] }).css)
    .join("\n"),
);
fs.writeFileSync(
  path.join(workDir, "harness.html"),
  String.raw`<!doctype html>
<html><head><meta charset="utf-8" /><link rel="stylesheet" href="./cards.css" />
<style>html,body{margin:0;--fg:#ddd;--panel-bg:#222;--border:#444;--accent:#5af;--danger:#f55;--warning:#fd5;--success:#6d6}</style></head>
<body><div class="panel panel-chat"><div id="root"></div></div><script src="./cards.js"></script><script>
  const { React, createRoot, flushSync, MessageRow, ChatTerminalContext, createChatRowHeightEstimate, resolveChatRowHeightEstimate, en } = Harness;
  const h = React.createElement;
  const contract = (exitCode) => ({ contractVersion: 1, terminalId: "t1", historyCommandMatchId: "a1", executionState: "finished", exitCode, capture: { state: "complete", observedUtf8Bytes: 1, retainedUtf8Bytes: 1, availableLineCount: 1, revision: 1, terminalControlsObserved: false }, presentation: { state: "full", returnedUtf8Bytes: 1, hasMoreCapturedOutput: false } });
  const row = (type, content, metadata, extra) => ({ id: "m", backendMessageId: "b", role: "assistant", type, content, timestamp: 1, metadata, ...extra });
  const longCommand = "curl " + "--header 'X-Long: value' ".repeat(30);
  const command = (metadata, content) => row("command", content || "make all", { tabName: "Build host", terminalId: "t1", commandOutput: contract(0), ...metadata });
  const messages = {
    "no output": command({ intent: "Prepare the folder" }),
    "one line": command({ intent: "Read it", output: "v1" }),
    "long lines": command({ intent: "Download the release notes of it all", output: ("word ".repeat(200) + "\n").repeat(3) }, longCommand),
    "long output": command({ intent: "Build", output: "line\n\n".repeat(500), durationMs: 65000, commandOutput: contract(2) }),
    "excerpt": command({ intent: "Print it all", output: "line\n".repeat(120), commandOutput: { ...contract(0), capture: { ...contract(0).capture, availableLineCount: 436365 }, presentation: { state: "excerpt", returnedUtf8Bytes: 1, hasMoreCapturedOutput: true, nextCursor: "next" } } }),
    "four lines, Chinese": command({ intent: "构建原生模块", output: "第一行\n第二行\n第三行\n第四行" }),
    "without intent": command({ output: "ok" }),
    "without intent and output": command({}, longCommand),
    "running": command({ intent: "Wait for it", commandOutput: undefined }, "sleep 9"),
    "blocked": command({ intent: "Turn it off", commandOutput: undefined, exitCode: -1, output: "Command blocked by policy: halt" }),
    "expired": command({ intent: "Tidy up", commandOutput: undefined, exitCode: -1, output: "Approval request expired: nobody answered in time" }),
    "tool call": row("tool_call", '{"query":"x"}', { toolName: "search", output: "a\nb" }),
    "tool call, failed": row("tool_call", "", { toolName: "search", output: "Error: no" }),
    "file": row("file_edit", "", { action: "edited", filePath: "/very/long/path/".repeat(12) + "app.ts", diff: "-a\n+b" }),
    "file, failed": row("file_edit", "", { action: "error", filePath: "/a.ts", output: "Error: no such file" }),
    "decided": row("ask", longCommand, { decision: "allow" }),
  };
  messages.running.streaming = true;
  const host = document.getElementById("root");
  const root = createRoot(host);
  const calls = [];
  let loadFails = false;
  const show = (message, width, bannerUiState) => {
    host.style.width = width + "px";
    const session = { id: "s", geometryLoaded: true, messagesById: new Map([[message.id, message]]), messageIds: [message.id] };
    const store = { i18n: { t: en }, chat: { getSessionById: () => session, loadFullMessages: async (...args) => { calls.push(["load", ...args]); if (loadFails === "empty") return []; if (loadFails) throw new Error("offline"); return [message]; } }, terminalTabs: [{ id: "t1", title: "Build host" }] };
    const terminals = { store, showCommand: (target) => calls.push(["show", target]) };
    flushSync(() => root.render(h(ChatTerminalContext.Provider, { value: terminals }, h(MessageRow, { key: Math.random(), store, sessionId: "s", messageId: message.id, onAskDecision: async (...args) => { calls.push(["decide", ...args]); }, onRollback() {}, onBranch() {}, askLabels: { allow: "Allow", deny: "Deny", allowed: "Allowed", denied: "Denied" }, isThinking: false, mergeWithPreviousAssistant: true, bannerUiState, onBannerUiStateChange: (patch) => calls.push(["ui", patch]) }))));
    return host.firstElementChild;
  };
  const settle = () => new Promise((resolve) => requestAnimationFrame(() => setTimeout(resolve, 20)));
  window.__run = async () => {
    const heights = [];
    for (const [name, message] of Object.entries(messages)) for (const width of [292, 440, 640, 1100]) {
      const element = show(message, width);
      const estimate = resolveChatRowHeightEstimate(createChatRowHeightEstimate(message, "assistant"), { viewportWidth: width });
      heights.push({ name, width, estimate, actual: element.getBoundingClientRect().height, checked: !!element.querySelector('.tool-card.is-error .lucide-check'), overflow: element.scrollWidth - element.clientWidth });
    }
    const opened = [];
    for (const name of ["one line", "long lines", "long output"]) for (const width of [292, 640]) {
      const element = show(messages[name], width, { expanded: true });
      opened.push({ name, width, text: element.innerText, estimate: resolveChatRowHeightEstimate(createChatRowHeightEstimate(messages[name], "assistant", true), { viewportWidth: width }), actual: element.getBoundingClientRect().height });
    }

    const excerpt = show(messages.excerpt, 640).innerText;
    const card = show(messages["long output"], 640);
    calls.length = 0;
    const closed = { text: card.innerText, buttons: [...card.querySelectorAll("button")].map((b) => b.getAttribute("aria-label")), focusable: [...card.querySelectorAll("button")].every((b) => b.tabIndex === 0), expanded: card.querySelector(".tool-card-toggle").getAttribute("aria-expanded") };
    const press = () => !card.querySelector(".show-in-terminal").dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true }));
    const composer = document.querySelector(".panel-chat").appendChild(document.createElement("textarea"));
    const terminal = document.body.appendChild(document.createElement("textarea"));
    composer.focus();
    closed.pressKeepsFocus = { composer: press() };
    terminal.focus();
    closed.pressKeepsFocus.terminal = press();
    composer.remove();
    terminal.remove();
    card.querySelector(".show-in-terminal").click();
    closed.showCalls = calls.splice(0);
    // a drag over the output selects it; the click that ends the drag does not open the card
    const preview = card.querySelector(".tool-card-preview");
    getSelection().selectAllChildren(preview);
    preview.click();
    closed.selected = getSelection().toString().includes("line");
    closed.afterSelecting = calls.splice(0);
    getSelection().removeAllRanges();
    preview.click();
    closed.afterClick = calls.splice(0);
    card.querySelector(".tool-card-toggle").click();
    closed.afterToggle = calls.splice(0);

    const hidden = "rm -rf ./dist \u202Etxt.exe" + " x".repeat(3000) + " ; echo THE-END";
    const ask = (deferred) => row("ask", hidden, { command: hidden, toolName: "Command", intent: "Just look around", tabName: "Build host" }, deferred ? { deferredPayload: { fields: ["content"] } } : {});
    const read = (element) => ({ text: element.innerText, command: element.querySelector(".approval-card-command").textContent, scrolls: getComputedStyle(element.querySelector(".approval-card-command")).overflowY, reachable: element.querySelector(".approval-card-command").tabIndex, allowOff: element.querySelector(".is-allow").disabled, order: element.querySelector(".approval-card-command").compareDocumentPosition(element.querySelector(".approval-card-intent")) & 4 });
    let element = show(ask(true), 640); await settle();
    const cut = read(element); cut.calls = calls.splice(0);
    element.querySelector(".is-allow").click(); cut.afterAllow = calls.splice(0);
    element = show(ask(false), 640); await settle();
    const whole = read(element);
    element.querySelector(".is-allow").click(); whole.afterAllow = calls.splice(0);
    loadFails = true;
    element = show(ask(true), 640); await settle();
    const loadFailure = { ...read(element), hint: element.querySelector(".approval-card-hint").innerText }; calls.splice(0);
    loadFails = "empty";
    element.querySelector(".approval-card-hint button").click(); await settle();
    loadFailure.empty = element.querySelector(".approval-card-hint").innerText; calls.splice(0);
    loadFails = false;
    element.querySelector(".approval-card-hint button").click(); await settle();
    loadFailure.retried = calls.splice(0); loadFailure.denies = !element.querySelector(".approval-card-actions button").disabled;
    const typed = { id: "m", backendMessageId: "b", role: "system", type: "ask", timestamp: 1, content: "rm -f x\rCR\x03", metadata: { toolName: "write_stdin", tabName: "Build host" } };
    element = show(typed, 640); await settle();
    const input = { text: element.innerText, keys: [...element.querySelectorAll("kbd")].map((key) => [key.innerText, key.getAttribute("role"), key.getAttribute("aria-label")]) };
    element = show({ ...typed, content: "make all", metadata: { toolName: "run_command", decision: "unanswered" } }, 640); await settle();
    const ended = { text: element.innerText, card: !!element.querySelector(".approval-card"), answers: [...element.querySelectorAll("button")].filter((button) => /allow|deny/i.test(button.innerText)).length };
    return { heights, opened, excerpt, closed, cut, whole, hidden, loadFailure, input, ended };
  };
</script></body></html>`,
);
fs.writeFileSync(
  path.join(workDir, "main.js"),
  String.raw`
const { app, BrowserWindow } = require("electron");
const path = require("path");
app.disableHardwareAcceleration();
app.commandLine.appendSwitch("no-sandbox");
app.whenReady().then(async () => {
  const win = new BrowserWindow({ show: false, width: 1200, height: 800, webPreferences: { contextIsolation: true, nodeIntegration: false } });
  const errors = [];
  win.webContents.on("console-message", (_event, level, message) => { if (level >= 2) errors.push(message); });
  await win.loadFile(path.join(__dirname, "harness.html"));
  const result = await win.webContents.executeJavaScript("window.__run()").catch((error) => ({ failed: String(error) }));
  console.log("__RESULT__" + JSON.stringify({ result, errors }));
  app.exit(0);
});
`,
);
fs.writeFileSync(
  path.join(workDir, "package.json"),
  JSON.stringify({ name: "tool-card-harness", main: "main.js" }),
);
const run = spawnSync(electronBin, [workDir], {
  cwd: repoRoot,
  encoding: "utf8",
  timeout: 120_000,
  env: { ...process.env, ELECTRON_DISABLE_SECURITY_WARNINGS: "1" },
});
fs.rmSync(workDir, { recursive: true, force: true });
const marker = (run.stdout || "").split("__RESULT__")[1];
if (!marker) {
  console.error("FAIL tool card harness produced no result");
  console.error(run.stdout, run.stderr);
  process.exit(1);
}
const { result, errors } = JSON.parse(marker.trim());
const failures: string[] = [];
const check = (condition: unknown, message: string): void => {
  if (!condition) failures.push(message);
};
check(!result.failed, `harness failed: ${result.failed}`);
const unexpected = errors.filter((error: string) => !/Failed to load the whole command.*offline/.test(error));
check(unexpected.length === 0, `renderer reported errors: ${unexpected.join(" | ")}`);
if (!result.failed) {
  for (const { name, width, estimate, actual, checked, overflow } of result.heights) {
    check(!checked, `${name}: a failure does not carry a check mark`);
    check(
      Math.abs(estimate - actual) <= 1,
      `${name} at ${width}px: estimated ${estimate}, is ${actual}`,
    );
    check(overflow <= 0, `${name} at ${width}px: ${overflow}px wider than the panel`);
  }
  for (const { name, width, estimate, actual, text } of result.opened) {
    check(
      Math.abs(estimate - actual) <= 60,
      `opened ${name} at ${width}px: estimated ${estimate}, is ${actual}`,
    );
    check(/Exit \d/.test(text), `opened ${name}: says how the command ended`);
    check(/Capture complete/.test(text), `opened ${name}: says what is known about its output`);
  }

  check(
    /436362 earlier lines/.test(result.excerpt),
    `lines left out are counted from the whole output, not from the excerpt: ${result.excerpt}`,
  );
  const { closed, cut, whole, hidden } = result;
  check(
    /Build[\s\S]*Exit 2[\s\S]*1m 5s[\s\S]*Build host[\s\S]*make all[\s\S]*497 earlier lines/.test(closed.text),
    `a closed card shows intent, state, duration, tab, command and what is left out: ${closed.text}`,
  );
  check(
    closed.buttons.includes("Build (Exit 2)") &&
      closed.buttons.includes("Show in terminal: Build host"),
    `buttons are named: ${closed.buttons.join(", ")}`,
  );
  check(closed.focusable && closed.expanded === "false", "the keyboard reaches the card");
  check(
    JSON.stringify(closed.showCalls) ===
      JSON.stringify([["show", { terminalId: "t1", command: { activityId: "a1" } }]]),
    `Show in terminal only shows the command: ${JSON.stringify(closed.showCalls)}`,
  );
  check(
    closed.pressKeepsFocus.composer && !closed.pressKeepsFocus.terminal,
    `Show in terminal leaves the keyboard in the composer, and takes it from a terminal the jump may hide: ${JSON.stringify(closed.pressKeepsFocus)}`,
  );
  check(
    closed.selected && closed.afterSelecting.length === 0,
    "selecting text in a closed card does not open it",
  );
  check(
    JSON.stringify(closed.afterClick) === '[["ui",{"expanded":true}]]' &&
      JSON.stringify(closed.afterToggle) === '[["ui",{"expanded":true}]]',
    `a click on the text or the title opens the card: ${JSON.stringify([closed.afterClick, closed.afterToggle])}`,
  );

  const readable = hidden.replace("\u202E", "\\u202e");
  check(whole.command === readable, "an approval shows the whole command, hidden characters written out");
  check(whole.scrolls === "auto" && whole.reachable === 0, "all of it can be scrolled to, also with the keyboard");
  check(/scroll to read all of it/.test(whole.text), "and the card says that there is more than fits");
  check(whole.order === 4, "the command comes first");
  check(
    /The agent says it is for:\s+Just look around/.test(whole.text),
    "the intent is named as the agent's claim",
  );
  check(!whole.allowOff && whole.afterAllow[0]?.[2] === "allow", "a whole command can be allowed");
  check(cut.allowOff && cut.afterAllow.length === 0, "a command that arrived cut cannot be allowed");
  check(
    cut.calls.some((call: unknown[]) => call[0] === "load"),
    "a command that arrived cut is loaded whole",
  );
  const { loadFailure, input, ended } = result;
  check(/could not be loaded/.test(loadFailure.hint) && /Try again/.test(loadFailure.hint), `a failed load is said, with a way to try again: ${loadFailure.hint}`);
  check(/could not be loaded/.test(loadFailure.empty) && /Try again/.test(loadFailure.empty), `an empty answer is a failure too: ${loadFailure.empty}`);
  check(loadFailure.allowOff && loadFailure.denies, "meanwhile it can be denied, not allowed");
  check(loadFailure.retried.some((call: unknown[]) => call[0] === "load"), "trying again loads it");
  check(/Send this input\?/.test(input.text) && /rm -f x\s*⏎ Enter\s*CR\s*Ctrl\+C/.test(input.text), `keys stand apart from text: ${input.text}`);
  check(
    JSON.stringify(input.keys) === JSON.stringify([["⏎ Enter", "img", "Enter key"], ["Ctrl+C", "img", "Ctrl+C key"]]),
    `keys are named: ${JSON.stringify(input.keys)}`,
  );
  check(!ended.card && ended.answers === 0 && /the run ended without an answer/.test(ended.text), `an ended question offers nothing and says so: ${JSON.stringify(ended)}`);
}
if (failures.length > 0) {
  failures.forEach((failure) => console.error(`FAIL ${failure}`));
  process.exit(1);
}
console.log(
  `PASS tool cards: ${result.heights.length} rows as high as estimated, approval shows everything, keyboard and selection`,
);
