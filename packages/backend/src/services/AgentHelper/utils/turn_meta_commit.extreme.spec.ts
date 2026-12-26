import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  AIMessage,
  AIMessageChunk,
  HumanMessage,
  type BaseMessage,
} from "@langchain/core/messages";
import { AgentService_v2 } from "../../AgentService_v2";
import { ChatHistoryService } from "../../ChatHistoryService";
import { UIHistoryService } from "../../UIHistoryService";
import { HistorySqliteStore } from "../../history/HistorySqliteStore";
import { createFakeSessionModelBinding } from "../../model/testing";
import { GY_TURN_META_KEY, validateTurnMeta } from "../../model/turnMeta";
import type { TurnResult } from "../../model/contracts";

// Turn metadata at the assistant commit point: every assistant message that a completed
// model call produced carries gyshell_turn; synthetic replies carry none; metadata problems never fail the turn.

const runCase = async (
  name: string,
  fn: () => Promise<void> | void,
): Promise<void> => {
  await fn();
  console.log(`PASS ${name}`);
};

type AttemptScript = () => Iterable<AIMessageChunk>;

const textChunk = (text: string): AIMessageChunk =>
  new AIMessageChunk({ content: text });

const finishChunk = (reason = "stop"): AIMessageChunk =>
  new AIMessageChunk({
    content: "",
    response_metadata: { model_name: "fake-main-model", finish_reason: reason },
  });

function* deltas(text: string, size: number) {
  for (let offset = 0; offset < text.length; offset += size) {
    yield textChunk(text.slice(offset, offset + size));
  }
}

const cleanAttempt = (text: string): AttemptScript =>
  function* () {
    yield* deltas(text, 6);
    yield finishChunk();
  };

const LOOP_TEXT = "The deployment is still pending, let me check again. ";
const loopAttempt: AttemptScript = function* () {
  yield* deltas("Rollout status so far.\n", 9);
  yield* deltas(LOOP_TEXT.repeat(400), 11);
  yield finishChunk();
};

class ScriptedModel {
  public streamCalls = 0;
  public invokeCalls = 0;
  public requests: BaseMessage[][] = [];

  constructor(
    public readonly model: string,
    private readonly attempts: AttemptScript[],
    private readonly invokeReplies: Array<() => AIMessage> = [],
  ) {}

  get modelName(): string {
    return this.model;
  }

  stream(messages: BaseMessage[], options?: any) {
    return this.bindTools().stream(messages, options);
  }

  invoke(messages?: BaseMessage[]) {
    return this.bindTools().invoke(messages);
  }

  bindTools() {
    const self = this;
    return {
      stream: async function* (messages: BaseMessage[], options?: any) {
        const index = self.streamCalls;
        self.streamCalls += 1;
        self.requests.push(messages);
        const script = self.attempts[Math.min(index, self.attempts.length - 1)];
        for (const chunk of script()) {
          if (options?.signal?.aborted) {
            throw Object.assign(new Error("AbortError"), { name: "AbortError" });
          }
          yield chunk;
        }
      },
      invoke: async (messages?: BaseMessage[]) => {
        const reply = self.invokeReplies[self.invokeCalls];
        self.invokeCalls += 1;
        if (Array.isArray(messages)) self.requests.push(messages);
        if (!reply) throw new Error("non-stream invoke should not run in this case");
        return reply();
      },
    };
  }
}

class GuardShouldNotRunModel {
  public modelName = "guard";
  public model = "guard";
  bindTools() {
    return {
      stream: async function* () {
        throw new Error("auxiliary model should not run");
      },
      invoke: async () => {
        throw new Error("auxiliary model should not run");
      },
    };
  }
}

interface Harness {
  agent: AgentService_v2;
  chatHistory: ChatHistoryService;
  events: any[];
  sessionId: string;
  main: ScriptedModel;
  thinking: ScriptedModel;
  /** TurnResult of every completed model call, in order */
  completed: TurnResult[];
  realGate: any;
  runNode: (opts?: { thinkingPass?: boolean }) => Promise<any>;
  cleanup: () => void;
}

let counter = 0;

