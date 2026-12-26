import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  AIMessage,
  AIMessageChunk,
  HumanMessage,
  SystemMessage,
  mapChatMessagesToStoredMessages,
  type BaseMessage,
} from "@langchain/core/messages";
import { AgentService_v2 } from "../../AgentService_v2";
import { resolveCompactionPlan } from "./compaction_plan";
import { buildZeroRetentionRecoveryCapsule } from "../../agent/compaction/zeroRetentionCapsule";
import { materializeBoundedCompactionRuntime } from "../../agent/compaction/compactionCandidate";
import { buildCompactionCandidate } from "../../agent/compaction/compactionCandidate";
import { ChatHistoryService } from "../../ChatHistoryService";
import { UIHistoryService } from "../../UIHistoryService";
import { HistorySqliteStore } from "../../history/HistorySqliteStore";
import { createFakeSessionModelBinding } from "../../model/testing";
import { TokenManager } from "../TokenManager";
import {
  GYSHELL_BASE_SYSTEM_MARKER,
  GYSHELL_SYSTEM_PROMPT_MESSAGE_ID,
  SYS_INFO_MARKER,
  USER_INPUT_TAG,
  createBaseSystemPromptText,
  formatTodayLocalDate,
} from "../prompts";
import {
  GLOBAL_MEMORY_KWARG,
  buildGlobalMemoryBlock,
  createGlobalMemoryMessage,
  isGlobalMemoryMessage,
  needsGlobalMemoryMessage,
  readGlobalMemoryDigest,
} from "./global_memory_message";
import {
  findCompactionInsertionIndexAfterLatestMarker,
  findProtectedNormalRoundCutIndex,
} from "./compaction_plan";

// The agent run with a byte-stable system prompt and memory as its own message, end to
// end through AgentService_v2, the model gate and the SQLite transcript.

const runCase = async (
  name: string,
  fn: () => Promise<void> | void,
): Promise<void> => {
  await fn();
  console.log(`PASS ${name}`);
};

const MEMORY_PROFILE = "memory-profile";
const MEMORY_PATH = "/home/someone/.gyshell/agent-settings/memory-profile/memory.md";

class ScriptedModel {
  public streamCalls = 0;
  public requests: BaseMessage[][] = [];
  public readonly model = "fake-main-model";

  get modelName(): string {
    return this.model;
  }

  stream(messages: BaseMessage[]) {
    return this.bindTools().stream(messages);
  }

  invoke() {
    return this.bindTools().invoke();
  }

  bindTools() {
    const self = this;
    return {
      stream: async function* (messages: BaseMessage[]) {
        self.streamCalls += 1;
        self.requests.push(messages);
        yield new AIMessageChunk({ content: `Answer ${self.streamCalls}.` });
        yield new AIMessageChunk({
          content: "",
          response_metadata: { model_name: self.model, finish_reason: "stop" },
        });
      },
      invoke: async () => {
        throw new Error("non-stream invoke should not run in this case");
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
  store: HistorySqliteStore;
  chatHistory: ChatHistoryService;
  sessionId: string;
  main: ScriptedModel;
  memory: { enabled: boolean; content: string; reads: Array<string | null> };
  run: (input: string) => Promise<void>;
  storedRows: () => Array<{ id: string; type: string; data: any }>;
  cleanup: () => void;
}

let counter = 0;

const createHarness = (): Harness => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "gyshell-memory-turns-"));
  const store = new HistorySqliteStore({ filePath: path.join(tempDir, "history.sqlite3") });
  const chatHistory = new ChatHistoryService({ store });
  const uiHistory = new UIHistoryService({ store });
  const memory = { enabled: true, content: "alpha", reads: [] as Array<string | null> };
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
      getMemorySnapshot: async (profileId: string | null) => {
        memory.reads.push(profileId);
        return { enabled: true, filePath: MEMORY_PATH, content: memory.content };
      },
    } as any,
    uiHistory,
    chatHistory,
  );
  const sessionId = `memory-turns-session-${(counter += 1)}`;
  agent.setEventPublisher((eventSessionId, event) => {
    uiHistory.recordEvent(eventSessionId, event);
  });
  const settingsView = {
    get memory() {
      return { enabled: memory.enabled };
    },
    agentSettings: { activeProfileId: MEMORY_PROFILE },
  };
  (agent as any).core.settings.current = settingsView;
  const main = new ScriptedModel();
  const guard = new GuardShouldNotRunModel();
  const binding = createFakeSessionModelBinding({
    profileId: "memory-turns-profile",
    model: main,
    actionModel: guard,
    thinkingModel: guard,
    compactionModel: guard,
    readFileSupport: { image: false },
    toolsForModel: [],
    globalMaxTokens: 1000000,
    thinkingMaxTokens: 1000000,
    compactionMaxTokens: 1000000,
  });
  (agent as any).core.modelBindings.bindings.set(sessionId, binding);
  const context = {
    sessionId,
    lockedProfileId: "memory-turns-profile",
    metadata: {},
    lockedExperimentalFlags: {
      runtimeThinkingCorrectionEnabled: false,
      loopGuardEnabled: false,
      taskFinishGuardEnabled: false,
      firstTurnThinkingModelEnabled: false,
      execCommandActionModelEnabled: false,
      writeStdinActionModelEnabled: false,
    },
  } as any;
  return {
    agent,
    store,
    chatHistory,
    sessionId,
    main,
    memory,
    run: async (input) => {
      await agent.run(context, input, new AbortController().signal);
    },
    storedRows: () =>
      (store.loadChatSession(sessionId)?.messages ?? []).map((row: any) => ({
        id: row.id,
        type: row.data?.type,
        data: row.data?.data,
      })),
    cleanup: () => fs.rmSync(tempDir, { recursive: true, force: true }),
  };
};

