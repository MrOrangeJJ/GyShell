/**
 * Extreme tests for the state of one physical run (AgentRunScope): it is created when the run starts and dropped whole
 * when the run ends, however it ends. The residue check walks everything reachable from the agent, so per-run state
 * added somewhere else later (a map keyed by run id on some collaborator) fails here. It cannot look into closures and
 * modules; agentStructure.extreme.spec.ts forbids state there.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { AIMessage, AIMessageChunk } from "@langchain/core/messages";
import { AgentService_v2 } from "../../AgentService_v2";
import { ChatHistoryService } from "../../ChatHistoryService";
import { UIHistoryService } from "../../UIHistoryService";
import { HistorySqliteStore } from "../../history/HistorySqliteStore";
import { createFakeSessionModelBinding } from "../../model/testing";
import {
  type AgentRunIdentity,
  AgentRunRegistry,
  AgentRunScope,
} from "./runScope";

const runCase = async (
  name: string,
  fn: () => Promise<void> | void,
): Promise<void> => {
  await fn();
  console.log(`PASS ${name}`);
};

const PROFILE = "run-scope-profile";
const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "gyshell-run-scope-"));
process.env.GYSHELL_STORE_DIR = path.join(tempRoot, "store");
const { log, warn, error: logError } = console;

const abortError = (): Error =>
  Object.assign(new Error("AbortError"), { name: "AbortError" });

type Reply = (signal: AbortSignal | undefined) => AsyncIterable<AIMessageChunk>;

const text = (content: string): AIMessageChunk =>
  new AIMessageChunk({ content });
const finish = (): AIMessageChunk =>
  new AIMessageChunk({
    content: "",
    response_metadata: { model_name: "scope-model", finish_reason: "stop" },
  });

const answer: Reply = async function* () {
  yield text("A complete answer.");
  yield finish();
};

/** Shows part of an answer, then waits; a stop ends it at once. */
const stoppable = (onWaiting: () => void): Reply =>
  async function* (signal) {
    yield text("Half an answer. ");
    onWaiting();
    await new Promise<void>((_, reject) => {
      if (signal?.aborted) reject(abortError());
      signal?.addEventListener("abort", () => reject(abortError()), {
        once: true,
      });
    });
  };

let stackCount = 0;

const createStack = () => {
  stackCount += 1;
  const dir = path.join(tempRoot, `stack-${stackCount}`);
  fs.mkdirSync(dir, { recursive: true });
  const store = new HistorySqliteStore({
    filePath: path.join(dir, "history.sqlite3"),
  });
  const chatHistory = new ChatHistoryService({ store });
  const uiHistory = new UIHistoryService({ store });
  const agent = new AgentService_v2(
    {
      getDisplayTerminals: () => [],
      getAllTerminals: () => [],
      getRecentOutput: () => "",
    } as any,
    {} as any,
    { getActiveTools: () => [], isMcpToolName: () => false } as any,
    { reload: async () => [], getEnabledSkills: async () => [] } as any,
    {} as any,
    uiHistory,
    chatHistory,
  );
  const { core } = agent as any;
  core.settings.current = { memory: { enabled: false } };
  const events: any[] = [];
  agent.setEventPublisher((sessionId, event) => {
    events.push(event);
    uiHistory.recordEvent(sessionId, event);
  });
  const replies: Reply[] = [];
  const client = {
    model: "scope-model",
    stream: (_messages: unknown, options?: { signal?: AbortSignal }) =>
      (replies.shift() ?? answer)(options?.signal),
    bindTools: () => client,
  };
  const binding = createFakeSessionModelBinding({
    profileId: PROFILE,
    model: client,
    globalMaxTokens: 1_000_000,
  });
  core.modelBindings.buildModelBindingFromProfileId = () => ({ binding });
  /** ids of all physical runs, those that failed before they asked the model anything included */
  const physicalRunIds = new Set<string>();
  const openRun = core.runs.open.bind(core.runs);
  core.runs.open = (identity: AgentRunIdentity) => {
    physicalRunIds.add(identity.physicalRunId);
    return openRun(identity);
  };
  const sessionId = `scope-session-${stackCount}`;
  let runCount = 0;
  return {
    agent,
    core,
    runs: core.runs as AgentRunRegistry,
    store,
    chatHistory,
    events,
    replies,
    physicalRunIds,
    sessionId,
    agentRunId: () => `scope-agent-run-${stackCount}-${runCount}`,
    run: (input: string, signal = new AbortController().signal) => {
      runCount += 1;
      return agent.run(
        {
          sessionId,
          lockedProfileId: PROFILE,
          lockedExperimentalFlags: {
            runtimeThinkingCorrectionEnabled: false,
            loopGuardEnabled: false,
            taskFinishGuardEnabled: false,
            firstTurnThinkingModelEnabled: false,
            execCommandActionModelEnabled: false,
            writeStdinActionModelEnabled: false,
          },
          metadata: { agentRunId: `scope-agent-run-${stackCount}-${runCount}` },
        },
        input,
        signal,
      );
    },
    storedText: () =>
      JSON.stringify(
        (store.loadChatSession(sessionId)?.messages ?? []).map(
          (message) => message.data,
        ),
      ),
  };
};
type Stack = ReturnType<typeof createStack>;

