import type {
  CommandReport,
  OutputRange,
  TerminalTabDescription,
} from "@gyshell/shared";
import type { ParsedArguments } from "../frame/arguments";
import { gapMarker, MAX_ANSWER_BYTES } from "../frame/boundedText";
import type { Answer, Command, CommandContext, Flag } from "../frame/command";
import { EXIT_FAILED, EXIT_NOT_FINISHED } from "../frame/exitCodes";
import { GyllError, usageError } from "../frame/errors";
import {
  formatBytes,
  formatDuration,
  formatTime,
  oneLine,
  shellWord,
  table,
} from "../frame/format";
import { GatewayError } from "../frame/gatewayClient";
import { readStdin } from "../frame/stdin";
import {
  describeRunning,
  explainTabError,
  listTabs,
  requireTab,
  TAB_FLAG,
  tabWord,
  type NamedTab,
} from "./tabs";

const DEFAULT_WAIT_S = 50;
const MAX_WAIT_S = 24 * 60 * 60;
/** After this long the reader is told how to go on, in case the call is cut off. */
const FIRST_NOTE_MS = 5_000;
/** One request; a longer wait is several, so that a dead connection is noticed. */
const WAIT_STEP_MS = 50_000;
const FULL_PART_BYTES = 1024 * 1024;
const COMMAND_ID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const WAIT_FLAG: Flag = {
  name: "wait",
  value: "seconds",
  about: `how long to wait (default ${DEFAULT_WAIT_S}); 0 does not wait`,
};
const UNTIL_FLAG: Flag = {
  name: "until",
  value: "regex",
  about:
    "end the wait with 0 when a line of its output matches; 125 when it ends well without",
};
const FULL_FLAG: Flag = {
  name: "full",
  about: "print all output, for a pipe (default: 16 KB, beginning and end)",
};

export const readWaitMs = (args: ParsedArguments): number =>
  (args.number("wait", { min: 0, max: MAX_WAIT_S }) ?? DEFAULT_WAIT_S) * 1000;

const looksBinary = (text: string): boolean => {
  const sample = text.slice(0, 4096);
  const broken = sample.match(/\ufffd/g)?.length ?? 0;
  return broken > 8 && broken > sample.length * 0.05;
};

const lineRange = ({ fromLine, toLine, bytes }: OutputRange): string =>
  toLine > fromLine
    ? `lines ${fromLine}-${toLine}, ${formatBytes(bytes)}`
    : formatBytes(bytes);

/** The part of the output an answer holds, as one text. */
function joinOutput(report: CommandReport): string {
  const { parts, omitted } = report.output;
  if (parts.length < 2 || !omitted)
    return parts.map((part) => part.text).join("");
  const [head, tail] = parts;
  return `${head.text}${head.text.endsWith("\n") ? "" : "\n"}${gapMarker(lineRange(omitted))}${tail.text}`;
}

/** Text that ends inside a line goes on at a byte: its line would begin with what was shown already. */
const readRestCommand = ({
  commandId,
  output: { parts, omitted },
}: CommandReport): string =>
  parts[0]?.text.endsWith("\n")
    ? `gyll output ${commandId} --from-line ${omitted!.fromLine}`
    : `gyll output ${commandId} --from-byte ${omitted!.fromByte}`;

