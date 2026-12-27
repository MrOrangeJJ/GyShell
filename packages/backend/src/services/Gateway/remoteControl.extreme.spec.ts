import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { encodeTerminalKey, findMiscasedTerminalKey } from "@gyshell/shared";
import type { CommandTask } from "../../types";
import type { ChatMessage } from "../../types/ui-chat";
import { CommandTaskStore } from "../terminal/commands/CommandTaskStore";
import { joinCommandArguments } from "../terminal/commands/commandArguments";
import {
  dropOverwrittenLines,
  sliceCommandOutput,
  byteOfNewOutput,
} from "../terminal/commands/commandOutputSlice";
import { LinePattern } from "../terminal/commands/LinePattern";
import { looksLikeInputPrompt } from "../terminal/commands/inputPromptDetection";
import { CommandTranscriptCapture } from "../terminal/CommandTranscriptCapture";
import { createBoundedPatch } from "../AgentHelper/tools/boundedDiff";
import { FileSystemService } from "../FileSystemService";
import { NodePtyBackend } from "../NodePtyBackend";
import { applyTextEdits, editTextFileExactly } from "./exactTextEdit";
import {
  answerApproval,
  reportAgentRun,
  runAgentTask,
  waitForAgentRun,
  summarizeActivity,
} from "./remoteAgentRuns";
import {
  readScreen,
  runCommand,
  sendInput,
  waitForCommand,
  describeTab,
  interruptCommand,
} from "./remoteTerminals";
import type { RunOutcome } from "./types";
import {
  buildSavedSshConnectionSelector,
  buildTerminalConfigFromSavedConnection,
  findSavedConnectionOfConfig,
  normalizePersistedTerminalConfig,
} from "../terminal/terminalConnectionSupport";
import { openSavedTerminal } from "./openSavedTerminal";
import { WebSocketGatewayAdapter } from "./WebSocketGatewayAdapter";

const runCase = async (
  name: string,
  fn: () => Promise<void> | void,
): Promise<void> => {
  await fn();
  console.log(`PASS ${name}`);
};

const never = new AbortController().signal;
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** A terminal service whose one tab and one command the case drives. */
const createTerminals = () => {
  const store = new CommandTaskStore({
    saveAgentCommand() {},
    deleteAgentCommand() {},
    getAgentCommand: () => undefined,
    findAgentCommandTerminal: () => undefined,
    listAgentCommands: () => [],
  } as never);
  const state = {
    runtimeState: "ready",
    canRunCommand: true,
    shellInputState: "idle",
    commandProtocolAvailable: true as boolean | undefined,
    offset: 0,
    cursorLineText: "",
    fullScreen: false,
    screen: "",
    applicationCursorKeys: false,
    closed: false,
    unsent: false,
  };
  const sent: unknown[][] = [];
  const onInterrupt = { current: () => {} };
  const started: unknown[][] = [];
  let capture = new CommandTranscriptCapture();
  let id = "";
  const start = (keptBytes?: number): string => {
    id = store.issueTaskId();
    capture = new CommandTranscriptCapture(keptBytes);
    const task = {
      id,
      command: "cmd",
      type: "nowait",
      status: "running",
      startOffset: 0,
      startTime: Date.now(),
      capture: capture.getMetadata(),
    } as CommandTask;
    store.startRun("t", task, capture, {} as never, undefined);
    state.canRunCommand = false;
    state.shellInputState = "busy";
    return id;
  };
  const print = (text: string): void => {
    capture.append(text);
    state.offset += text.length;
    const task = store.getLiveTask("t", id);
    if (task) store.syncCaptureMetadata(task);
  };
  const end = (exitCode: number): void => {
    const task = store.getLiveTask("t", id)!;
    capture.seal();
    task.status = "finished";
    task.exitCode = exitCode;
    task.endTime = Date.now();
    store.endActiveRun("t");
    state.canRunCommand = true;
    state.shellInputState = "idle";
  };
  const service = {
    getTerminalById: (terminalId: string) =>
      terminalId === "t" && !state.closed
        ? { id: "t", title: "Tab", type: "local" }
        : undefined,
    getTerminalRuntimeSnapshot: () => ({ ...state, reconnectable: true }),
    getTerminalActivities: () => [],
    getMonitorIdentity: () => null,
    getRenderMetadata: () => ({ remoteOs: "unix" }),
    getCommandShellFamily: () => "unix",
    getCwd: () => "/w",
    getActiveCommand: (terminalId: string) => store.getActiveTask(terminalId),
    readPromptInput: () => ({
      state: state.unsent ? "typed" : "empty",
      ...(state.unsent ? { text: state.cursorLineText } : {}),
    }),
    createTerminalRuntimeGuard: () => ({}),
    runCommandNoWait: async (...args: unknown[]) => {
      started.push(args);
      return start();
    },
    waitForCommandEnd: store.waitForRunEnd.bind(store),
    findCommandTerminalId: (commandId: string) =>
      store.findTerminalId(commandId),
    getCommandTask: store.getTask.bind(store),
    getLiveCommandOutput: store.getLiveOutputSnapshot.bind(store),
    readCommandOutputFrom: store.readOutputFrom.bind(store),
    getScreenState: () => state,
    getRecentOutput: () => state.screen,
    getCurrentOffset: () => state.offset,
    writeInputSequence: async (...args: unknown[]) => {
      sent.push(args);
    },
    interrupt: () => onInterrupt.current(),
  } as never;
  const listeners = (): number =>
    store.getActiveRun("t")?.endListeners.size ?? -1;
  return {
    service,
    state,
    store,
    sent,
    started,
    start,
    print,
    end,
    listeners,
    onInterrupt,
  };
};

const createAgent = () => {
  const events = new EventEmitter();
  const messages: Partial<ChatMessage>[] = [];
  const state = {
    busy: false,
    approvals: [] as Array<{ approvalId: string; sessionId: string }>,
    dispatched: [] as unknown[][],
    answered: [] as unknown[][],
    outcome: { state: "completed" } as RunOutcome | undefined,
  };
  const gateway = {
    createSession: async () => "new",
    getSessionMetadata: (id: string) =>
      id === "gone" ? null : { id, title: "T" },
    isSessionBusy: () => state.busy,
    listPendingApprovals: () => state.approvals,
    getLastRunOutcome: () => state.outcome,
    subscribe: (type: string, handler: (event: unknown) => void) => {
      events.on(type, handler);
      return () => events.off(type, handler);
    },
    dispatchTask: async (...args: unknown[]) => {
      state.dispatched.push(args);
      state.busy = true;
    },
    submitFeedback: (...args: unknown[]) => {
      state.answered.push(args);
      return { ok: true };
    },
  } as never;
  const history = { getMessages: () => messages } as never;
  const emit = (sessionId = "s"): boolean =>
    events.emit("agent:event", { sessionId });
  return {
    gateway,
    history,
    messages,
    state,
    emit,
    listeners: () => events.listenerCount("agent:event"),
  };
};