/** Paths from `root` to a run scope, or to a string that names one of `ids` */
const findResidue = (root: object, ids: ReadonlySet<string>): string[] => {
  const found: string[] = [];
  const seen = new Set<object>();
  const pending: Array<{ value: unknown; at: string }> = [
    { value: root, at: "core" },
  ];
  while (pending.length > 0) {
    const { value, at } = pending.pop()!;
    if (typeof value === "string") {
      if ([...ids].some((id) => value.includes(id))) found.push(at);
      continue;
    }
    if (value === null || typeof value !== "object" || seen.has(value)) {
      continue;
    }
    seen.add(value);
    if (value instanceof AgentRunScope) found.push(at);
    if (value instanceof Map) {
      for (const [key, entry] of value) {
        pending.push({ value: key, at: `${at}<key>` });
        pending.push({ value: entry, at: `${at}[${String(key)}]` });
      }
    } else if (value instanceof Set) {
      for (const entry of value)
        pending.push({ value: entry, at: `${at}<item>` });
    }
    for (const key of Reflect.ownKeys(value)) {
      const descriptor = Object.getOwnPropertyDescriptor(value, key)!;
      if (typeof key === "string")
        pending.push({ value: key, at: `${at}<key>` });
      if ("value" in descriptor) {
        pending.push({ value: descriptor.value, at: `${at}.${String(key)}` });
      }
    }
  }
  return found;
};

const assertNothingLeft = (stack: Stack, label: string): void => {
  const ids = new Set([...stack.physicalRunIds, stack.agentRunId()]);
  assert.ok(
    stack.physicalRunIds.size > 0,
    `${label}: control: a run was opened`,
  );
  assert.deepEqual(
    findResidue(stack.core, ids),
    [],
    `${label}: nothing of the run is left`,
  );
  assert.equal(stack.runs.agentRunIdOf(stack.sessionId), undefined, label);
};