/** All of a command's output from a byte on, part by part. */
async function readAll(
  context: CommandContext,
  report: CommandReport,
  request: Record<string, unknown> = {},
): Promise<string> {
  const gateway = await context.gateway();
  const texts: string[] = [];
  let position: Record<string, unknown> = request;
  /** Where the next part should begin. The middle of a long output is not kept, and goes on growing while it runs. */
  let expected: Pick<OutputRange, "fromLine" | "fromByte"> | undefined;
  for (;;) {
    const part = await gateway.request<CommandReport>(
      "terminal:readCommandOutput",
      {
        commandId: report.commandId,
        maxBytes: FULL_PART_BYTES,
        forward: true,
        ...position,
      },
    );
    const { parts, lost, omitted } = part.output;
    const [start] = parts;
    const missed = expected ?? lost;
    if (start && missed && start.fromByte > missed.fromByte) {
      const range = {
        ...missed,
        toLine: start.fromLine - 1,
        bytes: start.fromByte - missed.fromByte,
      };
      const isInLine = texts.length > 0 && !texts.at(-1)!.endsWith("\n");
      texts.push(
        `${isInLine ? "\n" : ""}[gyll: ${lineRange(range)} are not kept]\n`,
      );
    }
    texts.push(parts.map(({ text }) => text).join(""));
    if (!omitted) return texts.join("");
    expected = omitted;
    position = {
      ...(request.raw ? { raw: true } : {}),
      fromByte: omitted.fromByte,
    };
  }
}

export interface Presentation {
  tab?: Pick<TerminalTabDescription, "id" | "title"> &
    Pick<NamedTab, "calledAs">;
  full?: string;
  /** The pattern that was waited for: the way to go on repeats it. */
  until?: string;
  /** Said about the command's state instead of what a wait would say. */
  stateNote?: string;
}

/** With the pattern: without it the wait for a server would only end with the server. */
export const waitAgain = (
  commandId: string,
  { until, fromLine = 1 }: { until?: string; fromLine?: number },
): string =>
  `gyll wait ${commandId}${until !== undefined ? ` --until ${shellWord(until)}` : ""}${fromLine > 1 ? ` --from-line ${fromLine}` : ""}`;

const describeStart = ({ startedAt }: CommandReport): string =>
  `started ${formatDuration(Date.now() - startedAt)} ago`;

/** How a command stands, for stderr, and gyll's exit code for it. */
function presentState(
  report: CommandReport,
  { tab, until }: Presentation,
): { notes: string[]; exitCode: number } {
  const { commandId, output } = report;
  const title = tab?.title ?? report.terminalId;
  const name = tabWord(tab ?? { id: report.terminalId });
  // Several calls of one bash block are shown with all their stderr at the end: each line says where it is from.
  const where = JSON.stringify(title);
  if (report.state === "finished" && report.exitCode !== undefined) {
    const code = report.exitCode;
    // A shell sees only 8 bits; a failure must not become 0.
    const exitCode = code !== 0 && (code & 0xff) === 0 ? 1 : code & 0xff;
    return {
      notes: code === 0 ? [] : [`exit code ${code} in ${where}`],
      exitCode,
    };
  }
  if (report.state === "running") {
    if (report.untilMatched) {
      return {
        notes: [
          `matched; the command goes on running in ${where} (command ${commandId})`,
        ],
        exitCode: 0,
      };
    }
    const goOn = waitAgain(commandId, { until, fromLine: output.nextLine });
    if (report.waitingForInput) {
      const { line, fullScreen } = report.waitingForInput;
      return {
        notes: [
          fullScreen
            ? `a full-screen program is open in ${where} (command ${commandId}). See it: gyll screen -t ${name}. Keys: gyll send -t ${name} q`
            : `the command in ${where} seems to wait for input at ${JSON.stringify(line)} (command ${commandId}). Answer: gyll send -t ${name} '<text>' Enter`,
          `then go on waiting: ${goOn}`,
        ],
        exitCode: EXIT_NOT_FINISHED,
      };
    }
    return {
      notes: [
        `still running in ${where}, ${describeStart(report)} (command ${commandId}). Go on waiting: ${goOn}`,
      ],
      exitCode: EXIT_NOT_FINISHED,
    };
  }
  return {
    notes: [
      `the outcome in ${where} is unknown. ${report.note ?? "The command did not report its end."}`,
      "Check what it did before you run it again.",
    ],
    exitCode: EXIT_FAILED,
  };
}

