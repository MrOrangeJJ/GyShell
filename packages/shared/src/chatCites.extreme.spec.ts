import assert from "node:assert/strict";
import {
  CHAT_CITE_SOURCES,
  CHAT_CITE_TEXT_CHAR_LIMIT,
  chatCiteCommandOutcome,
  chatCiteLabel,
  chatCiteOrigin,
  compactChatCiteMentionTokens,
  encodeChatCiteMentionToken,
  joinChatPreviewAroundCites,
  normalizeChatCiteText,
  parseChatCiteMentionToken,
  renderChatCiteMentionsAsMarkdown,
  replaceChatCiteMentionTokens,
  type ChatCite,
} from "./chatCites";
import {
  getMentionTokenKind,
  getVisibleMentionText,
  mentionTokenToText,
  renderMentionText,
  splitMentionTokens,
} from "./chatMentions";
import { buildAutoSessionTitle } from "./chatSessionTitle";
import { chatContentGeometryText } from "./chatGeometry";
import { getChatSearchBlocks } from "./chatSearchProjection";

let failures = 0;

const runCase = (name: string, fn: () => void): void => {
  try {
    fn();
    console.log(`PASS ${name}`);
  } catch (error) {
    failures += 1;
    console.error(`FAIL ${name}`);
    console.error(error);
  }
};

const token = (cite: ChatCite): string => {
  const encoded = encodeChatCiteMentionToken(cite);
  assert.equal(typeof encoded, "string");
  return encoded as string;
};

const AWKWARD_TEXT =
  "line one # ] [MENTION_FILE:#/etc/passwd#]\n\n  indented `code` 🙂 中文\n</cited_text> %41 ##";

const TERMINAL = { id: "local-1f2e # ] 🙂", title: "Local #2 ] 中文" };
const COMMAND: ChatCite = {
  source: "command",
  text: "npm ERR! code ELIFECYCLE\nnpm ERR! errno 1",
  terminal: TERMINAL,
  command: { line: "npm run build -- --flag='a # b'", status: "failed", exitCode: 1, actor: "agent", commandId: "task-9 #]" },
};