const createHarness = (opts: {
  main: ScriptedModel;
  thinking?: ScriptedModel;
  /** replaces gate.target for AgentService (the gate's own calls keep the real targets) */
  targetOverride?: (target: any) => any;
}): Harness => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "gyshell-turn-meta-commit-"));
  const store = new HistorySqliteStore({ filePath: path.join(tempDir, "history.sqlite3") });
  const chatHistory = new ChatHistoryService({ store });
  const uiHistory = new UIHistoryService({ store });
  const agent = new AgentService_v2(
    { getAllTerminals: () => [], getRecentOutput: () => "" } as any,
    {} as any,
    { getActiveTools: () => [], isMcpToolName: () => false } as any,
    {
      reload: async () => {},
      getEnabledSkills: async () => [],
      readSkillContentByName: async () => {
        throw new Error("skill lookup should not run");
      },
    } as any,
    {
      getMemorySnapshot: async () => ({ enabled: false, filePath: "", content: "" }),
    } as any,
    uiHistory,
    chatHistory,
  );
  const events: any[] = [];
  const sessionId = `turn-meta-session-${(counter += 1)}`;
  agent.setEventPublisher((eventSessionId, event) => {
    events.push(event);
    uiHistory.recordEvent(eventSessionId, event);
  });
  const guard = new GuardShouldNotRunModel();
  const thinking = opts.thinking ?? new ScriptedModel("fake-thinking-model", [cleanAttempt("unused")]);
  const binding = createFakeSessionModelBinding({
    profileId: "turn-meta-profile",
    model: opts.main,
    actionModel: guard,
    thinkingModel: thinking,
    compactionModel: guard,
    readFileSupport: { image: false },
    toolsForModel: [],
    globalMaxTokens: 1000000,
    thinkingMaxTokens: 1000000,
    compactionMaxTokens: 1000000,
  });
  const gate = binding.gate;
  const completed: TurnResult[] = [];
  (agent as any).core.modelBindings.bindings.set(sessionId, {
    ...binding,
    gate: {
      roles: gate.roles,
      target: (role: any) =>
        opts.targetOverride ? opts.targetOverride(gate.target(role)) : gate.target(role),
      policy: (role: any, callSite: any) => gate.policy(role, callSite),
      invokeDecision: (input: any) => gate.invokeDecision(input),
      replayPreview: (input: any) => gate.replayPreview(input),
      stream: (input: any) => {
        const source = gate.stream(input);
        return (async function* () {
          for await (const event of source) {
            if (event.type === "completed") completed.push(event.result);
            yield event;
          }
        })();
      },
    },
  });
  return {
    agent,
    chatHistory,
    events,
    sessionId,
    main: opts.main,
    thinking,
    completed,
    realGate: gate,
    runNode: async (nodeOpts = {}) =>
      await (agent as any).core.nodes.model_request.invoke(
        {
          sessionId,
          physicalRunId: `${sessionId}-run`,
          messages: [new HumanMessage("Summarize the deployment status.")],
          token_state: { current_tokens: 0, max_tokens: 1000000 },
          modelRequestPassCount: 0,
          runtimeThinkingCorrectionEnabled: false,
          firstTurnThinkingModelEnabled: nodeOpts.thinkingPass === true,
          loopGuardEnabled: true,
        },
        { signal: new AbortController().signal },
      ),
    cleanup: () => fs.rmSync(tempDir, { recursive: true, force: true }),
  };
};

const lastOf = <T>(items: readonly T[]): T => items[items.length - 1];

const kwargsOf = (message: any): Record<string, any> =>
  message?.additional_kwargs ?? message?.data?.additional_kwargs ?? {};

const captureWarnings = async <T>(fn: () => Promise<T>): Promise<{ value: T; warnings: string[] }> => {
  const warnings: string[] = [];
  const original = console.warn;
  console.warn = (...args: unknown[]) => {
    warnings.push(args.map((arg) => (typeof arg === "string" ? arg : JSON.stringify(arg))).join(" "));
  };
  try {
    return { value: await fn(), warnings };
  } finally {
    console.warn = original;
  }
};

const META_WARNING = "kept without turn metadata";