export function presentReport(
  report: CommandReport,
  presentation: Presentation,
): Answer {
  const { output, capture } = report;
  const isFull = presentation.full !== undefined;
  const text = presentation.full ?? joinOutput(report);
  const isBinary = !isFull && looksBinary(text);
  const state = presentState(report, presentation);
  const notes = [
    ...(isBinary
      ? [
          `the output is binary (${formatBytes(output.totalBytes)}) and not shown. Files: gyll file get`,
        ]
      : []),
    ...(output.omitted && !isFull && !isBinary
      ? [
          `${lineRange(output.omitted)} of ${output.totalLines} lines left out. Read them: ${readRestCommand(report)}`,
        ]
      : []),
    ...(capture.expired
      ? ["its output is too old: GyShell kept only the outcome"]
      : []),
    ...(capture.lostBytes > 0 && !capture.expired
      ? [
          `GyShell keeps 16 MB of an output, its beginning and its end: ${output.lost ? lineRange(output.lost) : formatBytes(capture.lostBytes)} in the middle are missing`,
        ]
      : []),
    ...(report.isolated
      ? [
          `it ran in a subshell of ${JSON.stringify(presentation.tab?.title ?? report.terminalId)} (it uses exit, exec or set -e): its cd and variables did not stay in the tab`,
        ]
      : []),
    ...(presentation.stateNote ? [presentation.stateNote] : state.notes),
  ];
  return {
    text: isBinary ? "" : text,
    notes,
    json: {
      ...(presentation.tab
        ? { tab: { id: presentation.tab.id, title: presentation.tab.title } }
        : {}),
      commandId: report.commandId,
      command: report.command,
      state: report.state,
      ...(report.exitCode !== undefined ? { exitCode: report.exitCode } : {}),
      ...(report.untilMatched !== undefined
        ? { untilMatched: report.untilMatched }
        : {}),
      ...(report.waitingForInput
        ? { waitingForInput: report.waitingForInput }
        : {}),
      ...(report.isolated ? { isolated: true } : {}),
      ...(report.note ? { note: report.note } : {}),
      startedAt: report.startedAt,
      ...(report.endedAt !== undefined ? { endedAt: report.endedAt } : {}),
      output: text,
      ...(output.omitted && !isFull ? { omitted: output.omitted } : {}),
      ...(output.lost ? { lost: output.lost } : {}),
      totalLines: output.totalLines,
      totalBytes: output.totalBytes,
      nextLine: output.nextLine,
      outputLostBytes: capture.lostBytes,
    },
    exitCode: state.exitCode,
  };
}

/** Goes on until the command ended, `--until` matched, it asks for something, or the time is up. */
async function waitOn(
  context: CommandContext,
  first: CommandReport,
  request: { deadline: number; fromLine?: number; until?: string },
): Promise<CommandReport> {
  const gateway = await context.gateway();
  let report = first;
  while (
    report.state === "running" &&
    !report.untilMatched &&
    !report.waitingForInput
  ) {
    const remainingMs = request.deadline - Date.now();
    if (remainingMs <= 0) break;
    const waitMs = Math.min(WAIT_STEP_MS, remainingMs);
    report = {
      ...(await gateway
        .request<CommandReport>(
          "terminal:waitCommand",
          {
            commandId: report.commandId,
            waitMs: Math.ceil(waitMs),
            maxBytes: MAX_ANSWER_BYTES,
            ...(request.fromLine ? { fromLine: request.fromLine } : {}),
            ...(request.until ? { until: request.until } : {}),
          },
          waitMs,
        )
        .catch(explainPattern)),
      ...(first.isolated ? { isolated: true } : {}),
    };
  }
  return report;
}

/** `--until` promises output that did not come when the command ends well without it. */
function checkUntil(
  answer: Answer,
  report: CommandReport,
  until: string | undefined,
): Answer {
  if (!until || report.untilMatched || report.state !== "finished")
    return answer;
  return {
    ...answer,
    notes: [
      ...(answer.notes ?? []),
      `the command ended before any line matched ${JSON.stringify(until)}`,
    ],
    exitCode: answer.exitCode === 0 ? EXIT_FAILED : answer.exitCode,
  };
}

