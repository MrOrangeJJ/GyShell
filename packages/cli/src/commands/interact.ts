import {
  encodeTerminalKey,
  findMiscasedTerminalKey,
  type TerminalInputReport,
  type TerminalScreenReport,
  type TerminalTabDescription,
} from "@gyshell/shared";
import type { ParsedArguments } from "../frame/arguments";
import { boundText, MAX_ANSWER_BYTES } from "../frame/boundedText";
import type { Answer, Command, CommandContext } from "../frame/command";
import { EXIT_NOT_FINISHED } from "../frame/exitCodes";
import { usageError } from "../frame/errors";
import { shellWord } from "../frame/format";
import { readStdin } from "../frame/stdin";
import { presentReport, readWaitMs } from "./exec";
import {
  explainTabError,
  requireTab,
  TAB_FLAG,
  tabWord,
  type NamedTab,
} from "./tabs";

/** After input: a program answers within this or is slow, and then a look at the screen is the next step anyway. */
const AFTER_INPUT = { waitMs: 3_000, idleMs: 700 };
/** Enough to see the answer to the input; a full-screen program is shown whole. */
const LINES_AFTER_INPUT = 12;
const DEFAULT_IDLE_S = 2;

type Input = { text: string } | { key: string };

function readInput(args: ParsedArguments): Input[] {
  return args.words.map((word) => {
    if (args.has("literal")) return { text: word };
    if (encodeTerminalKey(word) !== undefined) return { key: word };
    const key = findMiscasedTerminalKey(word);
    if (key) {
      throw usageError(
        `${JSON.stringify(word)} would be typed as text. Did you mean the key ${key}?`,
        `The key: ${key}. The word itself: --literal ${shellWord(word)}`,
      );
    }
    return { text: word };
  });
}

function presentScreen(report: TerminalScreenReport, tab: NamedTab): Answer {
  const { text } = boundText(report.text ? `${report.text}\n` : "");
  const name = tabWord(tab);
  return {
    text,
    notes: [
      report.state === "idle"
        ? report.unsentInput
          ? `${JSON.stringify(tab.title)} is at its prompt with text that was typed and not sent: ${JSON.stringify(report.unsentText)}`
          : `${JSON.stringify(tab.title)} is at its prompt`
        : report.state === "disconnected"
          ? `${JSON.stringify(tab.title)} is disconnected; this is what it showed last`
          : report.fullScreen
            ? `a full-screen program is open; keys: gyll send -t ${name} <key>`
            : `something still runs in ${JSON.stringify(tab.title)}`,
    ],
    json: {
      tab: { id: tab.id, title: tab.title },
      state: report.state,
      fullScreen: report.fullScreen,
      ...(report.unsentInput
        ? { unsentInput: true, unsentText: report.unsentText }
        : {}),
      ...(report.reached !== undefined ? { reached: report.reached } : {}),
      screen: text,
    },
  };
}

const readScreen = async (
  context: CommandContext,
  tab: TerminalTabDescription,
  request: { waitMs: number; lines?: number; until?: string; idleMs?: number },
): Promise<TerminalScreenReport> =>
  await (await context.gateway())
    .request<TerminalScreenReport>(
      "terminal:readScreen",
      { terminalId: tab.id, ...request, waitMs: Math.ceil(request.waitMs) },
      request.waitMs,
    )
    .catch((error) => explainTabError(error, tab));

