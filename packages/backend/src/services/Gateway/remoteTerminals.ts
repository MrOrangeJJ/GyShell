import {
  describeTerminalConnectionStatus,
  encodeTerminalKey,
  TERMINAL_ACTIVITY_INTENT_MAX_CHARACTERS,
  type CommandHistoryEntry,
  type CommandReport,
  type RunningCommandDescription,
  type TerminalInputReport,
  type TerminalScreenReport,
  type TerminalTabDescription,
  type TerminalTabState,
} from "@gyshell/shared";
import type { TerminalService } from "../TerminalService";
import { joinCommandArguments } from "../terminal/commands/commandArguments";
import {
  byteOfNewOutput,
  sliceCommandOutput,
  splitOutput,
  type CommandOutputRequest,
} from "../terminal/commands/commandOutputSlice";
import {
  LinePatternError,
  type LinePattern,
} from "../terminal/commands/LinePattern";
import { looksLikeInputPrompt } from "../terminal/commands/inputPromptDetection";
import {
  throwIfTerminalOperationAborted,
  waitForTerminalDelay,
} from "../terminal/runtime/terminalAbort";
import { shouldIsolateUnixAgentCommand } from "../terminal/UnixCommandIsolation";
import { WebSocketRpcError } from "./webSocket/rpcErrors";

/**
 * Terminal tabs for a client that acts on its own (the `gyll` CLI): what is in them, one command at a time with its
 * exit code and output, keys, and the rendered screen. Nothing is kept here. A wait lives as long as the request it
 * answers: it ends with the client's connection, and it never stops what runs in the tab.
 */

type RemoteTerminalService = Pick<
  TerminalService,
  | "getDisplayTerminals"
  | "getTerminalById"
  | "getTerminalRuntimeSnapshot"
  | "getTerminalActivities"
  | "getMonitorIdentity"
  | "getRenderMetadata"
  | "getCommandShellFamily"
  | "getCwd"
  | "getActiveCommand"
  | "readPromptInput"
  | "createTerminalRuntimeGuard"
  | "runCommandNoWait"
  | "waitForCommandEnd"
  | "findCommandTerminalId"
  | "getCommandTask"
  | "getLiveCommandOutput"
  | "readCommandOutputFrom"
  | "getScreenState"
  | "getRecentOutput"
  | "getCurrentOffset"
  | "writeInputSequence"
  | "interrupt"
>;

export type RemoteCommandText = { command: string } | { args: string[] };

export interface RemoteCommandWait {
  waitMs: number;
  maxBytes: number;
  fromLine?: number;
  /** Matched against each line the command printed. */
  until?: LinePattern;
}

export interface RemoteOutputRequest extends CommandOutputRequest {
  /** Keep the lines a progress bar replaced. */
  raw?: boolean;
}

export type RemoteInput = { text: string } | { key: string };

/** How long to look for what input leads to; without it nothing is reported. */
export interface RemoteInputFollow {
  waitMs: number;
  /** Silence that counts as an answer. */
  idleMs: number;
  maxBytes: number;
}

const COMMAND_PREVIEW_MAX_CHARACTERS = 200;
/** It is parsed before it runs, which nothing else may wait for. */
const COMMAND_MAX_BYTES = 256 * 1024;
/** A start waits this long for a tab that is about to be ready. */
const STARTING_TAB_MAX_WAIT_MS = 20_000;
/** The prompt follows the end of the previous command within moments. */
const PROMPT_RETURN_MAX_WAIT_MS = 2_000;
/** A command that was just told to end (a key, Ctrl+C) needs a moment for it. */
const ENDING_COMMAND_MAX_WAIT_MS = 500;
/** Of a line without an end, what is searched again when more of it arrives. */
const MAX_UNFINISHED_LINE_CHARACTERS = 64 * 1024;
const PROMPT_DRAW_POLL_MS = 20;
const STATE_POLL_MS = 100;
const PROGRESS_POLL_MS = 200;
const INPUT_PROMPT_SILENCE_MS = 3_000;
const PROMPT_SETTLE_MS = 300;
const INTERRUPT_MAX_WAIT_MS = 5_000;
const INPUT_KEY_INTERVAL_MS = 100;

