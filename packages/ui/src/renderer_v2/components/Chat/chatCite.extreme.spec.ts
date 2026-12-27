/**
 * Extreme tests for citing chat transcript text into the composer.
 *
 * Selection and contenteditable editing need a real layout engine, so the
 * cases run the real selection reader and RichInput inside a Chromium renderer
 * (Electron) rather than a DOM shim.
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
  console.log("SKIP chat cite tests (electron binary unavailable)");
  process.exit(0);
}

const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "gyshell-chat-cite-"));
const bundlePath = path.join(workDir, "chatCite.js");
// Written next to the component so esbuild resolves the workspace node_modules.
const entryPath = path.join(here, `__chatCiteEntry.${process.pid}.tsx`);

fs.writeFileSync(
  entryPath,
  [
    `import * as React from "react";`,
    `import { createRoot } from "react-dom/client";`,
    `import { RichInput } from "./RichInput";`,
    `import { ChatDraft } from "../../stores/ChatDraft";`,
    `import { readChatCiteSelection } from "../../lib/chatCite";`,
    `import { renderMentionContent } from "../../lib/MentionParser";`,
    `import { encodeChatCiteMentionToken, parseChatCiteMentionToken } from "@gyshell/shared";`,
    `(globalThis as any).ChatCiteModule = { RichInput, ChatDraft, React, createRoot, readChatCiteSelection, renderMentionContent, encodeChatCiteMentionToken, parseChatCiteMentionToken };`,
  ].join("\n"),
);

const bundle = spawnSync(
  esbuildBin,
  [
    entryPath,
    "--bundle",
    "--format=iife",
    `--outfile=${bundlePath}`,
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
  console.error("FAIL could not bundle the chat cite modules");
  console.error(bundle.stderr || bundle.stdout);
  process.exit(1);
}

const harnessHtml = String.raw`<!doctype html>
<html><body>
<div id="transcript" data-chat-transcript="">
  <div class="message-row-container role-user" data-cite-source="user">
    <div class="message-role-label user">USER</div>
    <div class="plain-text" id="user-text">Deploy to staging only, please.</div>
  </div>
  <div class="message-row-container role-assistant" data-cite-source="assistant">
    <div class="markdown-body" id="assistant-body">
      <p id="p1">The cache is invalidated on write.</p>
      <p id="p2">See section 2 for details.</p>
    </div>
  </div>
  <div class="message-row-container role-assistant" data-cite-source="activity">
    <pre id="output">npm ERR! code ELIFECYCLE
npm ERR! errno 1</pre>
  </div>
</div>
<div id="outside">Text outside any transcript.</div>
<div id="other-transcript" data-chat-transcript="">
  <div class="message-row-container role-assistant" data-cite-source="assistant">
    <p id="other-reply">A reply in another chat panel.</p>
  </div>
</div>
<div id="badges"></div>
<div id="root"></div>
<div id="disabled-root"></div>
<script src="./chatCite.js"></script>
<script>
const {
  RichInput, ChatDraft, React, createRoot, readChatCiteSelection, renderMentionContent,
  encodeChatCiteMentionToken, parseChatCiteMentionToken,
} = ChatCiteModule;

const store = {
  terminalTabs: [],
  getPreferredLocalTerminalId: () => null,
  skills: [{ name: "deploy" }],
  settings: { tools: { skills: {} } },
  view: "main",
  chat: { getAllChatHistory: async () => [] },
};

let handle = null;
let disabledHandle = null;
// what is written, through the draft the composer works on
const draft = new ChatDraft();
const withDraft = (h) => h && {
  ...h,
  getValue: () => draft.body.text,
  setValue: (text) => draft.replace({ text }),
  clear: () => draft.replace({ text: "" }),
};
const container = document.getElementById("root");
createRoot(container).render(
  React.createElement(RichInput, { ref: (h) => { handle = withDraft(h); }, store, draft, onSend: () => {} }),
);
createRoot(document.getElementById("disabled-root")).render(
  React.createElement(RichInput, { ref: (h) => { disabledHandle = h; }, store, draft: new ChatDraft(), onSend: () => {}, disabled: true }),
);

const editor = () => container.querySelector('[contenteditable="true"]');
const cites = () => Array.from(editor().querySelectorAll(".mention-tag")).filter((t) => t.dataset.type === "cite");
const wait = () => new Promise((r) => setTimeout(r, 30));

function select(startNode, startOffset, endNode, endOffset) {
  const range = document.createRange();
  range.setStart(startNode, startOffset);
  range.setEnd(endNode, endOffset);
  const selection = window.getSelection();
  selection.removeAllRanges();
  selection.addRange(range);
}
const textOf = (id) => document.getElementById(id).firstChild;
const transcript = () => document.getElementById("transcript");
function placeCaret(node, offset) {
  editor().focus();
  select(node, offset, node, offset);
}
function reset() {
  handle.clear();
  window.getSelection().removeAllRanges();
}
const pressBackspace = () => editor().dispatchEvent(
  new KeyboardEvent("keydown", { key: "Backspace", bubbles: true, cancelable: true }),
);

window.__cases = {
  async selectionInsideOneRow() {
    select(textOf("p1"), 4, textOf("p1"), 34);
    return readChatCiteSelection(transcript());
  },

  async selectionAcrossParagraphsKeepsLineBreaks() {
    select(textOf("p1"), 0, textOf("p2"), 9);
    return readChatCiteSelection(transcript());
  },

  async selectionAcrossRowsIsMixed() {
    select(textOf("user-text"), 0, textOf("p1"), 9);
    return readChatCiteSelection(transcript());
  },

  async selectionEndingAtTheNextRowStartKeepsOneSource() {
    // a triple-click on a reply's last paragraph ends the selection at the very start of the next row
    const assistantRow = document.getElementById("assistant-body").parentElement;
    const nextRow = assistantRow.nextElementSibling;
    select(textOf("p2"), 0, nextRow, 0);
    return readChatCiteSelection(transcript());
  },

  async selectionRunningPastTheTranscriptOverNoText() {
    // a triple-click on the last reply's last paragraph ends the selection at the next selectable place after the
    // transcript (the composer), with no text in between
    select(textOf("output"), 0, document.getElementById("outside"), 0);
    return readChatCiteSelection(transcript());
  },

  async commandOutputIsActivity() {
    select(textOf("output"), 0, textOf("output"), textOf("output").length);
    return readChatCiteSelection(transcript());
  },

  async uncitableSelections() {
    const results = {};
    window.getSelection().removeAllRanges();
    results.none = readChatCiteSelection(transcript());
    select(textOf("p1"), 3, textOf("p1"), 3);
    results.collapsed = readChatCiteSelection(transcript());
    select(textOf("p1"), 3, textOf("p1"), 4);
    results.whitespace = readChatCiteSelection(transcript());
    select(textOf("outside"), 0, textOf("outside"), 4);
    results.outside = readChatCiteSelection(transcript());
    select(textOf("p1"), 0, textOf("outside"), 4);
    results.leavesTranscript = readChatCiteSelection(transcript());
    // a selection in another chat panel's transcript is not this panel's to cite
    select(textOf("other-reply"), 0, textOf("other-reply"), 7);
    results.otherTranscript = readChatCiteSelection(transcript());
    results.otherTranscriptOwnPanel = readChatCiteSelection(document.getElementById("other-transcript"));
    results.noTranscript = readChatCiteSelection(null);
    return results;
  },

  async insertIntoUntouchedComposerAppends() {
    reset();
    handle.setValue("why?");
    window.getSelection().removeAllRanges();
    const cite = { source: "assistant", text: "The cache\nis invalidated" };
    const inserted = handle.insertCite(cite);
    await wait();
    document.execCommand("insertText", false, " explain");
    return {
      inserted,
      serialized: handle.getValue(),
      token: encodeChatCiteMentionToken(cite),
      focused: document.activeElement === editor(),
      count: cites().length,
      label: cites()[0]?.textContent,
      title: cites()[0]?.title,
    };
  },

  async insertAtTheLastCaretAfterSelectingTranscriptText() {
    reset();
    handle.setValue("before after");
    placeCaret(editor().firstChild, 7);
    await wait();
    // the user then clicks the transcript to select text there: the composer loses focus first
    editor().blur();
    select(textOf("p1"), 4, textOf("p1"), 9);
    await wait();
    const cite = readChatCiteSelection(transcript());
    handle.insertCite(cite);
    await wait();
    return { serialized: handle.getValue(), token: encodeChatCiteMentionToken(cite) };
  },

  async replacedContentForgetsTheRememberedCaret() {
    reset();
    handle.setValue("before after");
    placeCaret(editor().firstChild, 7);
    await wait();
    editor().blur();
    // a rollback or queue edit replaces the draft while the composer is not focused
    handle.setValue("restored draft");
    window.getSelection().removeAllRanges();
    const cite = { source: "assistant", text: "quoted" };
    handle.insertCite(cite);
    await wait();
    return { serialized: handle.getValue(), token: encodeChatCiteMentionToken(cite) };
  },

  async atQueryBeforeTheCaretIsKept() {
    reset();
    handle.setValue("mail @dep");
    placeCaret(editor().firstChild, 9);
    await wait();
    const cite = { source: "user", text: "quoted" };
    handle.insertCite(cite);
    await wait();
    return {
      serialized: handle.getValue(),
      token: encodeChatCiteMentionToken(cite),
      suggestions: document.querySelectorAll(".mention-suggestions").length,
    };
  },

  async restoredCiteRoundTripsExactly() {
    reset();
    const cite = { source: "mixed", text: "line # one ]\n\n  中文 🙂 </cited_text>" };
    const token = encodeChatCiteMentionToken(cite);
    handle.setValue("x " + token + " y");
    await wait();
    const tag = cites()[0];
    return {
      token,
      serialized: handle.getValue(),
      count: cites().length,
      source: parseChatCiteMentionToken(tag?.dataset.citeToken)?.source,
      text: parseChatCiteMentionToken(tag?.dataset.citeToken)?.text,
      label: tag?.textContent,
    };
  },

  async caretAfterCiteOffersNoSuggestionsAndOneBackspaceRemovesIt() {
    reset();
    handle.insertCite({ source: "assistant", text: "deploy" });
    await wait();
    editor().dispatchEvent(new InputEvent("input", { bubbles: true }));
    await wait();
    const suggestionsAfterInput = document.querySelectorAll(".mention-suggestions").length;
    pressBackspace();
    await wait();
    return { suggestionsAfterInput, count: cites().length, serialized: handle.getValue() };
  },

  async refusedWhenDisabledOrUnencodable() {
    reset();
    return {
      disabled: disabledHandle.insertCite({ source: "user", text: "x" }),
      blank: handle.insertCite({ source: "user", text: "   " }),
      badSource: handle.insertCite({ source: "system", text: "x" }),
      serialized: handle.getValue(),
    };
  },

  async transcriptBadgeShowsLabelAndFullTextTooltip() {
    const token = encodeChatCiteMentionToken({ source: "assistant", text: "The cache is invalidated on write." });
    const host = document.getElementById("badges");
    createRoot(host).render(React.createElement("div", null, renderMentionContent("see " + token)));
    await wait();
    const badge = host.querySelector(".mention-badge");
    return { className: badge?.className, label: badge?.textContent, title: badge?.title, text: host.textContent };
  },
};

window.__ready = true;
</script>
</body></html>`;

fs.writeFileSync(path.join(workDir, "harness.html"), harnessHtml);

const mainJs = `
const { app, BrowserWindow } = require("electron");
const path = require("path");
app.disableHardwareAcceleration();
app.commandLine.appendSwitch("no-sandbox");
app.whenReady().then(async () => {
  const win = new BrowserWindow({ show: false, width: 1200, height: 900,
    webPreferences: { contextIsolation: true, nodeIntegration: false } });
  const errors = [];
  win.webContents.on("console-message", (_e, level, message) => {
    if (level >= 2) errors.push(message);
  });
  await win.loadFile(path.join(__dirname, "harness.html"));
  const out = await win.webContents.executeJavaScript(\`(async () => {
    const results = {};
    for (const [name, fn] of Object.entries(window.__cases)) {
      try { results[name] = { ok: true, value: await fn() }; }
      catch (error) { results[name] = { ok: false, error: String(error && error.stack || error) }; }
    }
    return results;
  })()\`);
  console.log("__RESULT__" + JSON.stringify({ results: out, errors }));
  app.exit(0);
});
`;
fs.writeFileSync(path.join(workDir, "main.js"), mainJs);
fs.writeFileSync(
  path.join(workDir, "package.json"),
  JSON.stringify({ name: "chat-cite-harness", main: "main.js" }),
);

const run = spawnSync(electronBin, [workDir], {
  cwd: repoRoot,
  encoding: "utf8",
  env: { ...process.env, ELECTRON_DISABLE_SECURITY_WARNINGS: "1" },
});
const marker = (run.stdout || "").split("__RESULT__")[1];
if (!marker) {
  console.error("FAIL harness produced no result");
  console.error(run.stdout);
  console.error(run.stderr);
  process.exit(1);
}
const { results, errors } = JSON.parse(marker.trim());

let failures = 0;
const check = (caseName: string, name: string, fn: (value: any) => void) => {
  const entry = results[caseName];
  if (!entry) {
    failures += 1;
    console.error(`FAIL ${name} (case did not run)`);
    return;
  }
  if (!entry.ok) {
    failures += 1;
    console.error(`FAIL ${name}`);
    console.error(entry.error);
    return;
  }
  try {
    fn(entry.value);
    console.log(`PASS ${name}`);
  } catch (error) {
    failures += 1;
    console.error(`FAIL ${name}`);
    console.error(error);
  }
};

const assert = (condition: unknown, message: string) => {
  if (!condition) throw new Error(message);
};
const assertDeep = (actual: unknown, expected: unknown, message: string) => {
  const a = JSON.stringify(actual);
  const b = JSON.stringify(expected);
  if (a !== b) throw new Error(`${message}\n  expected=${b}\n  actual=${a}`);
};

check("selectionInsideOneRow", "a selection inside one reply cites its text with the reply as source", (v) => {
  assertDeep(v, { source: "assistant", text: "cache is invalidated on write." }, "one-row cite");
});

check("selectionAcrossParagraphsKeepsLineBreaks", "a selection across paragraphs keeps the break between them", (v) => {
  assert(v?.source === "assistant", `source must stay assistant, got ${v?.source}`);
  assert(
    /^The cache is invalidated on write\.\n+See secti$/.test(v?.text),
    `paragraphs must be separated by line breaks, got ${JSON.stringify(v?.text)}`,
  );
});

check("selectionAcrossRowsIsMixed", "a selection over a user message and a reply is a mixed cite", (v) => {
  assert(v?.source === "mixed", `expected mixed, got ${v?.source}`);
  assert(v?.text.startsWith("Deploy to staging only"), `unexpected text ${JSON.stringify(v?.text)}`);
  assert(v?.text.endsWith("The cache"), `unexpected text ${JSON.stringify(v?.text)}`);
});

check(
  "selectionEndingAtTheNextRowStartKeepsOneSource",
  "a selection that only touches the next row keeps the reply as its source",
  (v) => {
    assert(v?.source === "assistant", `expected assistant, got ${v?.source}`);
    assert(v?.text === "See section 2 for details.", `unexpected text ${JSON.stringify(v?.text)}`);
  },
);

check(
  "selectionRunningPastTheTranscriptOverNoText",
  "a selection that runs past the transcript over no text is cited (the last paragraph, multi-clicked)",
  (v) => {
    assertDeep(
      v,
      { source: "activity", text: "npm ERR! code ELIFECYCLE\nnpm ERR! errno 1" },
      "cited from its row, its text only",
    );
  },
);
check("commandOutputIsActivity", "command output is cited as agent activity with its lines", (v) => {
  assertDeep(v, { source: "activity", text: "npm ERR! code ELIFECYCLE\nnpm ERR! errno 1" }, "activity cite");
});

check("uncitableSelections", "empty, collapsed, blank and out-of-transcript selections cannot be cited", (v) => {
  assertDeep(
    v,
    {
      none: null,
      collapsed: null,
      whitespace: null,
      outside: null,
      leavesTranscript: null,
      otherTranscript: null,
      otherTranscriptOwnPanel: { source: "assistant", text: "A reply" },
      noTranscript: null,
    },
    "every uncitable selection must read null",
  );
});

check("insertIntoUntouchedComposerAppends", "a cite goes to the end of a composer the caret never visited", (v) => {
  assert(v.inserted === true, "insertCite must report success");
  assert(v.count === 1, `expected one cite badge, got ${v.count}`);
  assert(v.serialized === `why?${v.token} explain`, `unexpected draft ${JSON.stringify(v.serialized)}`);
  assert(v.focused, "the composer must take focus for typing");
  assert(v.label === "“The cache is inva...", `badge label must be the truncated quote, got ${v.label}`);
  assert(v.title === "The cache\nis invalidated", `tooltip must be the full text, got ${JSON.stringify(v.title)}`);
});

check("insertAtTheLastCaretAfterSelectingTranscriptText", "a cite lands where the composer caret last was", (v) => {
  assert(v.serialized === `before ${v.token}after`, `unexpected draft ${JSON.stringify(v.serialized)}`);
});

check("replacedContentForgetsTheRememberedCaret", "a draft replaced after the caret left takes the cite at its end", (v) => {
  assert(v.serialized === `restored draft${v.token}`, `unexpected draft ${JSON.stringify(v.serialized)}`);
});

check("atQueryBeforeTheCaretIsKept", "an @ query before the caret is not replaced by a cite", (v) => {
  assert(v.serialized === `mail @dep${v.token}`, `unexpected draft ${JSON.stringify(v.serialized)}`);
  assert(v.suggestions === 0, "no suggestion menu stays open after the cite");
});

check("restoredCiteRoundTripsExactly", "a restored cite (rollback re-edit) serializes byte-for-byte", (v) => {
  assert(v.count === 1, `expected one cite badge, got ${v.count}`);
  assert(v.serialized === `x ${v.token} y`, `unexpected draft ${JSON.stringify(v.serialized)}`);
  assert(v.source === "mixed", "source must be kept");
  assert(v.text === "line # one ]\n\n  中文 🙂 </cited_text>", "text must be kept exactly");
  assert(v.label === "“line # one ] 中文 🙂...", `unexpected label ${JSON.stringify(v.label)}`);
});

check(
  "caretAfterCiteOffersNoSuggestionsAndOneBackspaceRemovesIt",
  "a cite offers no @ replacement and one Backspace removes it",
  (v) => {
    assert(v.suggestionsAfterInput === 0, "no suggestion menu after a cite");
    assert(v.count === 0, `the cite must be removed, ${v.count} left`);
    assert(v.serialized === "", `draft must be empty, got ${JSON.stringify(v.serialized)}`);
  },
);

check("refusedWhenDisabledOrUnencodable", "a disabled composer and unencodable cites refuse the cite", (v) => {
  assertDeep(v, { disabled: false, blank: false, badSource: false, serialized: "" }, "refusals");
});

check("transcriptBadgeShowsLabelAndFullTextTooltip", "a sent cite shows as a badge with its full text as tooltip", (v) => {
  assert(v.className === "mention-badge cite", `unexpected class ${v.className}`);
  assert(v.label === "“The cache is inva...", `unexpected label ${v.label}`);
  assert(v.title === "The cache is invalidated on write.", `unexpected tooltip ${v.title}`);
  assert(v.text === "see “The cache is inva...", "no token text may leak into the transcript");
});

fs.rmSync(workDir, { recursive: true, force: true });

if (errors.length > 0) {
  console.error(`Renderer reported ${errors.length} error(s):`);
  errors.forEach((message: string) => console.error(`  ${message}`));
  failures += 1;
}

if (failures > 0) {
  console.error(`${failures} chat cite test(s) failed.`);
  process.exit(1);
}
console.log("All chat cite extreme tests passed.");
