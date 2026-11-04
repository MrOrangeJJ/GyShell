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
import { PASS_CHAT_HISTORY_TAG } from "./AgentHelper/prompts";
import { AgentService_v2 } from "./AgentService_v2";
import { ChatHistoryService } from "./ChatHistoryService";
import { PassChatTempExportService } from "./PassChatTempExportService";
import { UIHistoryService } from "./UIHistoryService";
import { GatewayService } from "./Gateway/GatewayService";
import {
  HistorySqliteStore,
  StaleChatSessionWriteError,
} from "./history/HistorySqliteStore";
import type {
  StoredChatMessageRecord,
  StoredChatSessionRecord,
} from "./history/historyTypes";
import { buildUiSessionSummary } from "./history/uiHistoryHelpers";
import type { UIChatSession } from "../types/ui-chat";
import { createFakeSessionModelBinding } from "./model/testing";

// Write fencing (an older run never overwrites newer history and a deleted session stays deleted): the transcript
// revision, run claims and fenced saves in the store; AgentService run saves (end of run, abort save, compaction
// commit) and deleted sessions; the gateway waiting for a stopped run before rollback, delete and branch, and never
// starting two runs of one session.

// A case that never settles must fail: otherwise the event loop drains and the process exits 0 mid-spec.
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

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "gyshell-write-fencing-"));
process.on("exit", () => fs.rmSync(tempRoot, { recursive: true, force: true }));
let counter = 0;
const nextPath = (name: string): string =>
  path.join(tempRoot, `${name}-${(counter += 1)}`);

// AgentService and the gateway log through console.warn; collect it (dropped saves are reported there).
const warnings: string[] = [];
console.warn = (...args: unknown[]) => {
  warnings.push(
    args
      .map((arg) => (arg instanceof Error ? arg.message : String(arg)))
      .join(" "),
  );
};
const warnedSince = (mark: number, pattern: RegExp): string[] =>
  warnings.slice(mark).filter((line) => pattern.test(line));
const SUPERSEDED = /Dropped a save from a superseded run/;
const DELETED = /Dropped a run save for a deleted session/;

const sleep = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));

const waitFor = async (
  predicate: () => boolean,
  label: string,
  timeoutMs = 5000,
): Promise<void> => {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
};

// ---------------------------------------------------------------------------------------------------------------
// store fixtures

const record = (
  id: string,
  messageIds: string[],
  overrides: Partial<StoredChatSessionRecord> = {},
): StoredChatSessionRecord => ({
  id,
  title: `Session ${id}`,
  messages: messageIds.map(
    (messageId): StoredChatMessageRecord => ({
      id: messageId,
      type: "human",
      data: {
        type: "human",
        data: {
          content: `text of ${messageId}`,
          additional_kwargs: { _gyshellMessageId: messageId },
        },
      },
    }),
  ),
  lastCheckpointOffset: 0,
  createdAt: 1,
  updatedAt: 2,
  ...overrides,
});

const openStore = (): HistorySqliteStore =>
  new HistorySqliteStore({ filePath: `${nextPath("store")}.sqlite3` });

/** Everything a write could change for one session */
const snapshot = (store: HistorySqliteStore, sessionId: string): string =>
  JSON.stringify({
    session: store.loadChatSession(sessionId),
    header: store.loadChatSessionHeader(sessionId),
    revision: store.loadChatSessionRevision(sessionId),
  });

const messageIdsOf = (store: HistorySqliteStore, sessionId: string): string[] =>
  (store.loadChatSession(sessionId)?.messages ?? []).map((message) => message.id);

const assertStale = (
  fn: () => unknown,
  expected: { sessionId: string; expectedRevision: number | null; actualRevision: number | null },
): void => {
  assert.throws(fn, (error: unknown) => {
    assert.ok(error instanceof StaleChatSessionWriteError, String(error));
    assert.equal(error.name, "StaleChatSessionWriteError");
    assert.equal(error.sessionId, expected.sessionId);
    assert.equal(error.expectedRevision, expected.expectedRevision);
    assert.equal(error.actualRevision, expected.actualRevision);
    return true;
  });
};

// ---------------------------------------------------------------------------------------------------------------
// agent fixtures: a real AgentService_v2 over a real SQLite store, with a model whose calls block until released

const PROFILE = "fence-profile";
/** the abort save of a stopped run lands this long after the stop (a slow checkpoint read) */
const ABORT_SAVE_DELAY_MS = 30;

const abortError = (): Error =>
  Object.assign(new Error("AbortError"), { name: "AbortError" });