const preview = (command: string): string => {
  const line = command
    .slice(0, COMMAND_PREVIEW_MAX_CHARACTERS * 10)
    .replace(/\s+/g, " ")
    .trim();
  return line.length > COMMAND_PREVIEW_MAX_CHARACTERS
    ? `${line.slice(0, COMMAND_PREVIEW_MAX_CHARACTERS)}…`
    : line;
};

const requireTab = (
  terminalService: RemoteTerminalService,
  terminalId: string,
) => {
  const terminal = terminalService.getTerminalById(terminalId);
  if (!terminal) {
    throw new WebSocketRpcError(
      "NOT_FOUND",
      `No open tab has the id ${terminalId}.`,
    );
  }
  return terminal;
};

/** What runs in the tab now: a tracked command, or one a person typed. */
const findRunning = (
  terminalService: RemoteTerminalService,
  terminalId: string,
): RunningCommandDescription | undefined => {
  const active = terminalService.getActiveCommand(terminalId);
  if (active) {
    const { activityContext } = active;
    return {
      commandId: active.id,
      command: preview(active.command),
      ...(activityContext?.intent ? { intent: activityContext.intent } : {}),
      startedAt: active.startTime,
      by: activityContext?.sessionId ? "gyshell-agent" : "external",
    };
  }
  const typed = terminalService
    .getTerminalActivities(terminalId)
    .find((activity) => activity.status === "running");
  return typed
    ? {
        ...(typed.command ? { command: preview(typed.command) } : {}),
        startedAt: typed.startedAt,
        by: "user",
      }
    : undefined;
};

const readState = (
  terminalService: RemoteTerminalService,
  terminalId: string,
): TerminalTabState => {
  const snapshot = terminalService.getTerminalRuntimeSnapshot(terminalId);
  if (!snapshot || snapshot.runtimeState === "exited") return "disconnected";
  if (snapshot.runtimeState !== "ready") return "initializing";
  if (snapshot.canRunCommand) return "idle";
  return snapshot.commandProtocolAvailable === false ? "untracked" : "busy";
};

