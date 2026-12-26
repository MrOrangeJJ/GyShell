import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  AIMessage,
  HumanMessage,
  mapChatMessagesToStoredMessages,
  SystemMessage,
  ToolMessage,
  type BaseMessage,
} from "@langchain/core/messages";
import { AgentService_v2 } from "./AgentService_v2";
import { invokeMainModelWithContextRecovery } from "./agent/graph/nodes/mainModelTurn";
import { resolveCompactionPlan } from "./AgentHelper/utils/compaction_plan";
import { buildZeroRetentionRecoveryCapsule } from "./agent/compaction/zeroRetentionCapsule";
import { resolveZeroRetentionReadProgress } from "./agent/compaction/zeroRetentionReading";
import { isZeroRetentionRecoveryOnlyTail } from "./agent/compaction/zeroRetentionReading";
import { buildCompactionCandidate } from "./agent/compaction/compactionCandidate";
import { getNextMainRequestMaxTokens } from "./agent/modelBindings";
import type { AgentRunScope } from "./agent/run/runScope";
import { ChatHistoryService } from "./ChatHistoryService";
import { PassChatTempExportService } from "./PassChatTempExportService";
import { UIHistoryService } from "./UIHistoryService";
import { TokenManager } from "./AgentHelper/TokenManager";
import {
  PASS_CHAT_HISTORY_TAG,
  USER_INSERTED_INPUT_TAG,
  USER_INPUT_TAG,
  WHAT_HAVE_DONE_IN_THE_PAST_TAG,
} from "./AgentHelper/prompts";
import {
  buildDynamicRequestHistory,
  prepareModelInputMessagesForInvocation,
} from "./AgentHelper/utils/model_messages";
import { buildDeterministicCompactionDigest } from "./AgentHelper/utils/deterministic_compaction_digest";
import { isCompactionPlanWithinBudget } from "./AgentHelper/utils/compaction_plan";
import { sanitizeCompressionAfterRollback } from "./AgentHelper/utils/history_compression_maintenance";
import { invokeWithRetry } from "./AgentHelper/utils/runtime";
import { isContextWindowExceededError } from "./llmCore/error_predicates";
import { MAX_LINE_LENGTH, readTextFile } from "./AgentHelper/tools/read_tools";
import { HistorySqliteStore } from "./history/HistorySqliteStore";
import type { ModelRole } from "@gyshell/shared";
import type { ModelDefinition } from "../types";
import { createBuiltinProviderRegistry } from "./model/adapters";
import {
  createModelCallGate,
  type ModelCallGate,
  type ModelRoleBinding,
  type RoleEfforts,
} from "./model/callGate";
import type { TargetIdentity } from "./model/contracts";
import {
  SIDECAR_SCHEMA_VERSION,
  computeReplayKey,
  messageContentHash,
  type NativeSidecarRecord,
} from "./model/nativeSidecar";
import {
  computePrefixDigests,
  prepareForTarget,
} from "./model/prepareForTarget";
import {
  resolveTargetIdentity,
  snapshotModelDefinition,
} from "./model/registry";
import { GY_TURN_META_KEY } from "./model/turnMeta";
import { createGlobalMemoryMessage } from "./AgentHelper/utils/global_memory_message";

const runCase = async (
  name: string,
  fn: () => Promise<void> | void,
): Promise<void> => {
  await fn();
  console.log(`PASS ${name}`);
};

class FakeTerminalService {
  createdLocalTerminals = 0;
  private localTerminalId: string;

  constructor(
    private hasLocalTerminal: boolean = true,
    localTerminalId: string = "local-main",
  ) {
    this.localTerminalId = localTerminalId;
  }

  getDisplayTerminals(): any[] {
    if (!this.hasLocalTerminal) return [];
    return [
      {
        id: this.localTerminalId,
        title: "Local",
        type: "local",
        capabilities: { supportsFilesystem: true },
      },
    ];
  }

  getTerminalRuntimeSnapshot(): any {
    return this.hasLocalTerminal ? { canUseFilesystem: true } : null;
  }

  async createTerminal(config: any): Promise<any> {
    this.hasLocalTerminal = true;
    this.createdLocalTerminals += 1;
    this.localTerminalId = String(config.id);
    return {
      ...config,
      type: "local",
      capabilities: { supportsFilesystem: true },
    };
  }
}

const makeId = (id: string): Record<string, unknown> => ({
  _gyshellMessageId: id,
});

const makeUser = (id: string, content: string): HumanMessage =>
  new HumanMessage({
    content: `${USER_INPUT_TAG}${content}`,
    additional_kwargs: makeId(id),
  });

const makeAssistant = (id: string, content: string): AIMessage =>
  new AIMessage({
    content,
    additional_kwargs: makeId(id),
  });

const makeTool = (id: string, content: string): ToolMessage =>
  new ToolMessage({
    content,
    name: "exec_command",
    tool_call_id: `call-${id}`,
    additional_kwargs: makeId(id),
  } as any);

const makePrunedTool = (id: string, content: string): ToolMessage =>
  new ToolMessage({
    content,
    name: "exec_command",
    tool_call_id: `call-${id}`,
    additional_kwargs: {
      ...makeId(id),
      [TokenManager.PRUNE_FLAG_KEY]: true,
    },
  } as any);

const unwrapZeroRetentionExport = (wrapped: string): string => {
  const logicalLines: string[] = [];
  let pendingLogicalLine: string[] = [];
  let expectedPart = 0;
  let expectedParts = 0;

  const flushPending = (): void => {
    if (pendingLogicalLine.length === 0) return;
    assert.equal(expectedPart, expectedParts);
    logicalLines.push(pendingLogicalLine.join(""));
    pendingLogicalLine = [];
    expectedPart = 0;
    expectedParts = 0;
  };

  for (const line of wrapped.split("\n")) {
    const chunk = line.match(
      /^\[\[GYSHELL-WRAPPED-LINE-V1 logical=(\d+) part=(\d+)\/(\d+)\]\] (.*)$/,
    );
    if (!chunk) {
      flushPending();
      logicalLines.push(
        line.startsWith("[[GYSHELL-LITERAL-LINE-V1]]")
          ? line.slice("[[GYSHELL-LITERAL-LINE-V1]]".length)
          : line,
      );
      continue;
    }

    const part = Number(chunk[2]);
    const parts = Number(chunk[3]);
    if (part === 1) {
      flushPending();
      expectedParts = parts;
    }
    assert.equal(part, expectedPart + 1);
    assert.equal(parts, expectedParts);
    expectedPart = part;
    pendingLogicalLine.push(chunk[4]);
  }
  flushPending();
  return logicalLines.join("\n");
};

const makeMessages = (): BaseMessage[] => [
  new SystemMessage({
    content: "System instruction",
    additional_kwargs: makeId("backend-system"),
  }),
  makeUser("backend-user-1", "first historical request"),
  makeAssistant("backend-assistant-1", "first historical answer"),
  makeTool(
    "backend-tool-1",
    `command output head\n${"x".repeat(4_000)}\ncommand output tail`,
  ),
  makeUser("backend-user-2", "second historical request"),
  makeAssistant("backend-assistant-2", "second historical answer"),
  makeUser("backend-user-3", "third protected request"),
  makeAssistant("backend-assistant-3", "third protected answer"),
  makeUser("backend-user-4", "fourth protected request"),
];

const seedUiHistory = (
  uiHistory: UIHistoryService,
  options?: { omitProtectedAnchor?: boolean },
): void => {
  const sessionId = "session-1";
  uiHistory.recordEvent(sessionId, {
    type: "user_input",
    content: "first historical request",
    messageId: "backend-user-1",
  } as any);
  uiHistory.recordEvent(sessionId, {
    type: "say",
    content: "first historical answer",
    messageId: "backend-assistant-1",
  } as any);
  uiHistory.recordEvent(sessionId, {
    type: "command_started",
    command: "npm test",
    commandId: "cmd-1",
    messageId: "backend-tool-1",
  } as any);
  uiHistory.recordEvent(sessionId, {
    type: "command_finished",
    commandId: "cmd-1",
    exitCode: 0,
    outputDelta: "command output tail",
    messageId: "backend-tool-1",
  } as any);
  uiHistory.recordEvent(sessionId, {
    type: "user_input",
    content: "second historical request",
    messageId: "backend-user-2",
  } as any);
  uiHistory.recordEvent(sessionId, {
    type: "say",
    content: "second historical answer",
    messageId: "backend-assistant-2",
  } as any);

  if (!options?.omitProtectedAnchor) {
    uiHistory.recordEvent(sessionId, {
      type: "user_input",
      content: "third protected request",
      messageId: "backend-user-3",
    } as any);
  }
  uiHistory.recordEvent(sessionId, {
    type: "say",
    content: "third protected answer",
    messageId: "backend-assistant-3",
  } as any);
  uiHistory.recordEvent(sessionId, {
    type: "user_input",
    content: "fourth protected request",
    messageId: "backend-user-4",
  } as any);
  uiHistory.flush(sessionId);
  uiHistory.renameSession(sessionId, "Fallback Session");
};

const createAgentHarness = (options?: {
  hasLocalTerminal?: boolean;
  localTerminalId?: string;
  omitProtectedAnchor?: boolean;
}): {
  agent: AgentService_v2;
  terminalService: FakeTerminalService;
  chatHistory: ChatHistoryService;
  tempDir: string;
  events: any[];
  cleanup: () => void;
} => {
  const tempDir = fs.mkdtempSync(
    path.join(os.tmpdir(), "gyshell-compaction-fallback-"),
  );
  const store = new HistorySqliteStore({
    filePath: path.join(tempDir, "history.sqlite3"),
  });
  const chatHistory = new ChatHistoryService({ store });
  const uiHistory = new UIHistoryService({ store });
  seedUiHistory(uiHistory, {
    omitProtectedAnchor: options?.omitProtectedAnchor,
  });

  const terminalService = new FakeTerminalService(
    options?.hasLocalTerminal !== false,
    options?.localTerminalId,
  );

  const agent = new AgentService_v2(
    terminalService as any,
    {} as any,
    { getActiveTools: () => [] } as any,
    { getEnabledSkills: async () => [] } as any,
    { getMemorySnapshot: async () => ({ enabled: false, content: "" }) } as any,
    uiHistory,
    chatHistory,
  );
  (agent as any).core.passChat.exportService = new PassChatTempExportService({
    baseDir: path.join(tempDir, "pass-chat-exports"),
    maxFiles: 20,
  });
  (agent as any).core.fallbackExports.exportService =
    new PassChatTempExportService({
      baseDir: path.join(tempDir, "fallback-compaction-history"),
      maxFiles: null,
      groupBySession: true,
    });
  const events: any[] = [];
  agent.setEventPublisher((_sessionId, event) => {
    events.push(event);
  });

  return {
    agent,
    terminalService,
    chatHistory,
    tempDir,
    events,
    cleanup: () => {
      store.close();
      fs.rmSync(tempDir, { recursive: true, force: true });
    },
  };
};

const runFallbackCompaction = async (
  agent: AgentService_v2,
  messages: BaseMessage[],
  mode: "throw" | "empty" = "throw",
): Promise<{ changed: boolean; messages: BaseMessage[] }> => {
  (agent as any).core.decisions.getCompactionModelDecision = async () => {
    if (mode === "empty") return { summary: "" };
    throw new Error("compaction input exceeded context");
  };
  return await (agent as any).core.compactor.tryCompactHistory(
    "session-1",
    messages,
    undefined,
  );
};

const forceOrdinaryCompactionFailure = (agent: AgentService_v2): void => {
  (agent as any).core.decisions.getCompactionModelDecision = async () => {
    throw new Error("ordinary compaction unavailable");
  };
  (agent as any).core.fallbackSummary.buildDeterministicFallbackSummary = async () => {
    throw new Error("deterministic emergency unavailable");
  };
};

await runCase("legacy token estimation contract remains exact", () => {
  const toolCall = new AIMessage({
    content: "",
    tool_calls: [
      {
        id: "large-command",
        name: "exec_command",
        args: { cmd: `printf %s ${"A".repeat(120_000)}` },
      },
    ],
  });
  assert.equal(TokenManager.estimate("x".repeat(40_003)), 10_001);
  assert.equal(TokenManager.estimate("界".repeat(16_000)), 4_000);
  assert.equal(TokenManager.estimateMessages([toolCall]), 0);
  assert.equal(TokenManager.isOverflow(70_000, 80_000), false);
  assert.equal(TokenManager.isOverflow(70_001, 80_000), true);
});

await runCase(
  "token estimation excludes typed image_url parts without changing text estimation",
  () => {
    const textPart = { type: "text" as const, text: "x".repeat(4_000) };
    const textOnly = new HumanMessage({ content: [textPart] as any });
    const withLargeImage = new HumanMessage({
      content: [
        textPart,
        {
          type: "image_url",
          image_url: {
            url: `data:image/png;base64,${"A".repeat(1_000_000)}`,
          },
        },
      ] as any,
    });

    assert.equal(
      TokenManager.estimateMessages([withLargeImage]),
      TokenManager.estimateMessages([textOnly]),
    );
    assert.equal(
      TokenManager.estimateMessages([
        new HumanMessage("data:image/png;base64," + "A".repeat(4_000)),
      ]),
      TokenManager.estimate("data:image/png;base64," + "A".repeat(4_000)),
      "plain text that happens to contain a data URI must keep the legacy estimator",
    );
  },
);

await runCase(
  "context overflow classification is high-confidence and skips generic retry",
  async () => {
    const positives = [
      { status: 400, error: { code: "context_length_exceeded" } },
      {
        error: {
          metadata: {
            raw: JSON.stringify({
              error: { type: "context_window_exceeded" },
            }),
          },
        },
      },
      { errors: [{ code: "input_too_long" }] },
      new Error(
        "This endpoint's maximum context length is 262144 tokens. However, you requested about 1536517 tokens.",
      ),
      { message: "Your input exceeds the context window of this model." },
      { response: { data: { message: "Prompt is too long: 9001 tokens" } } },
    ];
    const negatives = [
      { status: 400 },
      { status: 413, type: "invalid_request_error" },
      { status: 400, error: { message: "Invalid tool schema" } },
      { status: 400, message: "max_tokens must be at least 1" },
      { status: 429, message: "Too many requests" },
      { response_metadata: { finish_reason: "length" } },
    ];

    positives.forEach((error) =>
      assert.equal(isContextWindowExceededError(error), true),
    );
    negatives.forEach((error) =>
      assert.equal(isContextWindowExceededError(error), false),
    );

    let attempts = 0;
    await assert.rejects(
      () =>
        invokeWithRetry(
          async () => {
            attempts += 1;
            throw positives[0];
          },
          4,
          [0, 0, 0, 0],
        ),
      (error) => error === positives[0],
    );
    assert.equal(attempts, 1);
  },
);

await runCase(
  "main-request limits ignore the compaction model and switch after first-turn thinking",
  () => {
    const binding = {
      globalMaxTokens: 240_000,
      thinkingMaxTokens: 80_000,
      compactionMaxTokens: 16_000,
    };
    assert.equal(
      getNextMainRequestMaxTokens(binding, {
        firstTurnThinkingModelEnabled: false,
        modelRequestPassCount: 0,
      }),
      240_000,
    );
    assert.equal(
      getNextMainRequestMaxTokens(binding, {
        firstTurnThinkingModelEnabled: true,
        modelRequestPassCount: 0,
      }),
      80_000,
    );
    assert.equal(
      getNextMainRequestMaxTokens(binding, {
        firstTurnThinkingModelEnabled: true,
        modelRequestPassCount: 1,
      }),
      240_000,
    );
  },
);

await runCase(
  "provider context overflow compacts once and retries the main request once",
  async () => {
    const { agent, cleanup } = createAgentHarness();
    try {
      const trace: string[] = [];
      const contextError = {
        status: 400,
        error: { code: "context_length_exceeded" },
      };
      const compactedMarker = new HumanMessage({
        content: `${WHAT_HAVE_DONE_IN_THE_PAST_TAG}provider recovery`,
        additional_kwargs: {
          _gyshellMessageId: "provider-recovery-marker",
          [TokenManager.LAST_COMPACTION_FLAG_KEY]: true,
        },
      });
      (agent as any).core.compactor.tryCompactHistory = async (
        _sessionId: string,
        messages: BaseMessage[],
      ) => {
        trace.push("compact");
        return { changed: true, messages: [...messages, compactedMarker] };
      };

      let requests = 0;
      const result = await invokeMainModelWithContextRecovery((agent as any).core, {
        sessionId: "session-1",
        historyMessages: makeMessages(),
        modelSupportsImage: true,
        maxTokens: 80_000,
        canRecover: () => true,
        request: async (messages: BaseMessage[]) => {
          requests += 1;
          trace.push(
            messages.some((message) =>
              TokenManager.hasLastCompactionFlag(message),
            )
              ? "request-compacted"
              : "request-original",
          );
          if (requests === 1) throw contextError;
          return "accepted";
        },
      });

      assert.deepEqual(trace, [
        "request-original",
        "compact",
        "request-compacted",
      ]);
      assert.equal(result.response, "accepted");
      assert.ok(result.historyMessages.includes(compactedMarker));
    } finally {
      cleanup();
    }
  },
);