export const exec: Command = {
  name: "exec",
  usage: "-t <tab> [--wait <s>] [--until <regex>] [-- <command>]",
  about: "run a command in a tab; prints its output, ends with its exit code",
  flags: [
    TAB_FLAG,
    WAIT_FLAG,
    UNTIL_FLAG,
    {
      name: "intent",
      value: "label",
      about: "what it is for, shown in GyShell (40 characters)",
    },
    FULL_FLAG,
  ],
  takesCommand: true,
  details: [
    "The command comes after `--` or, best for several lines and for anything with quotes, from stdin:",
    "",
    "  gyll exec -t web <<'EOF'",
    "  cd /srv/app && git pull",
    "  npm run build",
    "  EOF",
    "",
    "One quoted word after `--` is shell code for the tab. Several words are passed on as your shell split them.",
    "Directory and variables stay in the tab for the next command, as in any terminal (not after exit or set -e).",
    "Do not add `| tail`: gyll shortens long output itself, and behind a pipe the exit code is that of tail.",
    "A script of several lines ends with the code of its last line; with `set -e` at its beginning, at the first failure.",
    "Exit codes: the command's own; 124 still running, nothing was stopped; 125 gyll could not do it.",
  ].join("\n"),
  examples: [
    "gyll exec -t web -- 'cd /srv/app && make test'",
    "gyll exec -t web --intent 'Read disk usage' -- df -h",
    "gyll exec -t web --until 'listening on' -- 'npm run dev'",
    "gyll exec -t web --full -- cat big.json | jq .version",
  ],
  async run(args, context) {
    const typed = args.command;
    if (typed && typed.length === 0) {
      throw usageError("There is no command after `--`.");
    }
    const tab = await requireTab(args, context);
    const text = typed
      ? typed.length === 1
        ? { command: typed[0] }
        : { args: typed }
      : {
          command: await readStdin(context.stdin, {
            message: "There is no command.",
            hint: `Give it after \`--\` or on stdin: gyll exec -t ${tabWord(tab)} -- <command>`,
          }),
        };
    if ("command" in text && !text.command!.trim()) {
      throw usageError("The command is empty.");
    }
    const waitMs = readWaitMs(args);
    const deadline = Date.now() + waitMs;
    const until = args.get("until");
    const gateway = await context.gateway();
    const firstWaitMs = Math.min(waitMs, FIRST_NOTE_MS);
    const first = await gateway
      .request<CommandReport>(
        "terminal:runCommand",
        {
          terminalId: tab.id,
          ...text,
          ...(args.get("intent") ? { intent: args.get("intent") } : {}),
          ...(until ? { until } : {}),
          waitMs: Math.ceil(firstWaitMs),
          maxBytes: MAX_ANSWER_BYTES,
        },
        // A tab that is just starting is waited for as well.
        firstWaitMs + 20_000,
      )
      .catch((error) =>
        error instanceof GatewayError && error.details.commandId
          ? explainPattern(error)
          : explainTabError(error, tab),
      );
    if (
      first.state === "running" &&
      !first.untilMatched &&
      !first.waitingForInput &&
      waitMs > firstWaitMs
    ) {
      context.tell(
        `running in ${JSON.stringify(tab.title)} as command ${first.commandId}. If this call is cut off: ${waitAgain(first.commandId, { until })}`,
      );
    }
    const report = await waitOn(context, first, { deadline, until });
    return checkUntil(
      presentReport(report, {
        tab,
        until,
        ...(args.has("full") ? { full: await readAll(context, report) } : {}),
      }),
      report,
      until,
    );
  },
};

