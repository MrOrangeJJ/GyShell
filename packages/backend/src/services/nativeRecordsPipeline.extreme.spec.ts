import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  AIMessage,
  AIMessageChunk,
  HumanMessage,
  mapStoredMessagesToChatMessages,
  type BaseMessage,
} from "@langchain/core/messages";
import { AgentService_v2 } from "./AgentService_v2";
import { buildCompactionCandidate } from "./agent/compaction/compactionCandidate";
import { attachCommittedTurnMeta } from "./agent/run/committedTurn";
import { ChatHistoryService } from "./ChatHistoryService";
import { PassChatTempExportService } from "./PassChatTempExportService";
import { UIHistoryService } from "./UIHistoryService";
import { HistorySqliteStore } from "./history/HistorySqliteStore";
import type { StoredChatMessageRecord } from "./history/historyTypes";
import { messageContentHash, type NativeSidecarDraft } from "./model/nativeSidecar";
import { createFakeSessionModelBinding } from "./model/testing";
import { GY_TURN_META_KEY, validateTurnMeta } from "./model/turnMeta";

// Native records through the agent a committed answer's sidecars are saved by the run save that
// writes the answer, referenced from its metadata, dropped with a superseded or deleted run, copied by a branch and
// pruned by a rollback. Every copy of history that leaves the process is redacted. Wire tool names and ids are
// derived from the app identities on every request, so no tool map is stored or referenced.

const CASE_TIMEOUT_MS = 20000;

const runCase = async (
  name: string,
  fn: () => Promise<void> | void,
): Promise<void> => {
  let timer: NodeJS.Timeout | undefined;
  const hang = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () =>
        reject(
          new assert.AssertionError({
            message: `${name}: an operation never settled within ${CASE_TIMEOUT_MS} ms`,
          }),
        ),
      CASE_TIMEOUT_MS,
    );
  });
  try {
    await Promise.race([Promise.resolve().then(fn), hang]);
  } finally {
    clearTimeout(timer);
  }
  console.log(`PASS ${name}`);
};

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "gyshell-native-pipeline-"));
process.on("exit", () => fs.rmSync(tempRoot, { recursive: true, force: true }));
let counter = 0;

const warnings: string[] = [];
console.warn = (...args: unknown[]) => {
  warnings.push(
    args.map((arg) => (arg instanceof Error ? arg.message : String(arg))).join(" "),
  );
};
const warnedSince = (mark: number, pattern: RegExp): string[] =>
  warnings.slice(mark).filter((line) => pattern.test(line));
const SUPERSEDED = /Dropped a save from a superseded run/;
const DELETED = /Dropped a run save for a deleted session/;
const DROPPED_SIDECAR = /Dropped a native sidecar of an assistant message/;
const STALE_CONTENT = /the committed message differs from the content it was produced for/;
const DROPPED_RECORDS = /Dropped the native records of an assistant message/;
const NO_META = /Assistant message kept without turn metadata/;

const abortError = (): Error =>
  Object.assign(new Error("AbortError"), { name: "AbortError" });

// ---------------------------------------------------------------------------------------------------------------
// native material fixtures

const SIGNATURE = "SIG-PIPELINE-SENTINEL";
const ENCRYPTED = "ENC-PIPELINE-SENTINEL";
const REDACTED_DATA = "REDACTED-PIPELINE-SENTINEL";
const DETAIL_DATA = "DETAIL-PIPELINE-SENTINEL";
const RAW_DEBUG = "RAW-DEBUG-PIPELINE";
const OPAQUE = [SIGNATURE, ENCRYPTED, REDACTED_DATA, DETAIL_DATA];
const READABLE = ["READABLE-THINKING", "READABLE-REASONING", "READABLE-SUMMARY", "READABLE-DETAIL"];

/**
 * Content hash placeholder of a fixture draft: the adapter binds a draft to the message it produced, so the fake gate
 * (and the direct commit helper) replace it with that message's hash. Any other value is bound to other content.
 */
const BOUND_TO_ANSWER = "bound-to-answer";

const draftBinding = (tag: string) => ({
  targetFingerprint: "tfp",
  replayKey: "replay-key",
  prefixDigest: `prefix-${tag}`,
  contentHash: BOUND_TO_ANSWER,
});

/** The drafts as the adapter would return them for `message` (placeholders bound to its content). */
const bindDrafts = (extra: NativeExtra, message: { content?: unknown; tool_calls?: any[] }): NativeExtra =>
  Array.isArray(extra.sidecars)
    ? {
        ...extra,
        sidecars: extra.sidecars.map((draft) =>
          draft?.contentHash === BOUND_TO_ANSWER ? { ...draft, contentHash: messageContentHash(message) } : draft,
        ),
      }
    : extra;

const anthropicDraft = (tag: string): NativeSidecarDraft => ({
  kind: "anthropic.thinking",
  redaction: "opaque",
  ...draftBinding(tag),
  payload: {
    blocks: [{ type: "thinking", thinking: `thought ${tag}`, signature: SIGNATURE }],
    positions: [0],
  },
});

const responsesDraft = (tag: string): NativeSidecarDraft => ({
  kind: "openai-responses.items",
  redaction: "opaque",
  ...draftBinding(tag),
  payload: {
    items: [
      {
        type: "reasoning",
        id: `rs_${tag}`,
        summary: [{ type: "summary_text", text: `summary ${tag}` }],
        encrypted_content: ENCRYPTED,
      },
    ],
  },
});

interface NativeExtra {
  sidecars?: NativeSidecarDraft[];
}

// ---------------------------------------------------------------------------------------------------------------
// model fixtures

type AttemptScript = () => Iterable<AIMessageChunk>;

const finishChunk = (): AIMessageChunk =>
  new AIMessageChunk({
    content: "",
    response_metadata: { model_name: "fake-main-model", finish_reason: "stop" },
  });

function* deltas(text: string, size: number) {
  for (let offset = 0; offset < text.length; offset += size) {
    yield new AIMessageChunk({ content: text.slice(offset, offset + size) });
  }
}

const clean = (text: string): AttemptScript =>
  function* () {
    yield* deltas(text, 6);
    yield finishChunk();
  };

/** One tool call the tool rejects (wait needs 5..120 s): its error result goes back to the model at once */
const oneToolCall: AttemptScript = function* () {
  yield new AIMessageChunk({ content: "Checking." });
  yield new AIMessageChunk({
    content: "",
    tool_call_chunks: [{ type: "tool_call_chunk", name: "wait", args: '{"seconds":1}', id: "call_once", index: 0 }],
  });
  yield new AIMessageChunk({
    content: "",
    response_metadata: { model_name: "fake-main-model", finish_reason: "tool_calls" },
  });
};

/** Three identical tool calls: the call completes, then the loop guard discards it and asks again */
const repeatedToolCalls: AttemptScript = function* () {
  yield new AIMessageChunk({ content: "Checking the rollout." });
  for (let index = 0; index < 3; index += 1) {
    yield new AIMessageChunk({
      content: "",
      tool_call_chunks: [
        { type: "tool_call_chunk", name: "wait", args: '{"seconds":1}', id: `call_repeat_${index}`, index },
      ],
    });
  }
  yield new AIMessageChunk({
    content: "",
    response_metadata: { model_name: "fake-main-model", finish_reason: "tool_calls" },
  });
};