await runCase(
  "main-request context recovery is bounded and ignores unrelated 400 errors",
  async () => {
    const { agent, cleanup } = createAgentHarness();
    try {
      const contextError = {
        status: 400,
        error: { code: "context_length_exceeded" },
      };
      const secondContextError = {
        status: 400,
        message: "Your input exceeds the context window of this model.",
      };
      let compactions = 0;
      (agent as any).core.compactor.tryCompactHistory = async (
        _sessionId: string,
        messages: BaseMessage[],
      ) => {
        compactions += 1;
        const marker = new HumanMessage({
          content: `${WHAT_HAVE_DONE_IN_THE_PAST_TAG}bounded recovery`,
          additional_kwargs: {
            [TokenManager.LAST_COMPACTION_FLAG_KEY]: true,
          },
        });
        return { changed: true, messages: [...messages, marker] };
      };

      let requests = 0;
      await assert.rejects(
        () =>
          invokeMainModelWithContextRecovery((agent as any).core, {
            sessionId: "session-1",
            historyMessages: makeMessages(),
            modelSupportsImage: true,
            maxTokens: 80_000,
            canRecover: () => true,
            request: async () => {
              requests += 1;
              throw requests === 1 ? contextError : secondContextError;
            },
          }),
        (error) => error === secondContextError,
      );
      assert.equal(requests, 2);
      assert.equal(compactions, 1);

      const unrelatedError = {
        status: 400,
        error: { message: "Invalid tool schema" },
      };
      await assert.rejects(
        () =>
          invokeMainModelWithContextRecovery((agent as any).core, {
            sessionId: "session-1",
            historyMessages: makeMessages(),
            modelSupportsImage: true,
            maxTokens: 80_000,
            canRecover: () => true,
            request: async () => {
              throw unrelatedError;
            },
          }),
        (error) => error === unrelatedError,
      );
      assert.equal(compactions, 1);

      await assert.rejects(
        () =>
          invokeMainModelWithContextRecovery((agent as any).core, {
            sessionId: "session-1",
            historyMessages: makeMessages(),
            modelSupportsImage: true,
            maxTokens: 80_000,
            canRecover: () => false,
            request: async () => {
              throw contextError;
            },
          }),
        (error) => error === contextError,
      );
      assert.equal(
        compactions,
        1,
        "a context error after any streamed chunk must fail closed",
      );
    } finally {
      cleanup();
    }
  },
);

await runCase(
  "main-request context recovery compacts for the role that serves the request",
  async () => {
    const { agent, cleanup } = createAgentHarness();
    try {
      const seen: unknown[] = [];
      (agent as any).core.compactor.tryCompactHistory = async (
        _sessionId: string,
        messages: BaseMessage[],
        _signal: unknown,
        emergency: unknown,
      ) => {
        seen.push(emergency);
        return { changed: false, messages };
      };
      const contextError = {
        status: 400,
        error: { code: "context_length_exceeded" },
      };
      await assert.rejects(
        () =>
          invokeMainModelWithContextRecovery((agent as any).core, {
            sessionId: "session-1",
            historyMessages: [makeUser("user-1", "go on")],
            modelSupportsImage: true,
            maxTokens: 80_000,
            physicalRunId: "run-1",
            role: "thinking",
            canRecover: () => true,
            request: async () => {
              throw contextError;
            },
          }),
        (error) => error === contextError,
      );
      assert.deepEqual(seen, [
        {
          maxTokens: 80_000,
          physicalRunId: "run-1",
          role: "thinking",
          providerRejected: true,
        },
      ]);
    } finally {
      cleanup();
    }
  },
);

await runCase(
  "an encoded image does not trigger compaction far below an 80k window",
  async () => {
    const { agent, cleanup } = createAgentHarness();
    try {
      let compactionCalls = 0;
      (agent as any).core.compactor.tryCompactHistory = async () => {
        compactionCalls += 1;
        return { changed: false, messages: [] };
      };

      const node = (agent as any).core.nodes.token_pruner_runtime;
      await node.invoke({
        sessionId: "session-1",
        messages: [
          new HumanMessage({
            content: [
              { type: "text", text: `${USER_INPUT_TAG}continue` },
              {
                type: "image_url",
                image_url: {
                  url: `data:image/png;base64,${"A".repeat(1_000_000)}`,
                },
              },
            ] as any,
          }),
        ],
        token_state: { current_tokens: 47_463, max_tokens: 80_000 },
        pendingToolCalls: [],
        pendingToolSupplementMessages: [],
      });
      assert.equal(compactionCalls, 0);
    } finally {
      cleanup();
    }
  },
);

/**
 * An assistant message whose turn metadata references one OpenRouter dialect reasoning record of `target`. Readable
 * text has no prefix binding; reasoning_details with an encrypted entry is opaque (prefix-bound): it is sent only
 * once bindToRequestPrefix gives it the prefix of the request.
 */
const replayedAssistant = (
  target: TargetIdentity,
  id: string,
  reasoningChars: number,
  redaction: "readable" | "opaque" = "readable",
  content = `answer ${id}`,
): { message: AIMessage; record: NativeSidecarRecord } => {
  const contentHash = messageContentHash({ content, tool_calls: [] });
  const text = "R".repeat(reasoningChars);
  const record = {
    kind: "chat.dialect-reasoning",
    payload:
      redaction === "readable"
        ? { dialect: "openrouter", field: "reasoning", value: text }
        : {
            dialect: "openrouter",
            field: "reasoning_details",
            value: [{ type: "reasoning.encrypted", data: text }],
          },
    redaction,
    targetFingerprint: target.targetFingerprint,
    replayKey: computeReplayKey(target),
    prefixDigest: "prefix-of-another-request",
    contentHash,
    schema: SIDECAR_SCHEMA_VERSION,
    sidecarId: `sc-${id}`,
    sessionId: "session-1",
    turnId: id,
    messageId: id,
    createdAt: 1,
  } as NativeSidecarRecord;
  const message = new AIMessage({
    content,
    additional_kwargs: {
      _gyshellMessageId: id,
      [GY_TURN_META_KEY]: {
        v: 2,
        turnId: id,
        messageId: id,
        nativeRefs: [
          {
            sidecarId: record.sidecarId,
            kind: record.kind,
            contentHash,
            replayKey: record.replayKey,
            redaction,
          },
        ],
        provenance: {
          api: "openai-chat",
          provider: target.provider,
          model: target.model,
        },
      },
    },
  });
  return { message, record };
};

/**
 * A gate-backed binding whose main and thinking roles run different OpenRouter-dialect chat models (so their targets
 * differ); each offers an off level. No model is called.
 */
const bindReplayModels = (
  agent: AgentService_v2,
  maxTokens: number,
  efforts: RoleEfforts = {},
) => {
  const registry = createBuiltinProviderRegistry();
  const roles: Partial<Record<ModelRole, ModelRoleBinding>> = {};
  for (const role of ["main", "thinking"] as const) {
    const definition = snapshotModelDefinition({
      id: `replay-${role}`,
      name: `replay ${role}`,
      model: `replay-${role}-model`,
      apiKey: "fake-spec-key",
      apiType: "openai-chat",
      baseUrl: "https://llm.example.test/v1",
      dialect: "openrouter",
      maxTokens,
      reasoning: { efforts: { off: null, high: "high" }, defaultEffort: "high" },
    } as ModelDefinition);
    roles[role] = {
      target: resolveTargetIdentity(definition, registry, role),
      transportFactory: () => {
        throw new Error("these cases make no model call");
      },
    };
  }
  const gate = createModelCallGate({ roles, registry, efforts });
  (agent as any).core.modelBindings.bindings.set("session-1", {
    profileId: "replay-profile",
    gate,
    readFileSupport: { image: false },
    toolsForModel: [],
    globalMaxTokens: maxTokens,
    thinkingMaxTokens: maxTokens,
    compactionMaxTokens: maxTokens,
  });
  const main = gate.target("main");
  const thinking = gate.target("thinking");
  assert.notEqual(main.targetFingerprint, thinking.targetFingerprint);
  return { gate, main, thinking };
};

/**
 * Binds opaque `records` to the prefix their messages have in the next `role` request built from `messages` (the
 * request view estimateReplayTokens builds; this harness has no tools), so that request sends them.
 */
const bindToRequestPrefix = (
  gate: ModelCallGate,
  messages: BaseMessage[],
  records: NativeSidecarRecord[],
  role: ModelRole = "main",
  tools: any[] = [],
): void => {
  const view = prepareModelInputMessagesForInvocation(
    buildDynamicRequestHistory(messages, { modelSupportsImage: false }),
    { modelSupportsImage: false },
  );
  const prepared = prepareForTarget({
    target: gate.target(role),
    policy: gate.policy(role, "main_turn"),
    messages: view,
    tools,
  });
  const digests = computePrefixDigests(prepared);
  for (const record of records) {
    const index = prepared.messageIds.indexOf(record.messageId);
    assert.ok(index >= 0, record.messageId);
    (record as any).prefixDigest = digests[index];
  }
};

/**
 * Where an emergency compaction of `messages` cuts: the id of the first kept message, "none" when no ordinary cut
 * fits (zero retention), "skipped" when it does not compact. No summary is made.
 */
const plannedCut = async (
  agent: AgentService_v2,
  messages: BaseMessage[],
  emergency: Record<string, unknown>,
  /** receives the chosen plan */
  plans: Array<{
    cutIndex: number;
    protectedNormalRounds: number;
    isSplitTurn?: boolean;
    turnStartIndex?: number;
  }> = [],
): Promise<string> => {
  const planned = new Error("planned");
  const zeroRetention = new Error("zero retention");
  let cutId = "";
  (agent as any).core.ordinaryCompaction.tryBuildOrdinaryCompactionCandidate = async (
    _sessionId: string,
    _messages: BaseMessage[],
    chosen: {
      cutIndex: number;
      protectedNormalRounds: number;
      isSplitTurn: boolean;
      turnStartIndex: number;
    },
  ) => {
    plans.push(chosen);
    cutId = String(
      (messages[chosen.cutIndex] as any).additional_kwargs?._gyshellMessageId,
    );
    throw planned;
  };
  (agent as any).core.zeroRetention.buildZeroRetentionCompactionCandidate = async () => {
    throw zeroRetention;
  };
  try {
    const result = await (agent as any).core.compactor.tryCompactHistory(
      "session-1",
      messages,
      undefined,
      emergency,
    );
    assert.equal(result.changed, false);
    return "skipped";
  } catch (error) {
    if (error === planned) return cutId;
    if (error === zeroRetention) return "none";
    throw error;
  }
};

/** A tool of the main request (not a built-in one, so enabled by default). */
const PROBE_TOOL = {
  type: "function",
  function: {
    name: "spec_probe",
    description: "probe",
    parameters: { type: "object", properties: {} },
  },
};

/** The physical run with this id, opened when it is not running yet. */
const openRun = (agent: AgentService_v2, runId: string): AgentRunScope => {
  const { runs } = (agent as any).core;
  return (
    runs.find(runId) ??
    runs.open({ physicalRunId: runId, sessionId: "session-1" })
  );
};

/** Records committed by the running run and not saved yet. */
const pendRecords = (
  agent: AgentService_v2,
  runId: string,
  records: NativeSidecarRecord[],
): void => {
  const run = openRun(agent, runId);
  run.dropPendingNativeRecords();
  records.forEach((record) =>
    run.addPendingNativeRecords(record.messageId, [record]),
  );
};

await runCase(
  "the token check counts the reasoning the next request sends back, and only that",
  async () => {
    // 80k window: 70k usable. 300k characters of reasoning ~ 75k tokens; the content alone is a few tokens.
    /** totals of the node's last replay estimate */
    let lastEstimate = { sent: 0, read: 0 };
    const runNode = async (options: {
      recordFor: "main" | "thinking" | "none";
      thinkingPass?: boolean;
      stored?: boolean;
      /** the record no longer matches this binding field (the gate would not send it) */
      stale?: "targetFingerprint" | "replayKey" | "contentHash";
      /** encrypted reasoning bound to this request's prefix, or to the request before a message was inserted */
      opaque?: "this-request" | "earlier-request";
      efforts?: RoleEfforts;
      /** the request has a tool; the opaque record is bound to the prefix with it, or without it */
      tool?: "bound-with" | "bound-without";
      previewFails?: boolean;
      /** the answer came after a summary: its request (and the next one) starts at the summary */
      afterSummary?: boolean;
      /** a user input after the answer (typed as a new turn or inserted mid-run) makes it an earlier turn's */
      laterInput?: "normal" | "inserted";
      /** a split-turn summary replaced the turn's user input: the request has none */
      inputSummarized?: boolean;
    }): Promise<Array<{ role?: string }>> => {
      const { agent, cleanup } = createAgentHarness();
      try {
        const targets = bindReplayModels(agent, 80_000, options.efforts);
        const binding = (agent as any).core.modelBindings.bindings.get("session-1");
        if (options.tool) binding.toolsForModel = [PROBE_TOOL];
        if (options.previewFails) {
          binding.gate = {
            ...targets.gate,
            replayPreview: () => {
              throw new Error("preview failed");
            },
          };
        }
        const calls: Array<{ role?: string }> = [];
        (agent as any).core.compactor.tryCompactHistory = async (
          _sessionId: string,
          messages: BaseMessage[],
          _signal: unknown,
          emergency: { role?: string },
        ) => {
          calls.push({ role: emergency?.role });
          return { changed: false, messages };
        };
        const { nativeReplay } = (agent as any).core;
        const estimate = nativeReplay.estimateReplayTokens.bind(nativeReplay);
        lastEstimate = { sent: 0, read: 0 };
        nativeReplay.estimateReplayTokens = async (...args: unknown[]) => {
          const result = await estimate(...args);
          const total = (map: Map<string, number>) => [...map.values()].reduce((sum, tokens) => sum + tokens, 0);
          lastEstimate = { sent: total(result.sent), read: total(result.read) };
          return result;
        };
        const assistant = replayedAssistant(
          options.recordFor === "thinking" ? targets.thinking : targets.main,
          "assistant-1",
          300_000,
          options.opaque ? "opaque" : "readable",
        );
        const messages: BaseMessage[] = [
          ...(options.afterSummary || options.inputSummarized
            ? [
                makeUser("user-0", "summarized"),
                new HumanMessage({
                  content: `${WHAT_HAVE_DONE_IN_THE_PAST_TAG}summary`,
                  additional_kwargs: {
                    ...makeId("summary"),
                    [TokenManager.LAST_COMPACTION_FLAG_KEY]: true,
                  },
                }),
              ]
            : []),
          ...(options.inputSummarized ? [] : [makeUser("user-1", "go on")]),
          assistant.message,
          ...(options.laterInput === "normal" ? [makeUser("user-2", "next")] : []),
          ...(options.laterInput === "inserted"
            ? [
                new HumanMessage({
                  content: `${USER_INSERTED_INPUT_TAG}also this`,
                  additional_kwargs: makeId("inserted-2"),
                }),
              ]
            : []),
        ];
        if (options.opaque) {
          bindToRequestPrefix(
            targets.gate,
            options.opaque === "this-request"
              ? messages
              : [makeUser("user-0", "summarized since"), ...messages],
            [assistant.record],
            options.thinkingPass ? "thinking" : "main",
            options.tool === "bound-with" ? [PROBE_TOOL] : [],
          );
        }
        if (options.stale) {
          (assistant.record as any)[options.stale] = "changed-since";
        }
        if (options.recordFor !== "none") {
          if (options.stored) {
            (agent as any).core.sessions.ports.chatHistoryService.loadNativeSidecars = (
              _sessionId: string,
              messageIds: string[],
            ) => ({
              records: messageIds.includes("assistant-1")
                ? [assistant.record]
                : [],
              invalid: 0,
            });
          } else {
            pendRecords(agent, "run-1", [assistant.record]);
          }
        }
        openRun(agent, "run-1");
        const node = (agent as any).core.nodes.token_pruner_runtime;
        await node.invoke({
          sessionId: "session-1",
          physicalRunId: "run-1",
          messages,
          token_state: { current_tokens: 0, max_tokens: 80_000 },
          firstTurnThinkingModelEnabled: options.thinkingPass === true,
          modelRequestPassCount: 0,
          pendingToolCalls: [],
          pendingToolSupplementMessages: [],
        });
        return calls;
      } finally {
        cleanup();
      }
    };

    assert.deepEqual(await runNode({ recordFor: "none" }), []);
    assert.deepEqual(await runNode({ recordFor: "main" }), [{ role: "main" }]);
    assert.deepEqual(await runNode({ recordFor: "main", stored: true }), [
      { role: "main" },
    ]);
    // another target's reasoning is never sent, so it is not counted
    assert.deepEqual(await runNode({ recordFor: "thinking" }), []);
    assert.deepEqual(
      await runNode({ recordFor: "main", stale: "targetFingerprint" }),
      [],
    );
    assert.deepEqual(
      await runNode({ recordFor: "main", stale: "replayKey" }),
      [],
    );
    // an answer whose text changed since its reasoning was made does not get it back
    assert.deepEqual(
      await runNode({ recordFor: "main", stale: "contentHash" }),
      [],
    );
    // the first request of a thinking turn goes to the thinking model
    assert.deepEqual(
      await runNode({ recordFor: "thinking", thinkingPass: true }),
      [{ role: "thinking" }],
    );
    assert.deepEqual(
      await runNode({ recordFor: "main", thinkingPass: true }),
      [],
    );
    // encrypted reasoning bound to this request's prefix is sent, so it counts; after a summary (or any message
    // before it) its prefix differs: it is never sent again and is not counted
    assert.deepEqual(
      await runNode({ recordFor: "main", opaque: "this-request" }),
      [{ role: "main" }],
    );
    assert.deepEqual(
      await runNode({ recordFor: "main", opaque: "earlier-request" }),
      [],
    );
    // an answer made after a summary has the prefix that starts at it, which the next request keeps
    assert.deepEqual(
      await runNode({ recordFor: "main", opaque: "this-request", afterSummary: true }),
      [{ role: "main" }],
    );
    assert.deepEqual(
      await runNode({
        recordFor: "thinking",
        thinkingPass: true,
        opaque: "this-request",
      }),
      [{ role: "thinking" }],
    );
    // a request with thinking turned off sends no reasoning back
    assert.deepEqual(
      await runNode({ recordFor: "main", efforts: { main: "off" } }),
      [],
    );
    assert.deepEqual(
      await runNode({ recordFor: "main", efforts: { main: "high" } }),
      [{ role: "main" }],
    );
    // the request's tools are part of its prefix
    assert.deepEqual(
      await runNode({ recordFor: "main", opaque: "this-request", tool: "bound-with" }),
      [{ role: "main" }],
    );
    assert.deepEqual(
      await runNode({ recordFor: "main", opaque: "this-request", tool: "bound-without" }),
      [],
    );
    // an earlier turn's encrypted reasoning is sent but read only by the models that keep every turn's, which counted
    // it in the usage they reported; readable reasoning of every turn counts (DeepSeek reads it all)
    assert.deepEqual(
      await runNode({ recordFor: "main", opaque: "this-request", laterInput: "normal" }),
      [],
    );
    assert.ok(lastEstimate.sent > 70_000, "the earlier turn's encrypted reasoning is still sent");
    assert.equal(lastEstimate.read, 0);
    assert.deepEqual(
      await runNode({ recordFor: "main", opaque: "this-request", laterInput: "inserted" }),
      [],
    );
    assert.ok(lastEstimate.sent > 70_000);
    assert.deepEqual(await runNode({ recordFor: "main", laterInput: "normal" }), [
      { role: "main" },
    ]);
    // after a split-turn summary the request has no user input: every answer it keeps is the current turn's
    assert.deepEqual(
      await runNode({ recordFor: "main", opaque: "this-request", inputSummarized: true }),
      [{ role: "main" }],
    );
    // a preview that fails adds nothing (2.0.0's estimate) and does not fail the turn
    assert.deepEqual(await runNode({ recordFor: "main", previewFails: true }), []);
  },
);