const run = async (): Promise<void> => {
  await runCase("a completed answer carries metadata of the serving target and its request", async () => {
    const harness = createHarness({
      main: new ScriptedModel("fake-main-model", [cleanAttempt("The deployment finished.")]),
    });
    try {
      const { value: result, warnings } = await captureWarnings(() => harness.runNode());
      const reply = lastOf(result.messages) as AIMessage;
      const kwargs = kwargsOf(reply);
      const meta = kwargs[GY_TURN_META_KEY];
      assert.equal(validateTurnMeta(meta).ok, true, JSON.stringify(meta));
      const target = harness.realGate.target("main");
      assert.equal(harness.completed.length, 1);
      const turn = harness.completed[0];
      assert.equal(meta.messageId, kwargs._gyshellMessageId);
      assert.equal(meta.turnId, kwargs._gyshellMessageId);
      assert.deepEqual(meta.provenance, {
        api: target.apiType,
        provider: target.provider,
        model: "fake-main-model",
        account: target.credentialRef,
        dialect: target.dialect,
      });
      assert.equal(meta.targetFingerprint, target.targetFingerprint);
      assert.equal(meta.requestFingerprint, turn.requestFingerprint);
      assert.equal(typeof meta.requestFingerprint, "string");
      assert.deepEqual(meta.stop, turn.stop ? { reason: turn.stop.reason } : undefined);
      assert.equal(Object.prototype.hasOwnProperty.call(meta, "nativeRefs"), false);
      assert.equal(Object.prototype.hasOwnProperty.call(meta, "replayable"), false);
      assert.equal(JSON.stringify(meta).includes("fake-spec-key"), false, "no credential in metadata");
      assert.equal(warnings.some((line) => line.includes(META_WARNING)), false);
    } finally {
      harness.cleanup();
    }
  });

  await runCase("the first-turn thinking pass records the thinking target, not the main one", async () => {
    const thinking = new ScriptedModel("fake-thinking-model", [cleanAttempt("Planned answer.")]);
    const main = new ScriptedModel("fake-main-model", [cleanAttempt("should not run")]);
    const harness = createHarness({ main, thinking });
    try {
      const result = await harness.runNode({ thinkingPass: true });
      assert.equal(thinking.streamCalls, 1);
      assert.equal(main.streamCalls, 0);
      const meta = kwargsOf(lastOf(result.messages))[GY_TURN_META_KEY];
      const thinkingTarget = harness.realGate.target("thinking");
      assert.notEqual(thinkingTarget.targetFingerprint, harness.realGate.target("main").targetFingerprint);
      assert.equal(meta.provenance.model, "fake-thinking-model");
      assert.equal(meta.targetFingerprint, thinkingTarget.targetFingerprint);
    } finally {
      harness.cleanup();
    }
  });

  await runCase("after a loop-guard re-request the metadata names the accepted attempt only", async () => {
    const harness = createHarness({
      main: new ScriptedModel("fake-main-model", [loopAttempt, cleanAttempt("Rollout done.")]),
    });
    try {
      const result = await harness.runNode();
      assert.equal(harness.main.streamCalls, 2);
      const kwargs = kwargsOf(lastOf(result.messages));
      const meta = kwargs[GY_TURN_META_KEY];
      assert.equal(meta.messageId, kwargs._gyshellMessageId);
      const removed = new Set(
        harness.events.filter((event) => event.type === "remove_message").map((event) => event.messageId),
      );
      assert.ok(removed.size > 0, "the looping attempt's bubble was retracted");
      assert.equal(removed.has(meta.messageId), false, "metadata never names the discarded attempt");
      assert.equal(meta.requestFingerprint, lastOf(harness.completed).requestFingerprint);
    } finally {
      harness.cleanup();
    }
  });

  await runCase("a synthetic loop-exhaustion reply carries no metadata and logs nothing", async () => {
    const harness = createHarness({
      main: new ScriptedModel("fake-main-model", [loopAttempt, loopAttempt, loopAttempt]),
    });
    try {
      const { value: result, warnings } = await captureWarnings(() => harness.runNode());
      assert.equal(harness.main.streamCalls, 3);
      const kwargs = kwargsOf(lastOf(result.messages));
      assert.ok(kwargs._gyshellMessageId, "the synthetic reply is still committed");
      assert.equal(Object.prototype.hasOwnProperty.call(kwargs, GY_TURN_META_KEY), false);
      assert.equal(warnings.some((line) => line.includes(META_WARNING)), false);
    } finally {
      harness.cleanup();
    }
  });

  await runCase("a non-stream fallback answer records the recovery request", async () => {
    const emptyToolFinish: AttemptScript = function* () {
      yield finishChunk("tool_calls");
    };
    const harness = createHarness({
      main: new ScriptedModel(
        "fake-main-model",
        [emptyToolFinish],
        [() => new AIMessage({ content: "Fallback answer.", response_metadata: { finish_reason: "stop" } })],
      ),
    });
    try {
      const result = await harness.runNode();
      assert.equal(harness.main.invokeCalls, 1);
      assert.equal(harness.completed.length, 1);
      const turn = harness.completed[0];
      assert.ok(turn.fallback, "the completed call went through the fallback");
      const reply = lastOf(result.messages) as AIMessage;
      assert.equal(reply.content, "Fallback answer.");
      const meta = kwargsOf(reply)[GY_TURN_META_KEY];
      assert.equal(meta.requestFingerprint, turn.requestFingerprint);
      assert.deepEqual(meta.stop, turn.stop ? { reason: turn.stop.reason } : undefined);
    } finally {
      harness.cleanup();
    }
  });

  await runCase("invalid metadata is logged and omitted; the answer is committed normally", async () => {
    const harness = createHarness({
      main: new ScriptedModel("fake-main-model", [cleanAttempt("Still answered.")]),
      targetOverride: (target) => ({ ...target, targetFingerprint: "" }),
    });
    try {
      const { value: result, warnings } = await captureWarnings(() => harness.runNode());
      const reply = lastOf(result.messages) as AIMessage;
      assert.equal(reply.content, "Still answered.");
      const kwargs = kwargsOf(reply);
      assert.ok(kwargs._gyshellMessageId);
      assert.equal(Object.prototype.hasOwnProperty.call(kwargs, GY_TURN_META_KEY), false);
      const warning = warnings.find((line) => line.includes(META_WARNING));
      assert.ok(warning, `expected a metadata warning, got ${JSON.stringify(warnings)}`);
      assert.ok(warning!.includes("targetFingerprint invalid"));
      assert.ok(warning!.includes(kwargs._gyshellMessageId));
    } finally {
      harness.cleanup();
    }
  });

  await runCase("a throwing target lookup is logged and omitted, never fails the turn", async () => {
    let calls = 0;
    const harness = createHarness({
      main: new ScriptedModel("fake-main-model", [cleanAttempt("Answered anyway.")]),
      // the first lookups (model name for events) succeed; the metadata lookup throws
      targetOverride: (target) => {
        calls += 1;
        return new Proxy(target, {
          get(source, key) {
            if (key === "credentialRef") throw new Error("target lookup exploded");
            return (source as any)[key];
          },
        });
      },
    });
    try {
      let outcome: { value: any; warnings: string[] } | undefined;
      await assert.doesNotReject(async () => {
        outcome = await captureWarnings(() => harness.runNode());
      }, "a metadata failure must not fail the turn");
      const { value: result, warnings } = outcome!;
      assert.ok(calls > 0);
      const reply: any = lastOf(result.messages);
      assert.equal(reply.content, "Answered anyway.");
      assert.equal(Object.prototype.hasOwnProperty.call(kwargsOf(reply), GY_TURN_META_KEY), false);
      assert.ok(warnings.some((line) => line.includes(META_WARNING) && line.includes("target lookup exploded")));
    } finally {
      harness.cleanup();
    }
  });

  await runCase("full runs persist metadata per answer; it survives reload and never reaches the wire", async () => {
    const main = new ScriptedModel("fake-main-model", [cleanAttempt("First answer."), cleanAttempt("Second answer.")]);
    const harness = createHarness({ main });
    const context = {
      sessionId: harness.sessionId,
      lockedProfileId: "turn-meta-profile",
      metadata: {},
      lockedExperimentalFlags: {
        runtimeThinkingCorrectionEnabled: false,
        loopGuardEnabled: true,
        taskFinishGuardEnabled: false,
        firstTurnThinkingModelEnabled: false,
        execCommandActionModelEnabled: true,
        writeStdinActionModelEnabled: true,
      },
    } as any;
    try {
      await harness.agent.run(context, "first question", new AbortController().signal);
      await harness.agent.run(context, "second question", new AbortController().signal);
      assert.equal(main.streamCalls, 2);
      const saved = harness.chatHistory.loadSession(harness.sessionId);
      assert.ok(saved);
      const entries = Array.from(saved!.messages.entries());
      const answers: Array<[string, any]> = entries.filter(([, message]) => message?.type === "ai");
      assert.equal(answers.length, 2, JSON.stringify(entries.map(([, message]) => message?.type)));
      const seen = new Set<string>();
      answers.forEach(([id, message], index) => {
        const meta = message.data.additional_kwargs[GY_TURN_META_KEY];
        assert.equal(validateTurnMeta(meta).ok, true, `answer ${index}`);
        assert.equal(meta.messageId, id, "metadata names the stored row");
        assert.equal(meta.requestFingerprint, harness.completed[index].requestFingerprint, `answer ${index}`);
        seen.add(meta.requestFingerprint);
      });
      assert.equal(seen.size, 2, "each answer records its own request");
      const storedJson = JSON.stringify(entries);
      assert.equal(storedJson.includes("fake-spec-key"), false, "no credential in the stored transcript");
      // the second request replays the first answer, without any app metadata
      const secondRequest = JSON.stringify(main.requests[1]);
      assert.ok(secondRequest.includes("First answer."));
      assert.equal(secondRequest.includes(GY_TURN_META_KEY), false);
      assert.equal(secondRequest.includes(answers[0][1].data.additional_kwargs[GY_TURN_META_KEY].requestFingerprint), false);
    } finally {
      harness.cleanup();
    }
  });
};

run().catch((error) => {
  console.error(error);
  process.exit(1);
});