const memoryBlock = (content: string) =>
  buildGlobalMemoryBlock({ memoryFilePath: MEMORY_PATH, memoryContent: content });

const memoryDigestsOf = (messages: readonly BaseMessage[]): Array<string | null> =>
  messages.filter(isGlobalMemoryMessage).map(readGlobalMemoryDigest);

/** Request shape: s = system, m = memory message, u = user input, a = assistant */
const shapeOf = (messages: readonly BaseMessage[]): string =>
  messages
    .map((message) => {
      const type = message.getType();
      if (type === "system") return "s";
      if (type === "ai") return "a";
      if (type === "human") {
        const text = String(message.content);
        if (text.startsWith("GLOBAL_MEMORY_MD:\n")) return "m";
        if (text.includes(USER_INPUT_TAG)) return "u";
        return "h";
      }
      return type;
    })
    .join("");

const withFixedNow = async <T>(isoTime: string, fn: () => Promise<T>): Promise<T> => {
  const RealDate = Date;
  const offset = new RealDate(isoTime).getTime() - RealDate.now();
  class ShiftedDate extends RealDate {
    constructor(...args: any[]) {
      if (args.length === 0) super(RealDate.now() + offset);
      else super(...(args as [any]));
    }
    static now() {
      return RealDate.now() + offset;
    }
  }
  (globalThis as any).Date = ShiftedDate;
  try {
    return await fn();
  } finally {
    (globalThis as any).Date = RealDate;
  }
};