await runCase(
  "the token check tells compaction whether the content alone overflows, as 2.0.0's estimate of it did",
  async () => {
    // 80k window: 70k usable. assistant-1 sends back 300k characters of readable reasoning (~75k tokens), so its
    // reasoning alone makes the check overflow unless thinking is off; `currentTokens` is the usage the last response
    // reported.
    const flagFor = async (options: {
      currentTokens: number;
      /** a later answer is the last response: its request sent assistant-1's reasoning back */
      laterAnswer?: boolean;
      /** the user input alone is ~75k tokens */
      heavyInput?: boolean;
      /** the next request runs with thinking off: it sends no reasoning back */
      thinkingOff?: boolean;
    }): Promise<unknown> => {
      const { agent, cleanup } = createAgentHarness();
      try {
        const targets = bindReplayModels(agent, 80_000, options.thinkingOff ? { main: "off" } : {});
        let flag: unknown = "not compacted";
        (agent as any).core.compactor.tryCompactHistory = async (
          _sessionId: string,
          messages: BaseMessage[],
          _signal: unknown,
          emergency: { overflowsWithoutReplay?: boolean },
        ) => {
          flag = emergency?.overflowsWithoutReplay;
          return { changed: false, messages };
        };
        const assistant = replayedAssistant(targets.main, "assistant-1", 300_000);
        const messages: BaseMessage[] = [
          makeUser("user-1", options.heavyInput ? "U".repeat(300_000) : "go on"),
          assistant.message,
          ...(options.laterAnswer ? [makeAssistant("assistant-2", "more")] : []),
        ];
        pendRecords(agent, "run-1", [assistant.record]);
        const node = (agent as any).core.nodes.token_pruner_runtime;
        await node.invoke({
          sessionId: "session-1",
          physicalRunId: "run-1",
          messages,
          token_state: { current_tokens: options.currentTokens, max_tokens: 80_000 },
          firstTurnThinkingModelEnabled: false,
          modelRequestPassCount: 0,
          pendingToolCalls: [],
          pendingToolSupplementMessages: [],
        });
        return flag;
      } finally {
        cleanup();
      }
    };

    // the content fits and no response reported more: only the reasoning sent back overflows
    assert.equal(await flagFor({ currentTokens: 0 }), false);
    // with thinking off the next request sends none of it back, and the check does not overflow
    assert.equal(await flagFor({ currentTokens: 0, thinkingOff: true }), "not compacted");
    // the flag ignores the reported usage, also usage 2.0.0 saw (accepted: a rejection then takes the rejection
    // path): it may count reasoning, sent back or produced by the last answer, that the next request does not send
    // (with thinking off none, the check overflowing only by that usage)
    assert.equal(await flagFor({ currentTokens: 152_000, laterAnswer: true }), false);
    assert.equal(await flagFor({ currentTokens: 152_000, laterAnswer: true, thinkingOff: true }), false);
    assert.equal(await flagFor({ currentTokens: 152_000 }), false);
    // the content alone overflows: 2.0.0's estimate of it is the same
    assert.equal(await flagFor({ currentTokens: 0, heavyInput: true }), true);
    assert.equal(await flagFor({ currentTokens: 152_000, heavyInput: true, thinkingOff: true }), true);
  },
);

await runCase(
  "a compaction cut keeps a tail whose readable reasoning still fits; prefix-bound reasoning is not counted",
  async () => {
    // 100k window: 90k usable, 45k recent tail, 15k summary reserve. Each assistant of the last two rounds sends
    // back 25k tokens of reasoning. Content-only planning keeps both rounds (100k of reasoning: over the window).
    // `lastOnly`: only the final answer has reasoning, 80k tokens: no cut keeps a tail that fits.
    const plan = async (options: {
      redaction: "readable" | "opaque" | "none";
      role?: ModelRole;
      lastOnly?: boolean;
      efforts?: RoleEfforts;
      /** the model whose reasoning the answers carry (default main) */
      recordsOf?: "main" | "thinking";
      /** 2.0.0's token check overflows too (default) */
      overflowsWithoutReplay?: boolean;
      providerRejected?: boolean;
    }): Promise<string> => {
      const { agent, cleanup } = createAgentHarness();
      try {
        const targets = bindReplayModels(agent, 100_000, options.efforts);
        const withReasoning = options.lastOnly
          ? ["a-4"]
          : ["a-3a", "a-3b", "a-3c", "a-4"];
        const late = new Map(
          withReasoning.map(
            (id) =>
              [
                id,
                replayedAssistant(
                  options.recordsOf === "thinking" ? targets.thinking : targets.main,
                  id,
                  options.lastOnly ? 320_000 : 100_000,
                  options.redaction === "opaque" ? "opaque" : "readable",
                ),
              ] as const,
          ),
        );
        const assistant = (id: string): AIMessage =>
          late.get(id)?.message ?? makeAssistant(id, `answer ${id}`);
        const messages: BaseMessage[] = [
          new SystemMessage("system"),
          makeUser("u-1", "first"),
          makeAssistant("a-1", "one"),
          makeUser("u-2", "second"),
          makeAssistant("a-2", "two"),
          makeUser("u-3", "third"),
          assistant("a-3a"),
          assistant("a-3b"),
          assistant("a-3c"),
          makeUser("u-4", "fourth"),
          assistant("a-4"),
        ];
        const records = [...late.values()].map((entry) => entry.record);
        // encrypted reasoning bound to the uncut request: that request sends it, no request after a summary does
        if (options.redaction === "opaque") {
          bindToRequestPrefix(targets.gate, messages, records);
        }
        if (options.redaction !== "none") pendRecords(agent, "run-1", records);
        return await plannedCut(agent, messages, {
          maxTokens: 100_000,
          physicalRunId: "run-1",
          role: options.role,
          overflowsWithoutReplay: options.overflowsWithoutReplay,
          providerRejected: options.providerRejected === true,
        });
      } finally {
        cleanup();
      }
    };

    assert.equal(await plan({ redaction: "none" }), "u-3", "the protected-round cut");
    // readable reasoning stays with the answers it belongs to: the u-3 tail would send 100k of it, so the cut moves
    // to the oldest point whose tail (50k of reasoning) leaves room for the summary
    assert.equal(await plan({ redaction: "readable" }), "a-3c");
    // encrypted reasoning the uncut request sends is bound to its prefix, which the summary replaces: never sent
    // after the cut, so it does not move it
    assert.equal(await plan({ redaction: "opaque" }), "u-3");
    // the compacted request goes to the thinking model, which never sends the main model's reasoning; the main
    // passes after it in the same turn do, so the cut leaves room for it
    assert.equal(await plan({ redaction: "readable", role: "thinking" }), "a-3c");
    assert.equal(
      await plan({ redaction: "readable", role: "thinking", recordsOf: "thinking" }),
      "a-3c",
    );
    // a main request never sends the thinking model's reasoning
    assert.equal(
      await plan({ redaction: "readable", recordsOf: "thinking" }),
      "u-3",
    );
    // nor does a main request with thinking turned off send any back
    assert.equal(
      await plan({ redaction: "readable", efforts: { main: "off" } }),
      "u-3",
    );

    // 80k of reasoning on the last answer: any kept tail sends it, so no cut leaves room for the summary. 2.0.0's own
    // cut stays (never zero retention where 2.0.0 compacted); where 2.0.0 would not have compacted, nothing is cut
    assert.equal(await plan({ redaction: "readable", lastOnly: true }), "u-3");
    assert.equal(
      await plan({ redaction: "readable", lastOnly: true, overflowsWithoutReplay: false }),
      "skipped",
    );
    // a rejection those 80k explain: every kept tail, also 2.0.0's, sends them again, so zero retention, which sends
    // none (leaving it, or 2.0.0's cut, would be rejected again)
    assert.equal(await plan({ redaction: "readable", lastOnly: true, providerRejected: true }), "none");
    // control: the same history without its record has an ordinary cut
    assert.equal(await plan({ redaction: "none", lastOnly: true }), "u-3");
  },
);

await runCase(
  "a tail that overflows only by the reasoning of its oldest answer is cut after that answer",
  async () => {
    // 100k window: 90k usable, 45k recent tail, 15k summary reserve. The size cut lands on a-3; 80k tokens of a-3
    // (its reasoning, or for `heavy: "content"` its text) leave no room for the summary. `largeSystem`: a 36k system
    // prompt and 37.5k of reasoning on a-3; the tail is under 45k, so the cut keeps the protected rounds (from u-3).
    const plans: Array<{ cutIndex: number; protectedNormalRounds: number }> = [];
    const cut = async (heavy: "reasoning" | "content" | "none", largeSystem = false): Promise<string> => {
      const { agent, cleanup } = createAgentHarness();
      try {
        const targets = bindReplayModels(agent, 100_000);
        const reasoned = replayedAssistant(targets.main, "a-3", largeSystem ? 150_000 : 320_000);
        // a little reasoning on the last answer: the request does send some back
        const last = replayedAssistant(targets.main, "a-4", 16_000);
        const messages: BaseMessage[] = [
          new SystemMessage(largeSystem ? "S".repeat(144_000) : "system"),
          makeUser("u-1", "first"),
          makeAssistant("a-1", "one"),
          makeUser("u-2", "second"),
          makeAssistant("a-2", "two"),
          makeUser("u-3", "third"),
          heavy === "content"
            ? makeAssistant("a-3", "C".repeat(320_000))
            : reasoned.message,
          makeUser("u-4", "fourth"),
          last.message,
        ];
        if (heavy === "reasoning") pendRecords(agent, "run-1", [reasoned.record, last.record]);
        if (heavy === "content") pendRecords(agent, "run-1", [last.record]);
        return await plannedCut(
          agent,
          messages,
          { maxTokens: 100_000, physicalRunId: "run-1" },
          plans,
        );
      } finally {
        cleanup();
      }
    };

    // the content fits (2.0.0 sent no reasoning and kept that tail); the newer cut after a-3 fits with it
    assert.equal(await cut("reasoning"), "u-4");
    // the same from the protected-round cut, which then no longer keeps the protected rounds
    plans.length = 0;
    assert.equal(await cut("reasoning", true), "u-4");
    assert.equal(plans[0].protectedNormalRounds, 0);
    assert.equal(await cut("none", true), "u-3", "control: content only");
    assert.equal(plans[1].protectedNormalRounds, 2);
    // content that overflows the tail still ends in zero retention, as in 2.0.0
    assert.equal(await cut("content"), "none");
    assert.equal(await cut("none"), "u-3", "control: content only, the protected-round cut");
  },
);

await runCase(
  "a reasoning overflow that 2.0.0 would not have compacted never goes to zero retention",
  async () => {
    // 100k window: 90k usable, 45k recent tail, 15k summary reserve. u-1 is ~76k tokens: the size cut lands on it and
    // its tail overflows by its content with the reserve (2.0.0 went to zero retention there whenever it compacted).
    // a-2 sends back `reasoningChars` of reasoning (default 80k: 20k tokens; `opaque`: encrypted, bound to this
    // request).
    const plans: Array<{
      cutIndex: number;
      protectedNormalRounds: number;
      isSplitTurn?: boolean;
      turnStartIndex?: number;
    }> = [];
    const cut = async (options: {
      overflowsWithoutReplay?: boolean;
      providerRejected?: boolean;
      redaction?: "readable" | "opaque";
      reasoningChars?: number;
    }): Promise<string> => {
      const { agent, cleanup } = createAgentHarness();
      try {
        const targets = bindReplayModels(agent, 100_000);
        const redaction = options.redaction ?? "readable";
        const reasoned = replayedAssistant(targets.main, "a-2", options.reasoningChars ?? 80_000, redaction);
        const messages: BaseMessage[] = [
          new SystemMessage("system"),
          makeUser("u-0", "first"),
          makeAssistant("a-0", "one"),
          makeUser("u-1", "U".repeat(304_000)),
          makeAssistant("a-1", "two"),
          makeUser("u-2", "third"),
          reasoned.message,
        ];
        if (redaction === "opaque") bindToRequestPrefix(targets.gate, messages, [reasoned.record]);
        pendRecords(agent, "run-1", [reasoned.record]);
        return await plannedCut(
          agent,
          messages,
          {
            maxTokens: 100_000,
            physicalRunId: "run-1",
            overflowsWithoutReplay: options.overflowsWithoutReplay,
            providerRejected: options.providerRejected === true,
          },
          plans,
        );
      } finally {
        cleanup();
      }
    };

    // only the readable reasoning overflows (2.0.0 would not have compacted): the oldest later cut that fits with it,
    // inside u-1's turn
    plans.length = 0;
    assert.equal(await cut({ overflowsWithoutReplay: false }), "a-1");
    assert.equal(plans[0].isSplitTurn, true);
    assert.equal(plans[0].turnStartIndex, 3);
    assert.equal(plans[0].protectedNormalRounds, 0);
    // 2.0.0 compacted here too, and its cut's content overflows the tail: zero retention as in 2.0.0
    assert.equal(await cut({}), "none");
    // a rejection that the 20k of reasoning explains (2.0.0 sent none and would have fitted), and one that 1k cannot
    // explain, which 2.0.0 would have had too
    assert.equal(await cut({ providerRejected: true }), "a-1");
    assert.equal(await cut({ providerRejected: true, reasoningChars: 4_000 }), "none");
    // this turn's encrypted reasoning bound to the request: any cut drops it, the oldest later one whose content fits
    assert.equal(
      await cut({ overflowsWithoutReplay: false, redaction: "opaque", reasoningChars: 60_000 }),
      "a-1",
    );
    assert.equal(
      await cut({ redaction: "opaque", reasoningChars: 60_000 }),
      "none",
      "2.0.0 compacted here too",
    );
  },
);

await runCase(
  "a size cut that only the reasoning makes keeps 2.0.0's outcome when no tail fits",
  async () => {
    // 100k window: 90k usable, 45k recent tail, 15k summary reserve. The last answer a-2 has 30k tokens of content and
    // sends back 62k of readable reasoning: only with that reasoning does the size cut land on it, and its tail (92k
    // plus the reserve) overflows with no later cut. 2.0.0 had no size cut; with 3 rounds its protected-round cut
    // (u-1) keeps the last two.
    const cut = async (rounds: 2 | 3, overflowsWithoutReplay?: boolean): Promise<string> => {
      const { agent, cleanup } = createAgentHarness();
      try {
        const targets = bindReplayModels(agent, 100_000);
        const reasoned = replayedAssistant(targets.main, "a-2", 248_000, "readable", "A".repeat(120_000));
        const messages: BaseMessage[] = [
          new SystemMessage("system"),
          ...(rounds === 3 ? [makeUser("u-0", "zero"), makeAssistant("a-0", "zero")] : []),
          makeUser("u-1", "first"),
          makeAssistant("a-1", "one"),
          makeUser("u-2", "second"),
          reasoned.message,
        ];
        pendRecords(agent, "run-1", [reasoned.record]);
        return await plannedCut(agent, messages, {
          maxTokens: 100_000,
          physicalRunId: "run-1",
          overflowsWithoutReplay,
        });
      } finally {
        cleanup();
      }
    };

    // 2.0.0 had no cut: the history stays as it is
    assert.equal(await cut(2), "skipped");
    // 2.0.0's protected-round cut, never zero retention
    assert.equal(await cut(3), "u-1");
    // 2.0.0 would not have compacted at all
    assert.equal(await cut(3, false), "skipped");

    // after an inactive zero-retention marker, 2.0.0's resumed cut (u-2, three rounds) whose tail overflows by its
    // content alone (an 80k a-3, no reasoning sent back): zero retention, as in 2.0.0
    const { agent, cleanup } = createAgentHarness();
    try {
      bindReplayModels(agent, 100_000);
      const messages: BaseMessage[] = [
        new SystemMessage("system"),
        new HumanMessage({
          content: `${WHAT_HAVE_DONE_IN_THE_PAST_TAG}earlier work`,
          additional_kwargs: {
            ...makeId("zero-marker"),
            [TokenManager.LAST_COMPACTION_FLAG_KEY]: true,
            zero_retention_compaction: true,
          },
        }),
        makeUser("u-1", "first"),
        makeAssistant("a-1", "one"),
        makeUser("u-2", "second"),
        makeAssistant("a-2", "two"),
        makeUser("u-3", "third"),
        makeAssistant("a-3", "A".repeat(320_000)),
      ];
      assert.equal(await plannedCut(agent, messages, { maxTokens: 100_000, physicalRunId: "run-1" }), "none");
    } finally {
      cleanup();
    }
  },
);