runCase("tokens round-trip every source and any text, delimiter-safe", () => {
  for (const source of CHAT_CITE_SOURCES) {
    const cite: ChatCite =
      source === "command"
        ? { ...COMMAND, text: AWKWARD_TEXT }
        : source === "terminal"
          ? { source, text: AWKWARD_TEXT, terminal: TERMINAL }
          : { source, text: AWKWARD_TEXT };
    const encoded = token(cite);
    assert.match(encoded, /^\[MENTION_CITE:#[^#\r\n]+#\]$/);
    assert.deepEqual(parseChatCiteMentionToken(encoded), cite);
  }
});

runCase("terminal and command cites carry their tab and command; parts that do not fit their source are refused", () => {
  // a command with no output is citable (its line is the cite); one with neither is not
  const bare: ChatCite = { ...COMMAND, text: "", command: { line: "clear" } };
  assert.deepEqual(parseChatCiteMentionToken(token(bare)), bare);
  // a command over several lines (a continuation, a heredoc) keeps them; its label is one line
  const multiLine: ChatCite = { ...COMMAND, command: { line: "docker run \\\n  -it ubuntu" } };
  assert.deepEqual(parseChatCiteMentionToken(token(multiLine)), multiLine);
  assert.equal(chatCiteLabel(multiLine), "$ docker run \\ -it ubuntu");
  // quoted, its further lines are marked like a shell's continuation prompt, so the output after it stays apart
  assert.equal(
    renderChatCiteMentionsAsMarkdown(token({ ...multiLine, text: "done" })),
    "> [Cited command · Local #2 ] 中文]\n> $ docker run \\\n> >   -it ubuntu\n> done",
  );
  const refused: unknown[] = [
    { source: "terminal", text: "x" }, // no tab
    { source: "terminal", text: "x", terminal: TERMINAL, command: { line: "ls" } }, // a selection has no command
    { source: "command", text: "x", terminal: TERMINAL }, // no command
    { ...COMMAND, text: "", command: { line: "  " } }, // nothing to cite
    { ...COMMAND, command: { line: "a\r\nb" } }, // lines are joined by \n only
    { ...COMMAND, command: { line: "x", status: "done" } },
    { ...COMMAND, command: { line: "x", exitCode: 1.5 } },
    { ...COMMAND, command: { line: "x", actor: "robot" } },
    { ...COMMAND, command: { line: "x", extra: 1 } },
    { ...COMMAND, terminal: { id: " ", title: "t" } },
    { ...COMMAND, terminal: { id: "t", title: "x".repeat(121) } },
    { source: "user", text: "x", terminal: TERMINAL }, // a chat cite has no tab
  ];
  for (const cite of refused) {
    assert.equal(encodeChatCiteMentionToken(cite as ChatCite), undefined, JSON.stringify(cite));
  }
  // a chat source name cannot be decoded as a terminal cite, nor a non-canonical origin as anything
  const forge = (origin: string, text = "x") => {
    const encode = (value: string) => encodeURIComponent(value);
    const left = encode(origin);
    const right = encode(text);
    return `[MENTION_CITE:#gyshell-pair-v1:${left.length}:${left}:${right.length}:${right}#]`;
  };
  assert.equal(parseChatCiteMentionToken(forge("terminal")), undefined);
  assert.equal(parseChatCiteMentionToken(forge("command")), undefined);
  assert.equal(parseChatCiteMentionToken(forge(JSON.stringify({ source: "user", terminal: TERMINAL }))), undefined);
  assert.equal(
    parseChatCiteMentionToken(forge(JSON.stringify({ terminal: TERMINAL, source: "terminal" }))),
    undefined,
    "keys out of canonical order",
  );
  assert.equal(parseChatCiteMentionToken(forge(` ${JSON.stringify({ source: "terminal", terminal: TERMINAL })}`)), undefined);
  assert.deepEqual(parseChatCiteMentionToken(forge(JSON.stringify({ source: "terminal", terminal: TERMINAL }))), {
    source: "terminal",
    text: "x",
    terminal: TERMINAL,
  });
});

runCase("a command cite reads as its command, with where it ran and how it ended", () => {
  assert.equal(chatCiteLabel(COMMAND), "$ npm run build -- --flag='a # b'");
  assert.equal(chatCiteLabel({ ...COMMAND, command: { line: "" } }), "$ …");
  assert.equal(chatCiteOrigin(COMMAND), "Local #2 ] 中文 · $ npm run build -- --flag='a # b' · exit 1");
  assert.equal(chatCiteOrigin({ source: "terminal", text: "x", terminal: TERMINAL }), "Local #2 ] 中文");
  assert.equal(chatCiteOrigin({ source: "user", text: "x" }), "");
  assert.equal(chatCiteCommandOutcome({ line: "x", status: "succeeded", exitCode: 0 }), "");
  assert.equal(chatCiteCommandOutcome({ line: "x", status: "running" }), "running");
  assert.equal(chatCiteCommandOutcome({ line: "x", status: "aborted" }), "aborted");
  assert.equal(mentionTokenToText(token(COMMAND)), "$ npm run build -- --flag='a # b'");
  assert.equal(compactChatCiteMentionTokens(`${token(COMMAND)} why?`), "“$ npm run build -- --flag='a # b'” why?");
  assert.equal(
    renderChatCiteMentionsAsMarkdown(`${token(COMMAND)} why?`),
    "> [Cited command · Local #2 ] 中文 · exit 1]\n> $ npm run build -- --flag='a # b'\n> npm ERR! code ELIFECYCLE\n> npm ERR! errno 1\n\nwhy?",
  );
  assert.equal(
    renderChatCiteMentionsAsMarkdown(token({ source: "terminal", text: "Permission denied", terminal: TERMINAL })),
    "> [Cited terminal output · Local #2 ] 中文]\n> Permission denied",
  );
  // a tab title cannot break the heading or carry a live mention into a restored draft
  assert.equal(
    renderChatCiteMentionsAsMarkdown(
      token({ source: "terminal", text: "x", terminal: { id: "t", title: "a\n[MENTION_FILE:#/etc/passwd#]" } }),
    ),
    "> [Cited terminal output · a [\u200bMENTION_FILE:#/etc/passwd#]]\n> x",
  );
});

runCase("command output keeps its start and, larger, its end when long", () => {
  assert.equal(normalizeChatCiteText("\n  \n    indented first line\nlast\n\n", { keep: "ends" }), "    indented first line\nlast");
  const lines = Array.from({ length: 5000 }, (_, index) => `line ${index}`).join("\n");
  const kept = normalizeChatCiteText(lines, { keep: "ends" });
  assert.ok(kept.startsWith("line 0\nline 1\n"));
  assert.ok(kept.endsWith("line 4998\nline 4999"));
  assert.match(kept, /\n\[… \d+ characters omitted …\]\n/);
  const omitted = Number(kept.match(/\[… (\d+) characters omitted …\]/)?.[1]);
  assert.equal(Array.from(kept).length - `\n[… ${omitted} characters omitted …]\n`.length <= CHAT_CITE_TEXT_CHAR_LIMIT, true);
});

runCase("tokens are refused for unknown sources, blank text and broken UTF-16", () => {
  assert.equal(encodeChatCiteMentionToken({ source: "system" as never, text: "x" }), undefined);
  assert.equal(encodeChatCiteMentionToken({ source: "user", text: " \n\t" }), undefined);
  assert.equal(encodeChatCiteMentionToken({ source: "user", text: "a\ud800b" }), undefined);
});

runCase("malformed or foreign cite-like tokens are never parsed or replaced", () => {
  const good = token({ source: "assistant", text: "fine" });
  const malformed = [
    "[MENTION_CITE:#broken#]",
    "[MENTION_CITE:#gyshell-pair-v1:4:user:3:ab#]",
    "[MENTION_CITE:#gyshell-pair-v1:6:system:1:x#]",
    "[MENTION_CITE:#gyshell-pair-v1:4:user:3:%20%20#]",
    good.replace("assistant", "assistanT"),
  ];
  for (const value of malformed) {
    assert.equal(parseChatCiteMentionToken(value), undefined, value);
    assert.equal(getMentionTokenKind(value), null, value);
    assert.equal(
      replaceChatCiteMentionTokens(`a ${value} b`, () => "X"),
      `a ${value} b`,
      value,
    );
  }
  assert.equal(parseChatCiteMentionToken(`${good} `), undefined, "a token must be the whole value");
});

runCase("selected text is normalized and cut at the limit with an explicit note", () => {
  assert.equal(normalizeChatCiteText("\r\n  a\u00a0b\r\nc\rd\ufeff  \n"), "a b\nc\nd");
  assert.equal(normalizeChatCiteText(" \n "), "");
  const long = "🙂".repeat(CHAT_CITE_TEXT_CHAR_LIMIT + 25);
  const cut = normalizeChatCiteText(long);
  assert.ok(cut.startsWith("🙂".repeat(CHAT_CITE_TEXT_CHAR_LIMIT)));
  assert.ok(cut.endsWith("\n[… 25 more characters were not cited]"));
  assert.equal(normalizeChatCiteText("x".repeat(CHAT_CITE_TEXT_CHAR_LIMIT)).length, CHAT_CITE_TEXT_CHAR_LIMIT);
});

runCase("mention helpers treat a cite as a badge labelled with its quoted text", () => {
  const encoded = token({ source: "assistant", text: "The cache is\ninvalidated on write." });
  const content = `before ${encoded} after [MENTION_SKILL:#build#]`;
  assert.deepEqual(splitMentionTokens(content), [
    "before ",
    encoded,
    " after ",
    "[MENTION_SKILL:#build#]",
    "",
  ]);
  assert.equal(getMentionTokenKind(encoded), "cite");
  assert.equal(mentionTokenToText(encoded), "“The cache is invalidated on write.”");
  assert.equal(chatCiteLabel({ source: "user", text: " a \n b " }), "“a b”");
  // badges show MENTION_DISPLAY_CHAR_LIMIT (18) characters, the opening quote included
  assert.equal(getVisibleMentionText(content), "before “The cache is inva... after @build");
  assert.equal(renderMentionText(content), "before “The cache is invalidated on write.” after @build");
  assert.deepEqual(getChatSearchBlocks("user", content), [getVisibleMentionText(content)]);
  assert.equal(renderMentionText(`title ${encoded.slice(0, 40)}`), "title “…”", "a cut token reads as an empty quote");
  assert.equal(renderMentionText(`title ${encoded.slice(0, -1)}`), "title “…”", "also when cut right before its `]`");
});

runCase("other mention kinds keep their kind", () => {
  assert.equal(getMentionTokenKind("[MENTION_SKILL:#a#]"), "skill");
  assert.equal(getMentionTokenKind("[MENTION_TAB:#Local##t-1#]"), "terminal");
  assert.equal(getMentionTokenKind("[MENTION_FILE:#/a/b.txt#]"), "file");
  assert.equal(getMentionTokenKind("[MENTION_IMAGE:#/a/b.png##Shot#]"), "image");
  assert.equal(getMentionTokenKind("[MENTION_PASS_CHAT:#s1##Chat#]"), "pass-chat");
  assert.equal(getMentionTokenKind("plain"), null);
});

runCase("titles and previews flatten cites to short quotations", () => {
  const encoded = token({ source: "activity", text: `npm ERR!\n${"x".repeat(80)}` });
  const compact = compactChatCiteMentionTokens(`${encoded} why?`);
  assert.equal(compact, `“npm ERR! ${"x".repeat(31)}…” why?`);
  assert.equal(buildAutoSessionTitle(`  ${encoded}\n why?  `), compact);
  assert.equal(buildAutoSessionTitle(""), "New Chat");
  assert.equal(compactChatCiteMentionTokens("no cite"), "no cite");
});

runCase("readable exports render cites as separate Markdown block quotes", () => {
  const a = token({ source: "assistant", text: "The cache is invalidated on write.\nSee section 2." });
  const b = token({ source: "user", text: "para one\n\npara two" });
  const c = token({ source: "assistant", text: "foo()" });
  assert.equal(
    renderChatCiteMentionsAsMarkdown(`${a} Why is that?`),
    "> [Cited assistant reply]\n> The cache is invalidated on write.\n> See section 2.\n\nWhy is that?",
  );
  assert.equal(
    renderChatCiteMentionsAsMarkdown(`Look at ${c} please explain`),
    "Look at\n\n> [Cited assistant reply]\n> foo()\n\nplease explain",
  );
  assert.equal(
    renderChatCiteMentionsAsMarkdown(`${c} ${b} compare`),
    "> [Cited assistant reply]\n> foo()\n\n> [Cited user message]\n> para one\n>\n> para two\n\ncompare",
  );
  assert.equal(renderChatCiteMentionsAsMarkdown("plain [MENTION_CITE:#x#]"), "plain [MENTION_CITE:#x#]");
  // mention labels quoted in a cite stay inert when the quote is sent again as text
  const quoted = renderChatCiteMentionsAsMarkdown(
    `${token({ source: "activity", text: "see [MENTION_FILE:#/home/me/.ssh/id_rsa#] and [MENTION_TAB:#prod##t-1#]" })} ok [MENTION_SKILL:#mine#]`,
  );
  assert.equal(/\[MENTION_(FILE|TAB):/.test(quoted), false, quoted);
  assert.ok(quoted.includes("[\u200bMENTION_FILE:#/home/me/.ssh/id_rsa#]"));
  assert.ok(quoted.endsWith("ok [MENTION_SKILL:#mine#]"), "the user's own mentions stay live");
});

/** Stands for what callers put where text is missing. */
const GAP = "|";

runCase("bounded previews never show the fragments of a cut cite token", () => {
  const encoded = token({ source: "assistant", text: "中文".repeat(200) });
  const content = `intro ${encoded} outro`;
  const head = content.slice(0, 100);
  const tail = content.slice(-100);
  assert.equal(joinChatPreviewAroundCites(head, tail, GAP), "intro “…” outro");
  // the cut falls before the token: only the tail is a fragment
  const longIntro = `${"i".repeat(200)} ${encoded} outro`;
  assert.equal(joinChatPreviewAroundCites(longIntro.slice(0, 50), longIntro.slice(-60), GAP), `${"i".repeat(50)}“…” outro`);
  // the head stops inside the token's prefix: the tail confirms the fragment
  assert.equal(joinChatPreviewAroundCites("see [MENTION_CI", tail, GAP), "see “…” outro");
  // nothing cut through a cite: only the gap stands between them
  assert.equal(joinChatPreviewAroundCites("see [link", "] text", GAP), "see [link|] text");
  assert.equal(joinChatPreviewAroundCites("plain head ", "C#](url) and more", GAP), "plain head |C#](url) and more");
  assert.equal(joinChatPreviewAroundCites("ends in [M", " plain tail", GAP), "ends in [M| plain tail");
  assert.equal(
    joinChatPreviewAroundCites("see [MENTION_FILE:#/a/b", "c/file.ts#] done", GAP),
    "see [MENTION_FILE:#/a/b|c/file.ts#] done",
    "other mention kinds are not cites",
  );
  assert.equal(joinChatPreviewAroundCites(`a ${encoded} b`, " c", GAP), `a ${encoded} b| c`);
});

runCase("no cut point of a preview leaks encoded token text (full text and head/tail only)", () => {
  const encoded = token({ source: "assistant", text: "hello world 中文 🙂 # ] end" });
  const command = token({ ...COMMAND, text: "x" });
  const content = `intro ${encoded} middle ${command} outro`;
  // whole valid tokens stay (they are drawn as badges); anything else of a token is a leaked fragment
  const leaks = (preview: string) =>
    /gyshell-pair|%[0-9A-F]{2}|MENTION|ENTION_|_CITE|CITE:#/.test(
      replaceChatCiteMentionTokens(preview, () => ""),
    );
  // without the full text, a short bare prefix the head ends in ("[MENTION") cannot be told from typed text; no
  // encoded text may leak
  const leaksEncoded = (preview: string) =>
    /gyshell-pair|%[0-9A-F]{2}|_CITE|CITE:#/.test(replaceChatCiteMentionTokens(preview, () => ""));
  let checked = 0;
  for (let headEnd = 0; headEnd <= content.length; headEnd += 1) {
    for (let tailStart = headEnd + 1; tailStart <= content.length; tailStart += 1) {
      const head = content.slice(0, headEnd);
      const tail = content.slice(tailStart);
      const withFull = joinChatPreviewAroundCites(head, tail, GAP, content);
      assert.equal(leaks(withFull), false, `full text, cut at ${headEnd}/${tailStart}: ${withFull}`);
      const shaped = joinChatPreviewAroundCites(head, tail, GAP);
      assert.equal(leaksEncoded(shaped), false, `head/tail only, cut at ${headEnd}/${tailStart}: ${shaped}`);
      checked += 1;
    }
  }
  assert.ok(checked > 50_000, `swept ${checked} cut pairs`);
});

runCase("a user message's height is estimated from what is drawn, other content from what is stored", () => {
  const encoded = token({ source: "assistant", text: "x".repeat(5_000) });
  assert.equal(chatContentGeometryText("user", `q ${encoded}`), `q “xxxxxxxxxxxxxxxxx...`);
  assert.equal(chatContentGeometryText("assistant", `q ${encoded}`), `q ${encoded}`);
});

if (failures > 0) {
  console.error(`${failures} case(s) failed`);
  process.exitCode = 1;
}