const run = async (): Promise<void> => {
  await runCase("a first turn sends the stable system prompt, then memory, then the dated input; no app fields reach the wire", async () => {
    const harness = createHarness();
    harness.memory.content = "# Notes\n- prefers pnpm";
    try {
      await harness.run("list the files");
      assert.equal(harness.main.streamCalls, 1);
      const request = harness.main.requests[0];
      assert.equal(shapeOf(request), "smu");
      assert.equal(request[0].content, createBaseSystemPromptText());
      assert.equal(request[1].content, memoryBlock("# Notes\n- prefers pnpm").text);
      const input = String(request[2].content);
      assert.ok(input.startsWith(`${SYS_INFO_MARKER}\nToday is ${formatTodayLocalDate()}.\n`), input.slice(0, 120));
      assert.equal(String(request[0].content).includes("prefers pnpm"), false);
      const wire = JSON.stringify(request);
      for (const field of [GLOBAL_MEMORY_KWARG, "_gyshellMessageId", "gyshell_turn", "original_input", "input_kind"]) {
        assert.equal(wire.includes(field), false, `${field} never reaches the model`);
      }
      assert.deepEqual(harness.memory.reads, [MEMORY_PROFILE], "memory of the active agent setting, read once per turn");
      const rows = harness.storedRows();
      assert.deepEqual(rows.map((row) => row.type), ["system", "human", "human", "ai"]);
      assert.equal(rows[0].id, GYSHELL_SYSTEM_PROMPT_MESSAGE_ID);
      assert.equal(rows[1].data.additional_kwargs[GLOBAL_MEMORY_KWARG].digest, memoryBlock("# Notes\n- prefers pnpm").digest);
      assert.equal(rows[1].id, rows[1].data.additional_kwargs._gyshellMessageId);
    } finally {
      harness.cleanup();
    }
  });

  await runCase("unchanged memory is not resent; a change and a change back are", async () => {
    const harness = createHarness();
    try {
      const contents = ["alpha", "alpha", "beta", "alpha", "alpha"];
      for (const [index, content] of contents.entries()) {
        harness.memory.content = content;
        await harness.run(`question ${index}`);
      }
      const [A, B] = [memoryBlock("alpha").digest, memoryBlock("beta").digest];
      assert.deepEqual(harness.main.requests.map(shapeOf), [
        "smu",
        "smuau",
        "smuauamu",
        "smuauamuamu",
        "smuauamuamuau",
      ]);
      // the wire carries memory text only (markers are app fields)
      assert.deepEqual(
        harness.main.requests[4].filter((message) => shapeOf([message]) === "m").map((message) => message.content),
        [memoryBlock("alpha").text, memoryBlock("beta").text, memoryBlock("alpha").text],
      );
      // every request's system prompt is the same bytes
      assert.equal(new Set(harness.main.requests.map((request) => request[0].content)).size, 1);
      const rows = harness.storedRows();
      assert.deepEqual(memoryDigestsOf(rows.filter((row) => row.type === "human").map((row) => new HumanMessage(row.data))), [A, B, A]);
      assert.equal(rows.filter((row) => row.type === "system").length, 1);
    } finally {
      harness.cleanup();
    }
  });

  await runCase("disabled memory sends none and leaves stored memory rows alone; enabling again reuses the stored one", async () => {
    const harness = createHarness();
    try {
      await harness.run("first");
      harness.memory.enabled = false;
      harness.memory.content = "changed while disabled";
      await harness.run("second");
      assert.equal(shapeOf(harness.main.requests[1]), "suau");
      assert.deepEqual(harness.memory.reads, [MEMORY_PROFILE], "memory is not read while disabled");
      assert.equal(harness.storedRows().filter((row) => row.type === "human" && row.data.additional_kwargs?.[GLOBAL_MEMORY_KWARG]).length, 1);
      harness.memory.enabled = true;
      harness.memory.content = "alpha";
      await harness.run("third");
      assert.equal(shapeOf(harness.main.requests[2]), "smuauau", "the stored alpha memory is current again");
      harness.memory.content = "gamma";
      await harness.run("fourth");
      assert.equal(shapeOf(harness.main.requests[3]), "smuauauamu");
    } finally {
      harness.cleanup();
    }
  });

  await runCase("runs on different days send the same system prompt; only the info block date moves", async () => {
    const harness = createHarness();
    try {
      await harness.run("today");
      await withFixedNow("2031-03-04T12:00:00", () => harness.run("another day"));
      const [first, second] = harness.main.requests;
      assert.equal(second[0].content, first[0].content);
      const lastInput = String(second[second.length - 1].content);
      assert.ok(lastInput.includes("\nToday is 2031-03-04.\n"), lastInput.slice(0, 120));
      assert.ok(String(first[first.length - 1].content).includes(`\nToday is ${formatTodayLocalDate()}.\n`));
    } finally {
      harness.cleanup();
    }
  });

  await runCase("three runs keep one system row; a legacy id-less system row is updated in place", async () => {
    const fresh = createHarness();
    try {
      for (const input of ["one", "two", "three"]) await fresh.run(input);
      const systemRows = fresh.storedRows().filter((row) => row.type === "system");
      assert.equal(systemRows.length, 1);
      assert.equal(systemRows[0].id, GYSHELL_SYSTEM_PROMPT_MESSAGE_ID);
      assert.equal(systemRows[0].data.content, createBaseSystemPromptText());
    } finally {
      fresh.cleanup();
    }

    const legacy = createHarness();
    try {
      const legacyPrompt = `Today is 2025-01-01.\n${GYSHELL_BASE_SYSTEM_MARKER}\nolder rules\n\nGLOBAL_MEMORY_MD:\nMemory file absolute path: ${MEMORY_PATH}\nold memory`;
      const storedLegacy = mapChatMessagesToStoredMessages([
        new SystemMessage(legacyPrompt),
        new HumanMessage({ content: `${SYS_INFO_MARKER}\n\n${USER_INPUT_TAG}old question`, additional_kwargs: { _gyshellMessageId: "old-user" } }),
        new AIMessage({ content: "old answer", additional_kwargs: { _gyshellMessageId: "old-ai" } }),
      ]);
      assert.equal(storedLegacy[0].data.additional_kwargs?._gyshellMessageId, undefined, "the fixture system row has no id");
      const now = Date.now();
      legacy.store.saveChatSession({
        id: legacy.sessionId,
        title: "Legacy",
        messages: [
          { id: "legacy-system-row", type: "system", data: storedLegacy[0] },
          { id: "old-user", type: "human", data: storedLegacy[1] },
          { id: "old-ai", type: "ai", data: storedLegacy[2] },
        ],
        lastCheckpointOffset: 0,
        createdAt: now,
        updatedAt: now,
      } as any);
      for (const input of ["one", "two", "three"]) await legacy.run(input);
      const rows = legacy.storedRows();
      const systemRows = rows.filter((row) => row.type === "system");
      assert.equal(systemRows.length, 1, JSON.stringify(rows.map((row) => [row.id, row.type])));
      assert.equal(systemRows[0].id, "legacy-system-row");
      assert.equal(rows[0].id, "legacy-system-row", "the system row keeps its position");
      assert.equal(systemRows[0].data.content, createBaseSystemPromptText());
      assert.equal(systemRows[0].data.additional_kwargs._gyshellMessageId, "legacy-system-row");
      assert.deepEqual(rows.slice(1, 3).map((row) => row.id), ["old-user", "old-ai"]);
      // the model never sees the old date or the old embedded memory
      const lastRequest = JSON.stringify(legacy.main.requests[2]);
      assert.equal(lastRequest.includes("Today is 2025-01-01."), false);
      assert.equal(lastRequest.includes("old memory"), false);
    } finally {
      legacy.cleanup();
    }
  });

  await runCase("compaction carries memory past the summary; cuts never split memory from its input", async () => {
    const harness = createHarness();
    try {
      const alpha = memoryBlock(`${USER_INPUT_TAG}not a user round`);
      const user = (text: string, id: string) =>
        new HumanMessage({ content: `${SYS_INFO_MARKER}\n\n${USER_INPUT_TAG}${text}`, additional_kwargs: { _gyshellMessageId: id } });
      const ai = (text: string, id: string) => new AIMessage({ content: text, additional_kwargs: { _gyshellMessageId: id } });
      const messages: BaseMessage[] = [
        new SystemMessage({ content: createBaseSystemPromptText(), additional_kwargs: { _gyshellMessageId: GYSHELL_SYSTEM_PROMPT_MESSAGE_ID } }),
        createGlobalMemoryMessage(alpha, "mem-1"),
        user("one", "u1"),
        ai("a".repeat(400), "a1"),
        user("two", "u2"),
        ai("b".repeat(400), "a2"),
        user("three", "u3"),
        ai("c".repeat(400), "a3"),
      ];
      // protected-round cut (two rounds kept): the memory text holds a user tag but is not a round
      const roundsWithMemoryLate: BaseMessage[] = [
        messages[0],
        user("one", "r1"),
        ai("a", "ra1"),
        user("two", "r2"),
        ai("b", "ra2"),
        createGlobalMemoryMessage(alpha, "mem-late"),
        user("three", "r3"),
        ai("c", "ra3"),
      ];
      assert.equal(findProtectedNormalRoundCutIndex(roundsWithMemoryLate, 1), 3);
      assert.equal(findCompactionInsertionIndexAfterLatestMarker(roundsWithMemoryLate), 3);
      const candidate = buildCompactionCandidate({
        messages,
        insertionIndex: 4,
        summaryText: "earlier work",
        logLabel: "spec",
        protectedNormalRounds: 2,
      });
      const summaryIndex = candidate.messages.findIndex((message: BaseMessage) => TokenManager.hasLastCompactionFlag(message));
      assert.equal(summaryIndex, 4);
      const carry = candidate.messages[summaryIndex + 1];
      assert.equal(isGlobalMemoryMessage(carry), true);
      assert.equal(carry.content, alpha.text);
      assert.notEqual((carry as any).additional_kwargs._gyshellMessageId, "mem-1");
      assert.equal(candidate.boundaryTargetMessageId, "u2", "the UI boundary is still the first kept input");
      assert.equal(candidate.boundaryPreviousMessageId, "a1");
      const runtime: BaseMessage[] = materializeBoundedCompactionRuntime(candidate.messages, candidate.summaryMessageBackendId);
      assert.deepEqual(runtime.map((message) => (message as any).additional_kwargs._gyshellMessageId).slice(0, 1), [GYSHELL_SYSTEM_PROMPT_MESSAGE_ID]);
      assert.equal(shapeOf(runtime), "shmuaua");
      assert.equal(needsGlobalMemoryMessage(runtime, alpha.digest), false);
      assert.equal(findCompactionInsertionIndexAfterLatestMarker(runtime), -1, "two protected rounds remain");

      // token-budget cuts over many turns, each with a memory message before its input
      const long: BaseMessage[] = [messages[0]];
      for (let turn = 0; turn < 30; turn += 1) {
        long.push(createGlobalMemoryMessage(memoryBlock(`memory ${turn}`), `m${turn}`));
        long.push(user(`turn ${turn}`, `u${turn}`));
        long.push(ai("x".repeat(200 + turn * 37), `a${turn}`));
      }
      let plans = 0;
      for (let maxTokens = 2000; maxTokens <= 40000; maxTokens += 250) {
        const result = resolveCompactionPlan(long, maxTokens);
        if (result.kind !== "plan") continue;
        plans += 1;
        assert.equal(isGlobalMemoryMessage(long[result.plan.cutIndex]), false, `maxTokens=${maxTokens}`);
        if (long[result.plan.cutIndex].getType() === "human") {
          assert.equal(result.plan.isSplitTurn, false, `maxTokens=${maxTokens}: a cut at an input is a whole-turn cut`);
        }
      }
      assert.ok(plans >= 5, `the sweep exercised token cuts (${plans})`);
    } finally {
      harness.cleanup();
    }
  });

  await runCase("the zero-retention recovery capsule leaves memory out", async () => {
    const harness = createHarness();
    try {
      const token = "MEMORY-ONLY-TOKEN-5c2e";
      const messages: BaseMessage[] = [
        new SystemMessage(createBaseSystemPromptText()),
        createGlobalMemoryMessage(memoryBlock(token), "mem-1"),
        new HumanMessage({ content: `${SYS_INFO_MARKER}\n\n${USER_INPUT_TAG}rotate the logs`, additional_kwargs: { _gyshellMessageId: "u1" } }),
        new AIMessage({ content: "Rotated.", additional_kwargs: { _gyshellMessageId: "a1" } }),
      ];
      const capsule: string = buildZeroRetentionRecoveryCapsule(messages, 6000);
      assert.equal(capsule.includes(token), false);
      assert.ok(capsule.includes("rotate the logs"));

      // memory messages take no slot of the recent 32-message window either
      const steps: BaseMessage[] = [];
      for (let step = 0; step < 32; step += 1) {
        steps.push(new AIMessage({ content: `STEP-${String(step).padStart(2, "0")} done`, additional_kwargs: { _gyshellMessageId: `s${step}` } }));
        if (step >= 28) steps.push(createGlobalMemoryMessage(memoryBlock(`${token} ${step}`), `mem-${step}`));
      }
      const long = [...messages.slice(0, 1), messages[2], ...steps];
      const longCapsule: string = buildZeroRetentionRecoveryCapsule(long, 20000);
      for (const step of ["STEP-00", "STEP-01", "STEP-02", "STEP-31"]) {
        assert.ok(longCapsule.includes(step), step);
      }
      assert.equal(longCapsule.includes(token), false);
    } finally {
      harness.cleanup();
    }
  });
};

run().catch((error) => {
  console.error(error);
  process.exit(1);
});