await runCase(
  "a history 2.0.0 left uncut is cut when only its reasoning overflows, with or without a zero-retention marker",
  async () => {
    // 100k window: 90k usable, 15k summary reserve; one round, so 2.0.0 had no cut. `marker`: after an inactive
    // zero-retention marker r-1 and r-2 hold 40k tokens of content each, then u-1 and its answer a-1, which sends back
    // 15k of readable reasoning. Otherwise u-1 holds 60k tokens (`userChars`/4) and a-1 sends back 30k (`opaque`:
    // encrypted, bound to this request). `heavy`: the content alone overflows (r-1 and r-2 46k each, or a 95k u-1).
    const plans: Array<{
      cutIndex: number;
      protectedNormalRounds: number;
      isSplitTurn?: boolean;
      turnStartIndex?: number;
    }> = [];
    const cut = async (
      marker: boolean,
      heavy = false,
      variant: { userChars?: number; redaction?: "readable" | "opaque"; overflowsWithoutReplay?: boolean } = {},
    ): Promise<string> => {
      const { agent, cleanup } = createAgentHarness();
      try {
        const targets = bindReplayModels(agent, 100_000);
        const redaction = variant.redaction ?? "readable";
        const reasoned = replayedAssistant(targets.main, "a-1", marker ? 60_000 : 120_000, redaction);
        const messages: BaseMessage[] = marker
          ? [
              new SystemMessage("system"),
              new HumanMessage({
                content: `${WHAT_HAVE_DONE_IN_THE_PAST_TAG}earlier work`,
                additional_kwargs: {
                  ...makeId("zero-marker"),
                  [TokenManager.LAST_COMPACTION_FLAG_KEY]: true,
                  zero_retention_compaction: true,
                },
              }),
              makeAssistant("r-1", "X".repeat(heavy ? 184_000 : 160_000)),
              makeAssistant("r-2", "Y".repeat(heavy ? 184_000 : 160_000)),
              makeUser("u-1", "next"),
              reasoned.message,
            ]
          : [
              new SystemMessage("system"),
              makeUser("u-1", "U".repeat(variant.userChars ?? (heavy ? 380_000 : 240_000))),
              reasoned.message,
            ];
        if (redaction === "opaque") bindToRequestPrefix(targets.gate, messages, [reasoned.record]);
        pendRecords(agent, "run-1", [reasoned.record]);
        return await plannedCut(
          agent,
          messages,
          { maxTokens: 100_000, physicalRunId: "run-1", overflowsWithoutReplay: variant.overflowsWithoutReplay },
          plans,
        );
      } finally {
        cleanup();
      }
    };

    // the whole request fits by its content (2.0.0 sent it): the oldest later cut that fits with the reasoning
    plans.length = 0;
    assert.equal(await cut(true), "u-1");
    assert.equal(plans[0].isSplitTurn, false);
    assert.equal(plans[0].protectedNormalRounds, 0);
    plans.length = 0;
    assert.equal(await cut(false), "a-1");
    assert.equal(plans[0].isSplitTurn, true);
    assert.equal(plans[0].turnStartIndex, 1);
    assert.equal(plans[0].protectedNormalRounds, 0);
    // controls: the content alone overflows, as 2.0.0's request did: nothing is cut
    assert.equal(await cut(true, true), "skipped");
    assert.equal(await cut(false, true), "skipped");
    // an 80k u-1: the request fits by its content, though its content and the summary reserve would not
    assert.equal(await cut(false, false, { userChars: 320_000 }), "a-1");
    assert.equal(await cut(false, false, { userChars: 320_000, overflowsWithoutReplay: false }), "a-1");
    // only the estimate of reasoning bound to this request overflows, and 2.0.0 would not have compacted: no cut
    // where 2.0.0 had none (a rejection it explains takes the oldest cut that leaves it out)
    assert.equal(
      await cut(false, false, { userChars: 320_000, redaction: "opaque", overflowsWithoutReplay: false }),
      "skipped",
    );
  },
);

await runCase(
  "a cut's fit counts the memory message that compaction carries across it",
  () => {
    // 100k window: 90k usable, 15k summary reserve; the memory and the first a-1 are 40k tokens each
    const memory = createGlobalMemoryMessage(
      { text: "M".repeat(160_000), digest: "memory-digest" },
      "memory-1",
    );
    const before: BaseMessage[] = [
      new SystemMessage("system"),
      makeUser("u-0", "zero"),
      makeAssistant("a-0", "zero"),
      memory,
      makeUser("u-1", "first"),
      makeAssistant("a-1", "A".repeat(160_000)),
    ];
    // the memory before the cut is carried after the summary: 40k + 40k + 15k overflows
    assert.equal(isCompactionPlanWithinBudget(before, 4, 100_000), false);
    assert.equal(
      isCompactionPlanWithinBudget(
        before.filter((message) => message !== memory),
        3,
        100_000,
      ),
      true,
      "control: no memory",
    );
    // a memory message after the cut is counted once: 40k + 25k + 15k fits
    const after: BaseMessage[] = [
      new SystemMessage("system"),
      makeUser("u-0", "zero"),
      makeAssistant("a-0", "zero"),
      makeUser("u-1", "first"),
      memory,
      makeAssistant("a-1", "A".repeat(100_000)),
    ];
    assert.equal(isCompactionPlanWithinBudget(after, 3, 100_000), true);
  },
);

await runCase(
  "after an inactive zero-retention marker the resumed cut counts the readable reasoning it keeps",
  async () => {
    // the resumed cut keeps the last two normal rounds (from u-2); one answer sends back 80k tokens of reasoning
    // (`opaque`: encrypted, bound to the uncut request). `latest-turn`: two answers of the last turn (u-3) send back
    // 40k each, so a tail from u-2 or u-3 needs 80k plus the 15k summary reserve: over the 90k usable.
    const plans: Array<{
      cutIndex: number;
      protectedNormalRounds: number;
      isSplitTurn?: boolean;
      turnStartIndex?: number;
    }> = [];
    const resume = async (
      reasoningOn: "a-2" | "a-3" | "latest-turn" | "none",
      redaction: "readable" | "opaque" = "readable",
      overflowsWithoutReplay?: boolean,
      providerRejected = false,
    ): Promise<string> => {
      const { agent, cleanup } = createAgentHarness();
      try {
        const targets = bindReplayModels(agent, 100_000);
        const reasonedIds =
          reasoningOn === "none" ? [] : reasoningOn === "latest-turn" ? ["a-3", "a-3b"] : [reasoningOn];
        const reasoned = new Map(
          reasonedIds.map(
            (id) =>
              [
                id,
                replayedAssistant(targets.main, id, reasoningOn === "latest-turn" ? 160_000 : 320_000, redaction),
              ] as const,
          ),
        );
        const answer = (id: string): AIMessage =>
          reasoned.get(id)?.message ?? makeAssistant(id, `answer ${id}`);
        const messages: BaseMessage[] = [
          new SystemMessage("system"),
          new HumanMessage({
            content: `${WHAT_HAVE_DONE_IN_THE_PAST_TAG}earlier work`,
            additional_kwargs: {
              ...makeId("zero-marker"),
              [TokenManager.LAST_COMPACTION_FLAG_KEY]: true,
              zero_retention_compaction: true,
            },
          }),
          makeUser("u-1", "first"),
          makeAssistant("a-1", "one"),
          makeUser("u-2", "second"),
          answer("a-2"),
          makeAssistant("a-2b", "and more"),
          makeUser("u-3", "third"),
          answer("a-3"),
          ...(reasoningOn === "latest-turn"
            ? [answer("a-3b"), makeAssistant("a-3c", "done")]
            : []),
        ];
        const records = [...reasoned.values()].map((entry) => entry.record);
        if (redaction === "opaque" && records.length > 0) {
          bindToRequestPrefix(targets.gate, messages, records);
        }
        if (records.length > 0) pendRecords(agent, "run-1", records);
        return await plannedCut(
          agent,
          messages,
          { maxTokens: 100_000, physicalRunId: "run-1", overflowsWithoutReplay, providerRejected },
          plans,
        );
      } finally {
        cleanup();
      }
    };

    // every tail after the marker keeps the last answer and its reasoning: 2.0.0's own cut stays (the protected rounds)
    plans.length = 0;
    assert.equal(await resume("a-3"), "u-2");
    assert.equal(plans[0].protectedNormalRounds, 2);
    // 2.0.0 would not have compacted: the history stays as it is
    assert.equal(await resume("a-3", "readable", false), "skipped");
    // encrypted reasoning bound to the uncut request is never sent after the cut, also after a rejection it explains
    assert.equal(await resume("a-3", "opaque"), "u-2");
    plans.length = 0;
    assert.equal(await resume("a-3", "opaque", undefined, true), "u-2");
    assert.equal(plans[0].protectedNormalRounds, 2);
    // the u-2 tail fits by its content: the cut moves to the next user input (a-2b would fit too, but split the
    // turn), which leaves the answer with the reasoning out and fewer than the protected rounds
    plans.length = 0;
    assert.equal(await resume("a-2"), "u-3");
    assert.equal(plans[0].protectedNormalRounds, 0);
    assert.equal(plans[0].isSplitTurn, false);
    assert.equal(await resume("none"), "u-2", "control: no reasoning, the resumed cut fits");
    assert.equal(plans[plans.length - 1].protectedNormalRounds, 2);
    // no later user input fits: the cut moves inside the last turn, after its first reasoned answer, and the turn's
    // start (u-3, index 7) gets the split-turn summary
    plans.length = 0;
    assert.equal(await resume("latest-turn"), "a-3b");
    assert.equal(plans[0].isSplitTurn, true);
    assert.equal(plans[0].turnStartIndex, 7);
    assert.equal(plans[0].protectedNormalRounds, 0);
    assert.equal(await resume("latest-turn", "opaque"), "u-2", "control: never sent after the cut");
  },
);

await runCase(
  "after an inactive zero-retention marker with at most the protected rounds only the reasoning is cut away",
  async () => {
    // one or two normal rounds after the marker: 2.0.0 had no cut. The last turn's answers a-1 and a-1b send back 40k
    // tokens of reasoning each, so the tail from the first input after the marker needs 80k plus the 15k summary
    // reserve: over the 90k usable.
    const plans: Array<{
      cutIndex: number;
      protectedNormalRounds: number;
      isSplitTurn?: boolean;
      turnStartIndex?: number;
    }> = [];
    const resume = async (options: {
      rounds: 1 | 2;
      redaction?: "readable" | "opaque" | "none";
      providerRejected?: boolean;
      /** the last turn's input alone is ~95k tokens: the content overflows without any reasoning */
      heavyInput?: boolean;
    }): Promise<string> => {
      const { agent, cleanup } = createAgentHarness();
      try {
        const targets = bindReplayModels(agent, 100_000);
        const redaction = options.redaction ?? "readable";
        const reasoned =
          redaction === "none"
            ? []
            : ["a-1", "a-1b"].map((id) => replayedAssistant(targets.main, id, 160_000, redaction));
        const answer = (index: number, id: string): AIMessage =>
          reasoned[index]?.message ?? makeAssistant(id, `answer ${id}`);
        const messages: BaseMessage[] = [
          new SystemMessage("system"),
          new HumanMessage({
            content: `${WHAT_HAVE_DONE_IN_THE_PAST_TAG}earlier work`,
            additional_kwargs: {
              ...makeId("zero-marker"),
              [TokenManager.LAST_COMPACTION_FLAG_KEY]: true,
              zero_retention_compaction: true,
            },
          }),
          ...(options.rounds === 2 ? [makeUser("u-0", "zero"), makeAssistant("a-0", "zero")] : []),
          makeUser("u-1", options.heavyInput ? "U".repeat(380_000) : "first"),
          answer(0, "a-1"),
          answer(1, "a-1b"),
          makeAssistant("a-1c", "done"),
        ];
        const records = reasoned.map((entry) => entry.record);
        if (redaction === "opaque") bindToRequestPrefix(targets.gate, messages, records);
        if (records.length > 0) pendRecords(agent, "run-1", records);
        return await plannedCut(
          agent,
          messages,
          {
            maxTokens: 100_000,
            physicalRunId: "run-1",
            providerRejected: options.providerRejected === true,
          },
          plans,
        );
      } finally {
        cleanup();
      }
    };

    // the cut moves inside the last turn, after its first reasoned answer; that turn's start gets the split summary
    for (const rounds of [1, 2] as const) {
      plans.length = 0;
      assert.equal(await resume({ rounds }), "a-1b");
      assert.equal(plans[0].isSplitTurn, true);
      assert.equal(plans[0].turnStartIndex, rounds === 1 ? 2 : 4);
      assert.equal(plans[0].protectedNormalRounds, 0);
    }
    // controls (2.0.0): nothing to cut without reasoning, and a tail whose content overflows on its own is not cut
    assert.equal(await resume({ rounds: 1, redaction: "none" }), "skipped");
    assert.equal(await resume({ rounds: 1, heavyInput: true }), "skipped");
    // encrypted reasoning bound to the request is never sent after any cut, so an estimate alone cuts nothing; after
    // a rejection it explains, the smallest summary after the marker drops it
    assert.equal(await resume({ rounds: 1, redaction: "opaque" }), "skipped");
    for (const rounds of [1, 2] as const) {
      plans.length = 0;
      assert.equal(
        await resume({ rounds, redaction: "opaque", providerRejected: true }),
        rounds === 1 ? "a-1" : "a-0",
      );
      assert.equal(plans[0].isSplitTurn, true);
      assert.equal(plans[0].turnStartIndex, 2);
      assert.equal(plans[0].protectedNormalRounds, 0);
    }
  },
);

await runCase(
  "after an inactive zero-retention marker the marker's own turn can be cut, with or without a later input",
  async () => {
    // the zero-retention turn goes on after its marker (r-1 to r-3; its request lives in the marker), then `input`:
    // the user's next input u-1 (index 5), last or answered by a-1 and a-1b. r-2 and r-3 send back 40k tokens of
    // reasoning each, so the request's tail after the marker needs 80k plus the 15k summary reserve: over the 90k
    // usable.
    const plans: Array<{
      cutIndex: number;
      protectedNormalRounds: number;
      isSplitTurn?: boolean;
      turnStartIndex?: number;
    }> = [];
    const resume = async (options: {
      input: "none" | "last" | "answered";
      redaction: "readable" | "opaque";
      providerRejected?: boolean;
    }): Promise<string> => {
      const { agent, cleanup } = createAgentHarness();
      try {
        const targets = bindReplayModels(agent, 100_000);
        const reasoned = ["r-2", "r-3"].map((id) =>
          replayedAssistant(targets.main, id, 160_000, options.redaction),
        );
        const messages: BaseMessage[] = [
          new SystemMessage("system"),
          new HumanMessage({
            content: `${WHAT_HAVE_DONE_IN_THE_PAST_TAG}earlier work`,
            additional_kwargs: {
              ...makeId("zero-marker"),
              [TokenManager.LAST_COMPACTION_FLAG_KEY]: true,
              zero_retention_compaction: true,
            },
          }),
          makeAssistant("r-1", "reading the export"),
          ...reasoned.map((entry) => entry.message),
          ...(options.input === "none" ? [] : [makeUser("u-1", "next")]),
          ...(options.input === "answered"
            ? [makeAssistant("a-1", "one"), makeAssistant("a-1b", "done")]
            : []),
        ];
        const records = reasoned.map((entry) => entry.record);
        if (options.redaction === "opaque") bindToRequestPrefix(targets.gate, messages, records);
        pendRecords(agent, "run-1", records);
        return await plannedCut(
          agent,
          messages,
          {
            maxTokens: 100_000,
            physicalRunId: "run-1",
            providerRejected: options.providerRejected === true,
          },
          plans,
        );
      } finally {
        cleanup();
      }
    };

    // readable reasoning: no user input follows, so the cut moves inside the marker's turn after its first reasoned
    // answer; no turn is split (no user input before it after the marker)
    plans.length = 0;
    assert.equal(await resume({ input: "none", redaction: "readable" }), "r-3");
    assert.equal(plans[0].isSplitTurn, false);
    assert.equal(plans[0].turnStartIndex, -1);
    assert.equal(plans[0].protectedNormalRounds, 0);
    // a later input keeps its turn whole and leaves the marker's turn (and its reasoning) to the summary
    for (const input of ["last", "answered"] as const) {
      plans.length = 0;
      assert.equal(await resume({ input, redaction: "readable" }), "u-1");
      assert.equal(plans[0].isSplitTurn, false);
      assert.equal(plans[0].protectedNormalRounds, 0);
    }
    // encrypted reasoning: an estimate alone cuts nothing; a rejection it explains is cured by the smallest summary
    // after the marker, inside the marker's turn, which keeps a later input's turn whole
    assert.equal(await resume({ input: "none", redaction: "opaque" }), "skipped");
    for (const input of ["none", "last", "answered"] as const) {
      plans.length = 0;
      assert.equal(await resume({ input, redaction: "opaque", providerRejected: true }), "r-2");
      assert.equal(plans[0].isSplitTurn, false);
      assert.equal(plans[0].turnStartIndex, -1);
      assert.equal(plans[0].protectedNormalRounds, 0);
    }
  },
);

