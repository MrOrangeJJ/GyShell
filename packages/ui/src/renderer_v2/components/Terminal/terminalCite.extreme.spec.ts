import assert from "node:assert/strict";
import pkg from "@xterm/headless";
import type { Terminal as XTerm } from "@xterm/xterm";
import {
  encodeChatCiteMentionToken,
  parseChatCiteMentionToken,
  type ChatCite,
  type TerminalActivitySnapshot,
} from "@gyshell/shared";
import {
  buildTerminalCommandCite,
  buildTerminalSelectionCite,
} from "../../lib/terminalCite";
import {
  citeIntoChatComposer,
  noteChatComposerActive,
  registerChatComposerTarget,
  resolveChatComposerTarget,
} from "../../lib/chatComposerTargets";
import {
  resolveTerminalCommandCite,
  resolveTerminalCommandText,
} from "./terminalCommandCite";
import type { TerminalCommandAnnotation } from "./block/terminalBlockModel";
import {
  buildTerminalContextMenuItems,
  type TerminalContextMenuTarget,
} from "./terminalContextMenu";
import { offeredMenuItems } from "../Common/FloatingContextMenu";

const { Terminal } = pkg;

let failures = 0;
const runCase = async (name: string, fn: () => void | Promise<void>) => {
  try {
    await fn();
    console.log(`PASS ${name}`);
  } catch (error) {
    failures += 1;
    console.error(`FAIL ${name}`);
    console.error(error);
  }
};

const TAB = { id: "local-7", title: "Local" };

const activity = (
  id: string,
  overrides: Partial<TerminalActivitySnapshot> = {},
): TerminalActivitySnapshot => ({
  id,
  terminalId: TAB.id,
  kind: "command",
  actor: "user",
  origin: "interactive-shell",
  status: "succeeded",
  revision: 1,
  startedAt: 1,
  updatedAt: 1,
  startOffset: 0,
  exitCode: 0,
  ...overrides,
});

const write = (
  terminal: InstanceType<typeof Terminal>,
  data: string,
): Promise<void> => new Promise((resolve) => terminal.write(data, resolve));

await runCase(
  "a selection cite names its tab and keeps the text as shown",
  () => {
    const cite = buildTerminalSelectionCite(
      { id: "ssh-1", title: "  " },
      "\r\n  Permission denied (publickey).\u00a0\r\n",
    );
    assert.deepEqual(cite, {
      source: "terminal",
      // the first line keeps its indentation: terminal text is in columns
      text: "  Permission denied (publickey).",
      terminal: { id: "ssh-1", title: "ssh-1" },
    });
    assert.equal(
      buildTerminalSelectionCite(TAB, "\n    a: 1\n    b: 2  \n")?.text,
      "    a: 1\n    b: 2",
    );
    assert.equal(buildTerminalSelectionCite(TAB, " \n\t"), null);
    assert.ok(encodeChatCiteMentionToken(cite as ChatCite), "the cite encodes");
  },
);

await runCase(
  "a command cite records the command, outcome and, for agent commands, the task id",
  () => {
    const agent = buildTerminalCommandCite(TAB, {
      activity: activity("task-42", {
        actor: "agent",
        origin: "agent-exec-command",
        status: "failed",
        exitCode: 2,
      }),
      command: "  make \\\r\n  test  ",
      output: "\n\nfail: 3 tests\n",
    });
    assert.deepEqual(agent, {
      source: "command",
      text: "fail: 3 tests",
      terminal: TAB,
      command: {
        line: "make \\\n  test",
        status: "failed",
        exitCode: 2,
        actor: "agent",
        commandId: "task-42",
      },
    });
    const user = buildTerminalCommandCite(TAB, {
      activity: activity("act-1", { status: "running", exitCode: undefined }),
      command: undefined,
      output: "waiting…",
    });
    assert.deepEqual(user?.command, {
      line: "",
      status: "running",
      actor: "user",
    });
    assert.equal(
      buildTerminalCommandCite(TAB, {
        activity: activity("a"),
        command: " ",
        output: "\n",
      }),
      null,
      "nothing to cite",
    );
    const token = encodeChatCiteMentionToken(agent as ChatCite);
    assert.deepEqual(
      parseChatCiteMentionToken(token),
      agent,
      "round-trips through a token",
    );
  },
);