/** The command a call is about: named by id, or the one that runs in a tab now. */
async function requireCommandId(
  args: ParsedArguments,
  context: CommandContext,
): Promise<string> {
  const [id] = args.positional("command-id?");
  if (id && args.has("tab"))
    throw usageError("Give a command id or -t, not both.");
  if (id) {
    if (!COMMAND_ID.test(id)) {
      throw usageError(
        `${JSON.stringify(id)} is no command id.`,
        "It is the long id that exec printed. For the command that runs in a tab now: -t <tab>. Older ones: gyll history -t <tab>",
      );
    }
    return id;
  }
  const tab = await requireTab(args, context);
  if (tab.running?.commandId) return tab.running.commandId;
  const name = tabWord(tab);
  throw new GyllError(
    "NO_RUNNING_COMMAND",
    tab.running
      ? `${JSON.stringify(tab.title)} runs ${describeRunning(tab.running)}: gyll cannot follow what was typed by hand.`
      : `Nothing runs in ${JSON.stringify(tab.title)}.`,
    tab.running
      ? `Watch the screen instead: gyll screen -t ${name} --idle`
      : `Its last commands: gyll history -t ${name}`,
  );
}

/** A pattern that turned out unusable on the output: the command itself runs. */
const explainPattern = (error: unknown): never => {
  if (
    error instanceof GatewayError &&
    typeof error.details.commandId === "string"
  ) {
    throw new GyllError(
      "UNUSABLE_PATTERN",
      `${error.message}. The command itself has been started and is not affected.`,
      `Wait for it: gyll wait ${error.details.commandId}`,
    );
  }
  throw error;
};

const explainMissingCommand = (error: unknown): never => {
  if (error instanceof GatewayError && error.details.commandId) {
    return explainPattern(error);
  }
  if (error instanceof GatewayError && error.code === "NOT_FOUND") {
    throw new GyllError(
      "NO_SUCH_COMMAND",
      error.message,
      "Commands of an open tab: gyll history -t <tab>",
    );
  }
  throw error;
};

const tabOf = async (
  context: CommandContext,
  report: CommandReport,
): Promise<Presentation["tab"]> =>
  (await listTabs(context)).tabs.find(
    (tab) => tab.id === report.terminalId,
  ) ?? {
    id: report.terminalId,
    title: report.terminalId,
  };

export const wait: Command = {
  name: "wait",
  usage: "<command-id> | -t <tab> [--wait <s>] [--until <regex>]",
  about: "go on waiting for a command; ends with its exit code",
  flags: [
    TAB_FLAG,
    WAIT_FLAG,
    UNTIL_FLAG,
    {
      name: "from-line",
      value: "n",
      about: "print the output from this line on (what you have not seen)",
    },
    FULL_FLAG,
  ],
  details:
    "Also for a command that ended long ago: it answers at once. Ending gyll never ends the command.",
  examples: [
    "gyll wait 0c1f3c1e-8f0e-4d0c-9a53-0f6f3a1b2c4d --from-line 120",
    "gyll wait -t web --wait 600",
  ],
  async run(args, context) {
    const waitMs = readWaitMs(args);
    const deadline = Date.now() + waitMs;
    const fromLine = args.integer("from-line", {
      min: 1,
      max: Number.MAX_SAFE_INTEGER,
    });
    const until = args.get("until");
    const commandId = await requireCommandId(args, context);
    const gateway = await context.gateway();
    const stepMs = Math.min(waitMs, WAIT_STEP_MS);
    const first = await gateway
      .request<CommandReport>(
        "terminal:waitCommand",
        {
          commandId,
          waitMs: Math.ceil(stepMs),
          maxBytes: MAX_ANSWER_BYTES,
          ...(fromLine ? { fromLine } : {}),
          ...(until ? { until } : {}),
        },
        stepMs,
      )
      .catch(explainMissingCommand);
    const report = await waitOn(context, first, { deadline, fromLine, until });
    return checkUntil(
      presentReport(report, {
        tab: await tabOf(context, report),
        until,
        ...(args.has("full")
          ? {
              full: await readAll(
                context,
                report,
                fromLine ? { fromLine } : {},
              ),
            }
          : {}),
      }),
      report,
      until,
    );
  },
};