await runCase(
  "a rejection the reasoning explains after an inactive zero-retention marker takes the oldest later cut that fits",
  async () => {
    // one round after the marker (2.0.0 had no cut): a-1 sends back 12k tokens of encrypted reasoning, which explains
    // a rejection; the later answers' content (`sizes`, in tokens) with the 15k summary reserve overflows the 90k
    // usable from a-1 on
    const plans: Array<{
      cutIndex: number;
      protectedNormalRounds: number;
      isSplitTurn?: boolean;
      turnStartIndex?: number;
    }> = [];
    const resume = async (
      sizes: readonly number[],
      redaction: "readable" | "opaque" = "opaque",
    ): Promise<string> => {
      const { agent, cleanup } = createAgentHarness();
      try {
        const targets = bindReplayModels(agent, 100_000);
        const reasoned = replayedAssistant(targets.main, "a-1", 48_000, redaction);
        const messages: BaseMessage[] = [
          new SystemMessage("system"),
          new HumanMessage({
            content: `${WHAT_HAVE_DONE_IN_THE_PAST_TAG}earlier work`,
            additional_kwargs: {
              ...makeId("zero-marker"),
              [TokenManager.LAST_COMPACTION_FLAG_KEY]: true,
              zero_retention_compaction: true,
            },
          }),
          makeUser("u-1", "first"),
          reasoned.message,
          ...sizes.map((tokens, index) => makeAssistant(`a-1${"bcd"[index]}`, "X".repeat(tokens * 4))),
        ];
        if (redaction === "opaque") bindToRequestPrefix(targets.gate, messages, [reasoned.record]);
        pendRecords(agent, "run-1", [reasoned.record]);
        return await plannedCut(
          agent,
          messages,
          { maxTokens: 100_000, physicalRunId: "run-1", providerRejected: true },
          plans,
        );
      } finally {
        cleanup();
      }
    };

    // a tail from a-1 needs 77k + 15k: the oldest later cut that fits is a-1c (47k + 15k), splitting u-1's turn
    plans.length = 0;
    assert.equal(await resume([30_000, 25_000, 22_000]), "a-1c");
    assert.equal(plans[0].isSplitTurn, true);
    assert.equal(plans[0].turnStartIndex, 2);
    assert.equal(plans[0].protectedNormalRounds, 0);
    // no later tail fits either (78k + 15k): leaving the history would send the reasoning again and fail the turn, so
    // zero retention, which sends none of it
    assert.equal(await resume([78_000]), "none");
    // readable reasoning goes only with its answer: the oldest cut after a-1 (the request fits by the estimate), and
    // none when a-1 is the last answer (the history stays as it is)
    plans.length = 0;
    assert.equal(await resume([1], "readable"), "a-1b");
    assert.equal(plans[0].isSplitTurn, true);
    assert.equal(plans[0].protectedNormalRounds, 0);
    assert.equal(await resume([], "readable"), "skipped");
    assert.equal(await resume([], "opaque"), "a-1", "control: any summary drops the bound reasoning");
  },
);

await runCase(
  "a rejected request whose excess is the reasoning it sent back is cut at the oldest point that leaves it out",
  async () => {
    // 100k window: 90k usable (10k answer reserve), 45k recent tail. The first answer sends back ~100k tokens of
    // encrypted reasoning (`boundChars` sets its characters, ~4 per token); the content is a few tokens and there are
    // two user rounds, so neither the size cut nor the round cut exists.
    const plans: Array<{ cutIndex: number; protectedNormalRounds: number }> = [];
    const compact = async (options: {
      providerRejected: boolean;
      /** `readable`: readable reasoning (`readableChars`, default 1k tokens), which the answer still sends if kept */
      records: "bound" | "unbound" | "readable" | "none";
      boundChars?: number;
      readableChars?: number;
      /** a first round u-0/a-0: three rounds, so 2.0.0's round cut (u-1) exists */
      leadingRound?: boolean;
      /** characters of readable reasoning the last answer sends back */
      lastAnswerReadableChars?: number;
      /** the first user input alone is ~95k tokens: the content overflows without any reasoning */
      heavyFirstInput?: boolean;
      /** characters of the description of one tool the request sends (part of its prefix) */
      toolChars?: number;
      /** characters of the system prompt, the second user input and the last answer */
      systemChars?: number;
      secondInputChars?: number;
      lastAnswerChars?: number;
    }): Promise<string> => {
      const { agent, cleanup } = createAgentHarness();
      try {
        const targets = bindReplayModels(agent, 100_000);
        const tools = options.toolChars
          ? [
              {
                ...PROBE_TOOL,
                function: { ...PROBE_TOOL.function, description: "T".repeat(options.toolChars) },
              },
            ]
          : [];
        (agent as any).core.modelBindings.bindings.get("session-1").toolsForModel = tools;
        const answer =
          options.records === "readable"
            ? replayedAssistant(targets.main, "a-1", options.readableChars ?? 4_000)
            : replayedAssistant(targets.main, "a-1", options.boundChars ?? 400_000, "opaque");
        const lastContent = options.lastAnswerChars ? "A".repeat(options.lastAnswerChars) : "two";
        const lastAnswer = options.lastAnswerReadableChars
          ? replayedAssistant(targets.main, "a-2", options.lastAnswerReadableChars, "readable", lastContent)
          : undefined;
        const messages: BaseMessage[] = [
          new SystemMessage(options.systemChars ? "S".repeat(options.systemChars) : "system"),
          ...(options.leadingRound ? [makeUser("u-0", "zero"), makeAssistant("a-0", "zero")] : []),
          makeUser("u-1", options.heavyFirstInput ? "U".repeat(380_000) : "first"),
          answer.message,
          makeUser("u-2", options.secondInputChars ? "Q".repeat(options.secondInputChars) : "second"),
          lastAnswer?.message ?? makeAssistant("a-2", lastContent),
        ];
        if (options.records === "bound") {
          bindToRequestPrefix(targets.gate, messages, [answer.record], "main", tools);
        }
        const records = [
          ...(options.records === "none" ? [] : [answer.record]),
          ...(lastAnswer ? [lastAnswer.record] : []),
        ];
        if (records.length > 0) pendRecords(agent, "run-1", records);
        return await plannedCut(
          agent,
          messages,
          {
            maxTokens: 100_000,
            physicalRunId: "run-1",
            providerRejected: options.providerRejected,
          },
          plans,
        );
      } finally {
        cleanup();
      }
    };

    // the summary covers the first user input only; every kept answer then has a new prefix
    assert.equal(
      await compact({ providerRejected: true, records: "bound" }),
      "a-1",
    );
    assert.equal(plans[0].protectedNormalRounds, 0, "fewer than the protected rounds are kept");
    // 2.0.0's round cut (u-1, with three rounds) drops the bound reasoning too: it stays
    plans.length = 0;
    assert.equal(await compact({ providerRejected: true, records: "bound", leadingRound: true }), "u-1");
    assert.equal(plans[0].protectedNormalRounds, 2);
    // an estimate alone never forces that cut
    assert.equal(
      await compact({ providerRejected: false, records: "bound" }),
      "skipped",
    );
    // nor a rejection that a little reasoning cannot explain (1k tokens, below the 10k answer reserve, and the
    // request fits with it by the estimate): a summary would not cure it, so the history stays as it is (2.0.0)
    assert.equal(
      await compact({ providerRejected: true, records: "bound", boundChars: 4_000 }),
      "skipped",
    );
    // 12k tokens: the request fits with it by the estimate, but the rejection shows the estimate missed more than the
    // 10k reserve, which reasoning that large explains
    assert.equal(
      await compact({ providerRejected: true, records: "bound", boundChars: 48_000 }),
      "a-1",
    );
    // the tools are sent too: 85k tokens of tools and 8k of reasoning overflow the estimate, the tools alone do not
    assert.equal(
      await compact({ providerRejected: true, records: "bound", boundChars: 32_000, toolChars: 340_000 }),
      "a-1",
    );
    assert.equal(
      await compact({ providerRejected: true, records: "bound", boundChars: 32_000 }),
      "skipped",
      "control: without the tools 8k of reasoning fits",
    );
    // a request whose content or tools overflow on their own is 2.0.0's case: under the protected rounds nothing is
    // cut
    assert.equal(
      await compact({ providerRejected: true, records: "bound", heavyFirstInput: true }),
      "skipped",
    );
    assert.equal(
      await compact({ providerRejected: true, records: "bound", toolChars: 380_000 }),
      "skipped",
    );
    // a 36k-token system prompt and 40k tokens of content fit with 12k of reasoning left out (the rejection is
    // explained), but the tail from the oldest cut that leaves it out (a-1) does not fit with the 15k summary
    // reserve: the oldest later cut that fits takes its place (here a-2, after the 30k-token u-2). When none fits,
    // leaving the history would send the reasoning again and fail the turn: zero retention, which sends none
    assert.equal(
      await compact({
        providerRejected: true,
        records: "bound",
        boundChars: 48_000,
        systemChars: 144_000,
        secondInputChars: 120_000,
        lastAnswerChars: 40_000,
      }),
      "a-2",
    );
    assert.equal(
      await compact({
        providerRejected: true,
        records: "bound",
        boundChars: 48_000,
        systemChars: 144_000,
        lastAnswerChars: 160_000,
      }),
      "none",
    );
    // readable reasoning goes only with its answer: 12k tokens explain the rejection, and the oldest cut that leaves
    // a-1 out is u-2, also when 2.0.0's round cut (u-1) exists, which would keep a-1
    plans.length = 0;
    assert.equal(await compact({ providerRejected: true, records: "readable", readableChars: 48_000 }), "u-2");
    assert.equal(plans[0].protectedNormalRounds, 0);
    plans.length = 0;
    assert.equal(
      await compact({ providerRejected: true, records: "readable", readableChars: 48_000, leadingRound: true }),
      "u-2",
    );
    assert.equal(plans[0].protectedNormalRounds, 0);
    assert.equal(
      await compact({ providerRejected: false, records: "readable", readableChars: 48_000, leadingRound: true }),
      "u-1",
      "control: without a rejection 2.0.0's round cut stays",
    );
    // 85k tokens of tools and the 8k of readable reasoning the last answer still sends overflow without the 12k of
    // bound reasoning: no summary cures the rejection, the history stays as it is
    assert.equal(
      await compact({
        providerRejected: true,
        records: "bound",
        boundChars: 48_000,
        toolChars: 340_000,
        lastAnswerReadableChars: 32_000,
      }),
      "skipped",
    );
    assert.equal(
      await compact({
        providerRejected: true,
        records: "bound",
        boundChars: 48_000,
        toolChars: 340_000,
        lastAnswerReadableChars: 4_000,
      }),
      "a-1",
      "control: with 1k of it the request fits without the bound reasoning",
    );
    // the last answer's 10k of readable reasoning explains the rejection, but every tail keeps that answer (36k of
    // system prompt, 30k of content, 10k and the reserve overflow from any cut) and there is no cut at all (no size
    // or round cut, no cut that leaves it out): nothing to summarize, the history stays as it is (2.0.0 had no cut)
    assert.equal(
      await compact({
        providerRejected: true,
        records: "none",
        systemChars: 144_000,
        lastAnswerChars: 120_000,
        lastAnswerReadableChars: 40_000,
      }),
      "skipped",
    );
    // controls: no reasoning the request sends that explains the rejection (1k of readable reasoning)
    assert.equal(
      await compact({ providerRejected: true, records: "unbound" }),
      "skipped",
    );
    assert.equal(
      await compact({ providerRejected: true, records: "readable" }),
      "skipped",
    );
    assert.equal(
      await compact({ providerRejected: true, records: "none" }),
      "skipped",
    );
  },
);

await runCase(
  "a rejection the reasoning explains with no tail that fits goes to zero retention instead of failing the turn",
  async () => {
    // 100k window: 90k usable, 45k recent tail, 15k summary reserve. An earlier turn's answer sends back 12k tokens of
    // reasoning (models that drop earlier turns' encrypted reasoning never read it, so a content underestimate may be
    // the real cause), and the content of the last turn overflows every kept tail with the reserve: u-1, the last
    // message, is ~76k tokens. `marker`: after an inactive zero-retention marker, three rounds, the reasoning on a-1
    // and an ~80k a-3, so 2.0.0's resumed cut (u-2) overflows the same way. 2.0.0 went to zero retention here
    // whenever it compacted, also on its own rejection.
    const cut = async (options: {
      marker: boolean;
      redaction: "readable" | "opaque" | "none";
      providerRejected?: boolean;
      overflowsWithoutReplay?: boolean;
    }): Promise<string> => {
      const { agent, cleanup } = createAgentHarness();
      try {
        const targets = bindReplayModels(agent, 100_000);
        const reasonedId = options.marker ? "a-1" : "a-0";
        const reasoned = replayedAssistant(
          targets.main,
          reasonedId,
          48_000,
          options.redaction === "opaque" ? "opaque" : "readable",
        );
        const answer = (id: string): AIMessage =>
          id === reasonedId ? reasoned.message : makeAssistant(id, `answer ${id}`);
        const messages: BaseMessage[] = options.marker
          ? [
              new SystemMessage("system"),
              new HumanMessage({
                content: `${WHAT_HAVE_DONE_IN_THE_PAST_TAG}earlier work`,
                additional_kwargs: {
                  ...makeId("zero-marker"),
                  [TokenManager.LAST_COMPACTION_FLAG_KEY]: true,
                  zero_retention_compaction: true,
                },
              }),
              makeUser("u-1", "first"),
              answer("a-1"),
              makeUser("u-2", "second"),
              answer("a-2"),
              makeUser("u-3", "third"),
              makeAssistant("a-3", "A".repeat(320_000)),
            ]
          : [
              new SystemMessage("system"),
              makeUser("u-0", "first"),
              answer("a-0"),
              makeUser("u-1", "U".repeat(304_000)),
            ];
        if (options.redaction === "opaque") bindToRequestPrefix(targets.gate, messages, [reasoned.record]);
        if (options.redaction !== "none") pendRecords(agent, "run-1", [reasoned.record]);
        return await plannedCut(agent, messages, {
          maxTokens: 100_000,
          physicalRunId: "run-1",
          providerRejected: options.providerRejected === true,
          overflowsWithoutReplay: options.overflowsWithoutReplay,
        });
      } finally {
        cleanup();
      }
    };

    for (const marker of [false, true]) {
      for (const redaction of ["readable", "opaque"] as const) {
        const label = `marker ${marker}, ${redaction}`;
        // the 12k explain the rejection, but no tail leaves them out and fits: leaving the history would fail the
        // turn where 2.0.0 went on with zero retention
        assert.equal(await cut({ marker, redaction, providerRejected: true }), "none", label);
        // not sent yet: where 2.0.0 would not have compacted the history stays as it is, else 2.0.0's own plan
        assert.equal(await cut({ marker, redaction, overflowsWithoutReplay: false }), "skipped", label);
        assert.equal(await cut({ marker, redaction }), "none", label);
      }
      // control: no reasoning sent back, 2.0.0's case and its own plan on a rejection
      assert.equal(await cut({ marker, redaction: "none", providerRejected: true }), "none", `marker ${marker}`);
    }
  },
);

await runCase(
  "a rejection with no tail that fits keeps 2.0.0's outcome when the reasoning cannot explain it or nothing is cut",
  async () => {
    // 100k window: 90k usable, 45k recent tail, 15k summary reserve. `rounds: 3`: the last answer a-3 has 68k tokens of
    // content and sends back 8k of readable reasoning, below the 10k reserve, and the request fits with it by the
    // estimate: the reasoning cannot explain a rejection. 2.0.0's cut (the size cut a-3, or after a zero-retention
    // marker the resumed cut u-2) fits by its content, not with those 8k. `rounds: 1`: after a marker a 36k system
    // prompt and one round whose answer has 30k tokens of content and sends back 10k, which explain a rejection; no
    // cut after the marker leaves them out or fits.
    const cut = async (options: {
      marker: boolean;
      rounds: 1 | 3;
      providerRejected?: boolean;
      overflowsWithoutReplay?: boolean;
    }): Promise<string> => {
      const { agent, cleanup } = createAgentHarness();
      try {
        const targets = bindReplayModels(agent, 100_000);
        const many = options.rounds === 3;
        const last = replayedAssistant(
          targets.main,
          many ? "a-3" : "a-1",
          many ? 32_000 : 40_000,
          "readable",
          "A".repeat(many ? 272_000 : 120_000),
        );
        const messages: BaseMessage[] = [
          new SystemMessage(many ? "system" : "S".repeat(144_000)),
          ...(options.marker
            ? [
                new HumanMessage({
                  content: `${WHAT_HAVE_DONE_IN_THE_PAST_TAG}earlier work`,
                  additional_kwargs: {
                    ...makeId("zero-marker"),
                    [TokenManager.LAST_COMPACTION_FLAG_KEY]: true,
                    zero_retention_compaction: true,
                  },
                }),
              ]
            : []),
          makeUser("u-1", "first"),
          ...(many
            ? [
                makeAssistant("a-1", "one"),
                makeUser("u-2", "second"),
                makeAssistant("a-2", "two"),
                makeUser("u-3", "third"),
              ]
            : []),
          last.message,
        ];
        pendRecords(agent, "run-1", [last.record]);
        return await plannedCut(agent, messages, {
          maxTokens: 100_000,
          physicalRunId: "run-1",
          providerRejected: options.providerRejected === true,
          overflowsWithoutReplay: options.overflowsWithoutReplay,
        });
      } finally {
        cleanup();
      }
    };

    for (const marker of [false, true]) {
      const own = marker ? "u-2" : "a-3";
      // 2.0.0 had the same rejection: its own cut, never zero retention
      assert.equal(await cut({ marker, rounds: 3, providerRejected: true }), own, `marker ${marker}`);
      assert.equal(await cut({ marker, rounds: 3 }), own, `marker ${marker}`);
      assert.equal(await cut({ marker, rounds: 3, overflowsWithoutReplay: false }), "skipped", `marker ${marker}`);
    }
    // nothing after the marker is cut: the history stays as it is (2.0.0 had no cut)
    assert.equal(await cut({ marker: true, rounds: 1, providerRejected: true }), "skipped");
  },
);

await runCase(
  "ordinary model compaction succeeds before deterministic or zero-retention fallback",
  async () => {
    const { agent, events, cleanup } = createAgentHarness();
    try {
      const trace: string[] = [];
      (agent as any).core.decisions.getCompactionModelDecision = async () => {
        trace.push("ordinary-model");
        return { summary: "ordinary model summary" };
      };
      (agent as any).core.fallbackSummary.buildDeterministicFallbackSummary = async () => {
        trace.push("deterministic-emergency");
        throw new Error("deterministic fallback must not run");
      };
      (agent as any).core.zeroRetention.buildZeroRetentionCompactionCandidate = async () => {
        trace.push("zero-retention");
        throw new Error("zero-retention must not run");
      };

      const result = await (agent as any).core.compactor.tryCompactHistory(
        "session-1",
        makeMessages(),
        undefined,
        { maxTokens: 80_000 },
      );
      const marker = result.messages.find((message: BaseMessage) =>
        TokenManager.hasLastCompactionFlag(message),
      ) as any;
      assert.deepEqual(trace, ["ordinary-model"]);
      assert.equal(
        marker.additional_kwargs?.zero_retention_compaction,
        undefined,
      );
      assert.equal(
        marker.additional_kwargs?.[
          TokenManager.COMPACTION_PROTECTED_ROUNDS_KEY
        ],
        undefined,
      );
      assert.equal(
        events.find((event) => event.type === "compaction_boundary")
          ?.protectedNormalRounds,
        2,
      );
    } finally {
      cleanup();
    }
  },
);