const run = async (): Promise<void> => {
  await runCase("only the exact id of an open run finds it", () => {
    const runs = new AgentRunRegistry();
    const first = runs.open({ physicalRunId: "123", sessionId: "s" });
    const second = runs.open({ physicalRunId: " 123", sessionId: "s" });
    assert.notEqual(first, second);
    assert.equal(runs.find("123"), first);
    assert.equal(runs.find(" 123"), second);
    for (const other of [
      123,
      "",
      " ",
      "1234",
      undefined,
      null,
      { id: "123" },
    ]) {
      assert.equal(runs.find(other), undefined, String(other));
    }
    runs.close(first);
    assert.equal(runs.find("123"), undefined);
    assert.equal(
      runs.find(" 123"),
      second,
      "closing one run leaves the others",
    );
  });

  await runCase(
    "output of a run is kept per run, and not at all once the run is over",
    () => {
      const runs = new AgentRunRegistry();
      const first = runs.open({ physicalRunId: "a", sessionId: "s" });
      const second = runs.open({ physicalRunId: "b", sessionId: "s" });
      const partial = new AIMessage("partial of a");
      assert.equal(runs.captureAbortedMessages("a", partial), true);
      assert.deepEqual(first.abortedMessages, [partial]);
      assert.equal(second.abortedMessages, null);
      runs.dropAbortedMessages("a");
      assert.equal(first.abortedMessages, null);

      runs.close(first);
      assert.equal(
        runs.captureAbortedMessages("a", partial),
        false,
        "a late capture is refused",
      );
      assert.equal(runs.captureAbortedMessages(undefined, partial), false);
      assert.equal(second.abortedMessages, null, "and reaches no other run");
      assert.equal(
        runs.open({ physicalRunId: "a", sessionId: "s" }).abortedMessages,
        null,
        "a run never inherits state, not even under the same id",
      );
    },
  );

  await runCase(
    "a session's agent run is the latest started one, and goes with the run that holds it",
    () => {
      const runs = new AgentRunRegistry();
      const older = runs.open({
        physicalRunId: "older",
        sessionId: "s",
        agentRunId: "agent-older",
      });
      assert.equal(
        runs.agentRunIdOf("s"),
        undefined,
        "a run that has not started its graph is not registered",
      );
      runs.bindAgentRun(older);
      assert.equal(runs.agentRunIdOf("s"), "agent-older");

      // a run that fails before its graph starts, even under the running run's own agent run id (an inserted restart)
      runs.close(
        runs.open({
          physicalRunId: "early",
          sessionId: "s",
          agentRunId: "agent-older",
        }),
      );
      assert.equal(
        runs.agentRunIdOf("s"),
        "agent-older",
        "an early failure leaves the running run registered",
      );

      const newer = runs.open({
        physicalRunId: "newer",
        sessionId: "s",
        agentRunId: "agent-newer",
      });
      runs.bindAgentRun(newer);
      runs.close(older);
      assert.equal(
        runs.agentRunIdOf("s"),
        "agent-newer",
        "the end of a superseded run leaves the newer one registered",
      );
      runs.close(newer);
      assert.equal(runs.agentRunIdOf("s"), undefined);

      const anonymous = runs.open({
        physicalRunId: "anonymous",
        sessionId: "s",
      });
      runs.bindAgentRun(anonymous);
      assert.equal(
        runs.agentRunIdOf("s"),
        undefined,
        "a run without an agent run registers none",
      );
    },
  );

  await runCase(
    "the residue check sees run state wherever it is kept (control)",
    async () => {
      const s = createStack();
      await s.run("question");
      assertNothingLeft(s, "before the control");
      const [physicalRunId] = s.physicalRunIds;
      const scope = s.runs.open({ physicalRunId, sessionId: s.sessionId });
      assert.ok(
        findResidue(s.core, s.physicalRunIds).length > 0,
        "an open run is residue",
      );
      s.runs.close(scope);
      for (const leak of [
        new Map([[physicalRunId, 1]]),
        new Set([physicalRunId]),
        { [`run:${physicalRunId}`]: 1 },
        [{ of: physicalRunId }],
      ]) {
        s.core.compactor.leak = leak;
        assert.ok(
          findResidue(s.core, s.physicalRunIds).length > 0,
          "a leak on any collaborator is found",
        );
      }
      delete s.core.compactor.leak;
      assertNothingLeft(s, "after the control");
    },
  );

  await runCase(
    "while a run goes on its state is in one scope; a run that ends normally leaves nothing",
    async () => {
      const s = createStack();
      let during: {
        open: number;
        claimed: boolean;
        agentRunId?: string;
      } | null = null;
      s.replies.push(async function* () {
        const scopes = [...(s.runs as any).scopes.values()] as AgentRunScope[];
        during = {
          open: scopes.length,
          claimed: scopes[0]?.revisionClaim?.sessionId === s.sessionId,
          agentRunId: s.runs.agentRunIdOf(s.sessionId),
        };
        yield* answer(undefined);
      });
      await s.run("question");
      assert.deepEqual(during, {
        open: 1,
        claimed: true,
        agentRunId: s.agentRunId(),
      });
      assert.match(s.storedText(), /A complete answer\./);
      assertNothingLeft(s, "normal end");
    },
  );

  await runCase(
    "a stopped run saves what it showed and leaves nothing",
    async () => {
      const s = createStack();
      const controller = new AbortController();
      s.replies.push(stoppable(() => controller.abort()));
      await s.run("question", controller.signal);
      assert.match(s.storedText(), /Half an answer\./);
      assertNothingLeft(s, "stop");
      // the next run starts clean: the partial answer is stored once, not appended again
      await s.run("another question");
      assert.equal(s.storedText().split("Half an answer.").length - 1, 1);
      assertNothingLeft(s, "the run after a stop");
    },
  );

  await runCase(
    "a run that fails, in the model or in its own save, leaves nothing",
    async () => {
      const s = createStack();
      s.replies.push(async function* () {
        yield text("Half an answer. ");
        throw Object.assign(new Error("bad request"), { status: 400 });
      });
      await assert.rejects(s.run("question"), /bad request/);
      assert.match(s.storedText(), /Half an answer\./);
      assertNothingLeft(s, "provider failure");

      const { saveRuntimeSession } = s.chatHistory;
      (s.chatHistory as any).saveRuntimeSession = () => {
        throw new Error("disk is full");
      };
      await assert.rejects(s.run("question"), /disk is full/);
      (s.chatHistory as any).saveRuntimeSession = saveRuntimeSession;
      assertNothingLeft(s, "failed save");
    },
  );

  await runCase(
    "a run that cannot start leaves nothing, and leaves a running run of the session alone",
    async () => {
      const s = createStack();
      const controller = new AbortController();
      let waiting: () => void = () => {};
      const isWaiting = new Promise<void>((resolve) => (waiting = resolve));
      s.replies.push(stoppable(waiting));
      const running = s.run("question", controller.signal);
      await isWaiting;
      const runningAgentRunId = s.agentRunId();
      const [runningScope] = (
        s.runs as any
      ).scopes.values() as Iterable<AgentRunScope>;

      const { loadRuntimeSession } = s.chatHistory;
      (s.chatHistory as any).loadRuntimeSession = () => {
        throw new Error("history unreadable");
      };
      await assert.rejects(s.run("second question"), /history unreadable/);
      (s.chatHistory as any).loadRuntimeSession = loadRuntimeSession;
      assert.deepEqual([...(s.runs as any).scopes.values()], [runningScope]);
      assert.equal(
        s.runs.agentRunIdOf(s.sessionId),
        runningAgentRunId,
        "still served",
      );
      assert.ok(
        runningScope.revisionClaim,
        "its claim is kept (the newer claim fences its saves)",
      );

      controller.abort();
      await running;
      assertNothingLeft(s, "both runs over");
    },
  );

  await runCase(
    "a provider that settles after its run is over writes nothing and leaves nothing",
    async () => {
      const s = createStack();
      const controller = new AbortController();
      let settle: () => void = () => {};
      let settled: () => void = () => {};
      const isSettled = new Promise<void>((resolve) => (settled = resolve));
      s.replies.push(async function* () {
        yield text("Half an answer. ");
        controller.abort();
        // ignores the stop
        await new Promise<void>((resolve) => (settle = resolve));
        settled();
        throw new Error("late provider failure");
      });
      await s.run("question", controller.signal);
      const stored = s.storedText();
      assertNothingLeft(s, "before the provider settles");
      settle();
      await isSettled;
      await new Promise((resolve) => setTimeout(resolve, 20));
      assertNothingLeft(s, "after the provider settled");
      assert.equal(s.storedText(), stored, "the transcript did not change");
    },
  );
};

console.log = (...args: unknown[]) => {
  if (String(args[0]).startsWith("PASS")) log(...args);
};
console.warn = () => {};
console.error = () => {};
run()
  .then(() => {
    log("All run scope extreme tests passed.");
    fs.rmSync(tempRoot, { recursive: true, force: true });
    process.exit(0);
  })
  .catch((error) => {
    Object.assign(console, { log, warn, error: logError });
    fs.rmSync(tempRoot, { recursive: true, force: true });
    process.stderr.write(`${error?.stack || error}\n`);
    process.exit(1);
  });