const text = (role: string, content: string, type = "text") =>
  ({ role, type, content }) as Partial<ChatMessage>;

const run = async (): Promise<void> => {
  await runCase(
    "a wait ends with the command, and several clients wait on one",
    async () => {
      const terminals = createTerminals();
      const id = terminals.start();
      const waits = [1, 2, 3].map(() =>
        waitForCommand(
          terminals.service,
          id,
          { waitMs: 5_000, maxBytes: 1000 },
          never,
        ),
      );
      await pause(20);
      assert.equal(terminals.listeners(), 3);
      const started = Date.now();
      terminals.print("done\n");
      terminals.end(3);
      for (const report of await Promise.all(waits)) {
        assert.deepEqual(
          [report.state, report.exitCode, report.output.parts[0].text],
          ["finished", 3, "done\n"],
        );
      }
      assert.ok(
        Date.now() - started < 150,
        "the end wakes the waits, not a timer",
      );
      const late = await waitForCommand(
        terminals.service,
        id,
        { waitMs: 5_000, maxBytes: 1000 },
        never,
      );
      assert.equal(
        late.exitCode,
        3,
        "a wait on a command that ended long ago answers at once",
      );
    },
  );

  await runCase(
    "a client that leaves takes its wait along and nothing else",
    async () => {
      const terminals = createTerminals();
      const id = terminals.start();
      const client = new AbortController();
      const wait = waitForCommand(
        terminals.service,
        id,
        { waitMs: 60_000, maxBytes: 10 },
        client.signal,
      );
      await pause(20);
      assert.equal(terminals.listeners(), 1);
      client.abort();
      await assert.rejects(wait, { name: "AbortError" });
      assert.equal(terminals.listeners(), 0, "no listener stays on the run");
      const direct = new AbortController();
      const long = terminals.store.waitForRunEnd(
        "t",
        id,
        60_000,
        direct.signal,
      );
      direct.abort();
      const outcome = await Promise.race([
        long.catch((error) => error.name),
        pause(100).then(() => "still waiting"),
      ]);
      assert.equal(
        outcome,
        "AbortError",
        "a wait ends when its client leaves, not later",
      );
      assert.equal(
        terminals.store.getActiveTaskId("t"),
        id,
        "the command goes on",
      );
      const timedOut = await waitForCommand(
        terminals.service,
        id,
        { waitMs: 30, maxBytes: 10 },
        never,
      );
      assert.equal(timedOut.state, "running");
      assert.equal(terminals.listeners(), 0);
    },
  );

  await runCase(
    "--until sees a line that is printed in parts, once, and only this command's",
    async () => {
      const terminals = createTerminals();
      const id = terminals.start();
      terminals.print("listen");
      const wait = waitForCommand(
        terminals.service,
        id,
        {
          waitMs: 3_000,
          maxBytes: 1000,
          until: new LinePattern("^listening on \\d+$"),
        },
        never,
      );
      await pause(250);
      terminals.print("ing on 80\nmore\n");
      const report = await wait;
      assert.deepEqual([report.untilMatched, report.state], [true, "running"]);
      terminals.end(0);
      terminals.state.screen = "listening on 80";
      const other = terminals.start();
      const missed = await waitForCommand(
        terminals.service,
        other,
        { waitMs: 250, maxBytes: 10, until: new LinePattern("listening") },
        never,
      );
      assert.equal(
        missed.untilMatched,
        false,
        "what an earlier command printed does not count",
      );
    },
  );

  await runCase(
    "a question on a silent screen ends the wait; output that goes on does not",
    async () => {
      const terminals = createTerminals();
      const id = terminals.start();
      terminals.state.cursorLineText = "Continue? [y/N] ";
      const started = Date.now();
      const asked = await waitForCommand(
        terminals.service,
        id,
        { waitMs: 8_000, maxBytes: 10 },
        never,
      );
      assert.deepEqual(asked.waitingForInput, {
        line: "Continue? [y/N]",
        fullScreen: false,
      });
      assert.ok(Date.now() - started >= 2_900 && Date.now() - started < 4_500);
      const noise = setInterval(() => terminals.print("."), 200);
      const busy = await waitForCommand(
        terminals.service,
        id,
        { waitMs: 3_600, maxBytes: 10 },
        never,
      );
      clearInterval(noise);
      assert.equal(busy.waitingForInput, undefined);
      for (const line of [
        "Password:",
        "Overwrite? (y/n)",
        "[sudo] password for me: ",
        ">>> ",
        "root@h:/# ",
        "me@h ~ % ",
        "package name: (demo) ",
        "(END)",
        ":",
        "--More--(12%)",
      ]) {
        assert.ok(looksLikeInputPrompt(line), line);
      }
      for (const line of [
        "",
        "   ",
        "Downloading 45%",
        "[====      ] 12/40",
        "Compiling core v1.0 (3/9)",
        "added 12 packages in 3s",
      ]) {
        assert.ok(!looksLikeInputPrompt(line), line);
      }
    },
  );

  await runCase(
    "a command starts in a free tab only; a tab that is about to be free is given a moment",
    async () => {
      const wait = { waitMs: 100, maxBytes: 100 };
      const code = async (terminals: ReturnType<typeof createTerminals>) =>
        await runCommand(
          terminals.service,
          "t",
          { command: "x" },
          wait,
          never,
        ).then(
          () => "started",
          (error) => error.code,
        );
      const busy = createTerminals();
      busy.start();
      assert.equal(await code(busy), "BUSY");
      assert.equal(busy.started.length, 0);
      const ending = createTerminals();
      ending.start();
      setTimeout(() => ending.end(0), 150);
      assert.equal(await code(ending), "started");
      const starting = createTerminals();
      Object.assign(starting.state, {
        runtimeState: "initializing",
        canRunCommand: false,
        shellInputState: "unknown",
      });
      setTimeout(
        () =>
          Object.assign(starting.state, {
            runtimeState: "ready",
            canRunCommand: true,
          }),
        300,
      );
      assert.equal(await code(starting), "started");
      const exited = createTerminals();
      Object.assign(exited.state, {
        runtimeState: "exited",
        canRunCommand: false,
      });
      assert.equal(await code(exited), "NOT_READY");
      const fish = createTerminals();
      Object.assign(fish.state, {
        canRunCommand: false,
        commandProtocolAvailable: false,
      });
      assert.equal(await code(fish), "UNSUPPORTED");
      const gone = createTerminals();
      gone.state.closed = true;
      assert.equal(await code(gone), "NOT_FOUND");
      const left = new AbortController();
      const waiting = createTerminals();
      Object.assign(waiting.state, {
        runtimeState: "initializing",
        canRunCommand: false,
        shellInputState: "unknown",
      });
      const abandoned = runCommand(
        waiting.service,
        "t",
        { command: "x" },
        { ...wait, waitMs: 5_000 },
        left.signal,
      );
      await pause(50);
      left.abort();
      Object.assign(waiting.state, {
        runtimeState: "ready",
        canRunCommand: true,
      });
      await assert.rejects(abandoned, { name: "AbortError" });
      assert.equal(
        waiting.started.length,
        0,
        "a client that left before the start gets nothing started",
      );
    },
  );

  await runCase(
    "what is started: a script as it is, without Windows line ends, with a bounded label",
    async () => {
      const terminals = createTerminals();
      setTimeout(() => terminals.end(0), 30);
      await runCommand(
        terminals.service,
        "t",
        { command: "a\r\nb 'c'\r\n\n" },
        { waitMs: 1_000, maxBytes: 10, intent: `  ${"é\n".repeat(50)}` },
        never,
      );
      const [, command, , signal, , context, options] = terminals
        .started[0] as [
        string,
        string,
        unknown,
        unknown,
        unknown,
        { intent: string; sessionId?: string },
        unknown,
      ];
      assert.equal(command, "a\nb 'c'");
      assert.equal(
        signal,
        undefined,
        "a client that leaves must not cut a start in two",
      );
      assert.equal(Array.from(context.intent).length, 40);
      assert.ok(!/[\u0000-\u001f]/.test(context.intent));
      assert.deepEqual(options, { isScript: true });
      await assert.rejects(
        runCommand(
          terminals.service,
          "t",
          { command: "a\0b" },
          { waitMs: 0, maxBytes: 10 },
          never,
        ),
      );
    },
  );

  await runCase("words arrive as they were split, in both shells", () => {
    assert.equal(joinCommandArguments(["cd /x && ls"], "unix"), "cd /x && ls");
    assert.equal(
      joinCommandArguments(
        ["A=1", "B=x y", "env", "C=2 3", "it's", "$H", ""],
        "unix",
      ),
      "A=1 B='x y' env 'C=2 3' 'it'\\''s' '$H' ''",
    );
    assert.equal(
      joinCommandArguments(["ls", "a b", "it's", "$x"], "powershell"),
      "ls 'a b' 'it''s' '$x'",
    );
    assert.equal(
      joinCommandArguments(["C:\\Program Files\\x.exe", "-a"], "powershell"),
      "& 'C:\\Program Files\\x.exe' -a",
    );
  });

  await runCase(
    "output is cut between characters and lines, and every byte can be reached",
    () => {
      const lines = Array.from(
        { length: 500 },
        (_, index) => `${index + 1} ünï`,
      ).join("\n");
      const ends = sliceCommandOutput(lines, { maxBytes: 400 });
      assert.equal(ends.parts.length, 2);
      assert.ok(
        ends.parts[0].text.endsWith("\n") &&
          ends.parts[1].text.endsWith("500 ünï"),
      );
      assert.ok(
        ends.parts.reduce(
          (sum, part) => sum + Buffer.byteLength(part.text),
          0,
        ) <= 400,
      );
      assert.equal(
        ends.omitted?.fromLine,
        ends.parts[0].text.split("\n").length,
      );
      assert.equal(ends.omitted?.toLine, ends.parts[1].fromLine - 1);
      assert.deepEqual(
        [ends.totalLines, ends.nextLine],
        [500, 500],
        "an unfinished last line is read again",
      );
      for (const input of [
        lines,
        "ü".repeat(3000),
        "😀\n".repeat(400),
        "x".repeat(5000),
        "\n".repeat(900),
      ]) {
        let read = "";
        for (let from: number | undefined = 0; from !== undefined; ) {
          const slice = sliceCommandOutput(input, {
            maxBytes: 97,
            fromByte: from,
            forward: true,
          });
          read += slice.parts.map((part) => part.text).join("");
          from = slice.omitted?.fromByte;
        }
        assert.equal(read, input);
        assert.ok(
          !sliceCommandOutput(input, { maxBytes: 101 }).parts.some((part) =>
            part.text.includes("\ufffd"),
          ),
        );
      }
      const at = (request: object) =>
        sliceCommandOutput("a\nb\nc\n", { maxBytes: 100, ...request })
          .parts.map((part) => part.text)
          .join("|");
      assert.deepEqual(
        [
          at({ fromLine: 2 }),
          at({ fromLine: 2, lines: 1 }),
          at({ tail: 1 }),
          at({ tail: 9 }),
          at({ fromLine: 9 }),
          at({ fromByte: 99 }),
        ],
        ["b\nc\n", "b\n", "c\n", "a\nb\nc\n", "", ""],
      );
      assert.deepEqual(sliceCommandOutput("", { maxBytes: 9 }), {
        parts: [],
        totalLines: 0,
        totalBytes: 0,
        nextLine: 1,
      });
    },
  );

  await runCase(
    "lines a progress bar overwrote are known, whatever way the bytes are split",
    () => {
      const shown = (chunks: string[]): string => {
        const capture = new CommandTranscriptCapture();
        chunks.forEach((chunk) => capture.append(chunk));
        capture.seal();
        return dropOverwrittenLines(
          capture.getText(),
          capture.getOverwrittenLines(),
        );
      };
      const progress =
        "start\r\n10%\r20%\x1b[K\r\x1b[2K100%\r\nkept\r\x1b[0m\r\nend\r";
      const whole = shown([progress]);
      assert.match(whole, /^start\n100%\nkept\n+end\n$/);
      assert.equal(shown([...progress]), whole);
      assert.equal(
        shown(["a\r\n", "b\r\r\n", "c"]),
        "a\nb\nc",
        "ordinary line ends overwrite nothing",
      );
      const many = new CommandTranscriptCapture();
      for (let index = 0; index < 50_000; index += 1) many.append(`${index}\r`);
      assert.equal(
        many.getOverwrittenLines().length,
        1,
        "neighbours are one range",
      );
    },
  );

  await runCase("an edit is exact, complete or not done at all", () => {
    const file = "port = 80\nreport = 80\nx\ny\nx\nlast";
    const edit = (oldText: string, newText: string, more = {}) =>
      applyTextEdits(file, [{ oldText, newText, ...more }]);
    assert.equal(
      edit("port = 80\n", "port = 81\n", { wholeLines: true }).content,
      file.replace("port = 80", "port = 81"),
      "whole lines do not match inside a line",
    );
    assert.throws(() => edit("port = 80", "z"), /2 times \(lines 1, 2\)/);
    assert.throws(() => edit("x\n", "z\n"), /2 times \(lines 3, 5\)/);
    assert.equal(edit("x\n", "z\n", { replaceAll: true }).replacements, 2);
    assert.equal(
      edit("last\n", "end\n", { wholeLines: true }).content.endsWith("\nend"),
      true,
    );
    assert.equal(
      edit("y\n", "", { wholeLines: true }).content,
      file.replace("y\n", ""),
    );
    assert.throws(
      () => edit(" port = 80", "z"),
      /Line 1 comes closest\. The file has "port = 80", the old text has " port = 80"\.$/,
    );
    const code = "int main(void) {\n  if (x) {\n    return total(x);\n  }\n}\n";
    const block =
      (oldText: string, content = code) =>
      () =>
        applyTextEdits(content, [
          { oldText, newText: "z\n", wholeLines: true },
        ]);
    assert.throws(
      block("  if (x) {\n    return\n"),
      /fits the file from line 2 on, but not line 3\. The file has "    return total\(x\);", the old text has "    return"\. A block matches whole lines only\.$/,
    );
    assert.throws(
      block("  }\n}\nmore\n", "  }\n}"),
      /line 1 on, but not line 3\. The file ends before it\. The old text goes on with "more"/,
    );
    assert.throws(block("a\nb\n", "a\r\nb\n"), /the line ends differ/);
    assert.throws(
      block("\n\nnope\n", "a\n\n\nb\n"),
      /not in the file\. A block/,
      "blank lines are no fit",
    );
    assert.throws(
      () =>
        applyTextEdits(code, [
          { oldText: "(x) {\n    return sum", newText: "z" },
        ]),
      /line 2 on, but not line 3/,
    );
    const long = `${"a".repeat(500)}X${"b".repeat(500)}`;
    assert.throws(
      block(`head\n${long.replace("X", "Y")}\n`, `head\n${long}\n`),
      (error: Error) =>
        /…"a{30}Xb+"…/.test(error.message) && error.message.length < 500,
      "a long line is shown around the difference",
    );
    assert.throws(() => edit("PORT", "z"), /not in the file\.$/);
    assert.throws(() => edit("x", "x"), /the same/);
    assert.throws(
      () =>
        applyTextEdits(file, [
          { oldText: "y", newText: "Y" },
          { oldText: "nope", newText: "" },
        ]),
      /Edit 2/,
    );
    assert.equal(
      applyTextEdits("a\r\nb\r\nc", [{ oldText: "a\nb", newText: "1\n2\n3" }])
        .content,
      "1\r\n2\r\n3\r\nc",
    );
    assert.equal(
      applyTextEdits("aaaa", [
        { oldText: "aa", newText: "$&b", replaceAll: true },
      ]).content,
      "$&b$&b",
      "no replacement patterns, no overlaps",
    );
  });

  await runCase(
    "no input of a client can hold up everybody: empty text, equal lines, huge results, wild patterns",
    async () => {
      const within = (ms: number, work: () => void): void => {
        const started = Date.now();
        work();
        const took = Date.now() - started;
        assert.ok(took < ms, `took ${took} ms`);
      };
      const edit = (
        content: string,
        oldText: string,
        newText = "z\n",
        more = {},
      ) =>
        applyTextEdits(content, [
          { oldText, newText, wholeLines: true, ...more },
        ]);
      within(200, () => {
        assert.throws(() => edit("a\nb", "\n"), /not in the file/);
        assert.throws(() => edit("a\nb", ""), /not in the file/);
        assert.equal(
          edit("a\n\nb", "\n", "x\n").content,
          "a\nx\nb",
          "an empty line can be replaced",
        );
      });
      const equal = "x\n".repeat(60_000);
      within(3_000, () =>
        assert.throws(() => edit(equal, `${equal}y\n`), /not/),
      );
      within(3_000, () =>
        assert.throws(
          () =>
            edit("a".repeat(1_000_000), "a", "b".repeat(1_000), {
              wholeLines: false,
              replaceAll: true,
            }),
          /characters long/,
        ),
      );
      assert.throws(
        () =>
          applyTextEdits(
            "a",
            Array.from({ length: 101 }, () => ({ oldText: "a", newText: "b" })),
          ),
        /too many/,
      );
      const [before, after] = ["old", "new"].map((word) =>
        Array.from({ length: 10_000 }, (_, index) => `${word} ${index}`).join(
          "\n",
        ),
      );
      within(1_000, () => {
        const patch = createBoundedPatch(
          "f",
          `same\n${before}\nend`,
          `same\n${after}\nend`,
        );
        assert.ok(patch.length < 8_000);
        assert.match(
          patch,
          /^@@ -1,\d+ \+1,\d+ @@\n same\n-old 0\n[\s\S]*-… \d+ more lines\n\+new 0\n[\s\S]* end\n$/m,
        );
      });
      assert.match(
        createBoundedPatch("f", "a\nb\n", "a\nc\n"),
        /^-b\n\+c$/m,
        "a small change is exact",
      );

      within(1_500, () => {
        assert.throws(
          () => new LinePattern("(a+)+$").matches(`${"a".repeat(64)}b`),
          /takes too long/,
        );
        assert.throws(() => new LinePattern("("), /Invalid regular expression/);
        assert.throws(() => new LinePattern("a".repeat(2_000)), /longer than/);
      });
      const long = `${"line\n".repeat(400_000)}ready`;
      assert.equal(new LinePattern("^ready$").matches(long), true);
      assert.equal(new LinePattern("^read$").matches(long), false);
      const terminals = createTerminals();
      const id = terminals.start();
      terminals.print(`${"a".repeat(64)}b\n`);
      await assert.rejects(
        waitForCommand(
          terminals.service,
          id,
          { waitMs: 1_000, maxBytes: 10, until: new LinePattern("(a+)+$") },
          never,
        ),
        (error: any) =>
          error.code === "BAD_REQUEST" && error.details.commandId === id,
        "the client learns that the command runs, and its id",
      );
      assert.equal(terminals.store.getActiveTaskId("t"), id);
      const idle = createTerminals();
      await assert.rejects(
        runCommand(
          idle.service,
          "t",
          { command: ": x\n".repeat(100_000) },
          { waitMs: 0, maxBytes: 10 },
          never,
        ),
        /larger than/,
      );
      assert.equal(idle.started.length, 0);
    },
  );

  await runCase(
    "--until finds a line that is not kept, and a progress line is read again",
    async () => {
      const capture = new CommandTranscriptCapture(128 * 1024);
      const filler = `${"x".repeat(99)}\n`.repeat(100);
      for (let index = 0; index < 60; index += 1)
        capture.append(index === 30 ? "listening on 80\n" : filler);
      let [position, seen] = [0, ""];
      const early = capture.readFrom(position);
      assert.ok(early.text.length > 0);
      assert.ok(
        !capture.getLiveText().includes("listening"),
        "the line fell into the gap",
      );
      const live = new CommandTranscriptCapture(128 * 1024);
      for (let index = 0; index < 60; index += 1) {
        live.append(index === 30 ? "listening on 80\n" : filler);
        const next = live.readFrom(position);
        seen += next.text;
        position = next.position;
      }
      assert.ok(seen.includes("\nlistening on 80\n"));

      const spinner = new CommandTranscriptCapture();
      const shown = (fromLine: number) => {
        const output = dropOverwrittenLines(
          spinner.getLiveText(),
          spinner.getOverwrittenLines(),
        );
        const slice = sliceCommandOutput(
          output,
          { maxBytes: 100, fromLine },
          spinner.isLastLineOpen(),
        );
        return {
          text: slice.parts.map((part) => part.text).join(""),
          next: slice.nextLine,
        };
      };
      spinner.append("start\r\n10%\r\x1b[K");
      const first = shown(1);
      assert.deepEqual(
        first,
        { text: "start\n10%\n", next: 2 },
        "10% can still be replaced",
      );
      spinner.append("20%\r\x1b[K");
      assert.deepEqual(shown(first.next), { text: "20%\n", next: 2 });
      spinner.append("done\r\n");
      assert.deepEqual(shown(2), { text: "done\n", next: 3 }, "now it cannot");
    },
  );

  await runCase(
    "files: bytes that are no UTF-8 are never written back, kernel files are read to their end, pipes not opened",
    async () => {
      const writes: unknown[] = [];
      let bytes = Buffer.from([0x61, 0xff, 0x0a]);
      const editable = {
        createTerminalRuntimeGuard: () => ({}),
        statFile: async () => ({
          exists: true,
          isDirectory: false,
          size: bytes.length,
        }),
        readFile: async () => bytes,
        writeFile: async (_id: string, _path: string, content: string) => {
          writes.push(content);
          bytes = Buffer.from(content);
        },
      } as never;
      const edit = () =>
        editTextFileExactly(
          editable,
          "t",
          "/f",
          [{ oldText: "a", newText: "b" }],
          never,
        );
      await assert.rejects(edit(), /not UTF-8 text/);
      assert.equal(writes.length, 0);
      bytes = Buffer.from("\ufeffa ü\r\n");
      await edit();
      assert.deepEqual(
        writes,
        ["\ufeffb ü\r\n"],
        "a byte order mark and the line ends stay",
      );

      const content = Buffer.from("processor : 0\n".repeat(20));
      const opened: string[] = [];
      const service = new FileSystemService({
        statFile: async () => ({ exists: true, isDirectory: false, size: 0 }),
        resolvePathForFileSystem: async (_id: string, path: string) => path,
        readFileChunk: async (
          _id: string,
          path: string,
          offset: number,
          length: number,
          options?: { totalSizeHint?: number },
        ) => {
          opened.push(path);
          const totalSize = options?.totalSizeHint ?? 0;
          const chunk =
            offset >= totalSize
              ? Buffer.alloc(0)
              : content.subarray(offset, offset + length);
          return {
            chunk,
            bytesRead: chunk.length,
            totalSize,
            nextOffset: offset + chunk.length,
            eof: offset + chunk.length >= totalSize,
          };
        },
      } as never);
      const read: Buffer[] = [];
      for (let offset = 0, eof = false; !eof; ) {
        const part = await service.readFileChunk(
          "t",
          "/proc/cpuinfo",
          offset,
          100,
        );
        read.push(Buffer.from(part.contentBase64, "base64"));
        [offset, eof] = [part.nextOffset, part.eof];
        assert.ok(read.length < 20);
      }
      assert.equal(Buffer.concat(read).toString(), content.toString());
      opened.length = 0;
      const special = new FileSystemService({
        createTerminalRuntimeGuard: () => ({}),
        statFile: async () => ({
          exists: true,
          isDirectory: false,
          isSpecial: true,
          size: 0,
        }),
        resolvePathForFileSystem: async (_id: string, path: string) => path,
        readFileChunk: async (_id: string, path: string) =>
          void opened.push(path),
      } as never);
      await assert.rejects(
        special.readFileChunk("t", "/tmp/pipe", 0, 100),
        /Not a regular file/,
      );
      assert.deepEqual(opened, [], "a pipe is not even opened");
      if (process.platform !== "win32") {
        const local = new NodePtyBackend();
        assert.equal((await local.statFile("t", "/dev/null")).isSpecial, true);
        assert.equal(
          (await local.statFile("t", "/etc/hosts")).isSpecial,
          undefined,
        );
        assert.equal((await local.statFile("t", "/etc")).isSpecial, undefined);
      }
    },
  );

  await runCase(
    "keys: names, modes, aliases, and words that only look like one",
    async () => {
      assert.equal(encodeTerminalKey("Up"), "\x1b[A");
      assert.equal(
        encodeTerminalKey("Up", { applicationCursorKeys: true }),
        "\x1bOA",
      );
      assert.deepEqual(
        ["Enter", "C-c", "^C", "C-[", "C-\\", "M-x", "M-Up", "Esc", "F12"].map(
          (key) => encodeTerminalKey(key),
        ),
        [
          "\r",
          "\x03",
          "\x03",
          "\x1b",
          "\x1c",
          "\x1bx",
          "\x1b\x1b[A",
          "\x1b",
          "\x1b[24~",
        ],
      );
      for (const word of [
        "y",
        "enter",
        "constructor",
        "__proto__",
        "C-",
        "C-cc",
        "F13",
        "",
      ])
        assert.equal(encodeTerminalKey(word), undefined, word);
      assert.deepEqual(
        [
          findMiscasedTerminalKey("enter"),
          findMiscasedTerminalKey("Enter"),
          findMiscasedTerminalKey("yes"),
        ],
        ["Enter", undefined, undefined],
      );
      const terminals = createTerminals();
      terminals.state.applicationCursorKeys = true;
      await sendInput(
        terminals.service,
        "t",
        [{ text: "a\nb" }, { key: "Down" }],
        undefined,
        never,
      );
      assert.deepEqual(terminals.sent[0][1], ["a\rb", "\x1bOB"]);
      await assert.rejects(
        sendInput(terminals.service, "t", [{ key: "Nope" }], undefined, never),
        /Unknown key/,
      );
    },
  );

  await runCase(
    "the screen: at once, on a pattern, when idle, and not idle right after input",
    async () => {
      const terminals = createTerminals();
      terminals.start();
      terminals.state.screen = "login: \n\n\n";
      assert.deepEqual(
        await readScreen(terminals.service, "t", { waitMs: 0 }, never),
        { text: "login:", state: "busy", fullScreen: false },
      );
      setTimeout(() => (terminals.state.screen = "ready"), 150);
      assert.equal(
        (
          await readScreen(
            terminals.service,
            "t",
            { waitMs: 2_000, until: new LinePattern("ready") },
            never,
          )
        ).reached,
        true,
      );
      assert.equal(
        (
          await readScreen(
            terminals.service,
            "t",
            { waitMs: 250, until: new LinePattern("never") },
            never,
          )
        ).reached,
        false,
      );
      terminals.end(0);
      const started = Date.now();
      assert.equal(
        (
          await readScreen(
            terminals.service,
            "t",
            { waitMs: 3_000, idleMs: 1_500 },
            never,
          )
        ).reached,
        true,
      );
      assert.ok(Date.now() - started >= 280 && Date.now() - started < 1_000);
      const client = new AbortController();
      const wait = readScreen(
        terminals.service,
        "t",
        { waitMs: 60_000, until: new LinePattern("never") },
        client.signal,
      );
      client.abort();
      await assert.rejects(wait, { name: "AbortError" });
    },
  );

  await runCase(
    "unsent text shows in the tab and on the screen, and only at a prompt",
    async () => {
      const terminals = createTerminals();
      Object.assign(terminals.state, {
        unsent: true,
        cursorLineText: "me$ rm -r old",
        screen: "me$ rm -r old",
      });
      assert.equal(describeTab(terminals.service, "t").unsentInput, true);
      const typed = await readScreen(
        terminals.service,
        "t",
        { waitMs: 0 },
        never,
      );
      assert.deepEqual(
        [typed.state, typed.unsentInput, typed.unsentText],
        ["idle", true, "me$ rm -r old"],
      );
      terminals.start();
      assert.equal(describeTab(terminals.service, "t").unsentInput, undefined);
      const behindJumpHost = Object.assign({}, terminals.service, {
        getMonitorIdentity: () => "ssh://app@10.0.0.5:22 via ssh://ops@east:22",
      });
      assert.equal(
        describeTab(behindJumpHost, "t").host,
        "app@10.0.0.5:22 via ops@east:22",
        "the way to a server is told as well",
      );
      const busy = await readScreen(
        terminals.service,
        "t",
        { waitMs: 0 },
        never,
      );
      assert.deepEqual(
        [busy.unsentInput, busy.unsentText],
        [undefined, undefined],
      );
      terminals.end(0);
      terminals.state.unsent = false;
      assert.equal(describeTab(terminals.service, "t").unsentInput, undefined);
    },
  );

  await runCase(
    "keys into a command: what is new since them, the next question, the exit code",
    async () => {
      const follow = { waitMs: 2_000, idleMs: 200, maxBytes: 1_000 };
      const printed = (report: any) =>
        report.output.parts.map((part: any) => part.text).join("");
      const terminals = createTerminals();
      terminals.start();
      terminals.print("old 1\nold 2\nName: ");
      const answered = sendInput(
        terminals.service,
        "t",
        [{ text: "Ada" }, { key: "Enter" }],
        follow,
        never,
      );
      await pause(50);
      terminals.print("Ada\nColor: ");
      terminals.state.cursorLineText = "Color: ";
      const { report: asks, screen } = await answered;
      assert.equal(screen, undefined);
      assert.equal(
        printed(asks),
        "Ada\nColor: ",
        "nothing from before the keys",
      );
      assert.deepEqual(
        [asks?.state, asks?.waitingForInput?.line, asks?.output.nextLine],
        ["running", "Color:", 4],
      );
      terminals.state.cursorLineText = "";
      const ended = sendInput(
        terminals.service,
        "t",
        [{ text: "red" }],
        follow,
        never,
      );
      await pause(50);
      terminals.print("red\ndone\n");
      terminals.end(3);
      const { report: last } = await ended;
      assert.deepEqual(
        [last?.state, last?.exitCode, printed(last)],
        ["finished", 3, "red\ndone\n"],
      );

      terminals.start();
      const started = Date.now();
      const works = await sendInput(
        terminals.service,
        "t",
        [{ text: "x" }],
        { ...follow, waitMs: 400 },
        never,
      );
      assert.deepEqual(
        [works.report?.state, works.report?.waitingForInput],
        ["running", undefined],
      );
      assert.ok(
        Date.now() - started >= 380,
        "a silent program is given the time",
      );
      Object.assign(terminals.state, { fullScreen: true, screen: "page 2" });
      const pager = await sendInput(
        terminals.service,
        "t",
        [{ key: "PageDown" }],
        follow,
        never,
      );
      assert.deepEqual(
        [pager.report, pager.screen?.text, pager.screen?.fullScreen],
        [undefined, "page 2", true],
      );
      const quit = sendInput(
        terminals.service,
        "t",
        [{ text: "q" }],
        follow,
        never,
      );
      await pause(30);
      terminals.state.fullScreen = false;
      terminals.end(0);
      assert.equal(
        (await quit).report?.exitCode,
        0,
        "a pager that was quit reports its end",
      );
      terminals.state.screen = "me$";
      assert.equal(
        (
          await sendInput(
            terminals.service,
            "t",
            [{ key: "Enter" }],
            follow,
            never,
          )
        ).screen?.text,
        "me$",
      );
      assert.deepEqual(
        await sendInput(
          terminals.service,
          "t",
          [{ key: "Enter" }],
          undefined,
          never,
        ),
        {},
      );
    },
  );

  await runCase(
    "Ctrl+C reports only what came after it, also when most of the output is not kept",
    async () => {
      const printed = (result: any) =>
        result.report?.output.parts.map((part: any) => part.text).join("");
      for (const lines of [3, 40_000]) {
        const terminals = createTerminals();
        const id = terminals.start(128 * 1024);
        for (let line = 0; line < lines; line += 1)
          terminals.print(`request ${line}\n`);
        terminals.onInterrupt.current = () => {
          terminals.print("^C\nstopping\n");
          terminals.end(130);
        };
        const stopped = await interruptCommand(
          terminals.service,
          "t",
          undefined,
          2_000,
          never,
        );
        assert.deepEqual(
          [stopped.interrupted, stopped.report?.exitCode],
          [true, 130],
        );
        assert.equal(
          printed(stopped),
          "^C\nstopping\n",
          `after ${lines} lines`,
        );
        const over = await interruptCommand(
          terminals.service,
          "t",
          id,
          2_000,
          never,
        );
        assert.deepEqual(
          [over.interrupted, over.report],
          [false, undefined],
          "nothing of an old command is printed again",
        );
      }
      const terminals = createTerminals();
      terminals.start(128 * 1024);
      for (let line = 0; line < 40_000; line += 1)
        terminals.print(`old ${line}\n`);
      const answer = sendInput(
        terminals.service,
        "t",
        [{ text: "r" }],
        { waitMs: 1_000, idleMs: 100, maxBytes: 500 },
        never,
      );
      await pause(30);
      terminals.print("restarted\n");
      terminals.end(0);
      assert.equal(printed(await answer), "restarted\n", "the same for keys");
    },
  );

  await runCase(
    "the saved connection of a tab: the one it was opened from, and never a guess",
    async () => {
      const entry = (id: string, name: string, more = {}) => ({
        id,
        name,
        host: "Host.example",
        port: 22,
        username: "me",
        authMethod: "password",
        password: "a",
        ...more,
      });
      const settings = (...ssh: object[]) =>
        ({
          connections: {
            ssh,
            proxies: [
              { id: "p", name: "p", type: "socks5", host: "proxy", port: 1 },
            ],
            tunnels: [],
          },
        }) as never;
      const config = (more = {}) =>
        ({
          type: "ssh",
          id: "ssh-1",
          title: "mine",
          cols: 80,
          rows: 24,
          host: "host.example",
          port: 22,
          username: "me",
          authMethod: "password",
          ...more,
        }) as never;
      const web = entry("c1", "web");
      const db = entry("c2", "db", { password: "b" });
      const find = (tab: never, ...ssh: object[]) =>
        findSavedConnectionOfConfig(tab, settings(...ssh))?.name;
      assert.equal(
        find(config({ savedConnectionId: "c2" }), web, db),
        "db",
        "the same address, told apart by the id",
      );
      assert.equal(find(config(), web, db), undefined, "two could be meant");
      assert.equal(find(config(), web), "web", "only one leads there");
      assert.equal(
        find(config(), entry("c1", "web", { password: "changed" })),
        "web",
      );
      assert.equal(
        find(
          config({ savedConnectionId: "c1" }),
          entry("c1", "web", { host: "elsewhere" }),
        ),
        undefined,
        "it leads elsewhere now",
      );
      assert.equal(
        find(config({ savedConnectionId: "gone" }), web),
        undefined,
        "it was deleted: web is another one",
      );
      for (const other of [
        { port: 23 },
        { username: "you" },
        { proxyId: "p" },
        { jumpHost: entry("j", "jump", { host: "jump" }) },
      ]) {
        assert.equal(
          find(config(), entry("c1", "web", other)),
          undefined,
          JSON.stringify(other),
        );
      }
      const jump = { jumpHost: entry("j", "jump", { host: "jump" }) };
      assert.equal(
        find(
          config({ jumpHost: config({ id: "j", host: "jump" }) }),
          entry("c1", "web", jump),
          web,
        ),
        "web",
      );
      assert.equal(
        findSavedConnectionOfConfig(
          { type: "local", id: "l", title: "l", cols: 1, rows: 1 },
          settings(web),
        ),
        undefined,
      );

      const created: any[] = [];
      await openSavedTerminal(
        {
          createTerminal: async (value: unknown) => (
            created.push(value),
            value
          ),
        } as never,
        settings(web, db),
        { connection: "db", title: "work" },
      );
      assert.deepEqual(
        [created[0].savedConnectionId, created[0].title],
        ["c2", "work"],
      );
      assert.equal(find(created[0] as never, web, db), "db");
      const byAgent = buildTerminalConfigFromSavedConnection(
        settings(web, db),
        buildSavedSshConnectionSelector(db as never, settings(web, db))!,
      );
      assert.equal(find(byAgent as never, web, db), "db");
      assert.equal(
        find(
          normalizePersistedTerminalConfig(
            JSON.parse(JSON.stringify(created[0])),
          ) as never,
          web,
          db,
        ),
        "db",
        "also after a restart",
      );
    },
  );

  await runCase(
    "where new output begins, with overwritten lines before and after it",
    () => {
      const fresh = (chunks: string[], more: string[]): string => {
        const capture = new CommandTranscriptCapture();
        chunks.forEach((chunk) => capture.append(chunk));
        const from = capture.getText().length;
        more.forEach((chunk) => capture.append(chunk));
        const output = capture.getText();
        const ranges = capture.getOverwrittenLines();
        return Buffer.from(dropOverwrittenLines(output, ranges))
          .subarray(byteOfNewOutput(output, ranges, undefined, from))
          .toString();
      };
      assert.equal(fresh(["a\nName: "], ["Ada\nok\n"]), "Ada\nok\n");
      assert.equal(
        fresh(["1%\r2%\r3%\nünï: "], ["x\n4%\r5%\ny\n"]),
        "x\n5%\ny\n",
      );
      assert.equal(fresh(["a\n"], []), "");
      assert.equal(fresh([], ["b\n"]), "b\n");
    },
  );

  await runCase(
    "a progress line that can still be replaced is where the next read of a client begins",
    async () => {
      const terminals = createTerminals();
      const id = terminals.start();
      const next = async () =>
        (
          await waitForCommand(
            terminals.service,
            id,
            { waitMs: 0, maxBytes: 100 },
            never,
          )
        ).output.nextLine;
      terminals.print("start\r\n10%\r\x1b[K");
      assert.equal(await next(), 2);
      terminals.print("done\r\n");
      assert.equal(await next(), 3);
    },
  );

  await runCase(
    "an agent run is waited for by its events, and a leaving client leaves no listener",
    async () => {
      const agent = createAgent();
      const running = runAgentTask(
        agent.gateway,
        agent.history,
        { input: { text: "go" }, waitMs: 5_000 } as never,
        never,
        () => {},
      );
      await pause(20);
      assert.deepEqual(agent.state.dispatched, [
        ["new", { text: "go" }, { startMode: "normal" }],
      ]);
      agent.messages.push(
        text("user", "old"),
        text("assistant", "old reply"),
        text("user", "go"),
        text("assistant", "working"),
        text("system", "oops", "error"),
        text("assistant", "final"),
      );
      agent.emit("other");
      await pause(10);
      assert.equal(agent.listeners(), 1);
      agent.state.busy = false;
      const started = Date.now();
      agent.emit("new");
      const report = await running;
      assert.ok(Date.now() - started < 100);
      assert.deepEqual(
        [report.state, report.reply, report.error],
        ["completed", "final", undefined],
      );
      assert.equal(agent.listeners(), 0);

      agent.state.busy = true;
      const client = new AbortController();
      const left = waitForAgentRun(
        agent.gateway,
        agent.history,
        "s",
        60_000,
        client.signal,
      );
      client.abort();
      await assert.rejects(left, { name: "AbortError" });
      assert.equal(agent.listeners(), 0);
      assert.equal(
        (await waitForAgentRun(agent.gateway, agent.history, "s", 20, never))
          .state,
        "running",
      );
      assert.equal(agent.listeners(), 0);

      await runAgentTask(
        agent.gateway,
        agent.history,
        { sessionId: "s", input: "more", waitMs: 10 },
        never,
        () => {},
      );
      assert.deepEqual(
        agent.state.dispatched.at(-1),
        ["s", "more", { startMode: "inserted" }],
        "a busy session takes the text into its run",
      );
      await assert.rejects(
        runAgentTask(
          agent.gateway,
          agent.history,
          { sessionId: "gone", input: "x", waitMs: 0 },
          never,
          () => {},
        ),
        { code: "NOT_FOUND" },
      );
    },
  );

  await runCase(
    "how a run ended is what was recorded there: a stopped one is no finished one",
    () => {
      const agent = createAgent();
      const now = () => reportAgentRun(agent.gateway, agent.history, "s");
      agent.messages.push(
        text("user", "a"),
        text("assistant", "old"),
        text("user", "b"),
      );
      assert.equal(now().reply, undefined, "a reply is never an older one");
      agent.messages.push(
        text("assistant", "I will now delete the old backups."),
      );
      agent.state.outcome = { state: "stopped" };
      assert.deepEqual(
        [now().state, now().reply],
        ["stopped", "I will now delete the old backups."],
      );
      agent.state.outcome = { state: "failed", error: "no credit" };
      assert.deepEqual([now().state, now().error], ["failed", "no credit"]);
      agent.state.outcome = undefined;
      assert.equal(now().state, "unknown", "a run from before a restart");
      agent.state.outcome = { state: "completed" };
      agent.messages.push(text("system", "a tool failed", "error"));
      assert.deepEqual([now().state, now().error], ["completed", undefined]);
      agent.state.busy = true;
      assert.equal(now().state, "running");
    },
  );

  await runCase(
    "what a run did is counted from what happened, not from the reply",
    () => {
      const command = (
        exitCode: number | undefined,
        more: object = {},
        streaming = false,
      ) =>
        ({
          role: "assistant",
          type: "command",
          content: "c",
          streaming,
          metadata: { exitCode, commandOutput: {}, ...more },
        }) as ChatMessage;
      const edit = (filePath: string, action: string) =>
        ({
          role: "assistant",
          type: "file_edit",
          content: filePath,
          metadata: { filePath, action },
        }) as ChatMessage;
      assert.deepEqual(
        summarizeActivity([
          text("assistant", "I restarted it.") as ChatMessage,
        ]),
        {
          commands: 0,
          failedCommands: 0,
          openCommands: 0,
          refusedCommands: 0,
          changedFiles: 0,
        },
      );
      assert.deepEqual(
        summarizeActivity([
          command(0),
          command(2),
          command(-2),
          command(undefined, { commandOutput: undefined }, true),
          command(-1, {
            commandOutput: undefined,
            output: "User rejected command: c",
          }),
          edit("/a", "edited"),
          edit("/a", "edited"),
          edit("/b", "created"),
          edit("/c", "error"),
        ]),
        {
          commands: 4,
          failedCommands: 1,
          openCommands: 2,
          refusedCommands: 1,
          changedFiles: 2,
        },
      );
    },
  );

  await runCase(
    "an approval ends the wait; only one that is waited for can be answered",
    async () => {
      const agent = createAgent();
      agent.state.busy = true;
      const wait = waitForAgentRun(
        agent.gateway,
        agent.history,
        "s",
        5_000,
        never,
      );
      await pause(10);
      agent.state.approvals = [{ approvalId: "a", sessionId: "s" }];
      agent.emit();
      assert.equal((await wait).state, "approval");
      answerApproval(agent.gateway, "a", "allow");
      assert.deepEqual(agent.state.answered, [["a", { decision: "allow" }]]);
      agent.state.approvals = [];
      assert.throws(() => answerApproval(agent.gateway, "a", "allow"), {
        code: "NOT_FOUND",
      });
      assert.equal(agent.state.answered.length, 1);
    },
  );

  await runCase(
    "a connection's requests end with it, and a quiet client gets no broadcasts",
    async () => {
      const registered: string[] = [];
      const gateway = {
        registerTransport: (transport: { id: string }) =>
          registered.push(transport.id),
        unregisterTransport() {},
      };
      const signals: AbortSignal[] = [];
      const server = new EventEmitter() as EventEmitter & {
        close(done: () => void): void;
      };
      server.close = (done) => done();
      const adapter = new WebSocketGatewayAdapter(gateway as never, {
        host: "127.0.0.1",
        port: 0,
        serverFactory: () => server as never,
        logger: { info() {}, warn() {}, error() {} },
        remoteControlBridge: {
          waitForCommand: (_id, _wait, signal) => {
            signals.push(signal);
            return new Promise(() => {});
          },
          interruptCommand: async () => {
            const { WebSocketRpcError } = await import("./webSocket/rpcErrors");
            throw new WebSocketRpcError("BUSY", "busy", { tab: { id: "t" } });
          },
        },
      });
      adapter.start();
      const connect = async (headers: Record<string, string>) => {
        const answers: any[] = [];
        const socket = Object.assign(new EventEmitter(), {
          send: (raw: string) => answers.push(JSON.parse(raw)),
          terminate() {},
        });
        server.emit("connection", socket, {
          headers,
          socket: { remoteAddress: "127.0.0.1" },
        });
        await pause(5);
        return {
          socket,
          answers,
          ask: (method: string, params: object) =>
            socket.emit("message", JSON.stringify({ id: "1", method, params })),
        };
      };
      const quiet = await connect({ "x-gyshell-events": "none" });
      assert.equal(registered.length, 0);
      const watching = await connect({});
      assert.equal(registered.length, 1);
      const wait = { commandId: "c", waitMs: 1000, maxBytes: 100 };
      quiet.ask("terminal:waitCommand", wait);
      watching.ask("terminal:waitCommand", wait);
      await pause(5);
      assert.deepEqual(
        signals.map((signal) => signal.aborted),
        [false, false],
      );
      quiet.socket.emit("close");
      assert.deepEqual(
        signals.map((signal) => signal.aborted),
        [true, false],
        "each connection ends its own requests only",
      );
      watching.ask("terminal:interruptCommand", {
        terminalId: "t",
        maxBytes: 10,
      });
      await pause(5);
      assert.deepEqual(watching.answers[0].error, {
        code: "BUSY",
        message: "busy",
        details: { tab: { id: "t" } },
      });
      watching.ask("terminal:waitCommand", { ...wait, until: "(" });
      await pause(5);
      assert.equal(watching.answers[1].error.code, "BAD_REQUEST");
      await adapter.stop();
      assert.equal(
        signals[1].aborted,
        true,
        "stopping the gateway ends the waits",
      );
    },
  );

  console.log("All remote control tests passed.");
};

void run().catch((error) => {
  console.error(error);
  process.exit(1);
});