await runCase(
  "deterministic emergency succeeds before zero-retention fallback",
  async () => {
    const { agent, events, cleanup } = createAgentHarness();
    try {
      const trace: string[] = [];
      (agent as any).core.decisions.getCompactionModelDecision = async () => {
        trace.push("ordinary-model");
        throw new Error("ordinary model unavailable");
      };
      (agent as any).core.fallbackSummary.buildDeterministicFallbackSummary = async () => {
        trace.push("deterministic-emergency");
        return "deterministic emergency summary";
      };
      (agent as any).core.zeroRetention.buildZeroRetentionCompactionCandidate = async () => {
        trace.push("zero-retention");
        throw new Error("zero-retention must not run");
      };

      const result = await (agent as any).core.compactor.tryCompactHistory(
        "session-1",
        makeMessages(),
        undefined,
        { maxTokens: 80_000 },
      );
      const marker = result.messages.find((message: BaseMessage) =>
        TokenManager.hasLastCompactionFlag(message),
      ) as any;
      assert.deepEqual(trace, ["ordinary-model", "deterministic-emergency"]);
      assert.equal(marker.additional_kwargs?.fallback_compaction, true);
      assert.equal(
        marker.additional_kwargs?.zero_retention_compaction,
        undefined,
      );
      assert.equal(
        events.find((event) => event.type === "compaction_boundary")
          ?.protectedNormalRounds,
        2,
      );
    } finally {
      cleanup();
    }
  },
);

await runCase(
  "deterministic digest stays inside a hard character budget",
  () => {
    const messages = [
      makeUser("u1", "first request " + "a".repeat(20_000)),
      makeAssistant("a1", "answer " + "b".repeat(20_000)),
      makeTool("t1", "tool " + "c".repeat(20_000)),
    ];
    const result = buildDeterministicCompactionDigest({
      messages,
      totalMessageCount: messages.length,
      protectedTailMessageCount: 2,
      maxChars: 4_000,
    });

    assert.ok(result.digest.length <= 4_000);
    assert.ok(result.digest.includes("Emergency deterministic compaction"));
    assert.ok(result.digest.includes("Selected digest entries"));
  },
);

await runCase(
  "model failure inserts fallback compaction with exported prefix history",
  async () => {
    const { agent, tempDir, events, cleanup } = createAgentHarness();
    try {
      const messages = makeMessages();
      const result = await runFallbackCompaction(agent, messages);

      assert.equal(result.changed, true);
      assert.ok(
        result.messages.length < messages.length + 1,
        "the graph-facing result should be reduced to the bounded runtime window",
      );
      const durable = agent.exportChatSession("session-1");
      assert.equal(
        durable?.messages.length,
        messages.length + 1,
        "the authoritative transcript should retain all history plus the inserted summary",
      );
      const summary = result.messages.find((message) =>
        TokenManager.hasLastCompactionFlag(message),
      ) as any;
      assert.ok(summary, "fallback summary should be inserted");
      assert.equal(summary.additional_kwargs?.fallback_compaction, true);
      assert.match(String(summary.content), /^WHAT_HAVE_DONE_IN_THE_PAST:/);
      assert.ok(String(summary.content).includes(PASS_CHAT_HISTORY_TAG));
      assert.ok(
        String(summary.content).includes("Markdown Export Path:"),
        "summary should include a hidden exported-history path",
      );

      const pathMatch = String(summary.content).match(
        /Markdown Export Path: (.+)/,
      );
      assert.ok(pathMatch?.[1], "export path should be present");
      const exportPath = pathMatch![1].trim();
      assert.ok(
        exportPath.startsWith(
          path.join(tempDir, "fallback-compaction-history"),
        ),
      );
      assert.match(
        path.basename(exportPath),
        /^pass-chat_[a-f0-9]{12}_[a-f0-9]{12}\.md$/,
      );
      assert.ok(fs.existsSync(exportPath));
      const exported = fs.readFileSync(exportPath, "utf8");
      assert.ok(exported.includes("first historical request"));
      assert.ok(exported.includes("second historical request"));
      assert.ok(!exported.includes("third protected request"));
      assert.ok(!exported.includes("fourth protected request"));

      const insertionIndex = (resolveCompactionPlan(messages, undefined) as any)
        .plan.cutIndex;
      const durableIds =
        durable?.messages.map((message: any) => message.id) || [];
      const originalIds = messages.map((message) =>
        String(message.additional_kwargs?._gyshellMessageId || ""),
      );
      assert.deepEqual(
        durableIds.slice(0, insertionIndex),
        originalIds.slice(0, insertionIndex),
        "the durable prefix should remain in order",
      );
      assert.notEqual(
        durableIds[insertionIndex],
        originalIds[insertionIndex],
        "the durable cut should contain a newly inserted summary marker",
      );
      assert.equal(
        durableIds[insertionIndex + 1],
        originalIds[insertionIndex],
        "the first protected backend message should remain exact after the durable summary",
      );
      assert.equal(
        durableIds[durableIds.length - 1],
        String(
          messages[messages.length - 1].additional_kwargs?._gyshellMessageId || "",
        ),
        "the last protected backend message should remain exact in the raw transcript",
      );

      const view = buildDynamicRequestHistory(result.messages);
      assert.ok(TokenManager.estimateMessages(view) < 20_000);
      assert.ok(
        view.some((message) =>
          String(message.content).includes("third protected request"),
        ),
        "protected tail should be model-visible",
      );
      assert.ok(events.some((event) => event.type === "compaction_boundary"));
      assert.ok(events.some((event) => event.type === "sub_tool_finished"));
    } finally {
      cleanup();
    }
  },
);

await runCase("fallback exported history title stays single-line", async () => {
  const { agent, cleanup } = createAgentHarness();
  try {
    (agent as any).core.sessions.ports.uiHistoryService.renameSession(
      "session-1",
      `long fallback title ${"word ".repeat(500)}`,
    );

    const result = await runFallbackCompaction(agent, makeMessages());
    const summary = result.messages.find((message) =>
      TokenManager.hasLastCompactionFlag(message),
    ) as any;
    const lines = String(summary.content).split("\n");
    const titleIndex = lines.findIndex((line) =>
      line.startsWith("Chat Title:"),
    );

    assert.notEqual(titleIndex, -1, "summary should include a chat title");
    assert.equal(
      lines[titleIndex + 1]?.startsWith("Chat Session ID:"),
      true,
      "a clipped chat title must not spill onto unlabeled lines",
    );
    assert.ok(lines[titleIndex].includes("...[truncated "));
  } finally {
    cleanup();
  }
});

await runCase(
  "deleting a session removes durable fallback history exports",
  async () => {
    const { agent, cleanup } = createAgentHarness();
    try {
      const result = await runFallbackCompaction(agent, makeMessages());
      const summary = result.messages.find((message) =>
        TokenManager.hasLastCompactionFlag(message),
      ) as any;
      const pathMatch = String(summary.content).match(
        /Markdown Export Path: (.+)/,
      );
      assert.ok(pathMatch?.[1], "export path should be present");
      const exportPath = pathMatch![1].trim();
      assert.ok(fs.existsSync(exportPath));

      agent.deleteChatSession("session-1");

      assert.equal(fs.existsSync(exportPath), false);
    } finally {
      cleanup();
    }
  },
);

await runCase(
  "rollback removes only unreferenced fallback history exports",
  async () => {
    const { agent, cleanup } = createAgentHarness();
    try {
      const exportPath = await (
        agent as any
      ).core.fallbackExports.exportService.exportMarkdown({
        sessionId: "rollback-session",
        title: "Rollback fallback history",
        markdown: "# Rollback fallback history\nexact old detail",
      });
      const summary = new HumanMessage({
        content: `${WHAT_HAVE_DONE_IN_THE_PAST_TAG}summary\n\n${PASS_CHAT_HISTORY_TAG}Markdown Export Path: ${exportPath}\nInstruction: read if needed.\n`,
        additional_kwargs: {
          _gyshellMessageId: "rollback-summary",
          [TokenManager.LAST_COMPACTION_FLAG_KEY]: true,
          fallback_compaction: true,
        },
      });
      const userOne = makeUser("rollback-user-1", "protected one");
      const assistantOne = makeAssistant("rollback-assistant-1", "answer one");
      const userTwo = makeUser("rollback-user-2", "protected two");
      const assistantTwo = makeAssistant("rollback-assistant-2", "answer two");
      const storedMessages = mapChatMessagesToStoredMessages([
        summary,
        userOne,
        assistantOne,
        userTwo,
        assistantTwo,
      ]) as any[];
      (agent as any).core.sessions.ports.chatHistoryService.saveSession({
        id: "rollback-session",
        title: "Rollback Session",
        lastCheckpointOffset: 0,
        messages: new Map([
          ["rollback-summary", storedMessages[0]],
          ["rollback-user-1", storedMessages[1]],
          ["rollback-assistant-1", storedMessages[2]],
          ["rollback-user-2", storedMessages[3]],
          ["rollback-assistant-2", storedMessages[4]],
        ]),
      });

      assert.ok(fs.existsSync(exportPath));
      const keepResult = agent.rollbackToMessage(
        "rollback-session",
        "rollback-assistant-2",
      );
      assert.equal(keepResult.ok, true);
      assert.ok(
        fs.existsSync(exportPath),
        "rollback that keeps the summary should keep its export",
      );

      const removeResult = agent.rollbackToMessage(
        "rollback-session",
        "rollback-summary",
      );
      assert.equal(removeResult.ok, true);
      assert.equal(
        fs.existsSync(exportPath),
        false,
        "rollback that removes the fallback summary should delete its export",
      );
    } finally {
      cleanup();
    }
  },
);

await runCase(
  "rollback ignores fallback export paths owned by another session",
  async () => {
    const { agent, cleanup } = createAgentHarness();
    try {
      const otherSessionPath = await (
        agent as any
      ).core.fallbackExports.exportService.exportMarkdown({
        sessionId: "other-rollback-session",
        title: "Other rollback fallback history",
        markdown: "# Other rollback fallback history\n",
      });
      const summary = new HumanMessage({
        content: `${WHAT_HAVE_DONE_IN_THE_PAST_TAG}summary\n\n${PASS_CHAT_HISTORY_TAG}Markdown Export Path: ${otherSessionPath}\nInstruction: read if needed.\n`,
        additional_kwargs: {
          _gyshellMessageId: "cross-rollback-summary",
          [TokenManager.LAST_COMPACTION_FLAG_KEY]: true,
          fallback_compaction: true,
        },
      });
      const user = makeUser("cross-rollback-user", "protected one");
      const assistant = makeAssistant("cross-rollback-assistant", "answer one");
      const storedMessages = mapChatMessagesToStoredMessages([
        summary,
        user,
        assistant,
      ]) as any[];
      (agent as any).core.sessions.ports.chatHistoryService.saveSession({
        id: "rollback-cross-session",
        title: "Rollback Cross Session",
        lastCheckpointOffset: 0,
        messages: new Map([
          ["cross-rollback-summary", storedMessages[0]],
          ["cross-rollback-user", storedMessages[1]],
          ["cross-rollback-assistant", storedMessages[2]],
        ]),
      });

      assert.ok(fs.existsSync(otherSessionPath));

      const removeResult = agent.rollbackToMessage(
        "rollback-cross-session",
        "cross-rollback-summary",
      );

      assert.equal(removeResult.ok, true);
      assert.equal(
        fs.existsSync(otherSessionPath),
        true,
        "rollback must not delete a fallback export owned by another session",
      );
    } finally {
      cleanup();
    }
  },
);

await runCase("empty model summary also uses fallback compaction", async () => {
  const { agent, cleanup } = createAgentHarness();
  try {
    const result = await runFallbackCompaction(agent, makeMessages(), "empty");
    const summary = result.messages.find((message) =>
      TokenManager.hasLastCompactionFlag(message),
    ) as any;

    assert.equal(result.changed, true);
    assert.equal(summary.additional_kwargs?.fallback_compaction, true);
    assert.ok(
      String(summary.content).includes(
        "Compaction model failure reason: empty compaction summary",
      ),
    );
  } finally {
    cleanup();
  }
});

await runCase(
  "fallback compaction survives missing UI anchor without exporting tail",
  async () => {
    const { agent, cleanup } = createAgentHarness({
      omitProtectedAnchor: true,
    });
    try {
      const result = await runFallbackCompaction(agent, makeMessages());
      const summary = result.messages.find((message) =>
        TokenManager.hasLastCompactionFlag(message),
      ) as any;

      assert.equal(result.changed, true);
      assert.ok(
        String(summary.content).includes(
          "protected-tail UI anchor was not found",
        ),
      );
      assert.ok(
        !String(summary.content).includes("Markdown Export Path:"),
        "missing anchor should not export an imprecise history slice",
      );
    } finally {
      cleanup();
    }
  },
);

await runCase(
  "fallback digest respects previous compaction and pruned tool materialization",
  async () => {
    const { agent, cleanup } = createAgentHarness();
    try {
      const previousSummary = new HumanMessage({
        content: `${WHAT_HAVE_DONE_IN_THE_PAST_TAG}previous compacted safe summary`,
        additional_kwargs: {
          _gyshellMessageId: "backend-previous-summary",
          [TokenManager.LAST_COMPACTION_FLAG_KEY]: true,
        },
      });
      const messages: BaseMessage[] = [
        new SystemMessage({
          content: "System instruction",
          additional_kwargs: makeId("backend-system"),
        }),
        makeUser("backend-old-hidden-user", "RAW_BEFORE_LAST_COMPACTION"),
        makePrunedTool(
          "backend-old-hidden-tool",
          "RAW_PRUNED_BEFORE_LAST_COMPACTION",
        ),
        previousSummary,
        makeUser("backend-visible-user-1", "visible historical request 1"),
        makePrunedTool(
          "backend-visible-pruned-tool",
          "RAW_PRUNED_AFTER_LAST_COMPACTION",
        ),
        makeAssistant("backend-visible-assistant-1", "visible answer 1"),
        makeUser("backend-visible-user-2", "visible historical request 2"),
        makeAssistant("backend-visible-assistant-2", "visible answer 2"),
        makeUser("backend-protected-user-1", "protected request 1"),
        makeAssistant("backend-protected-assistant-1", "protected answer 1"),
        makeUser("backend-protected-user-2", "protected request 2"),
      ];

      const result = await runFallbackCompaction(agent, messages);
      const summary = [...result.messages]
        .reverse()
        .find((message) => TokenManager.hasLastCompactionFlag(message)) as any;
      const content = String(summary.content);

      assert.ok(content.includes("previous compacted safe summary"));
      assert.ok(content.includes(TokenManager.PRUNED_CONTENT_PLACEHOLDER));
      assert.ok(!content.includes("RAW_BEFORE_LAST_COMPACTION"));
      assert.ok(!content.includes("RAW_PRUNED_BEFORE_LAST_COMPACTION"));
      assert.ok(!content.includes("RAW_PRUNED_AFTER_LAST_COMPACTION"));
    } finally {
      cleanup();
    }
  },
);

await runCase(
  "fallback summary stays under hard cap with huge failure diagnostics",
  async () => {
    const { agent, cleanup } = createAgentHarness();
    try {
      (agent as any).core.sessions.ports.uiHistoryService.renameSession(
        "session-1",
        "huge title ".repeat(30_000),
      );
      (agent as any).core.decisions.getCompactionModelDecision = async () => {
        throw new Error("huge provider error ".repeat(30_000));
      };

      const result = await (agent as any).core.compactor.tryCompactHistory(
        "session-1",
        makeMessages(),
        undefined,
      );
      const summary = result.messages.find((message: BaseMessage) =>
        TokenManager.hasLastCompactionFlag(message),
      ) as any;
      const content = String(summary.content);

      assert.equal(result.changed, true);
      assert.ok(
        content.length <= 60_000 + WHAT_HAVE_DONE_IN_THE_PAST_TAG.length,
      );
      assert.ok(content.includes("Markdown Export Path:"));
      assert.ok(content.includes("huge provider error"));
    } finally {
      cleanup();
    }
  },
);

await runCase(
  "fallback guidance handles unavailable local terminal",
  async () => {
    const { agent, cleanup } = createAgentHarness({
      hasLocalTerminal: false,
    });
    try {
      const result = await runFallbackCompaction(agent, makeMessages());
      const summary = result.messages.find((message) =>
        TokenManager.hasLastCompactionFlag(message),
      ) as any;

      assert.ok(
        String(summary.content).includes(
          "Recommended Local Terminal Tab: unavailable",
        ),
      );
    } finally {
      cleanup();
    }
  },
);

await runCase(
  "emergency fallback cannot bypass the ordinary minimum-round guard",
  async () => {
    const { agent, events, cleanup } = createAgentHarness();
    try {
      const trace: string[] = [];
      (agent as any).core.decisions.getCompactionModelDecision = async () => {
        trace.push("ordinary-model");
        throw new Error("must not run");
      };
      (agent as any).core.fallbackSummary.buildDeterministicFallbackSummary = async () => {
        trace.push("deterministic-emergency");
        throw new Error("must not run");
      };
      (agent as any).core.zeroRetention.buildZeroRetentionCompactionCandidate = async () => {
        trace.push("zero-retention");
        throw new Error("must not run");
      };

      const messages = [
        new SystemMessage("system"),
        makeUser("guard-user-1", "round one"),
        makeAssistant("guard-assistant-1", "answer one"),
        makeUser("guard-user-2", "round two"),
      ];
      const result = await (agent as any).core.compactor.tryCompactHistory(
        "session-1",
        messages,
        undefined,
        { maxTokens: 15_000 },
      );

      assert.equal(result.changed, false);
      assert.equal(result.messages, messages);
      assert.deepEqual(trace, []);
      assert.ok(
        !events.some(
          (event) =>
            event.type === "sub_tool_started" &&
            event.title === "Compaction...",
        ),
      );
      assert.ok(!events.some((event) => event.type === "compaction_boundary"));
    } finally {
      cleanup();
    }
  },
);