class ScriptedModel {
  readonly model = "fake-main-model";
  streamCalls = 0;
  requests: BaseMessage[][] = [];

  constructor(private readonly attempts: AttemptScript[]) {}

  get modelName(): string {
    return this.model;
  }

  stream(messages: BaseMessage[], options?: any) {
    return this.bindTools().stream(messages, options);
  }

  invoke() {
    return this.bindTools().invoke();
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
          if (options?.signal?.aborted) throw abortError();
          yield chunk;
        }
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

// ---------------------------------------------------------------------------------------------------------------
// agent stack: the real AgentService_v2 over a real SQLite store; the gate adds native material to completed calls

const PROFILE = "native-profile";

interface Row {
  id: string;
  type: string;
  data: any;
}

interface Stack {
  dir: string;
  store: HistorySqliteStore;
  chatHistory: ChatHistoryService;
  uiHistory: UIHistoryService;
  agent: AgentService_v2;
  main: ScriptedModel;
  events: any[];
  sessionId: string;
  completedCalls: () => number;
  /** the native sidecars AgentService offered each main request (sidecar ids, in offer order) */
  replayOffers: string[][];
  /** the role of each main request */
  streamRoles: string[];
  /** called for every published agent event; may throw into the agent */
  onEvent: ((event: any) => void) | null;
  run: (input: string, signal?: AbortSignal) => Promise<void>;
  rows: (sessionId?: string) => Row[];
  answers: (sessionId?: string) => Row[];
  sidecars: (sessionId?: string) => ReturnType<HistorySqliteStore["loadNativeSidecars"]>["records"];
  tableRows: (table: "native_sidecars", sessionId?: string) => number;
  pending: () => number;
}

const createStack = (options: {
  scripts: AttemptScript[];
  native?: (call: number) => NativeExtra | undefined;
  debugMode?: boolean;
  loopGuard?: boolean;
  /** replaces gate.target for AgentService (the gate's own calls keep the real targets) */
  targetOverride?: (target: any) => any;
  /** rewrites the partial answer an interrupted call reports (as an adapter whose reconciliation failed would) */
  interruptedPartial?: (partial: any) => any;
  /** the first request of a turn goes to the thinking role (served by the scripted model too) */
  firstTurnThinking?: boolean;
}): Stack => {
  counter += 1;
  const dir = path.join(tempRoot, `stack-${counter}`);
  fs.mkdirSync(dir, { recursive: true });
  const store = new HistorySqliteStore({ filePath: path.join(dir, "history.sqlite3") });
  const chatHistory = new ChatHistoryService({ store });
  const uiHistory = new UIHistoryService({ store });
  const agent = new AgentService_v2(
    {
      setRawEventPublisher: () => {},
      getAllTerminals: () => [],
      getRecentOutput: () => "",
    } as any,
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
  (agent as any).core.settings.current = {
    memory: { enabled: false },
    agentSettings: { activeProfileId: PROFILE },
    debugMode: options.debugMode === true,
  };
  (agent as any).core.fallbackExports.exportService = new PassChatTempExportService({
    baseDir: path.join(dir, "fallback-compaction-history"),
    maxFiles: null,
    groupBySession: true,
  });
  const main = new ScriptedModel(options.scripts);
  const guard = new GuardShouldNotRunModel();
  const binding = createFakeSessionModelBinding({
    profileId: PROFILE,
    model: main,
    actionModel: guard,
    thinkingModel: options.firstTurnThinking ? main : guard,
    compactionModel: guard,
    readFileSupport: { image: false },
    toolsForModel: [],
    globalMaxTokens: 1000000,
    thinkingMaxTokens: 1000000,
    compactionMaxTokens: 1000000,
  });
  const gate = binding.gate;
  let completedCalls = 0;
  const replayOffers: string[][] = [];
  const streamRoles: string[] = [];
  const sessionBinding = {
    ...binding,
    gate: {
      roles: gate.roles,
      target: (role: any) =>
        options.targetOverride ? options.targetOverride(gate.target(role)) : gate.target(role),
      policy: (role: any, callSite: any) => gate.policy(role, callSite),
      invokeDecision: (input: any) => gate.invokeDecision(input),
      replayPreview: (input: any) => gate.replayPreview(input),
      stream: (input: any) => {
        replayOffers.push((input.nativeSidecars ?? []).map((record: any) => record.sidecarId));
        streamRoles.push(input.role);
        const source = gate.stream(input);
        return (async function* () {
          for await (const event of source) {
            if (event.type !== "completed") {
              const partial = (event as any).partial;
              yield options.interruptedPartial && partial
                ? { ...event, partial: options.interruptedPartial(partial) }
                : event;
              continue;
            }
            const extra = options.native?.(completedCalls);
            completedCalls += 1;
            yield extra ? { ...event, result: { ...event.result, ...bindDrafts(extra, event.result.message) } } : event;
          }
        })();
      },
    },
  };
  (agent as any).core.modelBindings.buildModelBindingFromProfileId = () => ({ binding: sessionBinding });
  const events: any[] = [];
  const sessionId = `native-session-${counter}`;
  const stack: Stack = {
    dir,
    store,
    chatHistory,
    uiHistory,
    agent,
    main,
    events,
    sessionId,
    completedCalls: () => completedCalls,
    replayOffers,
    streamRoles,
    onEvent: null,
    run: async (input, signal = new AbortController().signal) => {
      await agent.run(
        {
          sessionId,
          lockedProfileId: PROFILE,
          lockedExperimentalFlags: {
            runtimeThinkingCorrectionEnabled: false,
            loopGuardEnabled: options.loopGuard === true,
            taskFinishGuardEnabled: false,
            firstTurnThinkingModelEnabled: options.firstTurnThinking === true,
            execCommandActionModelEnabled: false,
            writeStdinActionModelEnabled: false,
          },
          metadata: {},
        } as any,
        input,
        signal,
      );
    },
    rows: (id = sessionId) =>
      (store.loadChatSession(id)?.messages ?? []).map((message) => ({
        id: message.id,
        type: message.type,
        data: message.data,
      })),
    answers: (id = sessionId) => stack.rows(id).filter((row) => row.type === "ai"),
    sidecars: (id = sessionId) => store.loadNativeSidecars(id).records,
    tableRows: (table, id = sessionId) =>
      Number(
        (store as any).db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE session_id = ?`).get(id).n,
      ),
    pending: () =>
      [...(agent as any).core.runs.scopes.values()].filter((run: any) => run.pendingNativeRecords.size > 0).length,
  };
  agent.setEventPublisher((eventSessionId, event) => {
    events.push(event);
    uiHistory.recordEvent(eventSessionId, event);
    stack.onEvent?.(event);
  });
  return stack;
};

/** A run that must complete: a rejection fails the case by assertion */
const runOk = async (stack: Stack, input: string): Promise<void> => {
  await assert.doesNotReject(stack.run(input), `run "${input}" must complete`);
};

const kwargsOf = (row: Row): Record<string, any> => row.data?.data?.additional_kwargs ?? {};
const metaOf = (row: Row): any => kwargsOf(row)[GY_TURN_META_KEY];
const has = (value: object, key: string): boolean => Object.prototype.hasOwnProperty.call(value, key);
const serialize = (value: unknown): string =>
  JSON.stringify(value, (_key, entry) => (entry instanceof Map ? { __map: Array.from(entry) } : entry));

const assertNoOpaque = (text: string, label: string): void => {
  for (const sentinel of OPAQUE) assert.equal(text.includes(sentinel), false, `${label}: ${sentinel}`);
};

/** The answer's metadata references exactly the stored records of the answer, and they are what the gate produced */
const assertAnswerRecords = (
  stack: Stack,
  answer: Row,
  expected: { drafts: NativeSidecarDraft[] },
  sessionId = stack.sessionId,
): void => {
  const meta = metaOf(answer);
  assert.equal(validateTurnMeta(meta).ok, true, JSON.stringify(meta));
  assert.equal(has(meta, "toolMapRef"), false, "no tool map is referenced: wire identities are derived per request");
  const records = stack.sidecars(sessionId).filter((record) => record.messageId === answer.id);
  assert.equal(records.length, expected.drafts.length);
  if (expected.drafts.length === 0) {
    assert.equal(has(meta, "nativeRefs"), false);
  } else {
    assert.ok(Array.isArray(meta.nativeRefs), "the metadata references the records");
    assert.deepEqual(
      meta.nativeRefs.map((ref: any) => ref.sidecarId).sort(),
      records.map((record) => record.sidecarId).sort(),
      "the metadata references the stored records",
    );
  }
  for (const record of records) {
    const draft = expected.drafts.find((candidate) => candidate.kind === record.kind);
    assert.ok(draft, record.kind);
    assert.equal(record.sessionId, sessionId);
    assert.equal(record.messageId, answer.id);
    assert.equal(record.turnId, answer.id);
    assert.equal(record.schema, 1);
    assert.deepEqual(record.payload, draft!.payload);
    for (const key of ["targetFingerprint", "replayKey", "prefixDigest", "redaction"] as const) {
      assert.equal(record[key], draft![key], key);
    }
    // bound to the answer as stored: a reloaded answer hashes to its records' binding, so they can replay
    assert.equal(draft!.contentHash, BOUND_TO_ANSWER);
    assert.equal(record.contentHash, messageContentHash(answer.data.data), "contentHash");
    const ref = meta.nativeRefs.find((candidate: any) => candidate.sidecarId === record.sidecarId);
    assert.deepEqual(ref, {
      sidecarId: record.sidecarId,
      kind: record.kind,
      contentHash: record.contentHash,
      replayKey: record.replayKey,
      redaction: record.redaction,
    });
  }
};

/** A stored assistant row carrying every kind of inline native material older rows or debug payloads may hold */
const opaqueAnswerRow = (id: string, contentBlocks: boolean): StoredChatMessageRecord => ({
  id,
  type: "ai",
  data: {
    type: "ai",
    data: {
      content: contentBlocks
        ? [
            { type: "thinking", thinking: "READABLE-THINKING", signature: SIGNATURE },
            { type: "redacted_thinking", data: REDACTED_DATA },
            { type: "text", text: "seed answer" },
          ]
        : "seed answer READABLE-THINKING",
      tool_calls: [],
      invalid_tool_calls: [],
      additional_kwargs: {
        _gyshellMessageId: id,
        reasoning_content: "READABLE-REASONING",
        reasoning: {
          type: "reasoning",
          id: "rs_seed",
          summary: [{ type: "summary_text", text: "READABLE-SUMMARY" }],
          encrypted_content: ENCRYPTED,
        },
        reasoning_details: [
          { type: "reasoning.text", text: "READABLE-DETAIL", signature: SIGNATURE },
          { type: "reasoning.encrypted", data: DETAIL_DATA },
        ],
        __raw_response: {
          body: RAW_DEBUG,
          choices: [{ delta: { type: "thinking", thinking: "t", signature: SIGNATURE } }],
        },
        [GY_TURN_META_KEY]: {
          v: 2,
          messageId: id,
          turnId: id,
          nativeRefs: [{ sidecarId: "sc-seed", kind: "anthropic.thinking", contentHash: "c", replayKey: "r", redaction: "opaque" }],
        },
      },
      response_metadata: {},
    },
  },
});

const humanRow = (id: string, text: string): StoredChatMessageRecord => ({
  id,
  type: "human",
  data: { type: "human", data: { content: text, additional_kwargs: { _gyshellMessageId: id } } },
});

const aiRow = (id: string, text: string): StoredChatMessageRecord => ({
  id,
  type: "ai",
  data: {
    type: "ai",
    data: {
      content: text,
      tool_calls: [],
      invalid_tool_calls: [],
      additional_kwargs: { _gyshellMessageId: id },
      response_metadata: {},
    },
  },
});

const seedSession = (stack: Stack, contentBlocks: boolean): void => {
  stack.store.saveChatSession({
    id: stack.sessionId,
    title: "Seeded",
    messages: [humanRow("seed-human", "seed question"), opaqueAnswerRow("seed-ai", contentBlocks)],
    lastCheckpointOffset: 0,
    createdAt: 1,
    updatedAt: 2,
  });
};

// ---------------------------------------------------------------------------------------------------------------

const run = async (): Promise<void> => {
  await runCase(
    "an answer's sidecars are saved with it, referenced from its metadata, never inline or on the wire",
    async () => {
      const s = createStack({
        scripts: [clean("First answer."), clean("Second answer.")],
        native: (call) => ({ sidecars: [anthropicDraft(`c${call}`), responsesDraft(`c${call}`)] }),
      });
      await runOk(s, "first question");
      const [first] = s.answers();
      assert.ok(first);
      assertAnswerRecords(s, first, { drafts: [anthropicDraft("c0"), responsesDraft("c0")] });
      assert.equal(s.pending(), 0, "the run forgot the records it saved");
      assertNoOpaque(serialize(s.rows()), "stored transcript");

      await runOk(s, "second question");
      const answers = s.answers();
      assert.equal(answers.length, 2);
      assertAnswerRecords(s, answers[0], { drafts: [anthropicDraft("c0"), responsesDraft("c0")] });
      assertAnswerRecords(s, answers[1], { drafts: [anthropicDraft("c1"), responsesDraft("c1")] });
      assert.equal(s.sidecars().length, 4);
      const secondRequest = serialize(s.main.requests[1]);
      assert.ok(secondRequest.includes("First answer."));
      assertNoOpaque(secondRequest, "second request");
      for (const record of s.sidecars()) {
        assert.equal(secondRequest.includes(record.sidecarId), false, "no sidecar id on the wire");
      }
      assert.equal(secondRequest.includes(GY_TURN_META_KEY), false);
      assert.equal(s.pending(), 0);
    },
  );

  await runCase(
    "the first request of a thinking turn goes to the thinking role, the requests after it to main",
    async () => {
      const plain = createStack({ scripts: [oneToolCall, clean("Done.")] });
      await runOk(plain, "question");
      assert.deepEqual(plain.streamRoles, ["main", "main"]);
      const thinking = createStack({ scripts: [oneToolCall, clean("Done.")], firstTurnThinking: true });
      await runOk(thinking, "question");
      assert.deepEqual(thinking.streamRoles, ["thinking", "main"]);
    },
  );

  await runCase(
    "every main request is offered the records its history references: unsaved ones of the run, then stored ones",
    async () => {
      const s = createStack({
        scripts: [clean("First answer."), oneToolCall, clean("Done."), clean("Third answer."), clean("Fourth answer.")],
        native: (call) => ({ sidecars: [responsesDraft(`c${call}`)] }),
      });
      await runOk(s, "first question");
      assert.deepEqual(s.replayOffers, [[]], "a first request has nothing to replay");
      const [first] = s.answers();
      const stored = s.sidecars().map((record) => record.sidecarId);
      assert.equal(stored.length, 1);

      await runOk(s, "second question");
      assert.equal(s.replayOffers.length, 3, JSON.stringify(s.replayOffers));
      assert.deepEqual(s.replayOffers[1], stored, "the stored record of the earlier answer");
      // the tool-call answer is not saved when the request after its tool result is made: its record is pending
      const answers = s.answers();
      const toolAnswer = answers.find((row) => row.id !== first.id && JSON.stringify(row.data).includes("call_once"));
      assert.ok(toolAnswer, "the tool-call answer was saved");
      const toolRefs = metaOf(toolAnswer!).nativeRefs.map((ref: any) => ref.sidecarId);
      assert.equal(toolRefs.length, 1);
      assert.deepEqual([...s.replayOffers[2]].sort(), [...stored, ...toolRefs].sort(), "the run's unsaved record and the stored one");
      assert.ok(s.sidecars().some((record) => record.sidecarId === toolRefs[0]), "and it was saved with its answer");

      // a stored record that no longer validates is not offered, and the skip is logged
      const stillValid = s.sidecars().map((record) => record.sidecarId).filter((id) => id !== stored[0]);
      assert.equal(stillValid.length, 2, "the tool-call answer's record and the final answer's");
      (s.store as any).db.prepare("UPDATE native_sidecars SET payload_json = 'not json' WHERE sidecar_id = ?").run(stored[0]);
      const tampered = warnings.length;
      const offersBeforeTamper = s.replayOffers.length;
      await runOk(s, "question after a damaged record");
      const afterTamper = s.replayOffers.slice(offersBeforeTamper);
      assert.equal(afterTamper.length, 1);
      assert.deepEqual([...afterTamper[0]].sort(), [...stillValid].sort(), "only the records that still validate");
      const skippedLog = warnedSince(tampered, /Skipped 1 stored native sidecar\(s\) that no longer validate/);
      assert.equal(skippedLog.length, 1, JSON.stringify(warnings.slice(tampered)));

      // a store that cannot load turns replay off for the request, not the run
      const loadNativeSidecars = s.chatHistory.loadNativeSidecars.bind(s.chatHistory);
      (s.chatHistory as any).loadNativeSidecars = () => {
        throw new Error("sidecar table unreadable");
      };
      const mark = warnings.length;
      const offersBefore = s.replayOffers.length;
      const answersBefore = s.answers().length;
      await runOk(s, "fourth question");
      (s.chatHistory as any).loadNativeSidecars = loadNativeSidecars;
      assert.deepEqual(s.replayOffers.slice(offersBefore), [[]], "replay is off for that request");
      const off = warnedSince(mark, /Native replay is off for this request/);
      assert.ok(off.length >= 1, JSON.stringify(warnings.slice(mark)));
      assert.ok(off[0].includes("sidecar table unreadable"));
      assert.equal(s.answers().length, answersBefore + 1, "the run still answered");
    },
  );

  await runCase(
    "invalid sidecars are dropped and logged without their payload; the answer and valid sidecars are kept",
    async () => {
      const cyclic: any = { dialect: "openrouter", field: "reasoning_content", value: "x" };
      cyclic.self = cyclic;
      const invalid: NativeSidecarDraft[] = [
        {
          ...anthropicDraft("bad-signature"),
          payload: { blocks: [{ type: "thinking", thinking: "SECRET-THOUGHT", signature: "undefined" }], positions: [0] },
        },
        { ...responsesDraft("no-items"), payload: { items: [] } },
        { kind: "anthropic.thinking", redaction: "opaque", targetFingerprint: "tfp", payload: anthropicDraft("x").payload } as any,
        { ...draftBinding("cycle"), kind: "chat.dialect-reasoning", redaction: "readable", payload: cyclic } as any,
      ];
      const s = createStack({
        scripts: [clean("Answer despite bad material.")],
        native: () => ({ sidecars: [invalid[0], anthropicDraft("ok"), ...invalid.slice(1)] }),
      });
      const mark = warnings.length;
      await runOk(s, "question");
      const [answer] = s.answers();
      assert.ok(answer, "the answer is committed");
      assert.ok(JSON.stringify(answer.data).includes("Answer despite bad material."));
      assertAnswerRecords(s, answer, { drafts: [anthropicDraft("ok")] });
      const dropped = warnedSince(mark, DROPPED_SIDECAR);
      assert.equal(dropped.length, 4, JSON.stringify(dropped));
      for (const reason of ["anthropic: invalid signature", "responses: items missing", "binding replayKey missing", "payload not serializable"]) {
        assert.equal(dropped.filter((line) => line.includes(reason)).length, 1, reason);
      }
      for (const line of warnings.slice(mark)) {
        assert.equal(line.includes("SECRET-THOUGHT"), false, "no payload in the log");
        assert.equal(line.includes(SIGNATURE), false, "no signature in the log");
        if (DROPPED_SIDECAR.test(line)) assert.ok(line.includes(answer.id), "the log names the message");
      }
      assert.equal(s.tableRows("native_sidecars"), 1);
      assert.equal(s.pending(), 0);
    },
  );

  await runCase(
    "a sidecar produced for other content than the committed answer is dropped and logged; the bound one is kept",
    async () => {
      const stale: NativeSidecarDraft = {
        ...responsesDraft("stale"),
        contentHash: messageContentHash({ content: "What the model said before the answer was changed." }),
      };
      const s = createStack({
        scripts: [clean("The committed answer.")],
        native: () => ({ sidecars: [stale, anthropicDraft("kept")] }),
      });
      const mark = warnings.length;
      await runOk(s, "question");
      const [answer] = s.answers();
      assert.ok(answer, "the answer is committed");
      assertAnswerRecords(s, answer, { drafts: [anthropicDraft("kept")] });
      const dropped = warnedSince(mark, DROPPED_SIDECAR);
      assert.equal(dropped.length, 1, JSON.stringify(dropped));
      assert.ok(STALE_CONTENT.test(dropped[0]), dropped[0]);
      assert.ok(dropped[0].includes(answer.id), "the log names the message");
      assertNoOpaque(dropped[0], "drop log");
      assert.equal(s.pending(), 0);
    },
  );

  await runCase(
    "an answer without native material references nothing",
    async () => {
      const extras: Array<NativeExtra | undefined> = [undefined, { sidecars: [] }];
      const s = createStack({
        scripts: [clean("A0."), clean("A1.")],
        native: (call) => extras[call],
      });
      for (let index = 0; index < extras.length; index += 1) await runOk(s, `question ${index}`);
      const answers = s.answers();
      assert.equal(answers.length, 2);
      assertAnswerRecords(s, answers[0], { drafts: [] });
      assertAnswerRecords(s, answers[1], { drafts: [] });
      assert.equal(s.tableRows("native_sidecars"), 0);
      assert.equal(s.pending(), 0);
    },
  );

  await runCase(
    "an answer whose metadata cannot be built is kept without it, and its records are not kept",
    async () => {
      let failing = true;
      const s = createStack({
        scripts: [clean("Answer without metadata."), clean("Answer with metadata.")],
        native: (call) => ({ sidecars: [anthropicDraft(`m${call}`)] }),
        targetOverride: (target) => (failing ? { ...target, targetFingerprint: "" } : target),
      });
      const mark = warnings.length;
      await runOk(s, "first question");
      const [bare] = s.answers();
      assert.ok(bare, "the answer is committed");
      assert.ok(JSON.stringify(bare.data).includes("Answer without metadata."));
      assert.equal(has(kwargsOf(bare), GY_TURN_META_KEY), false, "no metadata on the answer");
      const noMeta = warnedSince(mark, NO_META);
      assert.equal(noMeta.length, 1, JSON.stringify(warnings.slice(mark)));
      assert.ok(noMeta[0].includes(bare.id), "the log names the message");
      assert.equal(warnedSince(mark, DROPPED_SIDECAR).length, 0, "the drafts themselves were valid");
      assert.equal(s.tableRows("native_sidecars"), 0, "no record without the metadata that references it");
      assert.equal(s.pending(), 0);

      failing = false;
      await runOk(s, "second question");
      const answers = s.answers();
      assert.equal(answers.length, 2);
      assert.equal(has(kwargsOf(answers[0]), GY_TURN_META_KEY), false);
      assertAnswerRecords(s, answers[1], { drafts: [anthropicDraft("m1")] });
      assert.equal(s.tableRows("native_sidecars"), 1);
      assert.equal(s.pending(), 0);
    },
  );

  await runCase(
    "native records that cannot be built are dropped and logged; the answer keeps its metadata",
    async () => {
      const exploding = {
        [Symbol.iterator]() {
          throw new Error("sidecar list exploded");
        },
      };
      const s = createStack({
        scripts: [clean("Answer with broken material.")],
        native: () => ({ sidecars: exploding as any }),
      });
      const mark = warnings.length;
      await runOk(s, "question");
      const [answer] = s.answers();
      assert.ok(answer, "the answer is committed");
      assert.ok(JSON.stringify(answer.data).includes("Answer with broken material."));
      const meta = metaOf(answer);
      assert.equal(validateTurnMeta(meta).ok, true, JSON.stringify(meta));
      assert.equal(has(meta, "nativeRefs"), false);
      const dropped = warnedSince(mark, DROPPED_RECORDS);
      assert.equal(dropped.length, 1, JSON.stringify(warnings.slice(mark)));
      assert.ok(dropped[0].includes(answer.id), "the log names the message");
      assert.ok(dropped[0].includes("sidecar list exploded"), "the log gives the reason");
      assert.equal(warnedSince(mark, NO_META).length, 0);
      assert.equal(s.tableRows("native_sidecars"), 0);
      assert.equal(s.pending(), 0);
    },
  );

  await runCase("a re-requested answer (loop guard) keeps only the accepted call's records", async () => {
    const s = createStack({
      scripts: [repeatedToolCalls, clean("Rollout done.")],
      loopGuard: true,
      native: (call) => ({ sidecars: [anthropicDraft(`call${call}`)] }),
    });
    await runOk(s, "check the rollout");
    assert.equal(s.main.streamCalls, 2, "the looping attempt was re-requested");
    assert.equal(s.completedCalls(), 2, "the discarded attempt also completed with native material");
    const answers = s.answers();
    assert.equal(answers.length, 1);
    const accepted = "call1";
    assertAnswerRecords(s, answers[0], { drafts: [anthropicDraft(accepted)] });
    assert.equal(s.tableRows("native_sidecars"), 1);
    assert.equal(s.pending(), 0);
  });

  await runCase(
    "a save from a superseded run writes neither its answer nor its records, and the run forgets them",
    async () => {
      const s = createStack({
        scripts: [clean("First answer."), clean("Late answer.")],
        native: (call) => (call === 0 ? undefined : { sidecars: [anthropicDraft("late")] }),
      });
      await runOk(s, "first question");
      const saveRuntimeSession = s.chatHistory.saveRuntimeSession.bind(s.chatHistory);
      let hooked = 0;
      (s.chatHistory as any).saveRuntimeSession = (session: any, raw: any, saveOptions: any) => {
        if (saveOptions?.nativeRecords) {
          hooked += 1;
          // a newer run claimed the session between this run's commit and its save
          s.store.claimChatSessionRevision(s.sessionId);
        }
        return saveRuntimeSession(session, raw, saveOptions);
      };
      const mark = warnings.length;
      await runOk(s, "second question");
      assert.equal(hooked, 1, "the end-of-run save carried the records");
      assert.equal(warnedSince(mark, SUPERSEDED).length, 1);
      assert.equal(s.answers().length, 1);
      assert.equal(JSON.stringify(s.rows()).includes("Late answer."), false);
      assert.equal(s.tableRows("native_sidecars"), 0);
      assert.equal(s.pending(), 0);
    },
  );

  await runCase("a run save for a session deleted during the run writes nothing and forgets the records", async () => {
    const s = createStack({
      scripts: [clean("Answer of a deleted chat.")],
      native: () => ({ sidecars: [anthropicDraft("d")] }),
    });
    s.onEvent = (event) => {
      if (event?.type === "debug_history") s.agent.deleteChatSession(s.sessionId);
    };
    const mark = warnings.length;
    await runOk(s, "question");
    assert.equal(warnedSince(mark, DELETED).length, 1);
    assert.equal(s.store.loadChatSession(s.sessionId), null);
    assert.equal(s.tableRows("native_sidecars"), 0);
    assert.equal(s.pending(), 0);
  });

  await runCase(
    "a run save writes the pending records of the messages it saves and forgets only those; a failed save keeps them",
    () => {
      const s = createStack({ scripts: [clean("unused")] });
      const agent = s.agent as any;
      const gate = agent.core.modelBindings.buildModelBindingFromProfileId().binding.gate;
      const runId = "physical-run-bookkeeping";
      const run = agent.core.runs.open({ physicalRunId: runId, sessionId: s.sessionId });
      // physicalRunId null = a turn outside a physical run
      const commit = (messageId: string, extra: NativeExtra, sessionId = s.sessionId, physicalRunId: string | null = runId) => {
        const response: any = { additional_kwargs: { _gyshellMessageId: messageId } };
        const bound = bindDrafts(extra, response);
        attachCommittedTurnMeta({
          response,
          messageId,
          gate,
          role: "main",
          result: { requestFingerprint: "rf", ...bound } as any,
          sessionId,
          run: agent.core.runs.find(physicalRunId),
        });
        return response.additional_kwargs[GY_TURN_META_KEY];
      };
      const session = (ids: string[]) => ({
        id: s.sessionId,
        title: "Bookkeeping",
        messages: new Map(ids.map((id) => [id, (id.startsWith("h") ? humanRow(id, `question ${id}`) : aiRow(id, `answer ${id}`)).data])),
        lastCheckpointOffset: 0,
      });
      /** A save that must not throw (a record the store refuses would throw) */
      const save = (physicalRunId: string | undefined, saved: any, raw?: any): boolean => {
        let result: boolean | undefined;
        assert.doesNotThrow(() => {
          result = agent.core.runSaves.saveRunChatSession(physicalRunId, saved, raw);
        });
        return result!;
      };
      const pendingIds = (): string[] => Array.from(run.pendingNativeRecords.keys()).sort() as string[];
      const storedSidecars = (): string[] => s.sidecars().map((record) => `${record.messageId}:${record.kind}`).sort();

      const metaA1 = commit("a1", { sidecars: [anthropicDraft("a1")] });
      const metaA2 = commit("a2", { sidecars: [responsesDraft("a2")] });
      assert.equal(metaA1.nativeRefs.length, 1);
      assert.equal(metaA2.nativeRefs.length, 1);
      assert.deepEqual(pendingIds(), ["a1", "a2"]);

      assert.equal(save(runId, session(["h1", "a1"])), true);
      assert.deepEqual(storedSidecars(), ["a1:anthropic.thinking"], "only the saved message's records");
      assert.deepEqual(pendingIds(), ["a2"], "a record not yet written stays pending");

      const saveRuntimeSession = s.chatHistory.saveRuntimeSession.bind(s.chatHistory);
      (s.chatHistory as any).saveRuntimeSession = () => {
        throw new Error("disk full");
      };
      assert.throws(() => agent.core.runSaves.saveRunChatSession(runId, session(["h1", "a1", "h2", "a2"])), /disk full/);
      (s.chatHistory as any).saveRuntimeSession = saveRuntimeSession;
      assert.deepEqual(pendingIds(), ["a2"], "a failed save keeps the records for the next one");
      assert.deepEqual(storedSidecars(), ["a1:anthropic.thinking"]);

      // a record of another session never rides on this session's save
      commit("a3", { sidecars: [anthropicDraft("a3")] }, "other-session");
      // the raw transcript is the one written: its messages decide which records go with it
      assert.equal(save(runId, session(["h1"]), session(["h1", "a1", "h2", "a2", "h3", "a3"])), true);
      assert.deepEqual(storedSidecars(), ["a1:anthropic.thinking", "a2:openai-responses.items"]);
      assert.deepEqual(pendingIds(), ["a3"]);

      // without a physical run nothing could save records: none are made, and a save without a run writes none
      const mark = warnings.length;
      const metaA4 = commit("a4", { sidecars: [anthropicDraft("a4"), { kind: "anthropic.thinking" } as any] }, s.sessionId, null);
      assert.deepEqual(pendingIds(), ["a3"], "nothing was made pending");
      assert.equal(validateTurnMeta(metaA4).ok, true);
      assert.equal(has(metaA4, "nativeRefs"), false);
      assert.equal(warnedSince(mark, DROPPED_SIDECAR).length, 0, "drafts are not even looked at");
      assert.equal(save(undefined, session(["h1", "a1", "h2", "a2", "h3", "a3", "h4", "a4"])), true);
      assert.deepEqual(storedSidecars(), ["a1:anthropic.thinking", "a2:openai-responses.items"]);
      assert.deepEqual(pendingIds(), ["a3"]);
      assert.deepEqual(s.answers().map((row) => row.id), ["a1", "a2", "a3", "a4"]);

      // a superseded save forgets every pending record of its run: it never writes again
      commit("a5", { sidecars: [anthropicDraft("a5")] });
      assert.deepEqual(pendingIds(), ["a3", "a5"]);
      const revision = s.store.loadChatSessionRevision(s.sessionId)!;
      run.revisionClaim = { sessionId: s.sessionId, revision: revision + 5 };
      const staleMark = warnings.length;
      assert.equal(save(runId, session(["h1", "a1", "h5", "a5"])), false);
      assert.equal(warnedSince(staleMark, SUPERSEDED).length, 1);
      assert.deepEqual(pendingIds(), [], "the superseded run forgot its records");
      run.revisionClaim = null;

      // so does a save for a deleted session
      commit("a6", { sidecars: [anthropicDraft("a6")] });
      assert.deepEqual(pendingIds(), ["a6"]);
      agent.core.sessions.deletedSessionIds.add(s.sessionId);
      const deletedMark = warnings.length;
      assert.equal(save(runId, session(["h1", "a1", "h6", "a6"])), false);
      assert.equal(warnedSince(deletedMark, DELETED).length, 1);
      assert.deepEqual(pendingIds(), [], "the run of a deleted session forgot its records");
      assert.deepEqual(storedSidecars(), ["a1:anthropic.thinking", "a2:openai-responses.items"], "neither save wrote");
    },
  );

  for (const [label, failure] of [
    ["stopped", abortError],
    ["failed", () => new Error("publisher exploded after the answer")],
  ] as const) {
    await runCase(`a run ${label} after its answer was committed saves the answer with its records`, async () => {
      const s = createStack({
        scripts: [clean("Committed before the stop.")],
        native: () => ({ sidecars: [anthropicDraft("stop"), responsesDraft("stop")] }),
      });
      s.onEvent = (event) => {
        if (event?.type === "debug_history") throw failure();
      };
      if (label === "stopped") {
        await runOk(s, "question");
      } else {
        await assert.rejects(s.run("question"), /publisher exploded/);
      }
      const answers = s.answers();
      assert.equal(answers.length, 1, JSON.stringify(s.rows().map((row) => row.type)));
      assertAnswerRecords(s, answers[0], { drafts: [anthropicDraft("stop"), responsesDraft("stop")] });
      assert.equal(s.pending(), 0);
    });
  }

  await runCase(
    "a branch copies the records of the answers it copies; a rollback removes the records of the answers it removes",
    async () => {
      const s = createStack({
        scripts: [clean("First answer."), clean("Second answer.")],
        native: (call) => ({ sidecars: [anthropicDraft(`c${call}`)] }),
      });
      await runOk(s, "first question");
      await runOk(s, "second question");
      const [first, second] = s.answers();
      const sourceRecords = s.sidecars();
      assert.equal(sourceRecords.length, 2);

      const branch = s.agent.branchFromMessage(s.sessionId, first.id, "branch-of-first");
      assert.equal(branch.ok, true, JSON.stringify(branch));
      const branchAnswers = s.answers("branch-of-first");
      assert.deepEqual(branchAnswers.map((row) => row.id), [first.id]);
      assertAnswerRecords(s, branchAnswers[0], { drafts: [anthropicDraft("c0")] }, "branch-of-first");
      assert.deepEqual(
        s.sidecars("branch-of-first").map((record) => record.sidecarId),
        sourceRecords.filter((record) => record.messageId === first.id).map((record) => record.sidecarId),
        "same sidecar ids, so the copied metadata still resolves",
      );
      assert.equal(s.sidecars().length, 2, "the source keeps its records");

      const secondQuestion = s.rows().find((row) => row.type === "human" && JSON.stringify(row.data).includes("second question"));
      assert.ok(secondQuestion);
      const rollback = s.agent.rollbackToMessage(s.sessionId, secondQuestion!.id);
      assert.equal(rollback.ok, true);
      assert.deepEqual(s.answers().map((row) => row.id), [first.id]);
      assertAnswerRecords(s, s.answers()[0], { drafts: [anthropicDraft("c0")] });
      assert.equal(s.sidecars().some((record) => record.messageId === second.id), false);
      assert.equal(s.sidecars("branch-of-first").length, 1, "the branch is untouched by the source's rollback");

      s.agent.deleteChatSession("branch-of-first");
      assert.equal(s.tableRows("native_sidecars", "branch-of-first"), 0);
      assert.equal(s.sidecars().length, 1);
    },
  );

  await runCase(
    "compaction keeps every stored answer with its metadata and records; only answers after the cut are offered again",
    async () => {
      const s = createStack({
        scripts: [clean("First answer."), clean("Second answer."), clean("Third answer.")],
        native: (call) => ({ sidecars: [anthropicDraft(`c${call}`)] }),
      });
      await runOk(s, "first question");
      await runOk(s, "second question");
      const [first, second] = s.answers();
      const metaBefore = s.answers().map(metaOf);
      const recordsBefore = s.sidecars().map((record) => record.sidecarId);
      assert.equal(recordsBefore.length, 2);

      // the compaction step as a run commits it: a summary inserted before the second question, saved by the run save
      const rows = s.rows();
      const cut = rows.findIndex((row) => row.type === "human" && JSON.stringify(row.data).includes("second question"));
      assert.ok(cut > 0, "the second question is stored");
      const candidate = buildCompactionCandidate({
        messages: mapStoredMessagesToChatMessages(rows.map((row) => row.data)),
        insertionIndex: cut,
        summaryText: "SUMMARY-OF-THE-FIRST-EXCHANGE",
        logLabel: "native records compaction",
        protectedNormalRounds: 1,
      });
      assert.equal((s.agent as any).core.compactionCommit.commitCompactionCandidate(s.sessionId, candidate, "compaction-progress").changed, true);

      assert.deepEqual(
        s.rows().map((row) => row.id),
        [...rows.slice(0, cut).map((row) => row.id), candidate.summaryMessageBackendId, ...rows.slice(cut).map((row) => row.id)],
        "every stored row is kept; the summary sits at the cut",
      );
      assert.deepEqual(s.answers().map(metaOf), metaBefore, "the answers' metadata is unchanged");
      assertAnswerRecords(s, s.answers()[0], { drafts: [anthropicDraft("c0")] });
      assertAnswerRecords(s, s.answers()[1], { drafts: [anthropicDraft("c1")] });
      assert.deepEqual(s.sidecars().map((record) => record.sidecarId), recordsBefore, "no record is dropped or rewritten");

      // the next request starts at the summary: only the answer after the cut is in view, so only its record is offered
      await runOk(s, "third question");
      const refsOf = (row: Row): string[] => metaOf(row).nativeRefs.map((ref: any) => ref.sidecarId);
      assert.equal(s.replayOffers.length, 3);
      assert.deepEqual(s.replayOffers[2], refsOf(second), "the retained answer's record is offered");
      assert.equal(s.replayOffers[2].some((id) => refsOf(first).includes(id)), false, "the answer before the cut is not");
      const request = serialize(s.main.requests[2]);
      assert.ok(request.includes("SUMMARY-OF-THE-FIRST-EXCHANGE"), "the third request carries the summary");
      assert.equal(request.includes("First answer."), false, "and not the exchange before it");
      assert.equal(s.sidecars().length, 3);
    },
  );

  await runCase("a stream stopped mid-answer keeps its partial text flagged aborted, without metadata or records", async () => {
    const controller = new AbortController();
    const stopped: AttemptScript = function* () {
      yield new AIMessageChunk({ content: "PARTIAL-BEFORE-STOP" });
      controller.abort();
      yield new AIMessageChunk({ content: " never streamed" });
      yield finishChunk();
    };
    const s = createStack({
      scripts: [stopped, clean("Answer after the stop.")],
      native: (call) => ({ sidecars: [anthropicDraft(`a${call}`)] }),
    });
    const mark = warnings.length;
    await assert.doesNotReject(s.run("question that is stopped", controller.signal), "a stop ends the run normally");
    assert.equal(s.main.streamCalls, 1);
    const [partial] = s.answers();
    assert.equal(s.answers().length, 1, JSON.stringify(s.rows().map((row) => row.type)));
    assert.equal(partial.data.data.content, "PARTIAL-BEFORE-STOP");
    assert.equal(kwargsOf(partial)._gyshellAborted, true, "the partial answer is flagged aborted");
    assert.equal(has(kwargsOf(partial), GY_TURN_META_KEY), false, "an interrupted answer has no turn metadata");
    assert.equal(s.sidecars().length, 0);
    assert.equal(s.pending(), 0);
    assert.deepEqual(warnedSince(mark, NO_META), []);

    // the next run saves the session again: the flag survives that save, and the partial answer offers nothing
    await runOk(s, "follow-up question");
    const answers = s.answers();
    assert.equal(answers.length, 2);
    assert.equal(answers[0].id, partial.id);
    assert.equal(kwargsOf(answers[0])._gyshellAborted, true, "the flag survives the next save");
    assert.deepEqual(s.replayOffers[1], [], "the partial answer has no records to offer");
    assert.ok(serialize(s.main.requests[1]).includes("PARTIAL-BEFORE-STOP"), "the partial text stays in context");
    assertAnswerRecords(s, answers[1], { drafts: [anthropicDraft("a0")] });
  });

  await runCase("a stopped stream whose partial answer cannot be reconciled keeps only its text, flagged aborted", async () => {
    const controller = new AbortController();
    const stopped: AttemptScript = function* () {
      yield new AIMessageChunk({ content: "TEXT-BEFORE-BROKEN-CALL" });
      yield new AIMessageChunk({
        content: "",
        tool_call_chunks: [{ type: "tool_call_chunk", name: "wait", args: '{"seconds":1}', id: "call_broken", index: 0 }],
      });
      controller.abort();
      yield finishChunk();
    };
    const reported: any[] = [];
    const s = createStack({
      scripts: [stopped, clean("Answer after the stop.")],
      native: (call) => ({ sidecars: [anthropicDraft(`b${call}`)] }),
      // the adapter's account when reconciling the partial message fails (PartialTurn.integrityError, message null)
      interruptedPartial: (partial) => {
        reported.push(partial);
        return { ...partial, message: null, integrityError: new Error("RECONCILE-FAILED-SENTINEL") };
      },
    });
    const mark = warnings.length;
    await assert.doesNotReject(s.run("question whose stream breaks", controller.signal), "a stop ends the run normally");
    assert.equal(reported.length, 1, "the interrupted call reported one partial answer");
    assert.equal(reported[0].message?.tool_calls?.length, 1, "reconciled, the partial answer would carry the call");
    assert.equal(
      warnedSince(mark, /Failed to reconcile an interrupted model stream; preserving text-only output\. RECONCILE-FAILED-SENTINEL/).length,
      1,
    );
    const [partial] = s.answers();
    assert.equal(s.answers().length, 1, JSON.stringify(s.rows().map((row) => row.type)));
    assert.equal(partial.data.data.content, "TEXT-BEFORE-BROKEN-CALL");
    assert.deepEqual(partial.data.data.tool_calls ?? [], [], "the unreconciled call is not kept");
    assert.equal(s.rows().some((row) => row.type === "tool"), false, "no result stands in for a call that was not kept");
    assert.equal(kwargsOf(partial)._gyshellAborted, true, "the text-only answer is flagged aborted");
    assert.equal(has(kwargsOf(partial), GY_TURN_META_KEY), false, "an interrupted answer has no turn metadata");
    assert.equal(s.sidecars().length, 0);
    assert.equal(s.pending(), 0);

    await runOk(s, "follow-up question");
    const answers = s.answers();
    assert.equal(answers.length, 2);
    assert.equal(answers[0].id, partial.id);
    assert.equal(kwargsOf(answers[0])._gyshellAborted, true, "the flag survives the next save");
    assert.ok(serialize(s.main.requests[1]).includes("TEXT-BEFORE-BROKEN-CALL"), "the partial text stays in context");
    assertAnswerRecords(s, answers[1], { drafts: [anthropicDraft("b0")] });
  });

  for (const debugMode of [false, true]) {
    await runCase(
      `exports and the load endpoints carry no opaque material (debug mode ${debugMode ? "on" : "off"})`,
      () => {
        const s = createStack({ scripts: [clean("unused")], debugMode });
        seedSession(s, true);
        const storedBefore = serialize(s.store.loadChatSession(s.sessionId));
        const outbound: Array<[string, unknown]> = [
          ["export", s.agent.exportChatSession(s.sessionId)],
          ["history export", s.agent.exportHistory(s.sessionId, "detailed")],
          ["load", s.agent.loadChatSession(s.sessionId)],
          ["runtime load", s.agent.loadChatRuntimeSession(s.sessionId)],
        ];
        for (const [label, copy] of outbound) {
          assert.ok(copy, label);
          const text = serialize(copy);
          assertNoOpaque(text, label);
          for (const readable of READABLE) assert.ok(text.includes(readable), `${label}: ${readable}`);
          assert.equal(text.includes(RAW_DEBUG), debugMode, `${label}: debug payload`);
          assert.ok(text.includes('"replayable":false'), `${label}: copied metadata is not replayable`);
        }
        const loaded = s.agent.loadChatSession(s.sessionId)!;
        assert.ok(loaded.messages instanceof Map);
        assert.deepEqual(Array.from(loaded.messages.keys()), ["seed-human", "seed-ai"]);
        const exported = s.agent.exportChatSession(s.sessionId);
        assert.deepEqual(exported.messages.map((message: any) => message.id), ["seed-human", "seed-ai"]);
        assert.equal(serialize(s.store.loadChatSession(s.sessionId)), storedBefore, "the stored copy is unchanged");
        assert.ok(storedBefore.includes(SIGNATURE), "control: the stored copy holds the material");
        assert.equal(s.agent.exportChatSession("missing-session"), null);
        assert.equal(s.agent.loadChatSession("missing-session"), null);
      },
    );
  }

  for (const debugMode of [false, true]) {
    await runCase(
      `debug_history is redacted; the debug payload is stored only in debug mode (debug mode ${debugMode ? "on" : "off"})`,
      async () => {
        const s = createStack({ scripts: [clean("Answer after the seed.")], debugMode });
        seedSession(s, false);
        await runOk(s, "follow-up question");
        const debug = s.events.filter((event) => event?.type === "debug_history");
        assert.equal(debug.length, 1);
        const text = serialize(debug[0].history);
        assertNoOpaque(text, "debug_history");
        for (const readable of READABLE) assert.ok(text.includes(readable), `debug_history: ${readable}`);
        assert.ok(text.includes("Answer after the seed."));
        assert.equal(text.includes(RAW_DEBUG), debugMode);
        const seedRow = s.rows().find((row) => row.id === "seed-ai");
        assert.ok(seedRow);
        assert.equal(has(kwargsOf(seedRow!), "__raw_response"), debugMode, "stored debug payload");
        assert.equal(JSON.stringify(s.rows()).includes(RAW_DEBUG), debugMode);
        assert.equal(s.answers().length, 2);
      },
    );
  }

  await runCase("the zero-retention snapshot written for the model holds no opaque material and no debug payload", async () => {
    const s = createStack({ scripts: [clean("unused")], debugMode: true });
    (s.agent as any).core.localReadTerminal.ensureLocalTerminalForRead = async () => ({ id: "local-terminal" });
    const exportService = (s.agent as any).core.fallbackExports.exportService as PassChatTempExportService;
    const exportMarkdown = exportService.exportMarkdown.bind(exportService);
    const written: string[] = [];
    (exportService as any).exportMarkdown = async (input: { markdown: string }) => {
      written.push(input.markdown);
      return exportMarkdown(input as any);
    };
    // the recovery instruction the model reads about that export
    const detailBlocks: Array<{ instruction: string }> = [];
    const { passChat } = (s.agent as any).core;
    const buildDetailBlock = passChat.buildPassChatHistoryDetailBlock.bind(passChat);
    passChat.buildPassChatHistoryDetailBlock = (input: { instruction: string }) => {
      detailBlocks.push(input);
      return buildDetailBlock(input);
    };
    const row = opaqueAnswerRow("zr-ai", true).data.data;
    const answer = new AIMessage({
      content: row.content,
      additional_kwargs: row.additional_kwargs,
      response_metadata: {},
    });
    const messages: BaseMessage[] = [
      new HumanMessage({ content: "zero retention question", additional_kwargs: { _gyshellMessageId: "zr-human" } }),
      answer,
    ];
    const before = serialize(messages);
    try {
      await (s.agent as any).core.zeroRetention.buildZeroRetentionCompactionCandidate(
        s.sessionId,
        messages,
        { title: "Zero", messages: [], boundaryPreviousMessageId: "zr-human" },
        undefined,
        4000,
        1000000,
      );
    } catch (error) {
      // only the snapshot matters here; the candidate around it is covered by the compaction specs
      if (written.length === 0) throw error;
    }
    assert.equal(written.length, 1);
    const markdown = written[0];
    assert.ok(
      markdown.includes(
        "Provider-encrypted reasoning, reasoning signatures and raw debug responses are omitted; readable reasoning is kept.",
      ),
    );
    const start = markdown.indexOf("BEGIN_GYSHELL_BACKEND_HISTORY_JSON");
    const end = markdown.indexOf("END_GYSHELL_BACKEND_HISTORY_JSON");
    assert.ok(start > 0 && end > start);
    const snapshot = markdown.slice(start, end);
    assertNoOpaque(snapshot, "snapshot");
    assert.equal(snapshot.includes(RAW_DEBUG), false, "no debug payload even in debug mode");
    for (const readable of READABLE) assert.ok(snapshot.includes(readable), `snapshot: ${readable}`);
    assert.ok(snapshot.includes('"replayable": false'));
    assert.equal(serialize(messages), before, "the run's messages are unchanged");
    // the model is told what the export lacks, never that it holds every opaque payload (d568392 said so)
    assert.equal(detailBlocks.length, 1);
    const instruction = detailBlocks[0].instruction;
    assert.equal(/every opaque payload/i.test(instruction), false, instruction);
    assert.ok(
      instruction.includes(
        "Provider-encrypted reasoning, reasoning signatures and raw debug responses are omitted from the export and cannot be recovered from it",
      ),
      instruction,
    );
  });
};

run()
  .then(() => process.exit(0))
  .catch((error) => {
    process.stderr.write(`${error?.stack || error}\n`);
    process.exit(1);
  });