export function describeTab(
  terminalService: RemoteTerminalService,
  terminalId: string,
): TerminalTabDescription {
  const terminal = requireTab(terminalService, terminalId);
  const state = readState(terminalService, terminalId);
  const identity = terminalService.getMonitorIdentity(terminalId);
  const os = terminalService.getRenderMetadata(terminalId).remoteOs;
  const shell = terminalService.getCommandShellFamily(terminalId);
  const cwd = terminalService.getCwd(terminalId);
  const running =
    state === "disconnected"
      ? undefined
      : findRunning(terminalService, terminalId);
  const connectionNote = describeTerminalConnectionStatus(
    terminal.connectionStatus,
  );
  return {
    id: terminal.id,
    title: terminal.title,
    type: terminal.type,
    ...(identity?.startsWith("ssh://")
      ? { host: identity.replace(/ssh:\/\//g, "") }
      : {}),
    ...(os ? { os } : {}),
    ...(shell ? { shell } : {}),
    state,
    ...(cwd ? { cwd } : {}),
    ...(running ? { running } : {}),
    ...(state === "idle" &&
    terminalService.readPromptInput(terminalId).state === "typed"
      ? { unsentInput: true }
      : {}),
    ...(state === "disconnected"
      ? {
          reconnectable:
            terminalService.getTerminalRuntimeSnapshot(terminalId)
              ?.reconnectable === true,
        }
      : {}),
    ...(connectionNote ? { connectionNote } : {}),
  };
}

export const describeTabs = (
  terminalService: RemoteTerminalService,
): TerminalTabDescription[] =>
  terminalService
    .getDisplayTerminals()
    .map((terminal) => describeTab(terminalService, terminal.id));

/** Waits until a tab that is starting can take a command, or cannot any more. */
export async function waitForTabReady(
  terminalService: RemoteTerminalService,
  terminalId: string,
  waitMs: number,
  signal: AbortSignal,
): Promise<TerminalTabDescription> {
  const deadline = Date.now() + waitMs;
  for (;;) {
    const tab = describeTab(terminalService, terminalId);
    const settled =
      tab.state === "busy"
        ? tab.running !== undefined
        : tab.state !== "initializing";
    if (settled || Date.now() >= deadline) return tab;
    await waitForTerminalDelay(STATE_POLL_MS, signal);
  }
}

/** Refuses a tab that cannot take a command now, after giving one that is about to a moment. */
async function admitCommand(
  terminalService: RemoteTerminalService,
  terminalId: string,
  waitMs: number,
  signal: AbortSignal,
): Promise<void> {
  const startedAt = Date.now();
  for (;;) {
    const tab = describeTab(terminalService, terminalId);
    const waited = Date.now() - startedAt;
    if (tab.state === "idle") {
      const prompt = terminalService.readPromptInput(terminalId);
      if (prompt.state === "empty") return;
      if (prompt.state === "drawing") {
        await waitForTerminalDelay(PROMPT_DRAW_POLL_MS, signal);
        continue;
      }
      throw new WebSocketRpcError(
        "BUSY",
        "Text that was not sent yet stands at the prompt of this tab.",
        {
          tab,
          unsentInput: true,
          ...(prompt.text ? { unsentText: preview(prompt.text) } : {}),
        },
      );
    }
    if (tab.state === "disconnected") {
      throw new WebSocketRpcError(
        "NOT_READY",
        `The tab is disconnected.${tab.connectionNote ? ` ${tab.connectionNote}` : ""}`,
        { tab },
      );
    }
    if (tab.state === "untracked") {
      throw new WebSocketRpcError(
        "UNSUPPORTED",
        "The shell in this tab cannot report when a command ends.",
        { tab },
      );
    }
    if (
      tab.state === "busy" &&
      tab.running &&
      waited >= ENDING_COMMAND_MAX_WAIT_MS
    ) {
      throw new WebSocketRpcError("BUSY", "Another command runs in this tab.", {
        tab,
      });
    }
    const hasHadPrompt =
      terminalService.getTerminalRuntimeSnapshot(terminalId)
        ?.shellInputState === "busy";
    const limit =
      hasHadPrompt || tab.running
        ? PROMPT_RETURN_MAX_WAIT_MS
        : Math.min(
            STARTING_TAB_MAX_WAIT_MS,
            Math.max(waitMs, PROMPT_RETURN_MAX_WAIT_MS),
          );
    if (waited >= limit) {
      throw new WebSocketRpcError(
        tab.state === "initializing" ? "NOT_READY" : "BUSY",
        tab.state === "initializing"
          ? `The tab is still starting.${tab.connectionNote ? ` ${tab.connectionNote}` : ""}`
          : "The shell in this tab is not at its prompt.",
        { tab },
      );
    }
    await waitForTerminalDelay(STATE_POLL_MS, signal);
  }
}

const requireCommandTerminalId = (
  terminalService: RemoteTerminalService,
  commandId: string,
): string => {
  const terminalId = terminalService.findCommandTerminalId(commandId);
  if (terminalId === undefined) {
    throw new WebSocketRpcError(
      "NOT_FOUND",
      `No command has the id ${commandId}. It was never started here, or its record is gone: GyShell keeps a limited number of them, and those of a closed tab only until it restarts.`,
    );
  }
  return terminalId;
};

export function reportCommand(
  terminalService: RemoteTerminalService,
  commandId: string,
  request: RemoteOutputRequest,
): CommandReport {
  const terminalId = requireCommandTerminalId(terminalService, commandId);
  const task = terminalService.getCommandTask(terminalId, commandId);
  const snapshot = terminalService.getLiveCommandOutput(terminalId, commandId);
  if (!task || !snapshot) {
    throw new WebSocketRpcError(
      "NOT_FOUND",
      `The record of command ${commandId} is gone.`,
    );
  }
  const { capture, gap } = snapshot;
  const output = splitOutput(
    snapshot.output,
    snapshot.overwrittenLines,
    gap,
    request.raw,
  );
  return {
    commandId,
    terminalId,
    command: preview(snapshot.command),
    state: snapshot.executionState,
    ...(snapshot.executionState === "finished" &&
    snapshot.exitCode !== undefined
      ? { exitCode: snapshot.exitCode }
      : {}),
    ...(task.terminalStatus ? { note: task.terminalStatus } : {}),
    startedAt: task.startTime,
    ...(task.endTime !== undefined ? { endedAt: task.endTime } : {}),
    output: sliceCommandOutput(output, request, snapshot.lastLineIsOpen),
    capture: {
      state: capture.state,
      lostBytes:
        gap?.utf8Bytes ??
        Math.max(
          0,
          capture.observedUtf8Bytes - Buffer.byteLength(snapshot.output),
        ),
      expired: capture.reason === "record_expired",
    },
  };
}

/** Looks for a pattern in the lines a command prints, each of them once, also where they are not kept. */
class OutputWatcher {
  private position = 0;
  /** The last line may still grow: it is looked at again. */
  private unfinishedLine = "";
  private lastRevision = -1;

  constructor(
    private readonly terminalService: RemoteTerminalService,
    private readonly terminalId: string,
    private readonly commandId: string,
    private readonly pattern: LinePattern,
  ) {}

  matches(): boolean {
    const revision = this.terminalService.getActiveCommand(this.terminalId)
      ?.capture?.revision;
    if (revision !== undefined && revision === this.lastRevision) return false;
    this.lastRevision = revision ?? -1;
    const { text, position } = this.terminalService.readCommandOutputFrom(
      this.terminalId,
      this.commandId,
      this.position,
    );
    this.position = position;
    const fresh = this.unfinishedLine + text;
    this.unfinishedLine = fresh
      .slice(fresh.lastIndexOf("\n") + 1)
      .slice(-MAX_UNFINISHED_LINE_CHARACTERS);
    return this.pattern.matches(fresh);
  }
}

/** Notices that a silent program has a question on the screen. */
class InputPromptWatcher {
  private lastOffset = -1;
  private silentSince = 0;

  constructor(
    private readonly terminalService: RemoteTerminalService,
    private readonly terminalId: string,
    private readonly silenceMs = INPUT_PROMPT_SILENCE_MS,
  ) {}

  check(): CommandReport["waitingForInput"] {
    const offset = this.terminalService.getCurrentOffset(this.terminalId);
    if (offset !== this.lastOffset) {
      this.lastOffset = offset;
      this.silentSince = Date.now();
      return undefined;
    }
    if (Date.now() - this.silentSince < this.silenceMs) return undefined;
    const screen = this.terminalService.getScreenState(this.terminalId);
    if (!screen) return undefined;
    const line = screen.cursorLineText.trim();
    return screen.fullScreen || looksLikeInputPrompt(line)
      ? {
          line: line.slice(-COMMAND_PREVIEW_MAX_CHARACTERS),
          fullScreen: screen.fullScreen,
        }
      : undefined;
  }
}

export async function waitForCommand(
  terminalService: RemoteTerminalService,
  commandId: string,
  { waitMs, maxBytes, fromLine, until }: RemoteCommandWait,
  signal: AbortSignal,
): Promise<CommandReport> {
  const terminalId = requireCommandTerminalId(terminalService, commandId);
  const deadline = Date.now() + waitMs;
  const watcher = until
    ? new OutputWatcher(terminalService, terminalId, commandId, until)
    : undefined;
  const prompts = new InputPromptWatcher(terminalService, terminalId);
  const searchOutput = (): boolean => {
    try {
      return watcher?.matches() ?? false;
    } catch (error) {
      if (!(error instanceof LinePatternError)) throw error;
      // The command has started all the same: the client has to learn its id.
      throw new WebSocketRpcError(
        "BAD_REQUEST",
        `The pattern cannot be used: ${error.message}`,
        { commandId },
      );
    }
  };
  let untilMatched = false;
  let waitingForInput: CommandReport["waitingForInput"];
  for (;;) {
    const isRunning =
      terminalService.getActiveCommand(terminalId)?.id === commandId;
    untilMatched = searchOutput();
    if (untilMatched || !isRunning) break;
    waitingForInput = prompts.check();
    const remainingMs = deadline - Date.now();
    if (waitingForInput || remainingMs <= 0) break;
    await terminalService.waitForCommandEnd(
      terminalId,
      commandId,
      Math.min(PROGRESS_POLL_MS, remainingMs),
      signal,
    );
  }
  return {
    ...reportCommand(terminalService, commandId, { maxBytes, fromLine }),
    ...(until ? { untilMatched } : {}),
    ...(waitingForInput ? { waitingForInput } : {}),
  };
}

const readCommandText = (
  terminalService: RemoteTerminalService,
  terminalId: string,
  text: RemoteCommandText,
): string => {
  const shell = terminalService.getCommandShellFamily(terminalId);
  const command =
    "command" in text ? text.command : joinCommandArguments(text.args, shell);
  const normalized =
    shell === "powershell" ? command : command.replace(/\r\n?/g, "\n");
  return normalized.replace(/[\r\n]+$/, "");
};

/**
 * Starts a command and waits for it. The client may leave before the start: then nothing is run. Once the start is under
 * way it is finished whatever the client does.
 */
export async function runCommand(
  terminalService: RemoteTerminalService,
  terminalId: string,
  text: RemoteCommandText,
  { intent, ...wait }: RemoteCommandWait & { intent?: string },
  signal: AbortSignal,
): Promise<CommandReport> {
  requireTab(terminalService, terminalId);
  const deadline = Date.now() + wait.waitMs;
  await admitCommand(terminalService, terminalId, wait.waitMs, signal);
  throwIfTerminalOperationAborted(signal);
  const command = readCommandText(terminalService, terminalId, text);
  if (!command.trim() || command.includes("\0")) {
    throw new WebSocketRpcError(
      "BAD_REQUEST",
      "The command is empty or contains a NUL character.",
    );
  }
  if (Buffer.byteLength(command) > COMMAND_MAX_BYTES) {
    throw new WebSocketRpcError(
      "BAD_REQUEST",
      `The script is larger than ${COMMAND_MAX_BYTES} bytes. Put it into a file on the tab's machine and run that file.`,
    );
  }
  const commandId = await terminalService.runCommandNoWait(
    terminalId,
    command,
    undefined,
    undefined,
    terminalService.createTerminalRuntimeGuard(terminalId),
    {
      actor: "agent",
      ...(intent?.trim()
        ? {
            intent: Array.from(
              intent.replace(/[\u0000-\u001f\u007f-\u009f]+/g, " ").trim(),
            )
              .slice(0, TERMINAL_ACTIVITY_INTENT_MAX_CHARACTERS)
              .join(""),
          }
        : {}),
    },
    { isScript: true },
  );
  const report = await waitForCommand(
    terminalService,
    commandId,
    { ...wait, waitMs: Math.max(0, deadline - Date.now()) },
    signal,
  );
  const isolated =
    terminalService.getCommandShellFamily(terminalId) === "unix" &&
    (await shouldIsolateUnixAgentCommand(command));
  return isolated ? { ...report, isolated } : report;
}

/** A position in all that a command has printed, also of what is not kept: what comes later is behind it. */
const endOfOutput = (
  terminalService: RemoteTerminalService,
  terminalId: string,
  commandId: string,
): number =>
  terminalService.readCommandOutputFrom(
    terminalId,
    commandId,
    Number.POSITIVE_INFINITY,
  ).position;

/** The command, with only the output that came after a position of `endOfOutput`. */
function reportNewOutput(
  terminalService: RemoteTerminalService,
  terminalId: string,
  commandId: string,
  outputEnd: number,
  maxBytes: number,
): CommandReport {
  const snapshot = terminalService.getLiveCommandOutput(terminalId, commandId);
  if (!snapshot) return reportCommand(terminalService, commandId, { maxBytes });
  return reportCommand(terminalService, commandId, {
    maxBytes,
    fromByte: byteOfNewOutput(
      snapshot.output,
      snapshot.overwrittenLines,
      snapshot.gap,
      outputEnd,
    ),
  });
}

/** Presses Ctrl+C for what runs in the tab, and reports what it printed after that. */
export async function interruptCommand(
  terminalService: RemoteTerminalService,
  terminalId: string,
  expectedCommandId: string | undefined,
  maxBytes: number,
  signal: AbortSignal,
): Promise<{
  interrupted: boolean;
  tab: TerminalTabDescription;
  report?: CommandReport;
}> {
  requireTab(terminalService, terminalId);
  const running = findRunning(terminalService, terminalId);
  const isExpected =
    expectedCommandId === undefined || running?.commandId === expectedCommandId;
  if (!running || !isExpected) {
    return {
      interrupted: false,
      tab: describeTab(terminalService, terminalId),
    };
  }
  const { commandId } = running;
  const outputEnd = commandId
    ? endOfOutput(terminalService, terminalId, commandId)
    : 0;
  terminalService.interrupt(terminalId);
  const deadline = Date.now() + INTERRUPT_MAX_WAIT_MS;
  while (
    findRunning(terminalService, terminalId)?.startedAt === running.startedAt &&
    Date.now() < deadline
  ) {
    await waitForTerminalDelay(STATE_POLL_MS, signal);
  }
  return {
    interrupted: true,
    tab: describeTab(terminalService, terminalId),
    ...(commandId
      ? {
          report: reportNewOutput(
            terminalService,
            terminalId,
            commandId,
            outputEnd,
            maxBytes,
          ),
        }
      : {}),
  };
}

/** The newest commands of a tab, oldest first as in a shell's history. */
export function listCommands(
  terminalService: RemoteTerminalService,
  terminalId: string,
  limit: number,
): CommandHistoryEntry[] {
  requireTab(terminalService, terminalId);
  return [...terminalService.getTerminalActivities(terminalId)]
    .sort((left, right) => left.startedAt - right.startedAt)
    .slice(-limit)
    .map((activity) => ({
      ...(activity.actor === "agent" ? { commandId: activity.id } : {}),
      ...(activity.command ? { command: preview(activity.command) } : {}),
      ...(activity.intent ? { intent: activity.intent } : {}),
      status: activity.status,
      ...(activity.exitCode !== undefined
        ? { exitCode: activity.exitCode }
        : {}),
      startedAt: activity.startedAt,
      ...(activity.endedAt !== undefined ? { endedAt: activity.endedAt } : {}),
      by:
        activity.actor === "user"
          ? ("user" as const)
          : activity.sessionId
            ? ("gyshell-agent" as const)
            : ("external" as const),
    }));
}

/**
 * What a command printed since a position of `endOfOutput`, as soon as it ended or asks for more. Undefined while it
 * shows a full-screen program: then the screen is the answer.
 */
async function followCommandInput(
  terminalService: RemoteTerminalService,
  terminalId: string,
  commandId: string,
  outputEnd: number,
  { waitMs, idleMs, maxBytes }: RemoteInputFollow,
  signal: AbortSignal,
): Promise<CommandReport | undefined> {
  const deadline = Date.now() + waitMs;
  const prompts = new InputPromptWatcher(terminalService, terminalId, idleMs);
  let waitingForInput: CommandReport["waitingForInput"];
  while (
    terminalService.getActiveCommand(terminalId)?.id === commandId &&
    !(waitingForInput = prompts.check()) &&
    Date.now() < deadline
  ) {
    await terminalService.waitForCommandEnd(
      terminalId,
      commandId,
      STATE_POLL_MS,
      signal,
    );
  }
  if (terminalService.getScreenState(terminalId)?.fullScreen) return undefined;
  return {
    ...reportNewOutput(
      terminalService,
      terminalId,
      commandId,
      outputEnd,
      maxBytes,
    ),
    ...(waitingForInput ? { waitingForInput } : {}),
  };
}

export async function sendInput(
  terminalService: RemoteTerminalService,
  terminalId: string,
  input: readonly RemoteInput[],
  follow: RemoteInputFollow | undefined,
  signal: AbortSignal,
): Promise<TerminalInputReport> {
  requireTab(terminalService, terminalId);
  const tab = describeTab(terminalService, terminalId);
  if (tab.state === "disconnected" || tab.state === "initializing") {
    throw new WebSocketRpcError("NOT_READY", "The tab takes no input now.", {
      tab,
    });
  }
  const modes = terminalService.getScreenState(terminalId);
  const commandId = tab.running?.commandId;
  const outputEnd = commandId
    ? endOfOutput(terminalService, terminalId, commandId)
    : 0;
  const sequence = input.map((item) => {
    if ("text" in item) return item.text.replace(/\r\n?|\n/g, "\r");
    const bytes = encodeTerminalKey(item.key, modes);
    if (bytes === undefined) {
      throw new WebSocketRpcError("BAD_REQUEST", `Unknown key: ${item.key}`);
    }
    return bytes;
  });
  await terminalService.writeInputSequence(terminalId, sequence, {
    intervalMs: sequence.length > 1 ? INPUT_KEY_INTERVAL_MS : 0,
    signal,
    ...(commandId ? { inputOwner: "active-task" as const } : {}),
    runtimeGuard: terminalService.createTerminalRuntimeGuard(terminalId),
  });
  if (!follow) return {};
  const { waitMs, idleMs } = follow;
  if (!commandId) {
    const screen = await readScreen(
      terminalService,
      terminalId,
      { waitMs, idleMs },
      signal,
    );
    return { screen };
  }
  const report = await followCommandInput(
    terminalService,
    terminalId,
    commandId,
    outputEnd,
    follow,
    signal,
  );
  if (report) return { report };
  return {
    screen: await readScreen(
      terminalService,
      terminalId,
      { waitMs: 0 },
      signal,
    ),
  };
}

/**
 * The rendered screen, at once or as soon as a pattern shows on it or its output has been idle. A tab at its prompt counts
 * as idle sooner, but not at once: input that was just sent may not have arrived yet.
 */
export async function readScreen(
  terminalService: RemoteTerminalService,
  terminalId: string,
  request: {
    lines?: number;
    waitMs: number;
    until?: LinePattern;
    idleMs?: number;
  },
  signal: AbortSignal,
): Promise<TerminalScreenReport> {
  const { lines, waitMs, until, idleMs } = request;
  const deadline = Date.now() + waitMs;
  let lastOffset = -1;
  let changedAt = Date.now();
  for (;;) {
    requireTab(terminalService, terminalId);
    const text = terminalService
      .getRecentOutput(terminalId, lines)
      .split("\n")
      .map((line) => line.trimEnd())
      .join("\n")
      .trimEnd();
    const state = readState(terminalService, terminalId);
    const offset = terminalService.getCurrentOffset(terminalId);
    if (offset !== lastOffset) {
      lastOffset = offset;
      changedAt = Date.now();
    }
    const waitsFor = until !== undefined || idleMs !== undefined;
    const reached =
      (until !== undefined && until.matches(text)) ||
      (idleMs !== undefined &&
        Date.now() - changedAt >=
          (state === "idle" ? Math.min(idleMs, PROMPT_SETTLE_MS) : idleMs));
    if (
      !waitsFor ||
      reached ||
      state === "disconnected" ||
      Date.now() >= deadline
    ) {
      const screen = terminalService.getScreenState(terminalId);
      const prompt =
        state === "idle"
          ? terminalService.readPromptInput(terminalId)
          : undefined;
      return {
        text,
        state,
        fullScreen: screen?.fullScreen === true,
        ...(prompt?.state === "typed"
          ? {
              unsentInput: true,
              unsentText: preview(prompt.text ?? screen?.cursorLineText ?? ""),
            }
          : {}),
        ...(waitsFor ? { reached } : {}),
      };
    }
    await waitForTerminalDelay(
      Math.min(PROGRESS_POLL_MS, Math.max(1, deadline - Date.now())),
      signal,
    );
  }
}