await runCase(
  "emergency fallback cannot bypass an ordinary marker collision",
  async () => {
    const { agent, events, cleanup } = createAgentHarness();
    try {
      const trace: string[] = [];
      (agent as any).core.decisions.getCompactionModelDecision = async () => {
        trace.push("ordinary-model");
        throw new Error("must not run");
      };
      (agent as any).core.fallbackSummary.buildDeterministicFallbackSummary = async () => {
        trace.push("deterministic-emergency");
        throw new Error("must not run");
      };
      (agent as any).core.zeroRetention.buildZeroRetentionCompactionCandidate = async () => {
        trace.push("zero-retention");
        throw new Error("must not run");
      };

      const messages = makeMessages();
      (messages[5] as any).additional_kwargs = {
        ...((messages[5] as any).additional_kwargs || {}),
        [TokenManager.LAST_COMPACTION_FLAG_KEY]: true,
      };
      const result = await (agent as any).core.compactor.tryCompactHistory(
        "session-1",
        messages,
        undefined,
        { maxTokens: 15_000 },
      );

      assert.equal(result.changed, false);
      assert.equal(result.messages, messages);
      assert.deepEqual(trace, []);
      assert.ok(
        !events.some(
          (event) =>
            event.type === "sub_tool_started" &&
            event.title === "Compaction...",
        ),
      );
      assert.ok(!events.some((event) => event.type === "compaction_boundary"));
    } finally {
      cleanup();
    }
  },
);

await runCase(
  "abort errors do not trigger deterministic fallback",
  async () => {
    const { agent, events, cleanup } = createAgentHarness();
    try {
      const abortError = new Error("AbortError");
      abortError.name = "AbortError";
      (agent as any).core.decisions.getCompactionModelDecision = async () => {
        throw abortError;
      };

      await assert.rejects(
        () =>
          (agent as any).core.compactor.tryCompactHistory(
            "session-1",
            makeMessages(),
            undefined,
          ),
        /AbortError/,
      );
      assert.ok(!events.some((event) => event.type === "compaction_boundary"));
      assert.ok(events.some((event) => event.type === "sub_tool_finished"));
    } finally {
      cleanup();
    }
  },
);

await runCase(
  "abort during deterministic fallback does not insert compaction marker",
  async () => {
    const { agent, events, cleanup } = createAgentHarness();
    try {
      const controller = new AbortController();
      (agent as any).core.decisions.getCompactionModelDecision = async () => {
        throw new Error("compaction input exceeded context");
      };
      const exportService = (agent as any)
        .core.fallbackExports.exportService;
      const originalExportMarkdown =
        exportService.exportMarkdown.bind(exportService);
      let exportedPath: string | null = null;
      exportService.exportMarkdown = async (input: any) => {
        exportedPath = await originalExportMarkdown(input);
        controller.abort();
        return exportedPath;
      };

      await assert.rejects(
        () =>
          (agent as any).core.compactor.tryCompactHistory(
            "session-1",
            makeMessages(),
            controller.signal,
          ),
        /AbortError/,
      );

      assert.ok(!events.some((event) => event.type === "compaction_boundary"));
      assert.ok(events.some((event) => event.type === "sub_tool_finished"));
      assert.ok(exportedPath, "the abort test should write an export first");
      assert.equal(
        fs.existsSync(exportedPath),
        false,
        "aborting after export must clean up the unreferenced export",
      );
    } finally {
      cleanup();
    }
  },
);

await runCase(
  "abort after model summary success finishes compaction progress",
  async () => {
    const { agent, events, cleanup } = createAgentHarness();
    try {
      const controller = new AbortController();
      (agent as any).core.decisions.getCompactionModelDecision = async () => {
        controller.abort();
        return { summary: "model summary" };
      };

      await assert.rejects(
        () =>
          (agent as any).core.compactor.tryCompactHistory(
            "session-1",
            makeMessages(),
            controller.signal,
          ),
        /AbortError/,
      );

      assert.ok(!events.some((event) => event.type === "compaction_boundary"));
      assert.ok(events.some((event) => event.type === "sub_tool_finished"));
    } finally {
      cleanup();
    }
  },
);

await runCase(
  "existing compaction marker still compacts request view after profile max increase",
  () => {
    const messages = makeMessages();
    const summary = new HumanMessage({
      content: `${WHAT_HAVE_DONE_IN_THE_PAST_TAG}previous summary`,
      additional_kwargs: {
        _gyshellMessageId: "backend-summary",
        [TokenManager.LAST_COMPACTION_FLAG_KEY]: true,
      },
    });
    const withMarker = [...messages.slice(0, 4), summary, ...messages.slice(4)];
    const view = buildDynamicRequestHistory(withMarker);

    assert.ok(
      view.some((message) => TokenManager.hasLastCompactionFlag(message)),
    );
    assert.ok(
      !view.some((message) =>
        String(message.content).includes("first historical request"),
      ),
      "request view should keep the last compaction boundary instead of expanding old history",
    );
    assert.ok(
      view.some((message) =>
        String(message.content).includes("third protected request"),
      ),
    );
  },
);

await runCase(
  "token node sends a newly pruned view normally before any compaction",
  async () => {
    const { agent, cleanup } = createAgentHarness();
    try {
      const oldLargeTool = makeTool("old-large", "x".repeat(120_000));
      const recentTools = Array.from({ length: 10 }, (_, index) =>
        makeTool(`recent-${index}`, "ok"),
      );
      const messages = [
        makeUser("large-user", "y".repeat(100_000)),
        oldLargeTool,
        ...recentTools,
      ];
      let compactionCalls = 0;
      (agent as any).core.compactor.tryCompactHistory = async (
        _sessionId: string,
        nextMessages: BaseMessage[],
      ) => {
        compactionCalls += 1;
        assert.equal(
          TokenManager.hasPruneLabel(nextMessages[1]),
          true,
          "compaction must receive the newly pruned history",
        );
        return { changed: false, messages: nextMessages };
      };

      const node = (agent as any).core.nodes.token_pruner_runtime;
      const prunedResult = await node.invoke({
        sessionId: "session-1",
        messages,
        token_state: { current_tokens: 100_000, max_tokens: 30_000 },
        pendingToolCalls: [],
        pendingToolSupplementMessages: [],
      });
      assert.equal(
        compactionCalls,
        0,
        "a local post-prune estimate must not trigger compaction",
      );
      assert.equal(
        TokenManager.hasPruneLabel(prunedResult.messages[1]),
        true,
        "the labeled history must continue to the normal model request",
      );

      compactionCalls = 0;
      await node.invoke({
        sessionId: "session-1",
        messages: [
          makeUser("small-user", "continue"),
          oldLargeTool,
          ...recentTools,
        ],
        token_state: { current_tokens: 100_000, max_tokens: 40_000 },
        pendingToolCalls: [],
        pendingToolSupplementMessages: [],
      });
      assert.equal(
        compactionCalls,
        0,
        "the stale pre-prune usage count must not force compaction after the materialized request fits",
      );

      compactionCalls = 0;
      await node.invoke({
        sessionId: "session-1",
        messages: [
          makeUser("usage-only-user", "继续"),
          makePrunedTool("already-pruned", "old output"),
        ],
        token_state: { current_tokens: 100_000, max_tokens: 40_000 },
        pendingToolCalls: [],
        pendingToolSupplementMessages: [],
      });
      assert.equal(
        compactionCalls,
        1,
        "an overflow reported by the provider must remain authoritative when prune changed nothing",
      );
    } finally {
      cleanup();
    }
  },
);

await runCase(
  "zero-retention runs only after ordinary and deterministic compaction fail",
  async () => {
    const { agent, tempDir, events, cleanup } = createAgentHarness();
    try {
      const messages = makeMessages().map((message, index) => {
        if (index === 6) {
          return makeUser(
            "backend-user-3",
            `third protected request ${"p".repeat(40_000)}`,
          );
        }
        if (index === 8) {
          return makeUser(
            "backend-user-4",
            `fourth protected request ${"q".repeat(40_000)}`,
          );
        }
        return message;
      });
      forceOrdinaryCompactionFailure(agent);

      const result = await (agent as any).core.compactor.tryCompactHistory(
        "session-1",
        messages,
        undefined,
        { maxTokens: 15_000 },
      );
      assert.equal(result.changed, true);
      const summary = result.messages[result.messages.length - 1] as any;
      assert.equal(summary.additional_kwargs?.zero_retention_compaction, true);
      assert.equal(
        summary.additional_kwargs?.[
          TokenManager.COMPACTION_PROTECTED_ROUNDS_KEY
        ],
        0,
      );

      const view = buildDynamicRequestHistory(result.messages);
      assert.equal(
        view.includes(messages[1]),
        false,
        "no original historical turn may remain in the active request view",
      );
      assert.equal(
        view.some((message) =>
          String(message.content).includes(
            "Zero-retention emergency context recovery is active",
          ),
        ),
        true,
      );

      const pathMatch = String(summary.content).match(
        /Markdown Export Path: (.+)/,
      );
      assert.ok(pathMatch?.[1]);
      const exported = fs.readFileSync(pathMatch![1].trim(), "utf8");
      assert.ok(exported.includes("first historical request"));
      assert.ok(exported.includes("fourth protected request"));
      assert.ok(exported.includes("BEGIN_GYSHELL_BACKEND_HISTORY_JSON"));
      assert.ok(exported.includes("backend-user-4"));
      assert.ok(
        exported.includes("[[GYSHELL-WRAPPED-LINE-V1"),
        "oversized stored-message fields must use reversible physical-line chunks",
      );
      assert.ok(
        exported.split("\n").every((line) => line.length <= MAX_LINE_LENGTH),
        "every physical export line must stay below read_file's irreversible clipping limit",
      );
      const unwrapped = unwrapZeroRetentionExport(exported);
      assert.ok(
        unwrapped.includes(`third protected request ${"p".repeat(40_000)}`),
        "the reversible export must retain the complete oversized request",
      );
      assert.ok(
        unwrapped.includes(`fourth protected request ${"q".repeat(40_000)}`),
      );
      const firstReadPage = readTextFile({
        filePath: pathMatch![1].trim(),
        bytes: fs.readFileSync(pathMatch![1].trim()),
        offset: 0,
        limit: 5,
      });
      assert.match(firstReadPage, /File has more lines/);
      assert.ok(!firstReadPage.includes(`${"x".repeat(MAX_LINE_LENGTH)}...`));
      assert.equal(
        fs
          .readdirSync(path.join(tempDir, "fallback-compaction-history"))
          .filter((name) => name.endsWith(".md")).length,
        1,
        "zero-retention recovery should create exactly one managed export",
      );

      const boundary = events.find(
        (event) =>
          event.type === "compaction_boundary" &&
          event.protectedNormalRounds === 0,
      );
      assert.ok(boundary);
      assert.equal(boundary.boundaryTargetMessageId, undefined);
      assert.equal(boundary.boundaryPreviousMessageId, "backend-user-4");
    } finally {
      cleanup();
    }
  },
);

await runCase(
  "zero-retention capsule fits the legacy estimate without truncating its export",
  async () => {
    const { agent, cleanup } = createAgentHarness();
    try {
      const messages = makeMessages().map((message, index) =>
        index === 8
          ? makeUser("backend-user-4", `继续未完成任务 ${"界".repeat(40_000)}`)
          : message,
      );
      forceOrdinaryCompactionFailure(agent);

      const result = await (agent as any).core.compactor.tryCompactHistory(
        "session-1",
        messages,
        undefined,
        { maxTokens: 15_000 },
      );
      const marker = result.messages[result.messages.length - 1] as any;
      const requestView = buildDynamicRequestHistory(result.messages);
      assert.equal(marker.additional_kwargs?.zero_retention_compaction, true);
      assert.equal(
        TokenManager.isOverflow(
          TokenManager.estimateMessages(requestView),
          15_000,
        ),
        false,
      );
      const pathMatch = String(marker.content).match(
        /Markdown Export Path: (.+)/,
      );
      assert.ok(pathMatch?.[1]);
      const exported = unwrapZeroRetentionExport(
        fs.readFileSync(pathMatch![1].trim(), "utf8"),
      );
      assert.ok(
        exported.includes("界".repeat(4_000)),
        "adaptive prompt shrinking must not truncate the complete exported history",
      );
    } finally {
      cleanup();
    }
  },
);

await runCase(
  "a committed zero-retention boundary recovers its exact marker after node failure",
  async () => {
    const { agent, chatHistory, events, cleanup } = createAgentHarness();
    try {
      const physicalRunId = "failed-model-run";
      const oldMarker = makeUser("old-compaction-marker", "old summary");
      (oldMarker as any).additional_kwargs = {
        ...(oldMarker as any).additional_kwargs,
        [TokenManager.LAST_COMPACTION_FLAG_KEY]: true,
      };
      const checkpointMessages = [...makeMessages(), oldMarker];
      const candidate = buildCompactionCandidate({
        messages: checkpointMessages,
        insertionIndex: checkpointMessages.length,
        summaryText: "zero-retention recovery bridge",
        logLabel: "test zero-retention compaction",
        protectedNormalRounds: 0,
        additionalKwargs: {
          fallback_compaction: true,
          zero_retention_compaction: true,
        },
      });
      openRun(agent, physicalRunId);
      (agent as any).core.compactionCommit.commitCompactionCandidate(
        "session-1",
        candidate,
        "test-progress",
        physicalRunId,
      );
      (agent as any).core.graph.compiled = {
        getState: async () => ({
          values: {
            messages: checkpointMessages,
            pendingToolSupplementMessages: [],
          },
        }),
      };

      await (agent as any).core.checkpointRecovery.trySaveSessionFromCheckpoint(
        "session-1",
        physicalRunId,
      );
      const boundary = events.find(
        (event) => event.type === "compaction_boundary",
      );
      const saved = chatHistory.loadSession("session-1");
      const savedIds = new Set(
        Array.from(saved?.messages.values() || []).map(
          (message: any) => message?.data?.additional_kwargs?._gyshellMessageId,
        ),
      );
      assert.equal(
        boundary.summaryMessageId,
        candidate.summaryMessageBackendId,
      );
      assert.equal(savedIds.has(candidate.summaryMessageBackendId), true);
      assert.equal(savedIds.has("old-compaction-marker"), true);
    } finally {
      cleanup();
    }
  },
);

await runCase(
  "checkpoint state newer than the exact zero-retention marker is never overwritten",
  async () => {
    const { agent, chatHistory, cleanup } = createAgentHarness();
    try {
      const physicalRunId = "completed-model-node-run";
      const candidate = buildCompactionCandidate({
        messages: makeMessages(),
        insertionIndex: makeMessages().length,
        summaryText: "zero-retention recovery bridge",
        logLabel: "test zero-retention compaction",
        protectedNormalRounds: 0,
        additionalKwargs: {
          fallback_compaction: true,
          zero_retention_compaction: true,
        },
      });
      const newerAssistant = makeAssistant(
        "assistant-after-compaction",
        "newer checkpoint content",
      );
      openRun(agent, physicalRunId);
      (agent as any).core.compactionCommit.commitCompactionCandidate(
        "session-1",
        candidate,
        "test-progress",
        physicalRunId,
      );
      (agent as any).core.graph.compiled = {
        getState: async () => ({
          values: {
            messages: [...candidate.messages, newerAssistant],
            pendingToolSupplementMessages: [],
          },
        }),
      };

      await (agent as any).core.checkpointRecovery.trySaveSessionFromCheckpoint(
        "session-1",
        physicalRunId,
      );
      const saved = chatHistory.loadSession("session-1");
      const savedIds = new Set(
        Array.from(saved?.messages.values() || []).map(
          (message: any) => message?.data?.additional_kwargs?._gyshellMessageId,
        ),
      );
      assert.equal(savedIds.has(candidate.summaryMessageBackendId), true);
      assert.equal(savedIds.has("assistant-after-compaction"), true);
    } finally {
      cleanup();
    }
  },
);

await runCase(
  "zero-retention recovery creates a local reader when only SSH tabs exist",
  async () => {
    const { agent, terminalService, cleanup } = createAgentHarness({
      hasLocalTerminal: false,
    });
    try {
      const messages = makeMessages().map((message, index) =>
        index === 8
          ? makeUser(
              "backend-user-4",
              `fourth protected request ${"q".repeat(80_000)}`,
            )
          : message,
      );
      forceOrdinaryCompactionFailure(agent);

      const result = await (agent as any).core.compactor.tryCompactHistory(
        "session-1",
        messages,
        undefined,
        { maxTokens: 15_000 },
      );
      const marker = result.messages[result.messages.length - 1] as any;
      assert.equal(marker.additional_kwargs?.zero_retention_compaction, true);
      assert.equal(terminalService.createdLocalTerminals, 1);
      assert.match(
        String(
          marker.additional_kwargs?.zero_retention_local_terminal_id || "",
        ),
        /^local-/,
      );
    } finally {
      cleanup();
    }
  },
);