await runCase(
  "a command is cited with its block's output, unshortened text for copying (headless xterm)",
  async () => {
    const terminal = new Terminal({
      cols: 40,
      rows: 10,
      scrollback: 100,
      allowProposedApi: true,
    });
    await write(
      terminal,
      [
        "welcome banner",
        "$ echo one",
        "one",
        "$ npm test",
        "PASS a",
        "FAIL b",
        "",
        "$ ",
      ].join("\r\n"),
    );
    const annotations: TerminalCommandAnnotation[] = [
      {
        id: "c1",
        startLine: 1,
        endLine: 3,
        activity: activity("c1", { command: "echo one" }),
      },
      {
        id: "c2",
        startLine: 3,
        endLine: 7,
        activity: activity("c2", {
          command: "npm test",
          status: "failed",
          exitCode: 1,
        }),
      },
    ];
    const xterm = terminal as unknown as XTerm;
    const cite = resolveTerminalCommandCite(xterm, annotations, "c2", TAB);
    assert.deepEqual(cite, {
      source: "command",
      text: "PASS a\nFAIL b",
      terminal: TAB,
      command: {
        line: "npm test",
        status: "failed",
        exitCode: 1,
        actor: "user",
      },
    });
    assert.equal(
      resolveTerminalCommandCite(xterm, annotations, "c1", TAB)?.text,
      "one",
    );
    assert.equal(
      resolveTerminalCommandCite(xterm, annotations, "gone", TAB),
      null,
    );
    assert.deepEqual(
      (({ command, output }) => ({ command, output }))(
        resolveTerminalCommandText(xterm, annotations, "c2")!,
      ),
      { command: "npm test", output: "PASS a\nFAIL b" },
    );
    terminal.dispose();
  },
);

await runCase(
  "a cite from a terminal goes to the chat composer used last that can take it",
  () => {
    const received: Array<[string, ChatCite]> = [];
    const target = (panelId: string, canCite: () => boolean) =>
      registerChatComposerTarget({
        panelId,
        canCite,
        insertCite: (cite) => {
          received.push([panelId, cite]);
          return true;
        },
      });
    let bEnabled = true;
    const unregisterA = target("panel-a", () => true);
    const unregisterB = target("panel-b", () => bEnabled);
    const cite: ChatCite = { source: "terminal", text: "x", terminal: TAB };
    assert.equal(
      resolveChatComposerTarget()?.panelId,
      "panel-a",
      "never used: the first registered",
    );
    noteChatComposerActive("panel-b");
    assert.equal(resolveChatComposerTarget()?.panelId, "panel-b", "used last");
    noteChatComposerActive("panel-a");
    assert.equal(citeIntoChatComposer(cite), true);
    noteChatComposerActive("panel-b");
    bEnabled = false;
    assert.equal(
      citeIntoChatComposer(cite),
      true,
      "a composer that cannot take it is passed over",
    );
    assert.deepEqual(
      received.map(([panelId]) => panelId),
      ["panel-a", "panel-a"],
    );
    unregisterA();
    assert.equal(resolveChatComposerTarget(), undefined);
    assert.equal(
      citeIntoChatComposer(cite),
      false,
      "no composer: nothing is cited",
    );
    // a remount (a layout change) is not use: the panel keeps when it was used last
    bEnabled = true;
    const remountedA = target("panel-a", () => true);
    assert.equal(resolveChatComposerTarget()?.panelId, "panel-b");
    noteChatComposerActive("panel-a");
    assert.equal(resolveChatComposerTarget()?.panelId, "panel-a");
    remountedA();
    unregisterB();
    // a stale unregistration does not drop a newer registration of the panel
    const first = target("panel-c", () => true);
    const second = target("panel-c", () => true);
    first();
    assert.equal(resolveChatComposerTarget()?.panelId, "panel-c");
    second();
  },
);