class GatedModel {
  readonly model = "fake-main-model";
  calls = 0;
  /** when true, calls complete without waiting for release() */
  autoRelease = false;
  private blocked: Array<{ call: number; release: () => void }> = [];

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
      stream: async function* (_messages: BaseMessage[], options?: any) {
        self.calls += 1;
        const call = self.calls;
        yield new AIMessageChunk({ content: `Answer ${call} begins. ` });
        if (!self.autoRelease) await self.gate(call, options?.signal);
        yield new AIMessageChunk({ content: `Answer ${call} ends.` });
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

  private gate(call: number, signal: AbortSignal | undefined): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const unblock = () => {
        this.blocked = this.blocked.filter((entry) => entry.call !== call);
      };
      if (signal?.aborted) {
        reject(abortError());
        return;
      }
      signal?.addEventListener(
        "abort",
        () => {
          unblock();
          reject(abortError());
        },
        { once: true },
      );
      this.blocked.push({
        call,
        release: () => {
          unblock();
          resolve();
        },
      });
    });
  }

  blockedCalls(): number[] {
    return this.blocked.map((entry) => entry.call);
  }

  async waitBlocked(call: number): Promise<void> {
    await waitFor(
      () => this.blocked.some((entry) => entry.call === call),
      `model call ${call} to block`,
    );
  }

  release(call: number): void {
    const entry = this.blocked.find((candidate) => candidate.call === call);
    assert.ok(entry, `model call ${call} is not blocked`);
    entry.release();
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

const RUN_FLAGS = {
  runtimeThinkingCorrectionEnabled: false,
  loopGuardEnabled: false,
  taskFinishGuardEnabled: false,
  firstTurnThinkingModelEnabled: false,
  execCommandActionModelEnabled: false,
  writeStdinActionModelEnabled: false,
};

interface Row {
  id: string;
  type: string;
  text: string;
}

interface AgentStack {
  dir: string;
  store: HistorySqliteStore;
  chatHistory: ChatHistoryService;
  uiHistory: UIHistoryService;
  agent: AgentService_v2;
  model: GatedModel;
  events: any[];
  sessionId: string;
  run: (input: string, signal?: AbortSignal) => Promise<void>;
  rows: (sessionId?: string) => Row[];
  rowId: (needle: string, type: string, sessionId?: string) => string;
  activeRuns: () => number;
  claims: () => Map<string, { sessionId: string; revision: number }>;
}

const createAgentStack = (): AgentStack => {
  const dir = nextPath("agent");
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
  (agent as any).settings = {
    memory: { enabled: false },
    agentSettings: { activeProfileId: PROFILE },
  };
  (agent as any).fallbackCompactionHistoryExportService =
    new PassChatTempExportService({
      baseDir: path.join(dir, "fallback-compaction-history"),
      maxFiles: null,
      groupBySession: true,
    });
  const model = new GatedModel();
  const guard = new GuardShouldNotRunModel();
  const binding = createFakeSessionModelBinding({
    profileId: PROFILE,
    model,
    actionModel: guard,
    thinkingModel: guard,
    compactionModel: guard,
    readFileSupport: { image: false },
    toolsForModel: [],
    globalMaxTokens: 1000000,
    thinkingMaxTokens: 1000000,
    compactionMaxTokens: 1000000,
  });
  // the gateway releases the binding when a run stops; rebuild the same fake binding on the next run
  (agent as any).buildModelBindingFromProfileId = () => ({ binding });
  const graph = (agent as any).graph;
  const readState = graph.getState.bind(graph);
  graph.getState = async (...args: unknown[]) => {
    await sleep(ABORT_SAVE_DELAY_MS);
    return await readState(...args);
  };
  const events: any[] = [];
  agent.setEventPublisher((sessionId, event) => {
    events.push(event);
    uiHistory.recordEvent(sessionId, event);
  });
  const sessionId = `fence-session-${counter}`;
  const rows = (id = sessionId): Row[] =>
    (store.loadChatSession(id)?.messages ?? []).map((message) => ({
      id: message.id,
      type: message.type,
      text: JSON.stringify(message.data),
    }));
  return {
    dir,
    store,
    chatHistory,
    uiHistory,
    agent,
    model,
    events,
    sessionId,
    run: async (input, signal = new AbortController().signal) => {
      await agent.run(
        {
          sessionId,
          lockedProfileId: PROFILE,
          lockedExperimentalFlags: RUN_FLAGS,
          metadata: {},
        },
        input,
        signal,
      );
    },
    rows,
    rowId: (needle, type, id = sessionId) => {
      const row = rows(id).find(
        (candidate) => candidate.type === type && candidate.text.includes(needle),
      );
      assert.ok(row, `no stored ${type} row contains ${JSON.stringify(needle)}`);
      return row.id;
    },
    activeRuns: () => (agent as any).activePhysicalRunIds.size,
    claims: () => (agent as any).runRevisionClaims,
  };
};

const textsOf = (rows: Row[]): string => rows.map((row) => row.text).join("\n");

const chatErrors = (events: any[]): any[] =>
  events.filter(
    (event) => event?.type === "error" || event?.payload?.type === "error",
  );

/** A small compaction candidate over the given messages, as the compaction node builds it */
const compactionCandidate = (
  agent: AgentService_v2,
  messages: BaseMessage[],
  additionalKwargs: Record<string, unknown> = {},
) =>
  (agent as any).buildCompactionCandidate({
    messages,
    insertionIndex: messages.length,
    summaryText: "summary of the earlier work",
    logLabel: "write fencing compaction",
    protectedNormalRounds: 0,
    additionalKwargs,
  });

const plainMessages = (prefix: string): BaseMessage[] => [
  new HumanMessage({
    content: `${prefix} request`,
    additional_kwargs: { _gyshellMessageId: `${prefix}-human` },
  }),
  new AIMessage({
    content: `${prefix} answer`,
    additional_kwargs: { _gyshellMessageId: `${prefix}-ai` },
  }),
];

// ---------------------------------------------------------------------------------------------------------------
// gateway fixtures: the real gateway over the real agent stack

interface GatewayStack extends AgentStack {
  gateway: GatewayService;
  /** active agent runs seen at each call of the wrapped agent method */
  seenAt: Record<string, Array<{ activeRuns: number; rows: Row[] }>>;
  runCalls: () => number;
  maxConcurrentRuns: () => number;
}

const createGatewayStack = (): GatewayStack => {
  const stack = createAgentStack();
  const gatewayEvents: any[] = [];
  const gateway = new GatewayService(
    {
      setRawEventPublisher: () => {},
      getAllTerminals: () => [],
    } as any,
    stack.agent as any,
    stack.uiHistory,
    { setFeedbackWaiter: () => {} } as any,
    {
      getSettings: () => ({ models: { activeProfileId: PROFILE } }) as any,
    } as any,
    { on: () => ({}) } as any,
  );
  const broadcast = gateway.broadcast.bind(gateway);
  (gateway as any).broadcast = (event: any) => {
    gatewayEvents.push(event);
    return broadcast(event);
  };
  const seenAt: GatewayStack["seenAt"] = {};
  for (const method of ["rollbackToMessage", "deleteChatSession", "deleteChatSessions", "branchFromMessage"]) {
    const original = (stack.agent as any)[method].bind(stack.agent);
    seenAt[method] = [];
    (stack.agent as any)[method] = (...args: unknown[]) => {
      seenAt[method].push({ activeRuns: stack.activeRuns(), rows: stack.rows() });
      return original(...args);
    };
  }
  let runCalls = 0;
  let concurrent = 0;
  let maxConcurrent = 0;
  const run = stack.agent.run.bind(stack.agent);
  (stack.agent as any).run = async (...args: Parameters<AgentService_v2["run"]>) => {
    runCalls += 1;
    concurrent += 1;
    maxConcurrent = Math.max(maxConcurrent, concurrent);
    try {
      await run(...args);
    } finally {
      concurrent -= 1;
    }
  };
  return {
    ...stack,
    events: gatewayEvents,
    gateway,
    seenAt,
    runCalls: () => runCalls,
    maxConcurrentRuns: () => maxConcurrent,
  };
};

/**
 * Gateway settings with the given profile active and RUN_FLAGS (set as the gateway's settingsService): runs are locked
 * without the task-finish guard, whose auxiliary model calls would retry for seconds after each answer.
 */
const quickSettings = (activeProfileId = PROFILE) => ({
  getSettings: () => ({ models: { activeProfileId }, experimental: RUN_FLAGS }) as any,
});

const userInputMessageId = (events: any[], needle: string): string => {
  const event = events.find(
    (candidate) =>
      candidate?.payload?.type === "user_input" &&
      String(candidate.payload.content).includes(needle),
  );
  assert.ok(event?.payload?.messageId, `no user_input event for ${needle}`);
  return event.payload.messageId;
};

const run = async (): Promise<void> => {
  // -------------------------------------------------------------------------------------------------------------
  // store

  await runCase(
    "a claim starts a new store-wide epoch: a stored session moves to it, a session without a row holds it as a pending claim",
    () => {
      const store = openStore();
      try {
        store.saveChatSession(record("s", ["a"]));
        assert.equal(store.loadChatSessionRevision("s"), 1);
        assert.equal(store.claimChatSessionRevision("s"), 2);
        assert.equal(store.claimChatSessionRevision("s"), 3);
        assert.equal(store.loadChatSessionRevision("s"), 3);

        // two sessions without a row never share an epoch (a run's fence names its own claim)
        assert.equal(store.claimChatSessionRevision("ghost"), 4);
        assert.equal(store.claimChatSessionRevision("other-ghost"), 5);
        assert.equal(store.loadChatSessionRevision("ghost"), 4, "the pending claim is the session's revision");
        assert.equal(store.claimChatSessionRevision("ghost"), 6, "a second claim supersedes the first");
        assert.equal(store.loadChatSessionRevision("ghost"), 6);
        assert.equal(store.loadChatSessionHeader("ghost"), null, "a claim never creates a session");
        assert.equal(store.loadChatSession("ghost"), null);
        assert.deepEqual(
          store.listChatSessionSummaries().map((summary) => summary.id),
          ["s"],
        );
        assert.equal(store.loadChatSessionRevision("never-claimed"), null);
        assert.throws(() => store.claimChatSessionRevision(""), /Session id is required/);
      } finally {
        store.close();
      }
    },
  );

  await runCase(
    "a merge fenced with the current revision writes without moving it; after another claim it throws and writes nothing",
    () => {
      const store = openStore();
      try {
        store.saveChatSession(record("s", ["a"]));
        const claim = store.claimChatSessionRevision("s");
        store.mergeChatSessionTranscript(record("s", ["a", "b"], { updatedAt: 5 }), {
          expectedRevision: claim,
        });
        assert.deepEqual(messageIdsOf(store, "s"), ["a", "b"]);
        assert.equal(store.loadChatSessionRevision("s"), claim, "a merge is not a new epoch");

        const newer = store.claimChatSessionRevision("s");
        const before = snapshot(store, "s");
        assertStale(
          () =>
            store.mergeChatSessionTranscript(
              record("s", ["a", "b", "c"], { title: "Changed", updatedAt: 99, lastCheckpointOffset: 7 }),
              { expectedRevision: claim },
            ),
          { sessionId: "s", expectedRevision: claim, actualRevision: newer },
        );
        assert.equal(snapshot(store, "s"), before, "a refused merge changes nothing");
        assert.match(
          (() => {
            try {
              store.mergeChatSessionTranscript(record("s", ["z"]), { expectedRevision: claim });
              return "";
            } catch (error) {
              return (error as Error).message;
            }
          })(),
          new RegExp(`revision ${newer}, not ${claim}`),
        );
      } finally {
        store.close();
      }
    },
  );

  await runCase(
    "unfenced merges, renames and single-message updates never move the revision",
    () => {
      const store = openStore();
      try {
        store.saveChatSession(record("s", ["a"]));
        store.mergeChatSessionTranscript(record("s", ["a", "b"]));
        store.renameChatSession("s", "Renamed", 10);
        const [first] = store.loadChatSession("s")?.messages ?? [];
        assert.equal(
          store.updateChatMessage("s", { ...first, data: { ...first.data, edited: true } }, 11),
          true,
        );
        assert.equal(store.loadChatSessionRevision("s"), 1);
        assert.equal(store.loadChatSessionHeader("s")?.title, "Renamed");

        // a session first created by an unfenced write starts at a new epoch, never at a reused one
        store.renameChatSession("renamed-first", "Fresh", 12);
        assert.equal(store.loadChatSessionRevision("renamed-first"), 2);
        store.mergeChatSessionTranscript(record("merged-first", ["a"]));
        assert.equal(store.loadChatSessionRevision("merged-first"), 3);

        // a rename of a claimed session without a row keeps the claim: the claiming run's saves still land
        const claim = store.claimChatSessionRevision("claimed-then-renamed");
        store.renameChatSession("claimed-then-renamed", "Named early", 13);
        assert.equal(store.loadChatSessionRevision("claimed-then-renamed"), claim);
        store.mergeChatSessionTranscript(record("claimed-then-renamed", ["a"], { title: "Named early" }), {
          expectedRevision: claim,
        });
        assert.deepEqual(messageIdsOf(store, "claimed-then-renamed"), ["a"]);
        assert.equal(store.loadChatSessionRevision("claimed-then-renamed"), claim);
      } finally {
        store.close();
      }
    },
  );

  await runCase(
    "an authoritative window save starts a new store-wide epoch and refuses stale fences",
    () => {
      const store = openStore();
      try {
        store.saveChatSessionWindow(record("s", ["a", "b", "c"]));
        assert.equal(store.loadChatSessionRevision("s"), 1);
        const claim = store.claimChatSessionRevision("s");
        store.saveChatSessionWindow(record("s", ["a"]));
        assert.equal(store.loadChatSessionRevision("s"), claim + 1);
        assertStale(
          () => store.mergeChatSessionTranscript(record("s", ["a", "b", "c"]), { expectedRevision: claim }),
          { sessionId: "s", expectedRevision: claim, actualRevision: claim + 1 },
        );
        assert.deepEqual(messageIdsOf(store, "s"), ["a"], "the rewrite is not undone");

        // fenced rewrites: current -> applied and bumped; stale -> nothing (leading updates, deletes, inserts)
        const current = store.loadChatSessionRevision("s") ?? -1;
        store.saveChatSessionWindow(record("s", ["a", "x"]), { expectedRevision: current });
        assert.equal(store.loadChatSessionRevision("s"), current + 1);
        const before = snapshot(store, "s");
        const leading = { ...record("s", ["a"]).messages[0], data: { replaced: true } };
        assertStale(
          () =>
            store.saveChatSessionWindow(record("s", ["y"]), {
              startPosition: 1,
              leadingMessages: [leading],
              expectedRevision: current,
            }),
          { sessionId: "s", expectedRevision: current, actualRevision: current + 1 },
        );
        assert.equal(snapshot(store, "s"), before);
      } finally {
        store.close();
      }
    },
  );

  await runCase(
    "a fenced save never recreates a deleted session, whether or not its first save had happened",
    () => {
      const store = openStore();
      try {
        store.saveChatSession(record("s", ["a"]));
        const claim = store.claimChatSessionRevision("s");
        store.deleteChatSessions(["s"]);
        assertStale(
          () => store.mergeChatSessionTranscript(record("s", ["a", "b"]), { expectedRevision: claim }),
          { sessionId: "s", expectedRevision: claim, actualRevision: null },
        );
        assertStale(
          () => store.saveChatSessionWindow(record("s", ["a"]), { expectedRevision: claim }),
          { sessionId: "s", expectedRevision: claim, actualRevision: null },
        );
        assert.equal(store.loadChatSessionHeader("s"), null);
        assert.throws(
          () => store.mergeChatSessionTranscript(record("s", ["a"]), { expectedRevision: claim }),
          /no longer exists/,
        );

        // deleted before its first save (the claim was all the store held): the claiming run cannot create it
        const early = store.claimChatSessionRevision("never-saved");
        store.deleteChatSessions(["never-saved"]);
        assert.equal(store.loadChatSessionRevision("never-saved"), null, "the delete dropped the pending claim");
        assertStale(
          () => store.mergeChatSessionTranscript(record("never-saved", ["a"]), { expectedRevision: early }),
          { sessionId: "never-saved", expectedRevision: early, actualRevision: null },
        );
        assertStale(
          () => store.saveChatSessionWindow(record("never-saved", ["a"]), { expectedRevision: early }),
          { sessionId: "never-saved", expectedRevision: early, actualRevision: null },
        );
        assert.equal(store.loadChatSessionHeader("never-saved"), null);

        // clearing all history drops every pending claim the same way
        const cleared = store.claimChatSessionRevision("cleared-before-save");
        store.clearChatSessions();
        assertStale(
          () => store.mergeChatSessionTranscript(record("cleared-before-save", ["a"]), { expectedRevision: cleared }),
          { sessionId: "cleared-before-save", expectedRevision: cleared, actualRevision: null },
        );
        assert.deepEqual(store.listChatSessionSummaries(), []);

        // a session that was never saved nor claimed has no revision any fence can name, 0 included
        for (const fence of [0, 1]) {
          assertStale(
            () => store.mergeChatSessionTranscript(record("unknown", ["a"]), { expectedRevision: fence }),
            { sessionId: "unknown", expectedRevision: fence, actualRevision: null },
          );
        }
        assert.equal(store.loadChatSessionHeader("unknown"), null);
      } finally {
        store.close();
      }
    },
  );

  await runCase(
    "a claimed session's first fenced save creates it at the claimed revision; its later saves keep landing",
    () => {
      const store = openStore();
      try {
        const claim = store.claimChatSessionRevision("fresh");
        store.mergeChatSessionTranscript(record("fresh", ["a"]), { expectedRevision: claim });
        assert.equal(store.loadChatSessionRevision("fresh"), claim, "the row starts at the claim");
        store.mergeChatSessionTranscript(record("fresh", ["a", "b"]), { expectedRevision: claim });
        assert.deepEqual(messageIdsOf(store, "fresh"), ["a", "b"]);
        assert.equal(store.loadChatSessionRevision("fresh"), claim);
        const pending = (store as any).db.prepare("SELECT COUNT(*) AS n FROM chat_session_claims").get().n;
        assert.equal(pending, 0, "the row carries the epoch from its first save on: the claim is gone");

        // a newer claim before the first save supersedes the older one
        const older = store.claimChatSessionRevision("contended");
        const newer = store.claimChatSessionRevision("contended");
        assertStale(
          () => store.mergeChatSessionTranscript(record("contended", ["old"]), { expectedRevision: older }),
          { sessionId: "contended", expectedRevision: older, actualRevision: newer },
        );
        store.mergeChatSessionTranscript(record("contended", ["new"]), { expectedRevision: newer });
        assert.deepEqual(messageIdsOf(store, "contended"), ["new"]);

        // an authoritative rewrite before the first save supersedes the claim too
        const superseded = store.claimChatSessionRevision("rewritten-first");
        store.saveChatSessionWindow(record("rewritten-first", ["w"]));
        const rewritten = store.loadChatSessionRevision("rewritten-first");
        assert.ok(rewritten !== null && rewritten > superseded);
        assertStale(
          () => store.mergeChatSessionTranscript(record("rewritten-first", ["late"]), { expectedRevision: superseded }),
          { sessionId: "rewritten-first", expectedRevision: superseded, actualRevision: rewritten },
        );
        assert.deepEqual(messageIdsOf(store, "rewritten-first"), ["w"]);
      } finally {
        store.close();
      }
    },
  );

  await runCase(
    "no revision is handed out twice: a deleted session created again never matches a fence from before the delete",
    () => {
      const store = openStore();
      try {
        const kinds: Array<[string, (id: string) => void]> = [
          ["window save", (id) => store.saveChatSessionWindow(record(id, ["a"]))],
          ["unfenced merge", (id) => store.mergeChatSessionTranscript(record(id, ["a"]))],
          ["rename", (id) => store.renameChatSession(id, "Again", 20)],
        ];
        const seen = new Set<number>();
        for (const [label, create] of kinds) {
          const id = `recreated-by-${label.replace(/ /g, "-")}`;
          store.saveChatSession(record(id, ["a"]));
          const before = store.loadChatSessionRevision(id)!;
          store.deleteChatSessions([id]);
          create(id);
          const after = store.loadChatSessionRevision(id)!;
          assert.ok(after > before, `${label}: the new row starts at a new epoch (${before} -> ${after})`);
          assertStale(
            () => store.saveChatSessionWindow(record(id, ["stale"]), { expectedRevision: before }),
            { sessionId: id, expectedRevision: before, actualRevision: after },
          );
          assert.ok(!seen.has(before) && !seen.has(after), `${label}: revisions are unique store-wide`);
          seen.add(before);
          seen.add(after);
        }
      } finally {
        store.close();
      }
    },
  );

  await runCase(
    "a fence of null means the session must not exist yet; a pending claim counts as existing",
    () => {
      const store = openStore();
      try {
        store.saveChatSessionWindow(record("branch", ["a"]), { expectedRevision: null });
        const created = store.loadChatSessionRevision("branch");
        assert.equal(typeof created, "number");
        const before = snapshot(store, "branch");
        for (const write of [
          () => store.saveChatSessionWindow(record("branch", ["b"]), { expectedRevision: null }),
          () => store.mergeChatSessionTranscript(record("branch", ["a", "b"]), { expectedRevision: null }),
        ]) {
          assertStale(write, { sessionId: "branch", expectedRevision: null, actualRevision: created });
        }
        assert.equal(snapshot(store, "branch"), before, "a refused write over an existing session changes nothing");
        assert.throws(
          () => store.saveChatSessionWindow(record("branch", ["b"]), { expectedRevision: null }),
          new RegExp(`already exists \\(revision ${created}\\)`),
        );

        const claim = store.claimChatSessionRevision("claimed");
        assertStale(
          () => store.saveChatSessionWindow(record("claimed", ["b"]), { expectedRevision: null }),
          { sessionId: "claimed", expectedRevision: null, actualRevision: claim },
        );
        assert.equal(store.loadChatSessionHeader("claimed"), null);
      } finally {
        store.close();
      }
    },
  );

  await runCase(
    "claims and the epoch counter survive a reopen; a revision written without the counter is never handed out again",
    () => {
      const filePath = `${nextPath("reopen")}.sqlite3`;
      let store = new HistorySqliteStore({ filePath });
      const claim = store.claimChatSessionRevision("pending");
      store.saveChatSession(record("stored", ["a"]));
      const stored = store.loadChatSessionRevision("stored")!;
      store.close();

      store = new HistorySqliteStore({ filePath });
      try {
        assert.equal(store.loadChatSessionRevision("pending"), claim, "the pending claim is durable");
        store.mergeChatSessionTranscript(record("pending", ["a"]), { expectedRevision: claim });
        assert.equal(store.loadChatSessionRevision("pending"), claim);
        assert.ok(store.claimChatSessionRevision("next") > Math.max(claim, stored), "the counter continues");

        // a row whose revision was written without the counter (a database from before it, or edited by hand)
        (store as any).db.prepare("UPDATE chat_sessions SET revision = 100 WHERE id = ?").run("stored");
        assert.equal(store.claimChatSessionRevision("after-edit"), 101);
      } finally {
        store.close();
      }
    },
  );

  await runCase(
    "an expected revision that is neither a non-negative integer nor null is a caller error, not a stale write",
    () => {
      const store = openStore();
      try {
        store.saveChatSession(record("s", ["a"]));
        const before = snapshot(store, "s");
        for (const bad of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 2 ** 53, "1", false, {}]) {
          for (const write of [
            () => store.mergeChatSessionTranscript(record("s", ["a", "b"]), { expectedRevision: bad as any }),
            () => store.saveChatSessionWindow(record("s", ["b"]), { expectedRevision: bad as any }),
          ]) {
            assert.throws(write, (error: unknown) => {
              assert.ok(!(error instanceof StaleChatSessionWriteError));
              assert.match((error as Error).message, /Invalid expected chat session revision/);
              return true;
            });
          }
        }
        assert.equal(snapshot(store, "s"), before);
      } finally {
        store.close();
      }
    },
  );

  await runCase(
    "the startup repair rewrite starts a new epoch only for the sessions it rewrites",
    () => {
      const store = openStore();
      try {
        const image = (url: string) => [
          { type: "text", text: "This is the image of the file that was read. Please Continue." },
          { type: "image_url", image_url: { url } },
        ];
        const imageA = image("data:image/png;base64,AA==");
        const tool = (id: string) => ({
          id,
          type: "tool",
          data: { content: "Image read successfully.", name: "read_file" },
        });
        const bridge = (id: string) => ({ id, type: "ai", data: { content: "let me see" } });
        const picture = (id: string) => ({ id, type: "human", data: { content: imageA } });
        store.saveChatSession({
          ...record("duplicated", []),
          messages: [tool("t1"), bridge("b1"), picture("i1"), bridge("b2"), picture("i2"), bridge("b3"), picture("i3")],
        });
        store.saveChatSession(record("legitimate", ["a", "b"]));
        const claim = store.claimChatSessionRevision("duplicated");
        const untouched = store.loadChatSessionRevision("legitimate");
        // a database from before the repair (a new one is marked repaired: nothing this release writes needs it)
        (store as any).db
          .prepare("DELETE FROM history_meta WHERE key = 'read_file_image_supplement_repair_version'")
          .run();
        const result = store.repairReadFileImageSupplementDuplicates();
        assert.equal(result.sessionsRepaired, 1);
        assert.equal(store.loadChatSessionRevision("duplicated"), claim + 1);
        assert.equal(store.loadChatSessionRevision("legitimate"), untouched);
        assertStale(
          () => store.mergeChatSessionTranscript(record("duplicated", ["late"]), { expectedRevision: claim }),
          { sessionId: "duplicated", expectedRevision: claim, actualRevision: claim + 1 },
        );
      } finally {
        store.close();
      }
    },
  );

  await runCase(
    "ChatHistoryService passes claims and fences through to the store",
    () => {
      const store = openStore();
      try {
        const history = new ChatHistoryService({ store });
        const session = (ids: string[]) => ({
          id: "s",
          title: "S",
          messages: new Map(record("s", ids).messages.map((message) => [message.id, message.data])),
          lastCheckpointOffset: 0,
        });
        history.saveSession(session(["a"]));
        const claim = history.claimSessionRevision("s");
        assert.equal(claim, 2);
        history.saveRuntimeSession(session(["a", "b"]), undefined, { expectedRevision: claim });
        assert.deepEqual(messageIdsOf(store, "s"), ["a", "b"]);
        history.saveSession(session(["a"]));
        assert.throws(
          () => history.saveRuntimeSession(session(["a", "b", "c"]), undefined, { expectedRevision: claim }),
          StaleChatSessionWriteError,
        );
        assert.deepEqual(messageIdsOf(store, "s"), ["a"]);
        history.saveRuntimeSession(session(["a", "d"]));
        assert.deepEqual(messageIdsOf(store, "s"), ["a", "d"], "an unfenced runtime save still merges");
      } finally {
        store.close();
      }
    },
  );

  await runCase(
    "an authoritative rewrite of a snapshot is refused once another connection rewrote or claimed the session since",
    () => {
      const filePath = `${nextPath("two-connections")}.sqlite3`;
      const a = new HistorySqliteStore({ filePath });
      const b = new HistorySqliteStore({ filePath });
      try {
        const historyB = new ChatHistoryService({ store: b });
        a.saveChatSession(record("s", ["u"], { title: "initial" }));

        // the reviewer's race: B reads, A rewrites, B writes its stale copy
        const stale = historyB.loadSessionSnapshot("s");
        assert.ok(stale);
        assert.equal(stale.revision, a.loadChatSessionRevision("s"));
        a.saveChatSession(record("s", ["newer"], { title: "newer" }));
        const afterA = snapshot(a, "s");
        assert.throws(
          () => historyB.saveSession({ ...stale.session, title: "stale" }, { expectedRevision: stale.revision }),
          StaleChatSessionWriteError,
        );
        assert.equal(snapshot(a, "s"), afterA, "A's rewrite stands: nothing of B's stale copy landed");
        assert.deepEqual(messageIdsOf(b, "s"), ["newer"]);

        // a run that starts on A after B's read moves the session to a new epoch the same way
        const fresh = historyB.loadSessionSnapshot("s")!;
        a.claimChatSessionRevision("s");
        assert.throws(
          () => historyB.saveSession(fresh.session, { expectedRevision: fresh.revision }),
          StaleChatSessionWriteError,
        );

        // an up-to-date snapshot rewrites and starts a new epoch
        const current = historyB.loadSessionSnapshot("s")!;
        historyB.saveSession(current.session, { expectedRevision: current.revision });
        assert.ok(b.loadChatSessionRevision("s")! > current.revision);

        // there is no snapshot of a session without a row, a pending claim included
        a.claimChatSessionRevision("claimed-only");
        assert.equal(historyB.loadSessionSnapshot("claimed-only"), null);
        assert.equal(historyB.loadSessionSnapshot("missing"), null);
      } finally {
        a.close();
        b.close();
      }
    },
  );

  // -------------------------------------------------------------------------------------------------------------
  // AgentService

  await runCase(
    "every run claims the session before reading it, and its claim ends with the run",
    async () => {
      const s = createAgentStack();
      s.model.autoRelease = true;
      await s.run("first question");
      // a new session had no row: the claim was pending, and the run's fenced save created the row at it
      assert.equal(s.store.loadChatSessionRevision(s.sessionId), 1);
      await s.run("second question");
      assert.equal(s.store.loadChatSessionRevision(s.sessionId), 2);
      await s.run("third question");
      assert.equal(s.store.loadChatSessionRevision(s.sessionId), 3);
      assert.equal(s.claims().size, 0);
      assert.match(textsOf(s.rows()), /third question[\s\S]*Answer 3 ends\./);

      // a run whose history cannot be read leaves no claim behind (it had already claimed)
      (s.agent as any).loadRuntimeChatSession = () => {
        throw new Error("history unreadable");
      };
      await assert.rejects(s.run("fourth question"), /history unreadable/);
      assert.equal(s.claims().size, 0);
      assert.equal(s.store.loadChatSessionRevision(s.sessionId), 4);
    },
  );

  await runCase(
    "a run whose transcript was rolled back while it ran drops its end save, quietly",
    async () => {
      const s = createAgentStack();
      s.model.autoRelease = true;
      await s.run("first question");
      s.model.autoRelease = false;
      const second = s.run("second question");
      await s.model.waitBlocked(2);
      const rollback = s.agent.rollbackToMessage(s.sessionId, s.rowId("first question", "human"));
      assert.equal(rollback.ok, true);
      const afterRollback = s.rows();
      const mark = warnings.length;
      s.model.release(2);
      await assert.doesNotReject(second, "a superseded run still ends normally");
      assert.deepEqual(s.rows(), afterRollback, "nothing of the superseded run lands, nothing cut comes back");
      assert.doesNotMatch(textsOf(s.rows()), /first question|second question|Answer [12]/);
      assert.equal(warnedSince(mark, SUPERSEDED).length, 1);
      assert.deepEqual(chatErrors(s.events), [], "a dropped save is not a chat error");
    },
  );

  await runCase(
    "a rollback whose transcript another writer moved after it was read is refused: nothing is cut, ok is false",
    async () => {
      const s = createAgentStack();
      s.model.autoRelease = true;
      await s.run("first question");
      await s.run("second question");
      const target = s.rowId("second question", "human");
      const before = s.rows();
      const load = s.chatHistory.loadSessionSnapshot.bind(s.chatHistory);
      // another connection starts a run on the session between the rollback's read and its rewrite
      (s.chatHistory as any).loadSessionSnapshot = (id: string) => {
        const read = load(id);
        s.store.claimChatSessionRevision(id);
        return read;
      };
      const mark = warnings.length;
      assert.deepEqual(s.agent.rollbackToMessage(s.sessionId, target), { ok: false, removedCount: 0 });
      assert.deepEqual(s.rows(), before, "nothing was cut");
      assert.equal(warnedSince(mark, /Dropped a history rewrite/).length, 1);
      assert.deepEqual(chatErrors(s.events), []);

      // the same rollback of an unchanged transcript applies
      (s.chatHistory as any).loadSessionSnapshot = load;
      const applied = s.agent.rollbackToMessage(s.sessionId, target);
      assert.equal(applied.ok, true);
      assert.ok(applied.removedCount > 0);
      assert.doesNotMatch(textsOf(s.rows()), /second question/);
      assert.match(textsOf(s.rows()), /first question/);
    },
  );

  await runCase(
    "a branch never writes over a session that exists under its id: ok is false and both sessions are unchanged",
    async () => {
      const s = createAgentStack();
      s.model.autoRelease = true;
      await s.run("first question");
      const answer = s.rowId("Answer 1 ends.", "ai");
      const taken = `taken-${s.sessionId}`;
      s.store.saveChatSession(record(taken, ["kept"]));
      const takenBefore = snapshot(s.store, taken);
      const sourceBefore = snapshot(s.store, s.sessionId);
      const mark = warnings.length;
      assert.deepEqual(s.agent.branchFromMessage(s.sessionId, answer, taken), {
        ok: false,
        reason: "The branch could not be saved. Try again.",
      });
      assert.equal(snapshot(s.store, taken), takenBefore, "the existing session is not overwritten");
      assert.equal(snapshot(s.store, s.sessionId), sourceBefore, "the source is untouched");
      assert.equal(s.uiHistory.getSession(taken), null, "no UI branch was created");
      assert.equal(warnedSince(mark, /Dropped a history rewrite/).length, 1);

      const free = `free-${s.sessionId}`;
      const branched = s.agent.branchFromMessage(s.sessionId, answer, free);
      assert.equal(branched.ok, true, branched.reason);
      assert.match(textsOf(s.rows(free)), /first question[\s\S]*Answer 1 ends\./);
    },
  );

  await runCase(
    "a branch onto an id only the chat view has stored: ok is false, the backend copy is removed and the stored chat view is unchanged",
    async () => {
      const s = createAgentStack();
      s.model.autoRelease = true;
      await s.run("first question");
      s.uiHistory.flush(s.sessionId);
      const answer = s.rowId("Answer 1 ends.", "ai");
      const taken = `ui-taken-${s.sessionId}`;
      const viewOnly: UIChatSession = {
        id: taken,
        title: "Chat view only",
        updatedAt: 2,
        messages: [
          { id: "ui-kept", role: "user", type: "text", content: "kept", timestamp: 1, streaming: false },
        ],
      };
      s.store.saveUiSessionWindow(viewOnly, buildUiSessionSummary(viewOnly), 0);
      const viewBefore = JSON.stringify(s.store.loadUiSession(taken));
      const sourceBefore = snapshot(s.store, s.sessionId);
      const mark = warnings.length;
      assert.deepEqual(s.agent.branchFromMessage(s.sessionId, answer, taken), {
        ok: false,
        reason: "The branch could not be saved. Try again.",
      });
      assert.equal(warnedSince(mark, /The UI history of session "ui-taken-[^"]+" already exists/).length, 1);
      assert.equal(JSON.stringify(s.store.loadUiSession(taken)), viewBefore, "the stored chat view is not overwritten");
      assert.equal(s.store.loadChatSession(taken), null, "the backend copy of the failed branch is removed");
      assert.equal(snapshot(s.store, s.sessionId), sourceBefore, "the source is untouched");
    },
  );

  await runCase(
    "a stopped run's abort save lands normally, and is dropped after a rollback",
    async () => {
      const control = createAgentStack();
      control.model.autoRelease = true;
      await control.run("first question");
      control.model.autoRelease = false;
      const controller = new AbortController();
      const stopped = control.run("second question", controller.signal);
      await control.model.waitBlocked(2);
      const mark = warnings.length;
      controller.abort();
      await assert.doesNotReject(stopped);
      assert.match(textsOf(control.rows()), /second question[\s\S]*Answer 2 begins\./, "the abort save keeps the partial turn");
      assert.deepEqual(warnedSince(mark, /Dropped/), []);

      const s = createAgentStack();
      s.model.autoRelease = true;
      await s.run("first question");
      s.model.autoRelease = false;
      const abort = new AbortController();
      const second = s.run("second question", abort.signal);
      await s.model.waitBlocked(2);
      s.agent.rollbackToMessage(s.sessionId, s.rowId("first question", "human"));
      const afterRollback = s.rows();
      const mark2 = warnings.length;
      abort.abort();
      await assert.doesNotReject(second, "a stopped run whose abort save is dropped still ends normally");
      assert.deepEqual(s.rows(), afterRollback);
      assert.equal(warnedSince(mark2, SUPERSEDED).length, 1);
    },
  );

  await runCase(
    "a run superseded by a newer run of the same session drops its save; the newer run's save lands",
    async () => {
      const s = createAgentStack();
      s.model.autoRelease = true;
      await s.run("first question");
      s.model.autoRelease = false;
      const older = s.run("older question");
      await s.model.waitBlocked(2);
      const newer = s.run("newer question");
      await s.model.waitBlocked(3);
      s.model.release(3);
      await newer;
      const afterNewer = s.rows();
      assert.match(textsOf(afterNewer), /newer question[\s\S]*Answer 3 ends\./);
      const mark = warnings.length;
      s.model.release(2);
      await assert.doesNotReject(older, "the superseded run still ends normally");
      assert.deepEqual(s.rows(), afterNewer);
      assert.doesNotMatch(textsOf(s.rows()), /older question|Answer 2/);
      assert.ok(warnedSince(mark, SUPERSEDED).length >= 1);
    },
  );

  await runCase(
    "a session deleted in this process is never recreated by a late run save, even on its first run",
    async () => {
      // first run of a new session: its claim is 0, which an absent row would accept; the deletion record refuses it
      const s = createAgentStack();
      const first = s.run("first question");
      await s.model.waitBlocked(1);
      s.agent.deleteChatSession(s.sessionId);
      const mark = warnings.length;
      s.model.release(1);
      await first;
      assert.equal(s.store.loadChatSessionHeader(s.sessionId), null);
      assert.deepEqual(s.rows(), []);
      assert.equal(warnedSince(mark, DELETED).length, 1);

      // the same through the bulk delete and an abort save
      const bulk = createAgentStack();
      const abort = new AbortController();
      const running = bulk.run("first question", abort.signal);
      await bulk.model.waitBlocked(1);
      bulk.agent.deleteChatSessions([bulk.sessionId]);
      const mark2 = warnings.length;
      abort.abort();
      await running;
      assert.equal(bulk.store.loadChatSessionHeader(bulk.sessionId), null);
      assert.equal(warnedSince(mark2, DELETED).length, 1);
    },
  );

  await runCase(
    "an in-run compaction commit is fenced by its run's claim; unclaimed and foreign-session ids stay unfenced",
    async () => {
      const s = createAgentStack();
      s.model.autoRelease = true;
      await s.run("first question");
      const runId = "compaction-run";
      (s.agent as any).activePhysicalRunIds.add(runId);
      s.claims().set(runId, {
        sessionId: s.sessionId,
        revision: s.chatHistory.claimSessionRevision(s.sessionId),
      });

      const landed = compactionCandidate(s.agent, plainMessages("kept"));
      (s.agent as any).commitCompactionCandidate(s.sessionId, landed, "progress-1", runId);
      assert.ok(s.rows().some((row) => row.id === landed.summaryMessageBackendId), "a current claim commits");

      s.agent.rollbackToMessage(s.sessionId, s.rowId("first question", "human"));
      const afterRollback = s.rows();
      const mark = warnings.length;
      const dropped = compactionCandidate(s.agent, plainMessages("late"));
      (s.agent as any).commitCompactionCandidate(s.sessionId, dropped, "progress-2", runId);
      assert.deepEqual(s.rows(), afterRollback);
      assert.equal(warnedSince(mark, SUPERSEDED).length, 1);

      // a claim recorded for another session never fences this one
      s.claims().set("foreign-run", { sessionId: "another-session", revision: 99 });
      const foreign = compactionCandidate(s.agent, plainMessages("foreign"));
      (s.agent as any).commitCompactionCandidate(s.sessionId, foreign, "progress-3", "foreign-run");
      assert.ok(s.rows().some((row) => row.id === foreign.summaryMessageBackendId));
      // an id with no claim (callers outside a run) saves as before write fencing
      const unclaimed = compactionCandidate(s.agent, plainMessages("unclaimed"));
      (s.agent as any).commitCompactionCandidate(s.sessionId, unclaimed, "progress-4", "run-1");
      assert.ok(s.rows().some((row) => row.id === unclaimed.summaryMessageBackendId));
    },
  );

  await runCase(
    "a run save that fails for any other reason still fails loudly; only a superseded save is dropped",
    async () => {
      const s = createAgentStack();
      s.model.autoRelease = true;
      await s.run("first question");
      const runId = "failing-run";
      s.claims().set(runId, {
        sessionId: s.sessionId,
        revision: s.chatHistory.claimSessionRevision(s.sessionId),
      });
      const saveRuntimeSession = s.chatHistory.saveRuntimeSession.bind(s.chatHistory);
      (s.chatHistory as any).saveRuntimeSession = () => {
        throw new Error("disk is full");
      };
      const mark = warnings.length;
      try {
        assert.throws(
          () =>
            (s.agent as any).commitCompactionCandidate(
              s.sessionId,
              compactionCandidate(s.agent, plainMessages("kept")),
              "progress-1",
              runId,
            ),
          /disk is full/,
        );
        await assert.rejects(s.run("second question"), /disk is full/, "the end-of-run save of a claimed run too");
      } finally {
        (s.chatHistory as any).saveRuntimeSession = saveRuntimeSession;
      }
      assert.deepEqual(warnedSince(mark, /Dropped/), []);
    },
  );

  await runCase(
    "a zero-retention compaction stopped while its candidate was built commits nothing and drops its export",
    async () => {
      const attempt = async (stop: boolean) => {
        const s = createAgentStack();
        const controller = new AbortController();
        const exports = (s.agent as any).getFallbackCompactionHistoryExportService();
        let exportPath = "";
        (s.agent as any).resolveCompactionPlan = () => ({ kind: "tail_still_overflows" });
        (s.agent as any).buildZeroRetentionCompactionCandidate = async (
          sessionId: string,
          messages: BaseMessage[],
        ) => {
          exportPath = await exports.exportMarkdown({
            sessionId,
            title: "snapshot",
            markdown: "complete history",
          });
          if (stop) controller.abort();
          // the summary names its export the way the real zero-retention builder does
          return (s.agent as any).buildCompactionCandidate({
            messages,
            insertionIndex: messages.length,
            summaryText: `${PASS_CHAT_HISTORY_TAG}Markdown Export Path: ${exportPath}\nInstruction: read if needed.\n`,
            logLabel: "write fencing zero retention",
            protectedNormalRounds: 0,
            additionalKwargs: {
              fallback_compaction: true,
              zero_retention_compaction: true,
              zero_retention_history_path: exportPath,
            },
          });
        };
        const compaction = (s.agent as any).tryCompactHistory(
          s.sessionId,
          plainMessages("history"),
          controller.signal,
          { maxTokens: 1000000 },
        );
        return { s, compaction, exportPath: () => exportPath };
      };

      const control = await attempt(false);
      const committed = await control.compaction;
      assert.equal(committed.changed, true);
      assert.equal(control.s.events.filter((event) => event.type === "compaction_boundary").length, 1);
      assert.equal(fs.existsSync(control.exportPath()), true);
      assert.ok(control.s.rows().length > 0);

      const stopped = await attempt(true);
      await assert.rejects(stopped.compaction, (error: unknown) => {
        assert.equal((error as Error).message, "AbortError");
        return true;
      });
      assert.deepEqual(stopped.s.events.filter((event) => event.type === "compaction_boundary"), []);
      assert.deepEqual(stopped.s.rows(), [], "nothing was saved");
      assert.ok(stopped.exportPath(), "the candidate had an export");
      assert.equal(fs.existsSync(stopped.exportPath()), false, "its export was removed");
    },
  );

  // -------------------------------------------------------------------------------------------------------------
  // gateway

  await runCase(
    "R1: a rollback right after Stop waits for the stopped run's abort save, so nothing cut comes back",
    async () => {
      const g = createGatewayStack();
      g.model.autoRelease = true;
      await g.gateway.dispatchTask(g.sessionId, "first question");
      g.model.autoRelease = false;
      const second = g.gateway.dispatchTask(g.sessionId, "second question");
      await g.model.waitBlocked(2);
      const firstHuman = g.rowId("first question", "human");
      const mark = warnings.length;
      await g.gateway.stopTask(g.sessionId);
      assert.equal(g.activeRuns(), 1, "Stop returns while the run is still finishing");
      const result = await g.gateway.rollbackSessionToMessage(g.sessionId, firstHuman);
      await second;
      assert.equal(result.ok, true);
      const [seen] = g.seenAt.rollbackToMessage;
      assert.equal(seen.activeRuns, 0, "the rewrite ran after the stopped run finished");
      assert.match(textsOf(seen.rows), /second question/, "and after its abort save");
      assert.doesNotMatch(textsOf(g.rows()), /first question|second question|Answer [12]/);
      await sleep(ABORT_SAVE_DELAY_MS * 2);
      assert.doesNotMatch(textsOf(g.rows()), /first question|second question|Answer [12]/);
      assert.deepEqual(warnedSince(mark, /Dropped/), [], "every save landed in order");
    },
  );

  await runCase(
    "R1: a rollback also stops and waits for a run that a waiting dispatch started meanwhile",
    async () => {
      const g = createGatewayStack();
      g.model.autoRelease = true;
      await g.gateway.dispatchTask(g.sessionId, "first question");
      g.model.autoRelease = false;
      const second = g.gateway.dispatchTask(g.sessionId, "second question");
      await g.model.waitBlocked(2);
      const firstHuman = g.rowId("first question", "human");
      await g.gateway.stopTask(g.sessionId);
      const mark = warnings.length;
      // waits for the stopped run, then starts before the rollback resumes
      const third = g.gateway.dispatchTask(g.sessionId, "third question");
      const result = await g.gateway.rollbackSessionToMessage(g.sessionId, firstHuman);
      await waitFor(() => g.activeRuns() === 0, "every run to finish", 3000);
      await Promise.all([second, third]);
      assert.equal(result.ok, true);
      assert.equal(g.seenAt.rollbackToMessage[0].activeRuns, 0);
      assert.equal(g.runCalls(), 3);
      assert.equal(g.maxConcurrentRuns(), 1);
      assert.doesNotMatch(textsOf(g.rows()), /first question|second question|third question/);
      assert.deepEqual(warnedSince(mark, /Dropped/), []);
    },
  );

  await runCase(
    "a refused rollback is not announced: the UI history and the clients keep the conversation; an applied one is",
    async () => {
      const g = createGatewayStack();
      g.model.autoRelease = true;
      await g.gateway.dispatchTask(g.sessionId, "first question");
      await g.gateway.dispatchTask(g.sessionId, "second question");
      const target = g.rowId("second question", "human");
      const rollbackEvents = () =>
        g.events.filter((event) => event?.type === "agent:event" && event?.payload?.type === "rollback");
      const uiMessageCount = () => g.uiHistory.getSession(g.sessionId)?.messages.length ?? -1;
      const uiBefore = uiMessageCount();
      assert.ok(uiBefore > 0);
      const rowsBefore = g.rows();

      const load = g.chatHistory.loadSessionSnapshot.bind(g.chatHistory);
      (g.chatHistory as any).loadSessionSnapshot = (id: string) => {
        const read = load(id);
        g.store.claimChatSessionRevision(id);
        return read;
      };
      const refused = await g.gateway.rollbackSessionToMessage(g.sessionId, target);
      assert.deepEqual(refused, { ok: false, removedCount: 0 });
      assert.deepEqual(rollbackEvents(), [], "nothing was broadcast");
      assert.equal(uiMessageCount(), uiBefore, "the UI history was not cut");
      assert.deepEqual(g.rows(), rowsBefore);

      // a rollback to a message the transcript does not hold is refused the same way
      assert.deepEqual(await g.gateway.rollbackSessionToMessage(g.sessionId, "no-such-message"), { ok: false, removedCount: 0 });
      assert.deepEqual(rollbackEvents(), []);

      (g.chatHistory as any).loadSessionSnapshot = load;
      const applied = await g.gateway.rollbackSessionToMessage(g.sessionId, target);
      assert.equal(applied.ok, true);
      assert.equal(rollbackEvents().length, 1, "an applied rollback is announced once");
      assert.ok(uiMessageCount() < uiBefore, "and the UI history is cut with it");
      assert.doesNotMatch(textsOf(g.rows()), /second question/);
    },
  );

  await runCase(
    "R2: deleting a running session waits for its abort save, and nothing recreates it",
    async () => {
      const g = createGatewayStack();
      g.model.autoRelease = true;
      await g.gateway.dispatchTask(g.sessionId, "first question");
      g.model.autoRelease = false;
      const second = g.gateway.dispatchTask(g.sessionId, "second question");
      await g.model.waitBlocked(2);
      const mark = warnings.length;
      await g.gateway.deleteChatSession(g.sessionId);
      await second;
      const [seen] = g.seenAt.deleteChatSession;
      assert.equal(seen.activeRuns, 0, "the delete ran after the run finished");
      assert.match(textsOf(seen.rows), /second question/, "and after its abort save");
      await sleep(ABORT_SAVE_DELAY_MS * 2);
      assert.equal(g.store.loadChatSessionHeader(g.sessionId), null);
      assert.equal(g.uiHistory.getSession(g.sessionId), null);
      assert.deepEqual(warnedSince(mark, /Dropped/), []);
      await assert.rejects(
        g.gateway.dispatchTask(g.sessionId, "after delete"),
        /Session has been deleted/,
      );

      // the bulk delete waits the same way
      const bulk = createGatewayStack();
      bulk.model.autoRelease = true;
      await bulk.gateway.dispatchTask(bulk.sessionId, "first question");
      bulk.model.autoRelease = false;
      const running = bulk.gateway.dispatchTask(bulk.sessionId, "second question");
      await bulk.model.waitBlocked(2);
      await bulk.gateway.deleteChatSessions([bulk.sessionId]);
      await running;
      const [bulkSeen] = bulk.seenAt.deleteChatSessions;
      assert.equal(bulkSeen.activeRuns, 0, "the bulk delete ran after the run finished");
      assert.match(textsOf(bulkSeen.rows), /second question/, "and after its abort save");
      assert.equal(bulk.store.loadChatSessionHeader(bulk.sessionId), null);
    },
  );

  await runCase(
    "R2: a dispatch waiting for a stopped run does not start once the session is deleted",
    async () => {
      const g = createGatewayStack();
      const first = g.gateway.dispatchTask(g.sessionId, "first question");
      await g.model.waitBlocked(1);
      await g.gateway.stopTask(g.sessionId);
      const waiting = g.gateway.dispatchTask(g.sessionId, "second question");
      const deletion = g.gateway.deleteChatSession(g.sessionId);
      await assert.rejects(waiting, /Session has been deleted/);
      await deletion;
      await first;
      assert.equal(g.runCalls(), 1);
      assert.equal(g.store.loadChatSessionHeader(g.sessionId), null);
    },
  );

  await runCase(
    "a rename of a chat another GyShell process deleted is refused: neither history comes back, and no client is told",
    async () => {
      const g = createGatewayStack();
      g.model.autoRelease = true;
      await g.gateway.dispatchTask(g.sessionId, "first question");
      const announced: string[] = [];
      g.gateway.registerTransport({
        id: "rename-observer",
        type: "other",
        send: () => {},
        emitEvent: () => {},
        sendUIUpdate: (action: any) => {
          if (action?.type === "SESSION_RENAMED") announced.push(action.title);
        },
      } as any);
      // a rename of the live chat is stored in both histories and announced once
      g.gateway.renameSession(g.sessionId, "Renamed here");
      assert.equal(g.store.loadChatSessionHeader(g.sessionId)?.title, "Renamed here");
      assert.equal(g.store.loadUiSession(g.sessionId)?.title, "Renamed here");
      assert.deepEqual(announced, ["Renamed here"]);

      // the other process (a second connection to the same file) deletes the chat this process still has open
      const other = new HistorySqliteStore({ filePath: path.join(g.dir, "history.sqlite3") });
      try {
        other.deleteChatSessions([g.sessionId]);
        other.deleteUiSessions([g.sessionId]);
      } finally {
        other.close();
      }
      // (the gateway listed the chat for the first rename, so its transcript is found gone before either is renamed:
      // the UI history's save, which would warn that the chat no longer exists, is never tried)
      const mark = warnings.length;
      assert.throws(
        () => g.gateway.renameSession(g.sessionId, "Renamed after the delete"),
        /was not renamed: it was deleted, or another running GyShell kept changing it/,
      );
      assert.deepEqual(warnedSince(mark, /no longer exists/), [], "refused by the transcript check, before the UI history");
      assert.equal(g.store.loadChatSessionHeader(g.sessionId), null, "the transcript row is not created again");
      assert.equal(g.store.loadUiSession(g.sessionId), null, "nor the UI history");
      assert.deepEqual(announced, ["Renamed here"], "no client is told of the refused rename");
      assert.throws(() => g.gateway.renameSession(g.sessionId, "Once more"), /was not renamed/);
      assert.equal(g.store.loadChatSessionHeader(g.sessionId), null, "nor by a later rename");
    },
  );

  await runCase(
    "a rename of a chat another GyShell process made and deleted, which this process listed but never opened, is refused and does not bring it back; a chat new here, or listed with a transcript only, is stored by its rename",
    async () => {
      const g = createGatewayStack();
      const announced: string[] = [];
      g.gateway.registerTransport({
        id: "rename-observer",
        type: "other",
        send: () => {},
        emitEvent: () => {},
        sendUIUpdate: (action: any) => {
          if (action?.type === "SESSION_RENAMED") announced.push(action.title);
        },
      } as any);
      // the other process (a second connection to the same file), after this one started: two chats with both
      // histories, and one with a transcript only
      const other = new HistorySqliteStore({ filePath: path.join(g.dir, "history.sqlite3") });
      try {
        const otherUi = new UIHistoryService({ store: other });
        const otherChats = new ChatHistoryService({ store: other });
        for (const id of ["gone-elsewhere", "going-elsewhere"]) {
          assert.equal(otherUi.renameSession(id, `Title ${id}`), true);
          otherChats.renameSession(id, `Title ${id}`);
        }
        otherChats.renameSession("transcript-only", "Title transcript-only");
        // this process lists them (the history panel) and never opens them
        const listed = g.agent.getAllChatHistory().map((summary: { id: string }) => summary.id);
        for (const id of ["gone-elsewhere", "going-elsewhere", "transcript-only"]) {
          assert.ok(listed.includes(id), `precondition: ${id} is listed`);
        }
        // the other process deletes the first chat, and of the second so far only its transcript
        other.deleteChatSessions(["gone-elsewhere"]);
        other.deleteUiSessions(["gone-elsewhere"]);
        other.deleteChatSessions(["going-elsewhere"]);
        // a window registers each chat before renaming it
        for (const id of ["gone-elsewhere", "going-elsewhere"]) {
          g.gateway.registerSession(id);
          assert.throws(
            () => g.gateway.renameSession(id, "Renamed here"),
            /was not renamed: it was deleted, or another running GyShell kept changing it/,
            `${id}: refused`,
          );
          assert.equal(g.store.loadChatSessionHeader(id), null, `${id}: the transcript row is not created again`);
        }
        assert.equal(g.store.loadUiSession("gone-elsewhere"), null, "nor the UI history");
        assert.equal(g.store.loadUiSession("going-elsewhere")?.title, "Title going-elsewhere", "the UI history left is not renamed");
        // chats the other process makes after that listing, each found by this process only one other way: by its id
        // (a window reading one chat's metadata, on every page read), or in the list of whole stored chats. The other
        // process then deletes each transcript, not yet its UI history: only the noting refuses the rename
        const foundBy: Array<[string, () => void]> = [
          ["found-by-id", () => assert.equal(g.gateway.getSessionMetadata("found-by-id")?.id, "found-by-id")],
          [
            "found-in-full-list",
            () => assert.ok(g.agent.listStoredChatSessions().some((stored: { id: string }) => stored.id === "found-in-full-list")),
          ],
        ];
        for (const [id, find] of foundBy) {
          assert.equal(otherUi.renameSession(id, `Title ${id}`), true);
          otherChats.renameSession(id, `Title ${id}`);
          find();
          other.deleteChatSessions([id]);
          g.gateway.registerSession(id);
          assert.throws(
            () => g.gateway.renameSession(id, "Renamed here"),
            /was not renamed: it was deleted, or another running GyShell kept changing it/,
            `${id}: refused`,
          );
          assert.equal(g.store.loadChatSessionHeader(id), null, `${id}: the transcript row is not created again`);
          assert.equal(g.store.loadUiSession(id)?.title, `Title ${id}`, `${id}: the UI history left is not renamed`);
        }
        // a chat this process stored a UI history for, without a transcript, deleted by the other process: the UI
        // history's rename finds it gone, and the transcript is not created
        assert.equal(g.uiHistory.renameSession("ui-only", "Title ui-only"), true);
        other.deleteUiSessions(["ui-only"]);
        g.gateway.registerSession("ui-only");
        const mark = warnings.length;
        assert.throws(
          () => g.gateway.renameSession("ui-only", "Renamed here"),
          /was not renamed: it was deleted, or another running GyShell kept changing it/,
          "ui-only: refused",
        );
        assert.equal(warnedSince(mark, /no longer exists/).length, 1, "ui-only: the UI history's save found it gone");
        assert.equal(g.store.loadChatSessionHeader("ui-only"), null, "ui-only: the transcript row is not created");
        assert.equal(g.store.loadUiSession("ui-only"), null, "ui-only: nor the UI history");
        assert.deepEqual(announced, [], "no client is told of the refused renames");

        // a chat new in a window of this process, nothing stored yet: its rename stores it with the title
        g.gateway.registerSession("new-here");
        g.gateway.renameSession("new-here", "New, renamed");
        // the chat listed with a transcript and no UI history: renamed in both
        g.gateway.registerSession("transcript-only");
        g.gateway.renameSession("transcript-only", "Transcript, renamed");
        for (const [id, title] of [["new-here", "New, renamed"], ["transcript-only", "Transcript, renamed"]]) {
          assert.equal(g.store.loadChatSessionHeader(id)?.title, title, `${id}: transcript renamed`);
          assert.equal(g.store.loadUiSession(id)?.title, title, `${id}: UI history renamed`);
        }
        assert.deepEqual(announced, ["New, renamed", "Transcript, renamed"]);
      } finally {
        other.close();
      }
    },
  );

  await runCase(
    "a rename of a chat this process stored itself (a run, a branch, a rename) and never listed or read by id, whose transcript another GyShell process deleted, is refused and does not bring it back; nor is one this process deleted when the delete failed halfway, which does not run either",
    async () => {
      const g = createGatewayStack();
      g.model.autoRelease = true;
      const announced: string[] = [];
      g.gateway.registerTransport({
        id: "rename-observer",
        type: "other",
        send: () => {},
        emitEvent: () => {},
        sendUIUpdate: (action: any) => {
          if (action?.type === "SESSION_RENAMED") announced.push(action.title);
        },
      } as any);
      // every way the agent finds stored chats, counted: none is used before the renames below
      const finds: string[] = [];
      for (const name of [
        "listStoredChatSessions",
        "listStoredChatSessionSummaries",
        "getStoredChatSessionSummary",
        "getAllChatHistory",
      ]) {
        const find = (g.agent as any)[name].bind(g.agent);
        (g.agent as any)[name] = (...args: unknown[]) => {
          finds.push(name);
          return find(...args);
        };
      }
      // stored here: a run (its run save), a branch of it (a rewrite), and a chat new here, stored by its rename
      await g.gateway.dispatchTask(g.sessionId, "first question");
      const branch = await g.gateway.branchSessionFromMessage(
        g.sessionId,
        userInputMessageId(g.events, "first question"),
      );
      assert.equal(branch.ok, true, branch.reason);
      const branchId = branch.sessionId!;
      g.gateway.registerSession("renamed-here");
      g.gateway.renameSession("renamed-here", "First title");
      const storedHere = [g.sessionId, branchId, "renamed-here"];
      const uiTitles = new Map<string, string | undefined>();
      for (const id of storedHere) {
        assert.ok(g.store.loadChatSessionHeader(id), `precondition: ${id} has a transcript`);
        uiTitles.set(id, g.store.loadUiSession(id)?.title);
        assert.ok(uiTitles.get(id), `precondition: ${id} has a UI history`);
      }
      assert.deepEqual(finds, [], "precondition: no chat was listed or read by id");
      // the other process (a second connection to the same file) deletes each transcript, not yet its UI history
      const other = new HistorySqliteStore({ filePath: path.join(g.dir, "history.sqlite3") });
      try {
        other.deleteChatSessions(storedHere);
      } finally {
        other.close();
      }
      for (const id of storedHere) {
        assert.throws(
          () => g.gateway.renameSession(id, "Renamed after the delete"),
          /was not renamed: it was deleted, or another running GyShell kept changing it/,
          `${id}: refused`,
        );
        assert.equal(g.store.loadChatSessionHeader(id), null, `${id}: the transcript row is not created again`);
        assert.equal(g.store.loadUiSession(id)?.title, uiTitles.get(id), `${id}: the UI history left is not renamed`);
      }

      // this process deletes chats with a UI history only (never found or stored as a transcript), which a window
      // shows, one by a single delete and one by a bulk delete, and each UI history's delete fails: the gateway takes
      // the delete back (the window keeps the chat), yet its rename is refused, and so is a run (all its saves would
      // be dropped): the chat is told why, the model is not called, and nothing of the run is kept
      const halfDeletes: Array<[string, (id: string) => Promise<void>]> = [
        ["half-deleted", (id) => g.gateway.deleteChatSession(id)],
        ["half-deleted-in-bulk", (id) => g.gateway.deleteChatSessions([id])],
      ];
      for (const [id, remove] of halfDeletes) {
        assert.equal(g.uiHistory.renameSession(id, `Title ${id}`), true);
        g.gateway.registerSession(id);
        const deleteUiSessions = g.store.deleteUiSessions.bind(g.store);
        (g.store as any).deleteUiSessions = () => {
          throw new Error("disk I/O error");
        };
        try {
          await assert.rejects(remove(id), /disk I\/O error/, `${id}: the delete fails halfway`);
        } finally {
          (g.store as any).deleteUiSessions = deleteUiSessions;
        }
        assert.ok(
          g.gateway.listSessionSummaries().some((summary) => summary.id === id),
          `${id}: the window still lists the chat`,
        );
        assert.throws(
          () => g.gateway.renameSession(id, "Renamed after the delete"),
          /was not renamed: it was deleted, or another running GyShell kept changing it/,
          `${id}: refused`,
        );
        const modelCalls = g.model.calls;
        const eventsBefore = g.events.length;
        const buildBinding = (g.agent as any).buildModelBindingFromProfileId;
        let bindingBuilds = 0;
        (g.agent as any).buildModelBindingFromProfileId = (...args: unknown[]) => {
          bindingBuilds += 1;
          return buildBinding(...args);
        };
        try {
          await g.gateway.dispatchTask(id, "a question after the delete");
        } finally {
          (g.agent as any).buildModelBindingFromProfileId = buildBinding;
        }
        assert.equal(g.model.calls, modelCalls, `${id}: the run does not start`);
        assert.equal(bindingBuilds, 0, `${id}: refused before a model binding is built`);
        assert.equal(
          (g.agent as any).activeAgentRunIdsBySession.has(id),
          false,
          `${id}: refused before the run is registered as active`,
        );
        assert.deepEqual(
          chatErrors(g.events.slice(eventsBefore)).map((event) => [event.sessionId, event.payload?.message]),
          [[id, `Chat ${id} was deleted, so it cannot run. Delete it again to finish removing it.`]],
          `${id}: the chat is told why`,
        );
        assert.equal(g.claims().size, 0, `${id}: no revision claim is kept`);
        assert.equal((g.agent as any).sessionModelBindings.has(id), false, `${id}: no model binding is kept`);
        assert.equal(g.store.loadChatSessionHeader(id), null, `${id}: the transcript row is not created`);
        assert.equal(g.store.loadUiSession(id)?.title, `Title ${id}`, `${id}: not renamed`);
        // a second delete finishes it
        await remove(id);
        assert.equal(g.store.loadUiSession(id), null, `${id}: deleted by a second try`);
      }
      assert.deepEqual(announced, ["First title"], "no client is told of the refused renames");
    },
  );

  await runCase(
    "a run of a chat another GyShell process deleted is refused: the model is not called, neither history comes back or changes, and the window is told why and stops waiting",
    async () => {
      const g = createGatewayStack();
      (g.gateway as any).settingsService = quickSettings();
      g.model.autoRelease = true;
      const updates: any[] = [];
      g.gateway.registerTransport({
        id: "run-observer",
        type: "other",
        send: () => {},
        emitEvent: () => {},
        sendUIUpdate: (action: any) => updates.push(action),
      } as any);
      await g.gateway.dispatchTask(g.sessionId, "first question");
      const other = new HistorySqliteStore({ filePath: path.join(g.dir, "history.sqlite3") });
      try {
        const otherUi = new UIHistoryService({ store: other });
        const otherChats = new ChatHistoryService({ store: other });
        // run here (its run save stored the transcript), then both histories deleted by the other process
        other.deleteChatSessions([g.sessionId]);
        other.deleteUiSessions([g.sessionId]);
        // a UI history only, stored here; the other process deletes it, and a rename here finds it gone
        const uiOnly = "ui-found-gone";
        assert.equal(g.uiHistory.renameSession(uiOnly, "Title ui-found-gone"), true);
        other.deleteUiSessions([uiOnly]);
        assert.equal(g.uiHistory.renameSession(uiOnly, "Renamed here"), false, "precondition: found gone");
        // made by the other process and listed here; the other process deletes its transcript, not yet its UI history
        const listed = "transcript-gone";
        assert.equal(otherUi.renameSession(listed, "Title transcript-gone"), true);
        otherChats.renameSession(listed, "Title transcript-gone");
        assert.ok(g.gateway.listSessionSummaries().some((summary) => summary.id === listed), "precondition: listed");
        other.deleteChatSessions([listed]);

        // what the chat shows (a UI update raises the stored ui_revision of a chat this process holds no copy of)
        const uiContent = (id: string): string | null => {
          const stored = g.store.loadUiSession(id);
          return stored ? JSON.stringify({ title: stored.title, messages: stored.messages }) : null;
        };
        assert.notEqual(uiContent(listed), null, "precondition: the UI history left");
        for (const id of [g.sessionId, uiOnly, listed]) {
          const uiBefore = uiContent(id);
          for (const attempt of ["first", "second"]) {
            const modelCalls = g.model.calls;
            const eventsBefore = g.events.length;
            const updatesBefore = updates.length;
            await g.gateway.dispatchTask(id, `a question after the delete (${attempt})`);
            const label = `${id}, ${attempt} try`;
            const message = `Chat ${id} was deleted by another running GyShell, so it cannot run.`;
            assert.equal(g.model.calls, modelCalls, `${label}: the model is not called`);
            assert.deepEqual(
              chatErrors(g.events.slice(eventsBefore)).map((event) => [event.sessionId, event.payload?.message]),
              [[id, message]],
              `${label}: the chat is told why`,
            );
            const shown = updates.slice(updatesBefore).filter((action) => action?.sessionId === id);
            assert.deepEqual(
              shown
                .filter((action) => action.type === "ADD_MESSAGE" && action.message?.type === "error")
                .map((action) => action.message.content),
              [message],
              `${label}: the window shows why, once`,
            );
            // the error first: a window's queue stops on it, before SESSION_READY would send its next item
            const ends = shown
              .map((action) => (action.type === "ADD_MESSAGE" && action.message?.type === "error" ? "error" : action.type))
              .filter((type) => type === "error" || type === "DONE" || type === "SESSION_READY");
            assert.equal(ends[0], "error", `${label}: the window is told why before it stops waiting`);
            assert.deepEqual(ends.slice(-2), ["DONE", "SESSION_READY"], `${label}: the window stops waiting`);
            assert.equal(ends.filter((type) => type === "SESSION_READY").length, 1, `${label}: told once`);
            assert.equal(g.claims().size, 0, `${label}: no revision claim is kept`);
            // the context the dispatch made is dropped: the chat is not listed as an empty new chat
            await waitFor(
              () => !g.gateway.listSessionSummaries().some((summary) => summary.id === id),
              `${label}: the chat to be listed no more`,
            );
            g.uiHistory.flush();
            assert.equal(g.store.loadChatSessionHeader(id), null, `${label}: the transcript row is not created`);
            assert.equal(uiContent(id), uiBefore, `${label}: the UI history is not created or written`);
          }
        }
      } finally {
        other.close();
      }
    },
  );

  await runCase(
    "a dispatch refused while it waited for a stopped run (the chat was deleted meanwhile, and the delete failed) gives back its profile lock and the agent run it inherited, and the window stops waiting; the next dispatch locks the profile now active",
    async () => {
      for (const startMode of ["normal", "inserted"] as const) {
        const g = createGatewayStack();
        const gateway = g.gateway as any;
        gateway.settingsService = quickSettings();
        const updates: any[] = [];
        g.gateway.registerTransport({
          id: "ready-observer",
          type: "other",
          send: () => {},
          emitEvent: () => {},
          sendUIUpdate: (action: any) => {
            if (action?.sessionId === g.sessionId) updates.push(action);
          },
        } as any);
        g.model.autoRelease = true;
        await g.gateway.dispatchTask(g.sessionId, "first question");
        g.model.autoRelease = false;
        const running = g.gateway.dispatchTask(g.sessionId, "second question");
        await g.model.waitBlocked(2);
        const context = gateway.sessions.get(g.sessionId);
        const runningAgentRunId = context.metadata.agentRunId;
        gateway.enqueueQueuedInsertion(g.sessionId, {
          content: "queued into the running run",
          originAgentRunId: runningAgentRunId,
        });
        assert.equal(gateway.queuedInsertionsByAgentRun.has(runningAgentRunId), true, `${startMode}: precondition`);
        // the delete fails before it removes anything: the chat is kept
        const deleteSession = g.chatHistory.deleteSession.bind(g.chatHistory);
        (g.chatHistory as any).deleteSession = () => {
          throw new Error("disk I/O error");
        };
        const mark = updates.length;
        try {
          // stops the running run and waits for it (inserted, it keeps the run's agent run)
          const refused = g.gateway.dispatchTask(g.sessionId, "refused question", { startMode });
          const deletion = g.gateway.deleteChatSession(g.sessionId);
          await assert.rejects(refused, /Session has been deleted/, `${startMode}: refused`);
          await assert.rejects(deletion, /disk I\/O error/, `${startMode}: the delete fails`);
          await running;
        } finally {
          (g.chatHistory as any).deleteSession = deleteSession;
        }
        assert.equal(g.model.calls, 2, `${startMode}: the refused dispatch does not run`);
        assert.equal(context.status, "idle");
        assert.equal(context.lockedProfileId, null, `${startMode}: the profile lock is given back`);
        assert.equal(context.metadata.agentRunId, undefined, `${startMode}: no agent run is kept`);
        assert.equal(context.metadata.agentRunRestartInProgress, undefined, `${startMode}: nor its restart`);
        assert.equal(
          gateway.queuedInsertionsByAgentRun.has(runningAgentRunId),
          false,
          `${startMode}: the agent run is ended with its queued insertions`,
        );
        assert.deepEqual(
          updates
            .slice(mark)
            .map((action) => action.type)
            .filter((type) => type === "DONE" || type === "SESSION_READY" || type === "SESSION_PROFILE_LOCKED"),
          ["DONE", "SESSION_READY"],
          `${startMode}: the window is told the chat stopped`,
        );
        // the chat is kept; its next dispatch locks the profile active now
        gateway.settingsService = quickSettings("other-profile");
        const lockMark = updates.length;
        g.model.autoRelease = true;
        await g.gateway.dispatchTask(g.sessionId, "after the failed delete");
        assert.equal(g.model.calls, 3, `${startMode}: the next dispatch runs`);
        assert.deepEqual(
          updates
            .slice(lockMark)
            .filter((action) => action.type === "SESSION_PROFILE_LOCKED")
            .map((action) => action.lockedProfileId),
          ["other-profile"],
          `${startMode}: with the profile active now`,
        );
        const text = textsOf(g.rows());
        assert.match(text, /after the failed delete[\s\S]*Answer 3 ends\./);
        assert.doesNotMatch(text, /refused question/);
      }
    },
  );

  await runCase(
    "a dispatch that waited while another dispatch of the chat was refused, and is admitted once the delete failed, locks a profile again and runs",
    async () => {
      const g = createGatewayStack();
      const gateway = g.gateway as any;
      gateway.settingsService = quickSettings();
      g.model.autoRelease = true;
      await g.gateway.dispatchTask(g.sessionId, "first question");
      g.model.autoRelease = false;
      const running = g.gateway.dispatchTask(g.sessionId, "second question");
      await g.model.waitBlocked(2);
      const deleteSession = g.chatHistory.deleteSession.bind(g.chatHistory);
      (g.chatHistory as any).deleteSession = () => {
        throw new Error("disk I/O error");
      };
      // the second dispatch waits for the stopped run like the first, and is held until the delete failed
      let deletion: Promise<void> | undefined;
      const waitForRun = gateway.waitForRunCompletionIfAny.bind(gateway);
      gateway.waitForRunCompletionIfAny = async (id: string) => {
        await waitForRun(id);
        await deletion?.catch(() => undefined);
      };
      g.model.autoRelease = true;
      try {
        const refused = g.gateway.dispatchTask(g.sessionId, "refused question"); // stops the running run
        const admitted = g.gateway.dispatchTask(g.sessionId, "admitted question");
        deletion = g.gateway.deleteChatSession(g.sessionId);
        await assert.rejects(refused, /Session has been deleted/);
        await assert.rejects(deletion, /disk I\/O error/);
        await Promise.all([running, admitted]);
      } finally {
        (g.chatHistory as any).deleteSession = deleteSession;
        gateway.waitForRunCompletionIfAny = waitForRun;
      }
      assert.equal(g.model.calls, 3, "the admitted dispatch ran");
      assert.equal(g.maxConcurrentRuns(), 1);
      const text = textsOf(g.rows());
      assert.match(text, /admitted question[\s\S]*Answer 3 ends\./);
      assert.doesNotMatch(text, /refused question/);
      assert.equal(gateway.sessions.get(g.sessionId).lockedProfileId, null, "its run gave the lock back when it ended");
    },
  );

  await runCase(
    "a chat one delete removed stays deleted when another delete of it, started first, fails before or after it, single or in bulk",
    async () => {
      for (const failing of ["single", "bulk"] as const) {
        for (const failsFirst of [true, false]) {
          const label = `the ${failing} delete fails ${failsFirst ? "before" : "after"} the other finishes`;
          const g = createGatewayStack();
          const gateway = g.gateway as any;
          gateway.settingsService = quickSettings();
          const running = g.gateway.dispatchTask(g.sessionId, "first question");
          await g.model.waitBlocked(1);
          const remove = (kind: "single" | "bulk") =>
            kind === "single"
              ? g.gateway.deleteChatSession(g.sessionId)
              : g.gateway.deleteChatSessions([g.sessionId]);
          const agentMethod = failing === "single" ? "deleteChatSession" : "deleteChatSessions";
          const agentDelete = (g.agent as any)[agentMethod];
          (g.agent as any)[agentMethod] = () => {
            throw new Error("disk I/O error");
          };
          // both deletes wait for the run to settle; the one to act second is held there until the other settled
          let failingDelete: Promise<void> | undefined;
          let finishingDelete: Promise<void> | undefined;
          const stopTask = gateway.stopTask.bind(gateway);
          let stopCalls = 0;
          gateway.stopTask = async (...args: unknown[]) => {
            stopCalls += 1;
            const holdFor =
              failsFirst && stopCalls === 2
                ? () => failingDelete
                : !failsFirst && stopCalls === 1
                  ? () => finishingDelete
                  : undefined;
            await stopTask(...args);
            if (holdFor) await holdFor()?.catch(() => undefined);
          };
          try {
            failingDelete = remove(failing);
            finishingDelete = remove(failing === "single" ? "bulk" : "single");
            await assert.rejects(failingDelete, /disk I\/O error/, `${label}: precondition`);
            await finishingDelete;
            await running;
          } finally {
            (g.agent as any)[agentMethod] = agentDelete;
            gateway.stopTask = stopTask;
          }
          assert.equal(stopCalls, 2, `${label}: precondition: each delete waited for the run`);
          assert.equal(g.store.loadChatSessionHeader(g.sessionId), null, `${label}: deleted`);
          assert.throws(
            () => g.gateway.registerSession(g.sessionId),
            /Session has been deleted/,
            `${label}: the chat stays tombstoned`,
          );
          await assert.rejects(
            g.gateway.dispatchTask(g.sessionId, "after the deletes"),
            /Session has been deleted/,
            `${label}: and admits no run`,
          );
          assert.equal(g.model.calls, 1, label);
        }
      }
    },
  );

  await runCase(
    "a delete that fails while a bulk delete of the chat still waits keeps it tombstoned: a send meanwhile is refused, and the bulk delete removes it with no run of it left",
    async () => {
      const g = createGatewayStack();
      const gateway = g.gateway as any;
      gateway.settingsService = quickSettings();
      const other = `${g.sessionId}-other`;
      const runningHere = g.gateway.dispatchTask(g.sessionId, "first question");
      await g.model.waitBlocked(1);
      const runningOther = g.gateway.dispatchTask(other, "other question");
      await g.model.waitBlocked(2);
      // the bulk delete waits for the other chat's run until released
      let releaseOther: () => void = () => {};
      const otherHeld = new Promise<void>((resolve) => {
        releaseOther = resolve;
      });
      const stopTask = gateway.stopTask.bind(gateway);
      gateway.stopTask = async (id: string, ...rest: unknown[]) => {
        await stopTask(id, ...rest);
        if (id === other) await otherHeld;
      };
      const agentDelete = (g.agent as any).deleteChatSession;
      (g.agent as any).deleteChatSession = () => {
        throw new Error("disk I/O error");
      };
      try {
        const single = g.gateway.deleteChatSession(g.sessionId);
        const bulk = g.gateway.deleteChatSessions([g.sessionId, other]);
        await assert.rejects(single, /disk I\/O error/, "precondition: the single delete fails");
        await runningHere;
        g.model.autoRelease = true;
        await assert.rejects(
          g.gateway.dispatchTask(g.sessionId, "sent while the bulk delete waits"),
          /Session has been deleted/,
          "the chat stays tombstoned while the bulk delete is in flight",
        );
        releaseOther();
        await bulk;
        await runningOther;
      } finally {
        releaseOther();
        (g.agent as any).deleteChatSession = agentDelete;
        gateway.stopTask = stopTask;
      }
      assert.equal(g.model.calls, 2, "no run of the chat started");
      for (const id of [g.sessionId, other]) {
        assert.equal(g.store.loadChatSessionHeader(id), null, `${id}: deleted`);
        assert.equal(g.store.loadUiSession(id), null, `${id}: its UI history deleted`);
        assert.equal(gateway.sessions.has(id), false, `${id}: no context left`);
      }
      assert.throws(() => g.gateway.registerSession(g.sessionId), /Session has been deleted/, "stays tombstoned");
    },
  );

  await runCase(
    "a delete that fails keeps the chat with its stopped run ended: no row stays streaming, stored or shown, whether the delete (single or bulk) or a dispatch refused meanwhile stopped the run",
    async () => {
      for (const stopper of ["single delete", "bulk delete", "refused dispatch"] as const) {
        const g = createGatewayStack();
        const gateway = g.gateway as any;
        gateway.settingsService = quickSettings();
        const updates: any[] = [];
        g.gateway.registerTransport({
          id: "streaming-observer",
          type: "other",
          send: () => {},
          emitEvent: () => {},
          sendUIUpdate: (action: any) => {
            if (action?.sessionId === g.sessionId) updates.push(action);
          },
        } as any);
        g.model.autoRelease = true;
        await g.gateway.dispatchTask(g.sessionId, "first question");
        g.model.autoRelease = false;
        const running = g.gateway.dispatchTask(g.sessionId, "second question");
        await g.model.waitBlocked(2);
        const cachedStreaming = (): string[] =>
          ((g.uiHistory as any).sessionsCache[g.sessionId]?.session.messages ?? [])
            .filter((message: any) => message.streaming)
            .map((message: any) => message.id);
        const streamingIds = cachedStreaming();
        assert.ok(streamingIds.length > 0, `${stopper}: precondition: a row streams`);
        // the delete fails before it removes anything: the chat is kept
        const method = stopper === "bulk delete" ? "deleteSessions" : "deleteSession";
        const historyDelete = (g.chatHistory as any)[method];
        (g.chatHistory as any)[method] = () => {
          throw new Error("disk I/O error");
        };
        const mark = updates.length;
        try {
          // a refused dispatch stops the run first, keeping the lock for itself, then waits for it
          const refused =
            stopper === "refused dispatch"
              ? g.gateway.dispatchTask(g.sessionId, "refused question")
              : undefined;
          const deletion =
            stopper === "bulk delete"
              ? g.gateway.deleteChatSessions([g.sessionId])
              : g.gateway.deleteChatSession(g.sessionId);
          if (refused) await assert.rejects(refused, /Session has been deleted/, `${stopper}: precondition: refused`);
          await assert.rejects(deletion, /disk I\/O error/, `${stopper}: precondition: the delete fails`);
          await running;
        } finally {
          (g.chatHistory as any)[method] = historyDelete;
        }
        assert.deepEqual(cachedStreaming(), [], `${stopper}: no row streams in this process's copy`);
        const stored = g.store.loadUiSession(g.sessionId);
        assert.ok(
          stored?.messages.some((message) => String(message.content).includes("Answer 2 begins.")),
          `${stopper}: the stopped run's row is stored`,
        );
        assert.equal(
          stored?.messages.some((message) => message.streaming),
          false,
          `${stopper}: and no stored row streams`,
        );
        const shown = updates.slice(mark);
        assert.ok(
          shown.some(
            (action) =>
              action.type === "UPDATE_MESSAGE" &&
              action.patch?.streaming === false &&
              streamingIds.includes(action.messageId),
          ),
          `${stopper}: the window is told the row stopped streaming`,
        );
        assert.ok(shown.some((action) => action.type === "DONE"), `${stopper}: and that the chat is done`);
      }
    },
  );

  await runCase(
    "deletes of a chat in flight together that all fail, single and bulk, take its tombstone back: the chat is kept and runs again",
    async () => {
      const g = createGatewayStack();
      const gateway = g.gateway as any;
      gateway.settingsService = quickSettings();
      const running = g.gateway.dispatchTask(g.sessionId, "first question");
      await g.model.waitBlocked(1);
      const agentDelete = (g.agent as any).deleteChatSession;
      const agentBulkDelete = (g.agent as any).deleteChatSessions;
      (g.agent as any).deleteChatSession = () => {
        throw new Error("disk I/O error");
      };
      (g.agent as any).deleteChatSessions = () => {
        throw new Error("disk I/O error");
      };
      try {
        const single = g.gateway.deleteChatSession(g.sessionId);
        const bulk = g.gateway.deleteChatSessions([g.sessionId]);
        assert.equal(gateway.deletesInFlightBySessionId.get(g.sessionId), 2, "precondition: both in flight");
        await assert.rejects(single, /disk I\/O error/, "precondition: the single delete fails");
        await assert.rejects(bulk, /disk I\/O error/, "precondition: the bulk delete fails");
        await running;
      } finally {
        (g.agent as any).deleteChatSession = agentDelete;
        (g.agent as any).deleteChatSessions = agentBulkDelete;
      }
      g.gateway.registerSession(g.sessionId);
      g.model.autoRelease = true;
      await g.gateway.dispatchTask(g.sessionId, "after the failed deletes");
      assert.equal(g.model.calls, 2, "the chat runs again");
      assert.match(textsOf(g.rows()), /after the failed deletes/);
    },
  );

  await runCase(
    "a dispatch refused while it waited for a run another caller stopped ends no run itself: the window is told DONE and SESSION_READY, no end of the run is recorded again, and a failed save then still fails the dispatch with its refusal",
    async () => {
      const g = createGatewayStack();
      const gateway = g.gateway as any;
      gateway.settingsService = quickSettings();
      const updates: any[] = [];
      g.gateway.registerTransport({
        id: "refused-observer",
        type: "other",
        send: () => {},
        emitEvent: () => {},
        sendUIUpdate: (action: any) => {
          if (action?.sessionId === g.sessionId) updates.push(action);
        },
      } as any);
      const running = g.gateway.dispatchTask(g.sessionId, "first question");
      await g.model.waitBlocked(1);
      // the delete fails before it removes anything: the chat is kept
      const historyDelete = (g.chatHistory as any).deleteSession;
      (g.chatHistory as any).deleteSession = () => {
        throw new Error("disk I/O error");
      };
      const stopTask = gateway.stopTask.bind(gateway);
      const flush = g.uiHistory.flush;
      let refused: Promise<void> | undefined;
      let mark = 0;
      let eventsMark = 0;
      try {
        // the user stops the run, which is still finishing when the dispatch and the delete come
        void g.gateway.stopTask(g.sessionId);
        mark = updates.length;
        eventsMark = g.events.length;
        // the delete waits for the stopped run, then until the dispatch was refused; saves fail meanwhile
        gateway.stopTask = async (...args: unknown[]) => {
          await stopTask(...args);
          await refused?.catch(() => undefined);
        };
        (g.uiHistory as any).flush = () => {
          throw new Error("disk is full");
        };
        refused = g.gateway.dispatchTask(g.sessionId, "refused question");
        const deletion = g.gateway.deleteChatSession(g.sessionId);
        await assert.rejects(refused, /Session has been deleted/, "the dispatch fails with its refusal");
        (g.uiHistory as any).flush = flush;
        await assert.rejects(deletion, /disk I\/O error/, "precondition: the delete fails");
        await running;
      } finally {
        (g.uiHistory as any).flush = flush;
        (g.chatHistory as any).deleteSession = historyDelete;
        gateway.stopTask = stopTask;
      }
      assert.equal(
        g.events
          .slice(eventsMark)
          .filter((event) => event.sessionId === g.sessionId && event.payload?.type === "done")
          .length,
        0,
        "the user's stop ended the run: the refused dispatch records no end of it again",
      );
      assert.deepEqual(
        updates
          .slice(mark)
          .map((action) => action.type)
          .filter((type) => type === "DONE" || type === "SESSION_READY"),
        ["DONE", "SESSION_READY"],
        "the window that sent it stops waiting",
      );
      g.model.autoRelease = true;
      await g.gateway.dispatchTask(g.sessionId, "after the failed delete");
      assert.equal(g.model.calls, 2, "the chat is kept and runs again");
    },
  );

  await runCase(
    "a dispatch refused once the chat's delete finished tells the window DONE and SESSION_READY, and stores no UI history again",
    async () => {
      const g = createGatewayStack();
      const gateway = g.gateway as any;
      gateway.settingsService = quickSettings();
      const updates: any[] = [];
      g.gateway.registerTransport({
        id: "finished-observer",
        type: "other",
        send: () => {},
        emitEvent: () => {},
        sendUIUpdate: (action: any) => {
          if (action?.sessionId === g.sessionId) updates.push(action);
        },
      } as any);
      g.model.autoRelease = true;
      await g.gateway.dispatchTask(g.sessionId, "first question");
      g.model.autoRelease = false;
      const running = g.gateway.dispatchTask(g.sessionId, "second question");
      await g.model.waitBlocked(2);
      // the dispatch stops the running run, keeping the lock for itself, and is held until the delete finished
      const stopTask = gateway.stopTask.bind(gateway);
      let deletion: Promise<void> | undefined;
      gateway.stopTask = async (id: string, options?: { preserveProfileLock?: boolean }) => {
        await stopTask(id, options);
        if (options?.preserveProfileLock) await deletion?.catch(() => undefined);
      };
      let mark = 0;
      try {
        const refused = g.gateway.dispatchTask(g.sessionId, "refused question");
        deletion = g.gateway.deleteChatSession(g.sessionId);
        mark = updates.length;
        await deletion;
        await assert.rejects(refused, /Session has been deleted/, "precondition: refused");
        await running;
      } finally {
        gateway.stopTask = stopTask;
      }
      assert.deepEqual(
        updates
          .slice(mark)
          .map((action) => action.type)
          .filter((type) => type === "DONE" || type === "SESSION_READY"),
        ["DONE", "SESSION_READY"],
        "the window that sent it stops waiting",
      );
      g.uiHistory.flush();
      assert.equal(g.store.loadUiSession(g.sessionId), null, "no UI history is stored again");
      assert.equal(g.store.loadChatSessionHeader(g.sessionId), null, "nor a transcript");
    },
  );

  await runCase(
    "the events of a chat from the step its delete ends in on are dropped, single or bulk: they store no UI history again",
    async () => {
      for (const kind of ["single", "bulk"] as const) {
        const g = createGatewayStack();
        (g.gateway as any).settingsService = quickSettings();
        g.model.autoRelease = true;
        await g.gateway.dispatchTask(g.sessionId, "first question");
        const method = kind === "single" ? "deleteChatSession" : "deleteChatSessions";
        const agentDelete = (g.agent as any)[method];
        (g.agent as any)[method] = (...args: unknown[]) => {
          agentDelete(...args);
          // a late event of the chat right after its delete (such as a background command's end)
          queueMicrotask(() =>
            (g.gateway as any).broadcast({
              type: "agent:event",
              sessionId: g.sessionId,
              payload: { type: "done" },
            }),
          );
        };
        try {
          await (kind === "single"
            ? g.gateway.deleteChatSession(g.sessionId)
            : g.gateway.deleteChatSessions([g.sessionId]));
          await new Promise<void>((resolve) => setImmediate(resolve));
        } finally {
          (g.agent as any)[method] = agentDelete;
        }
        g.uiHistory.flush();
        assert.equal(g.store.loadUiSession(g.sessionId), null, `${kind}: no UI history is stored again`);
        assert.equal(g.store.loadChatSessionHeader(g.sessionId), null, `${kind}: nor a transcript`);
      }
    },
  );

  await runCase(
    "a run of a chat another GyShell process deleted while it ran is stopped once a save here finds the chat gone: the window is told why, its streaming row stops streaming, it stops waiting, the chat is listed no more, and neither history comes back",
    async () => {
      const g = createGatewayStack();
      const gateway = g.gateway as any;
      gateway.settingsService = quickSettings();
      const updates: any[] = [];
      g.gateway.registerTransport({
        id: "deleted-elsewhere-observer",
        type: "other",
        send: () => {},
        emitEvent: () => {},
        sendUIUpdate: (action: any) => {
          if (action?.sessionId === g.sessionId) updates.push(action);
        },
      } as any);
      g.model.autoRelease = true;
      await g.gateway.dispatchTask(g.sessionId, "first question");
      g.model.autoRelease = false;
      const running = g.gateway.dispatchTask(g.sessionId, "second question");
      await g.model.waitBlocked(2);
      const streamingIds: string[] = ((g.uiHistory as any).sessionsCache[g.sessionId]?.session.messages ?? [])
        .filter((message: any) => message.streaming)
        .map((message: any) => message.id);
      assert.ok(streamingIds.length > 0, "precondition: a row streams");
      const eventsBefore = g.events.length;
      const other = new HistorySqliteStore({ filePath: path.join(g.dir, "history.sqlite3") });
      try {
        other.deleteChatSessions([g.sessionId]);
        other.deleteUiSessions([g.sessionId]);
      } finally {
        other.close();
      }
      const mark = updates.length;
      // a save here (as a long run's or a background command's) finds the UI history gone
      g.uiHistory.flush(g.sessionId);
      assert.equal(g.uiHistory.isSessionDeletedElsewhere(g.sessionId), true, "precondition: found gone");
      await waitFor(() => g.model.blockedCalls().length === 0, "the run to stop");
      await running;
      await waitFor(() => !gateway.sessions.has(g.sessionId), "the chat's context to be dropped");
      assert.equal(g.model.calls, 2, "the run made no further model call");
      assert.equal(g.activeRuns(), 0);
      const message = `Chat ${g.sessionId} was deleted by another running GyShell, so its run here was stopped.`;
      assert.deepEqual(
        chatErrors(g.events.slice(eventsBefore)).map((event) => [event.sessionId, event.payload?.message]),
        [[g.sessionId, message]],
        "the chat is told why, once",
      );
      const ends = updates
        .slice(mark)
        .map((action) =>
          action.type === "UPDATE_MESSAGE" && action.patch?.streaming === false && streamingIds.includes(action.messageId)
            ? "settled"
            : action.type === "ADD_MESSAGE" && action.message?.type === "error"
              ? `error: ${action.message.content}`
              : action.type,
        )
        .filter((type) => type === "settled" || type.startsWith("error") || type === "DONE" || type === "SESSION_READY");
      // the error before SESSION_READY: a window's queue stops on it, and so sends no next item to the deleted chat
      assert.deepEqual(
        ends,
        [...streamingIds.map(() => "settled"), `error: ${message}`, "DONE", "DONE", "SESSION_READY"],
        "the window is told the row stopped streaming, why the run stopped, then that it stopped",
      );
      assert.equal(
        g.gateway.listSessionSummaries().some((summary) => summary.id === g.sessionId),
        false,
        "the chat is listed no more",
      );
      g.uiHistory.flush();
      assert.equal(g.store.loadChatSessionHeader(g.sessionId), null, "the transcript is not stored again");
      assert.equal(g.store.loadUiSession(g.sessionId), null, "nor the UI history");
    },
  );

  await runCase(
    "a run of a chat another GyShell process deleted while it ran shows its rows stopped, why, and that it stopped even while writes of the chat's UI revision fail",
    async () => {
      const g = createGatewayStack();
      const gateway = g.gateway as any;
      gateway.settingsService = quickSettings();
      const updates: any[] = [];
      g.gateway.registerTransport({
        id: "deleted-elsewhere-observer",
        type: "other",
        send: () => {},
        emitEvent: () => {},
        sendUIUpdate: (action: any) => {
          if (action?.sessionId === g.sessionId) updates.push(action);
        },
      } as any);
      g.model.autoRelease = true;
      await g.gateway.dispatchTask(g.sessionId, "first question");
      g.model.autoRelease = false;
      const running = g.gateway.dispatchTask(g.sessionId, "second question");
      await g.model.waitBlocked(2);
      const streamingIds: string[] = ((g.uiHistory as any).sessionsCache[g.sessionId]?.session.messages ?? [])
        .filter((message: any) => message.streaming)
        .map((message: any) => message.id);
      assert.ok(streamingIds.length > 0, "precondition: a row streams");
      const other = new HistorySqliteStore({ filePath: path.join(g.dir, "history.sqlite3") });
      try {
        other.deleteChatSessions([g.sessionId]);
        other.deleteUiSessions([g.sessionId]);
      } finally {
        other.close();
      }
      g.uiHistory.flush(g.sessionId);
      assert.equal(g.uiHistory.isSessionDeletedElsewhere(g.sessionId), true, "precondition: found gone");
      // from now on a write of the chat's UI revision fails, as while the other process holds the write lock past the
      // busy timeout: the chat has no cached copy here, so such a write would be made at once for each UI update
      const updateRevision = (g.store as any).updateUiSessionRevision.bind(g.store);
      let revisionWrites = 0;
      (g.store as any).updateUiSessionRevision = (sessionId: string, ...rest: unknown[]) => {
        if (sessionId === g.sessionId) {
          revisionWrites += 1;
          throw new Error("database is locked");
        }
        return updateRevision(sessionId, ...rest);
      };
      const mark = updates.length;
      await waitFor(() => g.model.blockedCalls().length === 0, "the run to stop");
      await running;
      await waitFor(() => !gateway.sessions.has(g.sessionId), "the chat's context to be dropped");
      assert.equal(revisionWrites, 0, "no write of the deleted chat's UI revision is made");
      assert.equal(g.model.calls, 2, "the run made no further model call");
      assert.equal(g.activeRuns(), 0);
      const message = `Chat ${g.sessionId} was deleted by another running GyShell, so its run here was stopped.`;
      const shown = updates.slice(mark);
      const ends = shown
        .map((action) =>
          action.type === "UPDATE_MESSAGE" && action.patch?.streaming === false && streamingIds.includes(action.messageId)
            ? "settled"
            : action.type === "ADD_MESSAGE" && action.message?.type === "error"
              ? `error: ${action.message.content}`
              : action.type,
        )
        .filter((type) => type === "settled" || type.startsWith("error") || type === "DONE" || type === "SESSION_READY");
      assert.deepEqual(
        ends,
        [...streamingIds.map(() => "settled"), `error: ${message}`, "DONE", "DONE", "SESSION_READY"],
        "the window is told the row stopped streaming, why the run stopped, then that it stopped",
      );
      for (const id of streamingIds) {
        assert.equal(
          shown.filter(
            (action) =>
              action.type === "UPDATE_MESSAGE" && action.messageId === id && action.patch?.streaming === false,
          ).length,
          1,
          `row ${id} is settled once`,
        );
      }
      assert.equal(
        g.gateway.listSessionSummaries().some((summary) => summary.id === g.sessionId),
        false,
        "the chat is listed no more",
      );
      (g.store as any).updateUiSessionRevision = updateRevision;
      g.uiHistory.flush();
      assert.equal(g.store.loadChatSessionHeader(g.sessionId), null, "the transcript is not stored again");
      assert.equal(g.store.loadUiSession(g.sessionId), null, "nor the UI history");
    },
  );

  await runCase(
    "a run of a chat another GyShell process deleted while it ran is stopped even when a transport fails to tell the window why",
    async () => {
      const g = createGatewayStack();
      const gateway = g.gateway as any;
      gateway.settingsService = quickSettings();
      const updates: any[] = [];
      let failNext = false;
      let failedSends = 0;
      g.gateway.registerTransport({
        id: "deleted-elsewhere-failing-transport",
        type: "other",
        send: () => {},
        emitEvent: () => {},
        sendUIUpdate: (action: any) => {
          if (action?.sessionId !== g.sessionId) return;
          if (failNext) {
            failNext = false;
            failedSends += 1;
            throw new Error("transport closed");
          }
          updates.push(action);
        },
      } as any);
      g.model.autoRelease = true;
      await g.gateway.dispatchTask(g.sessionId, "first question");
      g.model.autoRelease = false;
      const running = g.gateway.dispatchTask(g.sessionId, "second question");
      await g.model.waitBlocked(2);
      const other = new HistorySqliteStore({ filePath: path.join(g.dir, "history.sqlite3") });
      try {
        other.deleteChatSessions([g.sessionId]);
        other.deleteUiSessions([g.sessionId]);
      } finally {
        other.close();
      }
      const errors: string[] = [];
      const consoleError = console.error;
      console.error = (...args: unknown[]) => {
        errors.push(args.map((arg) => (arg instanceof Error ? arg.message : String(arg))).join(" "));
      };
      try {
        g.uiHistory.flush(g.sessionId);
        assert.equal(g.uiHistory.isSessionDeletedElsewhere(g.sessionId), true, "precondition: found gone");
        // the first UI update after the finding is the first of those telling the window why the run stops
        failNext = true;
        const mark = updates.length;
        await waitFor(() => g.model.blockedCalls().length === 0, "the run to stop");
        await running;
        await waitFor(() => !gateway.sessions.has(g.sessionId), "the chat's context to be dropped");
        assert.equal(failedSends, 1, "precondition: telling the window why failed");
        assert.equal(
          updates.slice(mark).some((action) => action.type === "ADD_MESSAGE" && action.message?.type === "error"),
          false,
          "precondition: no error reached the window",
        );
        assert.deepEqual(
          errors.filter((line) =>
            line.includes(`Failed while telling the chat ${g.sessionId} another GyShell deleted why its run stops`),
          ),
          [
            `[GatewayService] Failed while telling the chat ${g.sessionId} another GyShell deleted why its run stops: transport closed`,
          ],
          "the failure is logged",
        );
        assert.equal(g.model.calls, 2, "the run made no further model call");
        assert.equal(g.activeRuns(), 0);
        const ends = updates
          .slice(mark)
          .map((action) => action.type)
          .filter((type) => type === "DONE" || type === "SESSION_READY");
        // the failed message's own DONE is lost with it; the stop's DONE and SESSION_READY remain
        assert.deepEqual(ends, ["DONE", "SESSION_READY"], "the window stops waiting, told once");
      } finally {
        console.error = consoleError;
      }
      assert.equal(
        g.gateway.listSessionSummaries().some((summary) => summary.id === g.sessionId),
        false,
        "the chat is listed no more",
      );
      g.uiHistory.flush();
      assert.equal(g.store.loadChatSessionHeader(g.sessionId), null, "the transcript is not stored again");
      assert.equal(g.store.loadUiSession(g.sessionId), null, "nor the UI history");
    },
  );

  await runCase(
    "a refused run of a chat whose transcript another GyShell process deleted, sent into a run it stops, shows the rows that run left streaming as stopped, then why, then that the chat stopped",
    async () => {
      const g = createGatewayStack();
      const gateway = g.gateway as any;
      gateway.settingsService = quickSettings();
      const updates: any[] = [];
      g.gateway.registerTransport({
        id: "refused-insert-observer",
        type: "other",
        send: () => {},
        emitEvent: () => {},
        sendUIUpdate: (action: any) => {
          if (action?.sessionId === g.sessionId) updates.push(action);
        },
      } as any);
      g.model.autoRelease = true;
      await g.gateway.dispatchTask(g.sessionId, "first question");
      g.model.autoRelease = false;
      const running = g.gateway.dispatchTask(g.sessionId, "second question");
      await g.model.waitBlocked(2);
      // the other process deletes the transcript only, so far: no save here finds it, the run goes on
      const other = new HistorySqliteStore({ filePath: path.join(g.dir, "history.sqlite3") });
      try {
        other.deleteChatSessions([g.sessionId]);
      } finally {
        other.close();
      }
      // the streaming rows of the copy the refusal drops, read as it drops it
      let noted: string[] | null = null;
      let refusalFlagged = false;
      const forget = g.uiHistory.forgetSessionDeletedElsewhere.bind(g.uiHistory);
      (g.uiHistory as any).forgetSessionDeletedElsewhere = (
        sessionId: string,
        options?: { runRefused?: boolean },
      ) => {
        if (sessionId === g.sessionId && noted === null) {
          noted = ((g.uiHistory as any).sessionsCache[sessionId]?.session.messages ?? [])
            .filter((message: any) => message.streaming)
            .map((message: any) => message.id);
          refusalFlagged = options?.runRefused === true;
        }
        return forget(sessionId, options);
      };
      const eventsBefore = g.events.length;
      const mark = updates.length;
      // a dispatch into a running chat stops its run keeping the profile lock (inserted also keeps the agent run), so
      // no end of that run is recorded and its rows stay streaming; this dispatch's own run is then refused
      await g.gateway.dispatchTask(g.sessionId, "inserted question", { startMode: "inserted" });
      await running;
      await waitFor(() => !gateway.sessions.has(g.sessionId), "the chat's context to be dropped");
      const streamingIds: string[] = noted ?? [];
      assert.ok(streamingIds.length > 0, "precondition: the refusal drops a copy with a streaming row");
      assert.equal(refusalFlagged, true, "precondition: the refusal forgets the chat");
      assert.equal(g.model.calls, 2, "the refused run calls no model");
      assert.equal(g.activeRuns(), 0);
      const message = `Chat ${g.sessionId} was deleted by another running GyShell, so it cannot run.`;
      assert.deepEqual(
        chatErrors(g.events.slice(eventsBefore)).map((event) => [event.sessionId, event.payload?.message]),
        [[g.sessionId, message]],
        "the chat is told why, once",
      );
      const ends = updates
        .slice(mark)
        .map((action) =>
          action.type === "UPDATE_MESSAGE" && action.patch?.streaming === false && streamingIds.includes(action.messageId)
            ? "settled"
            : action.type === "ADD_MESSAGE" && action.message?.type === "error"
              ? `error: ${action.message.content}`
              : action.type,
        )
        .filter((type) => type === "settled" || type.startsWith("error") || type === "DONE" || type === "SESSION_READY");
      assert.deepEqual(
        ends.slice(0, streamingIds.length + 1),
        [...streamingIds.map(() => "settled"), `error: ${message}`],
        "the window is told the rows stopped streaming, then why",
      );
      assert.deepEqual(ends.slice(-2), ["DONE", "SESSION_READY"], "then that the chat stopped");
      for (const id of streamingIds) {
        assert.equal(
          updates
            .slice(mark)
            .filter(
              (action) =>
                action.type === "UPDATE_MESSAGE" && action.messageId === id && action.patch?.streaming === false,
            ).length,
          1,
          `row ${id} is settled once`,
        );
      }
      assert.equal(ends.filter((type) => type === "SESSION_READY").length, 1, "told once");
      // its UI history is still stored (the transcript only is deleted, so far): a page read of it carries the newest
      // revision the window got (kept in memory, not stored), else the window would drop the page as stale
      const lastRevision = updates[updates.length - 1]?.uiRevision;
      assert.ok(typeof lastRevision === "number" && lastRevision > 0, "precondition: the window got a revision");
      assert.equal(g.uiHistory.getMessagePage(g.sessionId)?.uiRevision, lastRevision, "a page read is not stale");
      assert.equal(
        g.uiHistory.getMessageGeometryIndex(g.sessionId)?.uiRevision,
        lastRevision,
        "nor a read of its row geometry",
      );
      g.uiHistory.flush();
      assert.equal(g.store.loadChatSessionHeader(g.sessionId), null, "the transcript is not stored again");
    },
  );

  await runCase(
    "a run whose deleted-chat check cannot read the transcript fails with that error, and the chat is told why",
    async () => {
      const a = createAgentStack();
      a.model.autoRelease = true;
      // the run save stores the transcript: the chat is noted as found stored, so the check reads its summary
      await a.run("first question");
      const getSessionSummary = a.chatHistory.getSessionSummary;
      (a.chatHistory as any).getSessionSummary = () => {
        throw new Error("disk I/O error");
      };
      const eventsBefore = a.events.length;
      try {
        await assert.rejects(a.run("second question"), /disk I\/O error/);
      } finally {
        (a.chatHistory as any).getSessionSummary = getSessionSummary;
      }
      assert.equal(a.model.calls, 1, "the model is not called");
      assert.deepEqual(
        chatErrors(a.events.slice(eventsBefore)).map((event) => event.message),
        ["disk I/O error"],
        "the chat is told why",
      );
      assert.equal(a.activeRuns(), 0);
      assert.equal(a.claims().size, 0);
    },
  );

  await runCase(
    "R3: a branch right after Stop waits for the abort save and includes the stopped turn",
    async () => {
      const g = createGatewayStack();
      g.model.autoRelease = true;
      await g.gateway.dispatchTask(g.sessionId, "first question");
      g.model.autoRelease = false;
      const second = g.gateway.dispatchTask(g.sessionId, "second question");
      await g.model.waitBlocked(2);
      const secondInputId = userInputMessageId(g.events, "second question");
      await g.gateway.stopTask(g.sessionId);
      assert.equal(g.activeRuns(), 1);
      const branch = await g.gateway.branchSessionFromMessage(g.sessionId, secondInputId);
      await second;
      assert.equal(branch.ok, true, branch.reason);
      assert.equal(g.seenAt.branchFromMessage[0].activeRuns, 0);
      const branchText = textsOf(g.rows(branch.sessionId));
      assert.match(branchText, /first question[\s\S]*second question/);
    },
  );

  await runCase(
    "R3: a branch refuses when a dispatch started while it waited",
    async () => {
      const g = createGatewayStack();
      g.model.autoRelease = true;
      await g.gateway.dispatchTask(g.sessionId, "first question");
      g.model.autoRelease = false;
      const second = g.gateway.dispatchTask(g.sessionId, "second question");
      await g.model.waitBlocked(2);
      const firstAnswer = g.rowId("Answer 1 ends.", "ai");
      await g.gateway.stopTask(g.sessionId);
      const third = g.gateway.dispatchTask(g.sessionId, "third question");
      const branch = await g.gateway.branchSessionFromMessage(g.sessionId, firstAnswer);
      assert.deepEqual(branch, {
        ok: false,
        reason: "Cannot branch a session while it is running.",
      });
      assert.equal(g.seenAt.branchFromMessage.length, 0);
      await g.gateway.stopTask(g.sessionId, { waitForCompletion: true });
      await Promise.all([second, third]);
    },
  );

  await runCase(
    "R4: three quick dispatches never run two runs of one session at once; the last one wins",
    async () => {
      const g = createGatewayStack();
      const first = g.gateway.dispatchTask(g.sessionId, "question A");
      await g.model.waitBlocked(1);
      const mark = warnings.length;
      const second = g.gateway.dispatchTask(g.sessionId, "question B"); // stops A and waits for it
      const third = g.gateway.dispatchTask(g.sessionId, "question C"); // finds A finishing and waits too
      await waitFor(
        () => g.runCalls() === 3 && g.activeRuns() === 1 && g.model.blockedCalls().length === 1,
        "the last run to reach its model call",
        3000,
      );
      g.model.release(g.model.blockedCalls()[0]);
      await Promise.all([first, second, third]);
      assert.equal(g.maxConcurrentRuns(), 1);
      assert.equal(g.runCalls(), 3);
      const text = textsOf(g.rows());
      assert.match(text, /question C[\s\S]*Answer \d ends\./);
      assert.doesNotMatch(text, /question A[\s\S]*Answer 1 ends\./);
      assert.deepEqual(warnedSince(mark, /Dropped/), []);
    },
  );

  await runCase(
    "R4: a dispatch that resumes after a newer dispatch started a run stops that run too, and ends its agent run",
    async () => {
      // Waiters resume in arrival order today, so the dispatch that stopped a run starts first. Holding its resumption
      // until a newer dispatch's run is at its model call pins the re-check that does not rely on that order.
      const g = createGatewayStack();
      const gateway = g.gateway as any;
      g.model.autoRelease = true;
      await g.gateway.dispatchTask(g.sessionId, "first question");
      g.model.autoRelease = false;
      const first = g.gateway.dispatchTask(g.sessionId, "question A");
      await g.model.waitBlocked(2);
      const stopTask = gateway.stopTask.bind(gateway);
      let held = false;
      let newerAgentRunId = "";
      gateway.stopTask = async (...args: unknown[]) => {
        await stopTask(...args);
        if (held) return;
        held = true;
        await waitFor(
          () => g.runCalls() === 3 && g.model.blockedCalls().length === 1,
          "the newer dispatch's run to reach its model call",
        );
        newerAgentRunId = gateway.sessions.get(g.sessionId).metadata.agentRunId;
        gateway.enqueueQueuedInsertion(g.sessionId, {
          content: "queued into the newer run",
          originAgentRunId: newerAgentRunId,
        });
        assert.equal(gateway.peekQueuedInsertions(g.sessionId, newerAgentRunId).length, 1);
      };
      const inserted = g.gateway.dispatchTask(g.sessionId, "question B", { startMode: "inserted" });
      const newer = g.gateway.dispatchTask(g.sessionId, "question C");
      await waitFor(() => g.runCalls() === 4, "the inserted dispatch's run", 3000);
      g.model.autoRelease = true;
      g.model.blockedCalls().forEach((call) => g.model.release(call));
      await Promise.all([first, inserted, newer]);
      assert.equal(g.maxConcurrentRuns(), 1, "two runs of one session never overlap");
      assert.ok(newerAgentRunId);
      // peek hides a dead agent run's queue; the stored queue itself must be gone, not left behind
      assert.equal(
        gateway.queuedInsertionsByAgentRun.has(newerAgentRunId),
        false,
        "the newer run it stopped is ended with its queued insertions",
      );
      assert.match(textsOf(g.rows()), /question B[\s\S]*Answer 4 ends\./);
    },
  );
};

run()
  .then(() => process.exit(0))
  .catch((error) => {
    process.stderr.write(`${error?.stack || error}\n`);
    process.stderr.write(`warnings:\n${warnings.slice(-20).join("\n")}\n`);
    process.exit(1);
  });