await runCase(
  "zero-retention recovery preserves an opaque local terminal ID",
  async () => {
    const localTerminalId = " local-main ";
    const { agent, cleanup } = createAgentHarness({ localTerminalId });
    try {
      const messages = makeMessages().map((message, index) =>
        index === 8
          ? makeUser(
              "backend-user-4",
              `fourth protected request ${"q".repeat(80_000)}`,
            )
          : message,
      );
      forceOrdinaryCompactionFailure(agent);

      const result = await (agent as any).core.compactor.tryCompactHistory(
        "session-1",
        messages,
        undefined,
        { maxTokens: 15_000 },
      );
      const marker = result.messages[result.messages.length - 1] as any;
      assert.equal(
        marker.additional_kwargs?.zero_retention_local_terminal_id,
        localTerminalId,
      );

      const active = (agent as any).core.zeroRetention.findActiveZeroRetentionRecovery(
        "session-1",
        result.messages,
      );
      assert.ok(active);
      assert.equal(active.localTerminalId, localTerminalId);

      marker.additional_kwargs.zero_retention_local_terminal_id = "local-main";
      assert.equal(
        (agent as any).core.zeroRetention.findActiveZeroRetentionRecovery(
          "session-1",
          result.messages,
        ),
        null,
        "a whitespace-distinct terminal ID must not match the active terminal",
      );

      marker.additional_kwargs.zero_retention_local_terminal_id = "   ";
      assert.equal(
        (agent as any).core.zeroRetention.findActiveZeroRetentionRecovery(
          "session-1",
          result.messages,
        ),
        null,
        "an explicitly malformed terminal ID must not fall back to the current terminal",
      );
    } finally {
      cleanup();
    }
  },
);

await runCase(
  "ordinary compaction model is attempted without a local summary-request gate",
  async () => {
    const { agent, cleanup } = createAgentHarness();
    try {
      const messages = makeMessages().map((message, index) =>
        index === 1
          ? makeUser(
              "backend-user-1",
              `first historical request ${"x".repeat(120_000)}`,
            )
          : message,
      );
      let modelCalls = 0;
      (agent as any).core.decisions.getCompactionModelDecision = async () => {
        modelCalls += 1;
        return { summary: "ordinary summary" };
      };

      const result = await (agent as any).core.compactor.tryCompactHistory(
        "session-1",
        messages,
        undefined,
        { maxTokens: 30_000 },
      );
      assert.equal(result.changed, true);
      assert.equal(modelCalls, 1);
      const marker = result.messages.find((message: BaseMessage) =>
        TokenManager.hasLastCompactionFlag(message),
      ) as any;
      assert.equal(
        marker.additional_kwargs?.zero_retention_compaction,
        undefined,
      );
    } finally {
      cleanup();
    }
  },
);

await runCase(
  "zero-retention recovery rolls over the same export and only advances through model-consumed pages",
  async () => {
    const { agent, tempDir, cleanup } = createAgentHarness();
    try {
      const messages = makeMessages().map((message, index) => {
        if (index === 6) {
          return makeUser(
            "backend-user-3",
            `third protected request ${"p".repeat(40_000)}`,
          );
        }
        if (index === 8) {
          return makeUser(
            "backend-user-4",
            `fourth protected request ${"q".repeat(40_000)}`,
          );
        }
        return message;
      });
      forceOrdinaryCompactionFailure(agent);

      const initial = await (agent as any).core.compactor.tryCompactHistory(
        "session-1",
        messages,
        undefined,
        { maxTokens: 15_000 },
      );
      const initialMarker = initial.messages[
        initial.messages.length - 1
      ] as any;
      const filePath = String(initialMarker.content)
        .match(/Markdown Export Path: (.+)/)?.[1]
        ?.trim();
      assert.ok(filePath);
      const bytes = fs.readFileSync(filePath!);

      const makeReadCall = (
        id: string,
        offset: number,
        limit: number,
        recoveryReasoning?: string,
      ): AIMessage =>
        new AIMessage({
          content: recoveryReasoning
            ? ""
            : `Recovery page request at offset ${offset}`,
          tool_calls: [
            {
              id,
              name: "read_file",
              args: {
                terminalId: "local-main",
                filePath,
                offset,
                limit,
              },
            },
          ],
          additional_kwargs: {
            ...makeId(`assistant-${id}`),
            ...(recoveryReasoning
              ? { reasoning_content: recoveryReasoning }
              : {}),
          },
        });
      const makeReadResult = (
        id: string,
        offset: number,
        limit: number,
      ): ToolMessage =>
        new ToolMessage({
          content: readTextFile({ filePath: filePath!, bytes, offset, limit }),
          name: "read_file",
          tool_call_id: id,
          additional_kwargs: makeId(`tool-${id}`),
        } as any);

      const firstPageCall = makeReadCall("recovery-page-1", 0, 5);
      const firstPageResult = makeReadResult("recovery-page-1", 0, 5);
      const secondPageCall = makeReadCall(
        "recovery-page-2",
        5,
        5,
        "DURABLE_REASONING_ONLY_RECOVERY reconstructed the header and first page",
      );
      const secondPageResult = makeReadResult("recovery-page-2", 5, 5);
      const firstRollover = await (agent as any).core.compactor.tryCompactHistory(
        "session-1",
        [
          ...initial.messages,
          firstPageCall,
          firstPageResult,
          secondPageCall,
          secondPageResult,
        ],
        undefined,
        { maxTokens: 15_000 },
      );
      const firstRolloverMarker = firstRollover.messages[
        firstRollover.messages.length - 1
      ] as any;
      assert.equal(
        firstRolloverMarker.additional_kwargs?.zero_retention_rollover,
        true,
      );
      assert.equal(
        firstRolloverMarker.additional_kwargs?.zero_retention_history_path,
        filePath,
      );
      assert.equal(
        firstRolloverMarker.additional_kwargs?.zero_retention_resume_after_line,
        5,
        "only page 1 had a later AI pass proving it was consumed",
      );
      assert.equal(
        firstRolloverMarker.additional_kwargs?.zero_retention_read_limit,
        2,
      );
      assert.ok(String(firstRolloverMarker.content).includes("offset=5"));
      assert.ok(
        String(firstRolloverMarker.content).includes(
          "DURABLE_REASONING_ONLY_RECOVERY",
        ),
        "reasoning-only recovery state must be copied into the next durable capsule before advancing the frontier",
      );
      assert.ok(
        String(firstRolloverMarker.content).includes(
          "before any model pass could consume it",
        ),
      );

      const retriedSecondPageCall = makeReadCall("recovery-page-2-retry", 5, 2);
      const retriedSecondPageResult = makeReadResult(
        "recovery-page-2-retry",
        5,
        2,
      );
      const thirdPageCall = makeReadCall("recovery-page-3", 7, 2);
      const thirdPageResult = makeReadResult("recovery-page-3", 7, 2);
      const secondRollover = await (agent as any).core.compactor.tryCompactHistory(
        "session-1",
        [
          ...firstRollover.messages,
          retriedSecondPageCall,
          retriedSecondPageResult,
          thirdPageCall,
          thirdPageResult,
        ],
        undefined,
        { maxTokens: 15_000 },
      );
      const secondRolloverMarker = secondRollover.messages[
        secondRollover.messages.length - 1
      ] as any;
      assert.equal(
        secondRolloverMarker.additional_kwargs
          ?.zero_retention_resume_after_line,
        7,
      );
      assert.equal(
        secondRolloverMarker.additional_kwargs?.zero_retention_read_limit,
        1,
        "an unconsumed retry must eventually back off to one physical line",
      );
      assert.equal(
        secondRolloverMarker.additional_kwargs?.zero_retention_history_path,
        filePath,
      );
      assert.equal(
        fs
          .readdirSync(path.join(tempDir, "fallback-compaction-history"))
          .filter((name) => name.endsWith(".md")).length,
        1,
        "rolling recovery must reuse the exact verified export",
      );
      assert.equal(
        buildDynamicRequestHistory(secondRollover.messages).some(
          (message) => message === thirdPageResult,
        ),
        false,
        "the unconsumed oversized page must be rolled out before the next model call",
      );
    } finally {
      cleanup();
    }
  },
);

await runCase(
  "an inactive zero-retention marker restores ordinary compaction for new rounds",
  async () => {
    const { agent, cleanup } = createAgentHarness();
    try {
      forceOrdinaryCompactionFailure(agent);
      const initial = await (agent as any).core.compactor.tryCompactHistory(
        "session-1",
        makeMessages(),
        undefined,
        { maxTokens: 15_000 },
      );
      const continuedMessages = [
        ...initial.messages,
        makeUser("post-zero-user-1", "new task round one"),
        makeAssistant("post-zero-assistant-1", "round one result"),
        makeUser("post-zero-user-2", "new task round two"),
        makeAssistant("post-zero-assistant-2", "round two result"),
        makeUser("post-zero-user-3", "new task round three"),
      ];
      const trace: string[] = [];
      (agent as any).core.decisions.getCompactionModelDecision = async () => {
        trace.push("ordinary-model");
        return { summary: "new rounds ordinary summary" };
      };
      (agent as any).core.zeroRetention.buildZeroRetentionCompactionCandidate = async () => {
        trace.push("zero-retention");
        throw new Error("zero-retention must not replace new ordinary rounds");
      };

      const result = await (agent as any).core.compactor.tryCompactHistory(
        "session-1",
        continuedMessages,
        undefined,
        { maxTokens: 80_000 },
      );
      const latestMarker = [...result.messages]
        .reverse()
        .find((message) => TokenManager.hasLastCompactionFlag(message)) as any;
      assert.deepEqual(trace, ["ordinary-model"]);
      assert.equal(
        latestMarker.additional_kwargs?.zero_retention_compaction,
        undefined,
      );
    } finally {
      cleanup();
    }
  },
);

await runCase(
  "zero-retention recovery history accepts only an exact canonical terminalId",
  () => {
    const { cleanup } = createAgentHarness();
    try {
      const filePath = "/tmp/managed-zero-retention.md";
      const readCall = (
        id: string,
        args: Record<string, unknown>,
      ): AIMessage =>
        new AIMessage({
          content: "",
          tool_calls: [{ id, name: "read_file", args }],
          additional_kwargs: makeId(`assistant-${id}`),
        });
      const marker = new HumanMessage("zero marker");
      const canonicalCall = readCall("canonical-read", {
        terminalId: "local-main",
        filePath,
        offset: 0,
        limit: 1,
      });
      const legacyCall = readCall("legacy-read", {
        tabIdOrName: "local-main",
        filePath,
        offset: 0,
        limit: 1,
      });
      const whitespaceDistinctCall = readCall("whitespace-read", {
        terminalId: " local-main ",
        filePath,
        offset: 0,
        limit: 1,
      });

      assert.equal(
        isZeroRetentionRecoveryOnlyTail(
          [marker, canonicalCall],
          0,
          filePath,
          "local-main",
        ),
        true,
      );
      assert.equal(
        isZeroRetentionRecoveryOnlyTail(
          [marker, legacyCall],
          0,
          filePath,
          "local-main",
        ),
        false,
        "durable recovery parsing must not create a second legacy selector migration path",
      );
      assert.equal(
        isZeroRetentionRecoveryOnlyTail(
          [marker, whitespaceDistinctCall],
          0,
          filePath,
          "local-main",
        ),
        false,
        "canonical terminal identity must remain byte-for-byte exact",
      );

      const legacyResult = new ToolMessage({
        content: [
          "<file>",
          "00001| legacy selector must not advance recovery",
          "",
          "(End of file - total 1 lines)",
          "</file>",
        ].join("\n"),
        name: "read_file",
        tool_call_id: "legacy-read",
      } as any);
      const progress = resolveZeroRetentionReadProgress(
        [marker, legacyCall, legacyResult, new AIMessage("durable state")],
        {
          markerIndex: 0,
          filePath,
          localTerminalId: "local-main",
          physicalLineCount: 1,
          progressDigest: "",
          resumeAfterLine: 0,
          recommendedReadLimit: 1,
          historyReadComplete: false,
        },
      );
      assert.equal(progress.resumeAfterLine, 0);
      assert.equal(progress.historyReadComplete, false);
    } finally {
      cleanup();
    }
  },
);

await runCase(
  "zero-retention frontier accepts only a verified opaque wrapped-line jump",
  () => {
    const { cleanup } = createAgentHarness();
    try {
      const filePath = "/tmp/managed-zero-retention.md";
      const readCall = (id: string, offset: number): AIMessage =>
        new AIMessage({
          content: "",
          tool_calls: [
            {
              id,
              name: "read_file",
              args: {
                terminalId: "local-main",
                filePath,
                offset,
                limit: 1,
              },
            },
          ],
          additional_kwargs: makeId(`assistant-${id}`),
        });
      const firstResult = new ToolMessage({
        content: [
          "<file>",
          `00001| [[GYSHELL-WRAPPED-LINE-V1 logical=1 part=1/4]] {\"image\":\"data:image/png;base64,${"Ab9+".repeat(80)}`,
          "",
          "(File has more lines. Use 'offset' parameter to read beyond line 1)",
          "</file>",
        ].join("\n"),
        name: "read_file",
        tool_call_id: "opaque-first",
      } as any);
      const durableReasoning = new AIMessage({
        content: "",
        additional_kwargs: {
          reasoning_content:
            "Recorded that logical line 1 is an opaque PNG data URI.",
        },
      });
      const finalResult = new ToolMessage({
        content: [
          "<file>",
          "00005| semantic history resumes here",
          "",
          "(End of file - total 5 lines)",
          "</file>",
        ].join("\n"),
        name: "read_file",
        tool_call_id: "opaque-after",
      } as any);
      const durableCompletion = new AIMessage("Recovered unfinished task");
      const progress = resolveZeroRetentionReadProgress(
        [
          new HumanMessage("zero marker"),
          readCall("opaque-first", 0),
          firstResult,
          durableReasoning,
          readCall("opaque-after", 4),
          finalResult,
          durableCompletion,
        ],
        {
          markerIndex: 0,
          filePath,
          localTerminalId: "local-main",
          physicalLineCount: 5,
          progressDigest: "",
          resumeAfterLine: 0,
          recommendedReadLimit: 1,
          historyReadComplete: false,
        },
      );
      assert.equal(progress.resumeAfterLine, 5);
      assert.equal(progress.historyReadComplete, true);
      assert.equal(progress.safeSkipAfterLine, undefined);
    } finally {
      cleanup();
    }
  },
);

await runCase(
  "zero-retention capsule prioritizes the latest real user request over large system history",
  () => {
    const { cleanup } = createAgentHarness();
    try {
      const latestRequest =
        "LATEST_AUTHORITATIVE_REQUEST preserve this exact unfinished constraint";
      const capsule = buildZeroRetentionRecoveryCapsule(
        [
          new SystemMessage("system-a " + "a".repeat(20_000)),
          new SystemMessage("system-b " + "b".repeat(20_000)),
          new SystemMessage("system-c " + "c".repeat(20_000)),
          makeUser("old-user", "old request " + "d".repeat(20_000)),
          makeAssistant("old-assistant", "old answer"),
          makeUser("latest-user", latestRequest),
          makeAssistant("latest-assistant", "unfinished current state"),
        ],
        8_000,
      );
      assert.ok(capsule.includes(latestRequest));
      assert.ok(capsule.includes("Authoritative latest real user request"));
      assert.ok(capsule.length <= 8_000);
    } finally {
      cleanup();
    }
  },
);

await runCase(
  "zero-retention export reuse stops after inserted user input or a substantive tool call",
  async () => {
    const { agent, cleanup } = createAgentHarness();
    try {
      const exportService = (agent as any)
        .core.fallbackExports.exportService as PassChatTempExportService;
      const filePath = await exportService.exportMarkdown({
        sessionId: "session-1",
        title: "recovery baseline",
        markdown: "baseline\n",
      });
      const marker = new HumanMessage({
        content: `${WHAT_HAVE_DONE_IN_THE_PAST_TAG}${PASS_CHAT_HISTORY_TAG}Markdown Export Path: ${filePath}`,
        additional_kwargs: {
          _gyshellMessageId: "zero-baseline",
          [TokenManager.LAST_COMPACTION_FLAG_KEY]: true,
          [TokenManager.COMPACTION_PROTECTED_ROUNDS_KEY]: 0,
          fallback_compaction: true,
          zero_retention_compaction: true,
          zero_retention_history_path: filePath,
          zero_retention_progress_digest: "baseline capsule",
          zero_retention_resume_after_line: 0,
          zero_retention_history_read_complete: false,
          zero_retention_physical_line_count: 2,
          zero_retention_local_terminal_id: "local-main",
          zero_retention_read_limit: 5,
        },
      });
      const insertedUser = new HumanMessage(
        `${USER_INSERTED_INPUT_TAG}change the active task`,
      );
      assert.equal(
        (agent as any).core.zeroRetention.findActiveZeroRetentionRecovery("session-1", [
          marker,
          insertedUser,
        ]),
        null,
      );

      const mutationCall = new AIMessage({
        content: "",
        tool_calls: [
          {
            id: "mutation-call",
            name: "exec_command",
            args: { cmd: "touch changed-after-baseline" },
          },
        ],
      });
      const mutationResult = new ToolMessage({
        content: "exit code 0",
        name: "exec_command",
        tool_call_id: "mutation-call",
      } as any);
      assert.equal(
        (agent as any).core.zeroRetention.findActiveZeroRetentionRecovery("session-1", [
          marker,
          mutationCall,
          mutationResult,
        ]),
        null,
        "a reused baseline must never omit exact post-baseline side effects",
      );
    } finally {
      cleanup();
    }
  },
);

await runCase(
  "rollback maintenance preserves a zero-retention marker with no later user round",
  () => {
    const zeroMarker = new HumanMessage({
      content: `${WHAT_HAVE_DONE_IN_THE_PAST_TAG}recovery bridge`,
      additional_kwargs: {
        _gyshellMessageId: "zero-marker",
        [TokenManager.LAST_COMPACTION_FLAG_KEY]: true,
        [TokenManager.COMPACTION_PROTECTED_ROUNDS_KEY]: 0,
        zero_retention_compaction: true,
      },
    });
    const messages = [...makeMessages(), zeroMarker];
    const sanitized = sanitizeCompressionAfterRollback(messages, {
      pruneToolWindow: 10,
      protectedNormalRounds: 2,
    });
    assert.equal(
      sanitized.messages.includes(zeroMarker),
      true,
      "marker-specific zero protection must override the legacy two-round default",
    );
    assert.equal(
      buildDynamicRequestHistory(sanitized.messages).some((message) =>
        String(message.content).includes("first historical request"),
      ),
      false,
      "old history must stay hidden after rollback maintenance",
    );
  },
);