const LABELS = {
  copy: "Copy",
  paste: "Paste",
  selectAll: "Select All",
  cite: "Cite",
  citeCommand: "Cite Command",
  citeAllCommands: "Cite All Commands",
};
const noop = () => undefined;
const ACTIONS = { copy: noop, paste: noop, selectAll: noop, cite: noop };
/** The rows a user sees: offered ones only (FloatingContextMenu leaves the rest out). */
const shownRows = (target: TerminalContextMenuTarget, chatAvailable = true) =>
  offeredMenuItems(
    buildTerminalContextMenuItems(target, { labels: LABELS, chatAvailable, actions: ACTIONS }),
  ).map((item) =>
    item.kind === "action"
      ? `${item.label}${item.detail ? ` [${item.detail}]` : ""}`
      : item.kind === "separator"
        ? "|"
        : `# ${item.label}`,
  );

await runCase("each place offers the clipboard rows that apply and the one cite that fits it", () => {
  // Classic text: with a selection, Cite; without one, no Copy and no Cite
  assert.deepEqual(shownRows({ kind: "text", selectionText: "ERR" }), [
    "Copy",
    "Paste",
    "Select All",
    "|",
    "Cite",
  ]);
  assert.deepEqual(shownRows({ kind: "text", selectionText: " " }), ["Paste", "Select All"]);
  // a command's gutter mark: only its cite
  assert.deepEqual(
    shownRows({ kind: "command-mark", activityId: "c1", commandPreview: "npm test" }),
    ["Cite Command [npm test]"],
  );
  // the Block view: text of an open block, one block, several blocks
  assert.deepEqual(shownRows({ kind: "block-text", selectionText: "x" }), ["Copy", "|", "Cite"]);
  assert.deepEqual(shownRows({ kind: "block", activityId: "c1", commandPreview: "ls" }), [
    "Copy",
    "|",
    "Cite Command [ls]",
  ]);
  assert.deepEqual(shownRows({ kind: "blocks", activityIds: ["a", "b", "c"] }), [
    "Copy",
    "|",
    "Cite All Commands [3]",
  ]);
});

await runCase("without a chat to cite into, no cite is offered (nor a menu with nothing in it)", () => {
  assert.deepEqual(shownRows({ kind: "text", selectionText: "ERR" }, false), [
    "Copy",
    "Paste",
    "Select All",
  ]);
  assert.deepEqual(shownRows({ kind: "blocks", activityIds: ["a", "b"] }, false), ["Copy"]);
  assert.deepEqual(shownRows({ kind: "command-mark", activityId: "c1" }, false), []);
});

await runCase("menus leave out separators and headings that rows not offered leave behind", () => {
  const row = (id: string, disabled = false) => ({
    kind: "action" as const,
    id,
    label: id,
    disabled,
    onSelect: noop,
  });
  const separator = (id: string) => ({ kind: "separator" as const, id });
  const heading = (id: string) => ({ kind: "label" as const, id, label: id });
  const ids = (items: ReturnType<typeof offeredMenuItems>) => items.map((item) => item.id);
  assert.deepEqual(
    ids(
      offeredMenuItems([
        separator("s0"),
        row("a", true),
        separator("s1"),
        row("b"),
        separator("s2"),
        separator("s3"),
        heading("h"),
        row("c", true),
        separator("s4"),
        row("d"),
        separator("s5"),
      ]),
    ),
    ["b", "s4", "d"],
  );
  assert.deepEqual(ids(offeredMenuItems([row("x", true), separator("s")])), []);
});

if (failures > 0) {
  console.error(`${failures} terminal cite case(s) failed`);
  process.exitCode = 1;
}