export const output: Command = {
  name: "output",
  usage: "<command-id> | -t <tab> [--from-line <n>] [--tail <n>] [--full]",
  about: "read the output of a command again, or the part that was left out",
  flags: [
    TAB_FLAG,
    { name: "from-line", value: "n", about: "start at this line" },
    { name: "lines", value: "n", about: "at most this many lines" },
    { name: "tail", value: "n", about: "the last lines" },
    {
      name: "from-byte",
      value: "n",
      about: "start at this byte (for output without line ends)",
    },
    FULL_FLAG,
    { name: "raw", about: "keep the lines that a progress bar overwrote" },
  ],
  details:
    "Ends with 0 when the output could be read, whatever the command's exit code. Pipe --full to search in it.",
  examples: [
    "gyll output 0c1f3c1e-8f0e-4d0c-9a53-0f6f3a1b2c4d --from-line 61",
    "gyll output 0c1f3c1e-8f0e-4d0c-9a53-0f6f3a1b2c4d --full | grep -n -i error",
  ],
  async run(args, context) {
    const position = (name: string, min: number) =>
      args.integer(name, { min, max: Number.MAX_SAFE_INTEGER });
    const request = Object.fromEntries(
      Object.entries({
        fromLine: position("from-line", 1),
        lines: position("lines", 1),
        tail: position("tail", 1),
        fromByte: position("from-byte", 0),
        raw: args.has("raw") || undefined,
      }).filter(([, value]) => value !== undefined),
    );
    const starts = ["from-line", "tail", "from-byte"].filter((name) =>
      args.has(name),
    );
    if (starts.length > 1) {
      throw usageError(
        `Give only one of ${starts.map((name) => `--${name}`).join(", ")}.`,
      );
    }
    const commandId = await requireCommandId(args, context);
    const gateway = await context.gateway();
    const report = await gateway
      .request<CommandReport>("terminal:readCommandOutput", {
        commandId,
        maxBytes: MAX_ANSWER_BYTES,
        forward:
          args.has("from-line") || args.has("from-byte") || args.has("lines"),
        ...request,
      })
      .catch(explainMissingCommand);
    const full =
      args.has("full") && report.output.omitted
        ? await readAll(context, report, request)
        : args.has("full")
          ? joinOutput(report)
          : undefined;
    const stateNote =
      report.state === "finished"
        ? `the command ended with exit code ${report.exitCode}`
        : report.state === "running"
          ? `still running, ${describeStart(report)}`
          : `its outcome is unknown. ${report.note ?? ""}`.trim();
    const answer = presentReport(report, {
      tab: await tabOf(context, report),
      stateNote,
      ...(full !== undefined ? { full } : {}),
    });
    if (starts.length > 0 && !answer.text && !report.capture.expired) {
      const { totalLines, totalBytes } = report.output;
      answer.notes?.unshift(
        `nothing there: the output has ${totalLines} ${totalLines === 1 ? "line" : "lines"}, ${formatBytes(totalBytes)}`,
      );
    }
    return { ...answer, exitCode: 0 };
  },
};

/** Exit code 0 is no interruption, whatever was pressed: a program may handle Ctrl+C, and bash 3.2 goes on with a list. */
const describeInterrupted = (exitCode: number | undefined): string =>
  exitCode === undefined
    ? "interrupted"
    : exitCode === 0
      ? "Ctrl+C was sent, but the command went on and ended by itself with exit code 0: look at its output"
      : `interrupted (exit code ${exitCode})`;