export const send: Command = {
  name: "send",
  usage: "-t <tab> <text or key>...",
  about: "type text and press keys in a tab; prints what comes of it",
  flags: [
    TAB_FLAG,
    { name: "literal", about: "every word is text, also one that names a key" },
    { name: "stdin", about: "type what comes on stdin, then the words" },
    { name: "no-screen", about: "only send, print nothing" },
  ],
  details: [
    "For programs that ask or read keys. To run a command use exec, which knows when it ended.",
    "Keys as in tmux: Enter Tab BTab Escape Space Backspace Delete Up Down Left Right Home End PageUp PageDown",
    "F1..F12, C-c (Ctrl+C), C-d, C-z, M-x (Alt+x). Text is typed as it is. Enter submits it, and so does every line break",
    "inside the text, with --stdin too (only the last one there is dropped).",
    "Into a command of exec: prints what it answered since the keys, the question it waits at, or its exit code when it",
    "has ended (gyll itself ends with 0: the keys were sent). Otherwise, and for full-screen programs: the screen.",
  ].join("\n"),
  examples: [
    "gyll send -t web yes Enter",
    "gyll send -t web C-c",
    "gyll send -t web Down Down Enter",
  ],
  async run(args, context) {
    const words = readInput(args);
    const typed = args.has("stdin")
      ? [
          {
            text: (
              await readStdin(context.stdin, {
                message: "Nothing came on stdin.",
                hint: "gyll send -t <tab> --stdin Enter <<'EOF' ...",
              })
            ).replace(/\r?\n$/, ""),
          },
        ]
      : [];
    const input = [...typed, ...words].filter(
      (item) => !("text" in item) || item.text !== "",
    );
    if (input.length === 0) {
      throw usageError(
        "There is nothing to send.",
        "Usage: gyll send -t <tab> <text or key>...",
      );
    }
    const tab = await requireTab(args, context);
    const follows = !args.has("no-screen");
    const result = await (
      await context.gateway()
    )
      .request<TerminalInputReport>(
        "terminal:sendInput",
        {
          terminalId: tab.id,
          input,
          ...(follows ? { ...AFTER_INPUT, maxBytes: MAX_ANSWER_BYTES } : {}),
        },
        input.length * 200 + AFTER_INPUT.waitMs * 2,
      )
      .catch((error) => explainTabError(error, tab));
    if (!follows) {
      return {
        json: { tab: { id: tab.id, title: tab.title }, sent: input.length },
      };
    }
    if (result.report) {
      const { exitCode, state } = result.report;
      return {
        ...presentReport(result.report, {
          tab,
          ...(state === "finished"
            ? {
                stateNote: `the command in ${JSON.stringify(tab.title)} has ended with exit code ${exitCode}`,
              }
            : {}),
        }),
        exitCode: 0,
      };
    }
    const screen = result.screen!;
    return presentScreen(
      screen.fullScreen
        ? screen
        : {
            ...screen,
            text: screen.text.split("\n").slice(-LINES_AFTER_INPUT).join("\n"),
          },
      tab,
    );
  },
};

export const screen: Command = {
  name: "screen",
  usage: "-t <tab> [--until <regex> | --idle] [--lines <n>]",
  about: "the screen of a tab as the user sees it, at once or after a wait",
  flags: [
    TAB_FLAG,
    {
      name: "lines",
      value: "n",
      about:
        "the last n lines, scrolled ones too (default: the visible screen)",
    },
    {
      name: "until",
      value: "regex",
      about: "wait until a line on the screen matches",
    },
    {
      name: "idle",
      about: `wait until the output has stopped for ${DEFAULT_IDLE_S} s, or the prompt is back`,
    },
    { name: "idle-for", value: "seconds", about: "the same with another time" },
    {
      name: "wait",
      value: "seconds",
      about: "how long to wait for that (default 50)",
    },
  ],
  details:
    "At the prompt it says so when text there was typed and not sent.\n--until also matches what an earlier command left on the screen; for the output of one command use\n`gyll wait <command-id> --until`. Exit code 124: the time was up first; the screen is printed all the same.",
  examples: [
    "gyll screen -t web",
    "gyll screen -t web --until 'login:'",
    "gyll screen -t web --idle --lines 200",
  ],
  async run(args, context) {
    args.positional();
    const lines = args.integer("lines", { min: 1, max: 5000 });
    const idleS =
      args.number("idle-for", { min: 0.1, max: 600 }) ??
      (args.has("idle") ? DEFAULT_IDLE_S : undefined);
    const until = args.get("until");
    const waits = until !== undefined || idleS !== undefined;
    if (args.has("wait") && !waits) {
      throw usageError(
        "--wait needs something to wait for: --until <regex> or --idle.",
      );
    }
    const waitMs = waits ? Math.min(readWaitMs(args), 600_000) : 0;
    const tab = await requireTab(args, context);
    const report = await readScreen(context, tab, {
      waitMs,
      ...(lines ? { lines } : {}),
      ...(until !== undefined ? { until } : {}),
      ...(idleS !== undefined ? { idleMs: Math.round(idleS * 1000) } : {}),
    });
    const answer = presentScreen(report, tab);
    if (report.reached !== false) return answer;
    return {
      ...answer,
      notes: [
        until !== undefined
          ? `no line matched ${JSON.stringify(until)} within ${waitMs / 1000} s`
          : `the output did not stop within ${waitMs / 1000} s`,
        ...(answer.notes ?? []),
      ],
      exitCode: EXIT_NOT_FINISHED,
    };
  },
};