export const interrupt: Command = {
  name: "interrupt",
  usage: "-t <tab> | <command-id>",
  about: "press Ctrl+C for what runs in a tab",
  flags: [TAB_FLAG],
  details:
    "Prints what the program wrote after it, and ends when the tab is free (5 s at most, then with 124).\nWith a command id, only if that command still runs. A program that ignores Ctrl+C: try gyll send -t <tab> 'C-\\'.",
  examples: ["gyll interrupt -t web"],
  namesInstance: true,
  async run(args, context) {
    const [id] = args.positional("command-id?");
    if (id && !COMMAND_ID.test(id))
      throw usageError(
        `${JSON.stringify(id)} is no command id. Name a tab with -t.`,
      );
    const gateway = await context.gateway();
    const named = id ? undefined : await requireTab(args, context);
    const terminalId =
      named?.id ??
      (
        await gateway
          .request<CommandReport>("terminal:readCommandOutput", {
            commandId: id,
            maxBytes: 4,
          })
          .catch(explainMissingCommand)
      ).terminalId;
    const result = await gateway.request<{
      interrupted: boolean;
      tab: TerminalTabDescription;
      report?: CommandReport;
    }>(
      "terminal:interruptCommand",
      { terminalId, ...(id ? { commandId: id } : {}), maxBytes: 2048 },
      10_000,
    );
    const { interrupted, tab, report } = result;
    const name = tabWord(named ?? tab);
    const stillRuns = interrupted && tab.running !== undefined;
    return {
      ...(report ? { text: joinOutput(report) } : {}),
      notes: [
        !interrupted
          ? id
            ? "that command does not run any more; nothing was interrupted"
            : `nothing runs in ${JSON.stringify(tab.title)}`
          : stillRuns
            ? `Ctrl+C was sent, but it still runs. Look: gyll screen -t ${name}. Harder: gyll send -t ${name} 'C-\\'`
            : `${describeInterrupted(report?.exitCode)}; ${JSON.stringify(tab.title)} is free`,
      ],
      json: {
        interrupted,
        stillRuns,
        ...(report?.exitCode !== undefined
          ? { exitCode: report.exitCode }
          : {}),
        ...(report ? { output: joinOutput(report) } : {}),
        tab: { id: tab.id, title: tab.title, state: tab.state },
      },
      exitCode: stillRuns ? EXIT_NOT_FINISHED : 0,
    };
  },
};

export const history: Command = {
  name: "history",
  usage: "-t <tab> [--limit <n>]",
  about: "the last commands of a tab, with ids and exit codes",
  flags: [
    TAB_FLAG,
    { name: "limit", value: "n", about: "how many (default 20)" },
  ],
  details:
    'All of them: started through gyll, by the GyShell agent, or typed by the user. What the user typed is listed as\n"(typed by hand)" with its time and exit code; its text is on the screen (gyll screen -t <tab> --lines 200).',
  examples: ["gyll history -t web", "gyll history -t web --limit 5"],
  async run(args, context) {
    args.positional();
    const limit = args.integer("limit", { min: 1, max: 1000 }) ?? 20;
    const tab = await requireTab(args, context);
    const { commands } = await (
      await context.gateway()
    ).request<{
      commands: Array<{
        commandId?: string;
        command?: string;
        intent?: string;
        status: string;
        exitCode?: number;
        startedAt: number;
        endedAt?: number;
        by: "user" | "gyshell-agent" | "external";
      }>;
    }>("terminal:listCommands", { terminalId: tab.id, limit });
    const who = { user: "user", "gyshell-agent": "agent", external: "gyll" };
    return {
      text: commands.length
        ? `${table(
            commands.map((entry) => [
              entry.commandId ?? "-",
              entry.status === "running"
                ? "running"
                : entry.exitCode !== undefined && entry.exitCode >= 0
                  ? `exit ${entry.exitCode}`
                  : "unknown",
              formatTime(entry.startedAt),
              formatDuration((entry.endedAt ?? Date.now()) - entry.startedAt),
              who[entry.by],
              `${entry.command ? oneLine(entry.command, 80) : "(typed by hand)"}${entry.intent ? `  # ${entry.intent}` : ""}`,
            ]),
          )}\n`
        : "",
      notes: commands.length
        ? []
        : [
            `no command has been run in ${JSON.stringify(tab.title)} yet: none typed and sent, none through gyll or the agent`,
            ...(tab.unsentInput
              ? [
                  `text that was not sent stands at its prompt: gyll screen -t ${tabWord(tab)}`,
                ]
              : []),
          ],
      json: { tab: { id: tab.id, title: tab.title }, commands },
    };
  },
};
