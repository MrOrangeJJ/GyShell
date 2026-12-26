/**
 * Extreme tests for the session model binding of the real AgentService_v2:
 * read_file image support (the images switch, and 2.0.0 probe results once the
 * settings are upgraded), profiles that use a
 * model this build cannot serve, the readable reasons a binding fails,
 * and what the chat shows when a run cannot start because of it.
 *
 * Oracles are written here from the pre-v7 code (d568392
 * buildModelBindingFromProfileId + computeReadFileSupport), not imported.
 */
import assert from "node:assert/strict";
import { MODEL_API_TYPES } from "@gyshell/shared";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { AgentService_v2 } from "./AgentService_v2";
import { ChatHistoryService } from "./ChatHistoryService";
import { UIHistoryService } from "./UIHistoryService";
import { HistorySqliteStore } from "./history/HistorySqliteStore";
import { buildToolsForModel } from "./AgentHelper/tools";
import { BUILTIN_PROVIDER_REGISTRATIONS } from "./model/adapters";
import { ModelTargetError } from "./model/registry";
import { migrateBackendSettings } from "./settings/migrations";
import type { ModelDefinition, ModelProfile } from "../types";

const runCase = async (
  name: string,
  fn: () => Promise<void> | void,
): Promise<void> => {
  await fn();
  console.log(`PASS ${name}`);
};

// the binding logs every refused profile; keep the spec output to PASS lines
console.warn = () => {};

const prng = (seed: number) => () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};

type Role = "main" | "action" | "thinking" | "compaction";
const ROLE_ORDER: readonly Role[] = ["main", "action", "thinking", "compaction"];

/** a model as a 2.0.0 settings file stored it: with the probe result (`profile`, removed since) */
type Item200 = ModelDefinition & { profile?: { imageInputs?: boolean } | null };

const item = (overrides: Partial<Item200> = {}): Item200 => ({
  id: "g",
  name: "Model g",
  model: "model-g",
  apiKey: "key-g",
  // a refused port: nothing in this spec may reach a real endpoint
  baseUrl: "http://127.0.0.1:9/v1",
  maxTokens: 128000,
  apiType: "openai-chat",
  ...overrides,
});

/**
 * The models as the agent gets them: every settings read normalizes the file (SettingsService.getSettings ->
 * migrateBackendSettings), which turns a 2.0.0 probe result into the images switch.
 */
const upgraded = (items: Item200[]): ModelDefinition[] => {
  const out = migrateBackendSettings({ schemaVersion: 6, models: { items, profiles: [] } }).models.items;
  assert.deepEqual(out.map((m) => m.id), items.map((m) => m.id), "the upgrade keeps every model, in order");
  assert.ok(out.every((m) => !("profile" in m)), "the upgrade keeps no probe result");
  return out;
};

const profileOf = (overrides: Partial<ModelProfile> = {}): ModelProfile => ({
  id: "p",
  name: "P",
  kind:
    overrides.actionModelId || overrides.thinkingModelId || overrides.compactionModelId
      ? "composable"
      : "global",
  globalModelId: "g",
  ...overrides,
});

interface WorldOptions {
  overrides: boolean;
  apiTypes: boolean;
}

const randomWorld = (
  rand: () => number,
  options: WorldOptions,
): { profile: ModelProfile; items: Item200[] } => {
  const pick = <T>(values: readonly T[]): T =>
    values[Math.floor(rand() * values.length)];
  const imageOverride = () =>
    pick([undefined, "allowed", "required", "forbidden", "unknown", "yes", 42, null]);
  const items = ["g", "a", "b", "c", "d"]
    .filter(() => rand() < 0.85)
    .map((id) => {
      const capabilities = options.overrides
        ? pick<unknown>([
            undefined,
            undefined,
            { imageInput: imageOverride() },
            { imageInput: imageOverride() },
            { imageInput: imageOverride(), midHistorySystem: "forbidden" },
            { midHistorySystem: "allowed" },
            "garbage",
            null,
            [],
          ])
        : undefined;
      return item({
        id,
        name: `Model ${id}`,
        model: `model-${id}`,
        apiKey: pick([`key-${id}`, `key-${id}`, `key-${id}`, "", undefined]),
        maxTokens: pick([8000, 32000, 128000, 200000]),
        apiType: (options.apiTypes
          ? pick([undefined, "openai-chat", "openai-chat", "anthropic-messages", "openai-responses", "gemini"])
          : pick([undefined, "openai-chat", "openai-chat"])) as never,
        profile: pick([undefined, {}, { imageInputs: true }, { imageInputs: true }, { imageInputs: false }]),
        ...(capabilities === undefined ? {} : { capabilities: capabilities as never }),
      });
    });
  const optional = () =>
    pick([undefined, undefined, "g", "a", "b", "c", "d", "missing"]);
  return {
    profile: profileOf({
      globalModelId: pick(["g", "g", "g", "a", "missing"]),
      actionModelId: optional(),
      thinkingModelId: optional(),
      compactionModelId: optional(),
    }),
    items,
  };
};

/** d568392: the main model must exist with a key; another role uses its own model only when that model has a key. */
const legacyUsedModels = (
  profile: ModelProfile,
  items: Item200[],
): Array<{ role: Role; item: Item200 }> | null => {
  const find = (id: string | undefined) =>
    id ? items.find((m) => m.id === id) : undefined;
  const globalItem = find(profile.globalModelId);
  if (!globalItem || !globalItem.apiKey) return null;
  const keyed = (id: string | undefined) => {
    const found = find(id);
    return found?.apiKey ? found : undefined;
  };
  const used: Array<{ role: Role; item: Item200 | undefined }> = [
    { role: "main", item: globalItem },
    { role: "action", item: keyed(profile.actionModelId) },
    { role: "thinking", item: keyed(profile.thinkingModelId) },
    { role: "compaction", item: keyed(profile.compactionModelId) },
  ];
  return used.filter(
    (entry): entry is { role: Role; item: Item200 } =>
      entry.item !== undefined,
  );
};

/** d568392 computeReadFileSupport, verbatim */
const legacyImage = (
  ...profiles: Array<Item200["profile"] | undefined>
): boolean =>
  profiles
    .filter((p) => p !== undefined)
    .every((p) => p?.imageInputs === true);

/** a valid user image override decides for its model; anything else falls back to the legacy probe rule */
const acceptsImages = (model: Item200): boolean => {
  const caps: unknown = model.capabilities;
  const override =
    caps && typeof caps === "object" && !Array.isArray(caps)
      ? (caps as Record<string, unknown>).imageInput
      : undefined;
  if (override === "allowed" || override === "required") return true;
  if (override === "forbidden" || override === "unknown") return false;
  return legacyImage(model.profile);
};

/**
 * API types this build serves (a missing apiType is openai-chat). "gemini" stands for a type this build does not
 * know (e.g. written by another version): it is refused, never served through another API.
 */
const SERVED = new Set<unknown>([undefined, "openai-chat", "openai-responses", "anthropic-messages"]);

// tools come as plain definitions or in OpenAI function format
const readFileDescription = (tools: any[]): string => {
  const tool = tools.find((t) => (t?.function?.name ?? t?.name) === "read_file");
  const description = tool?.function?.description ?? tool?.description;
  assert.equal(typeof description, "string", "read_file is offered with a description");
  return description;
};
const IMAGE_DESCRIPTION = readFileDescription(buildToolsForModel({ image: true }));
const NO_IMAGE_DESCRIPTION = readFileDescription(buildToolsForModel({ image: false }));

interface Harness {
  agent: AgentService_v2;
  chatHistory: ChatHistoryService;
  uiHistory: UIHistoryService;
  events: Array<{ sessionId: string; event: any; actions: any[] }>;
  /** the agent's event publisher: records each event into the UI history and events */
  publish: (sessionId: string, event: any) => void;
  cleanup: () => void;
}

const createHarness = (): Harness => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "gyshell-p1e-binding-"));
  const store = new HistorySqliteStore({
    filePath: path.join(tempDir, "history.sqlite3"),
  });
  const chatHistory = new ChatHistoryService({ store });
  const uiHistory = new UIHistoryService({ store });
  const agent = new AgentService_v2(
    {
      getDisplayTerminals: () => [],
      getAllTerminals: () => [],
      getTerminalRuntimeSnapshot: () => ({ canUseFilesystem: false }),
    } as any,
    {} as any,
    { getActiveTools: () => [] } as any,
    { getEnabledSkills: async () => [] } as any,
    { getMemorySnapshot: async () => ({ enabled: false, content: "" }) } as any,
    uiHistory,
    chatHistory,
  );
  const events: Harness["events"] = [];
  // like GatewayService: every agent event goes to the UI history
  const publish: Harness["publish"] = (sessionId, event) => {
    const actions = uiHistory.recordEvent(sessionId, event);
    events.push({ sessionId, event, actions });
  };
  agent.setEventPublisher(publish);
  return {
    agent,
    chatHistory,
    uiHistory,
    events,
    publish,
    cleanup: () => {
      store.close();
      fs.rmSync(tempDir, { recursive: true, force: true });
    },
  };
};

const settingsWith = (profiles: ModelProfile[], items: ModelDefinition[]) =>
  ({ models: { items, profiles }, tools: { builtIn: {} } }) as any;

type BindingResult =
  | { binding: any }
  | { binding: null; reason: string; cause?: unknown };

const bind = (agent: AgentService_v2, profileId = "p"): BindingResult =>
  (agent as any).core.modelBindings.buildModelBindingFromProfileId(profileId);

const harness = createHarness();
try {
  const { agent } = harness;
  const settings = settingsWith([], []);
  agent.updateSettings(settings);
  const setWorld = (profile: ModelProfile, items: ModelDefinition[]) => {
    settings.models = { items, profiles: [profile] };
  };

  assert.notEqual(IMAGE_DESCRIPTION, NO_IMAGE_DESCRIPTION, "read_file tells the model whether images can be read");

  await runCase("without overrides the real binding of the upgraded settings offers images exactly when the 2.0.0 rule did (3000 worlds)", () => {
    const rand = prng(0x1e_b1d);
    const seen = { refused: 0, image: 0, noImage: 0 };
    for (let i = 0; i < 3000; i += 1) {
      const { profile, items } = randomWorld(rand, { overrides: false, apiTypes: false });
      setWorld(profile, upgraded(items));
      const used = legacyUsedModels(profile, items);
      const result = bind(agent);
      if (used === null) {
        assert.equal(result.binding, null, `world ${i}: bound a profile the pre-v7 binding refused`);
        seen.refused += 1;
        continue;
      }
      assert.notEqual(result.binding, null, `world ${i}: ${(result as any).reason}`);
      const image = legacyImage(...used.map((entry) => entry.item.profile));
      const binding = (result as { binding: any }).binding;
      assert.deepEqual(binding.readFileSupport, { image }, `world ${i} image`);
      assert.equal(readFileDescription(binding.toolsForModel), image ? IMAGE_DESCRIPTION : NO_IMAGE_DESCRIPTION, `world ${i} tools`);
      seen[image ? "image" : "noImage"] += 1;
    }
    for (const [branch, count] of Object.entries(seen)) {
      assert.ok(count > 300, `branch ${branch} exercised (${count})`);
    }
  });

  await runCase("an image override decides for its model; invalid values and models the profile does not use change nothing (4000 worlds)", () => {
    const rand = prng(0x0e_ffec7);
    let flippedOn = 0;
    let flippedOff = 0;
    for (let i = 0; i < 4000; i += 1) {
      const { profile, items } = randomWorld(rand, { overrides: true, apiTypes: false });
      setWorld(profile, upgraded(items));
      const used = legacyUsedModels(profile, items);
      const result = bind(agent);
      if (used === null) {
        assert.equal(result.binding, null, `world ${i}`);
        continue;
      }
      assert.notEqual(result.binding, null, `world ${i}: ${(result as any).reason}`);
      const binding = (result as { binding: any }).binding;
      const expected = used.every((entry) => acceptsImages(entry.item));
      assert.deepEqual(binding.readFileSupport, { image: expected }, `world ${i} ${JSON.stringify(used.map((e) => [e.item.capabilities, e.item.profile]))}`);
      assert.equal(readFileDescription(binding.toolsForModel), expected ? IMAGE_DESCRIPTION : NO_IMAGE_DESCRIPTION, `world ${i} tools`);
      const withoutOverrides = legacyImage(...used.map((entry) => entry.item.profile));
      if (expected && !withoutOverrides) flippedOn += 1;
      if (!expected && withoutOverrides) flippedOff += 1;
      // metamorphic: removing every override from the models the profile does not use leaves the result unchanged
      const usedIds = new Set(used.map((entry) => entry.item.id));
      setWorld(profile, upgraded(items.map((m) => (usedIds.has(m.id) ? m : { ...m, capabilities: undefined }))));
      assert.deepEqual((bind(agent) as { binding: any }).binding.readFileSupport, { image: expected }, `world ${i} unused overrides`);
    }
    // an override must both enable images a probe refused and disable images a probe allowed
    // seed 0x0effec7 gives on=64, off=90
    assert.ok(flippedOn > 25 && flippedOff > 25, `overrides flipped the probe result (on ${flippedOn}, off ${flippedOff})`);
  });

  await runCase("a model whose API this build cannot serve blocks a profile only when the profile uses it, naming the first role that does (4000 worlds)", () => {
    const registered = BUILTIN_PROVIDER_REGISTRATIONS.map((registration) => registration.apiType);
    assert.deepEqual(
      [...SERVED].filter((apiType) => apiType !== undefined).sort(),
      [...registered].sort(),
      "the oracle's served list is the build's",
    );
    assert.deepEqual([...registered].sort(), [...MODEL_API_TYPES].sort(), "every known API type is served");
    const rand = prng(0x0a_d4b7);
    const seen = { refused: 0, unserved: 0, bound: 0, boundDespiteUnusedUnserved: 0 };
    const rolesReported = new Set<string>();
    for (let i = 0; i < 4000; i += 1) {
      const { profile, items } = randomWorld(rand, { overrides: false, apiTypes: true });
      setWorld(profile, items);
      const used = legacyUsedModels(profile, items);
      const result = bind(agent);
      if (used === null) {
        assert.equal(result.binding, null, `world ${i}`);
        seen.refused += 1;
        continue;
      }
      const blocker = used.find((entry) => !SERVED.has(entry.item.apiType));
      if (blocker) {
        assert.equal(result.binding, null, `world ${i}: bound through a model with apiType ${blocker.item.apiType}`);
        const refused = result as { reason: string; cause?: unknown };
        assert.equal(
          refused.reason,
          `Model "${blocker.item.name}" of profile "P" cannot be used (${blocker.role} role): Unknown apiType "${blocker.item.apiType}".`,
          `world ${i}`,
        );
        assert.ok(refused.cause instanceof ModelTargetError);
        assert.equal((refused.cause as ModelTargetError).code, "invalid_definition");
        rolesReported.add(blocker.role);
        seen.unserved += 1;
        continue;
      }
      assert.notEqual(result.binding, null, `world ${i}: ${(result as any).reason}`);
      seen.bound += 1;
      if (items.some((m) => !SERVED.has(m.apiType))) seen.boundDespiteUnusedUnserved += 1;
    }
    for (const [branch, count] of Object.entries(seen)) {
      assert.ok(count > 200, `branch ${branch} exercised (${count})`);
    }
    assert.deepEqual([...rolesReported].sort(), [...ROLE_ORDER].sort(), "every role can be the one reported");
  });

  const failures: Array<{ name: string; setup: (agent: AgentService_v2) => void; profileId: string; reason: string; code?: string }> = [
    {
      name: "settings not loaded",
      setup: (target) => {
        (target as any).core.settings.current = null;
      },
      profileId: "p",
      reason: "Model settings are not loaded yet.",
    },
    {
      name: "profile removed",
      setup: (target) => target.updateSettings(settingsWith([profileOf()], [item()])),
      profileId: "gone",
      reason: 'Model profile "gone" no longer exists. Choose another profile.',
    },
    {
      name: "no global model",
      setup: (target) => target.updateSettings(settingsWith([profileOf({ globalModelId: "missing" })], [item()])),
      profileId: "p",
      reason: 'Profile "P" has no global model. Choose one in Settings > Model.',
    },
    {
      name: "global model without key (label falls back to the model id)",
      setup: (target) => target.updateSettings(settingsWith([profileOf({ name: "" })], [item({ name: "", apiKey: "" })])),
      profileId: "p",
      reason: 'The global model "model-g" of profile "p" has no API key. Add it in Settings > Model.',
    },
    {
      // only whitespace is no key (it bound and was sent before)
      name: "global model with a key of only whitespace",
      setup: (target) => target.updateSettings(settingsWith([profileOf()], [item({ apiKey: " \t\n\u00a0 " })])),
      profileId: "p",
      reason: 'The global model "Model g" of profile "P" has no API key. Add it in Settings > Model.',
    },
    {
      // a key that cannot be sent is a key: the role is refused, it does not silently run on the main model
      name: "thinking model with a key that cannot be sent",
      setup: (target) =>
        target.updateSettings(
          settingsWith([profileOf({ thinkingModelId: "t" })], [item(), item({ id: "t", name: "Thinker", apiKey: "key-t\r\nX-Injected: yes" })]),
        ),
      profileId: "p",
      reason:
        'Model "Thinker" of profile "P" cannot be used (thinking role): its API key contains a line break, ' +
        "a control character or a non-ASCII character and cannot be sent; enter it again in Settings > Model.",
      code: "invalid_credential",
    },
    {
      name: "global model on an API this build does not know",
      setup: (target) => target.updateSettings(settingsWith([profileOf()], [item({ apiType: "gemini" as never })])),
      profileId: "p",
      reason: 'Model "Model g" of profile "P" cannot be used (main role): Unknown apiType "gemini".',
      code: "invalid_definition",
    },
    {
      name: "thinking model with an unknown stored apiType",
      setup: (target) =>
        target.updateSettings(
          settingsWith([profileOf({ thinkingModelId: "t" })], [item(), item({ id: "t", name: "Thinker", apiType: "bogus" as never })]),
        ),
      profileId: "p",
      reason: 'Model "Thinker" of profile "P" cannot be used (thinking role): Unknown apiType "bogus".',
      code: "invalid_definition",
    },
  ];

  await runCase("an unusable profile gets a reason that names the profile, the model and what to fix", () => {
    for (const failure of failures) {
      failure.setup(agent);
      const result = bind(agent, failure.profileId);
      assert.equal(result.binding, null, failure.name);
      const refused = result as { reason: string; cause?: unknown };
      assert.equal(refused.reason, failure.reason, failure.name);
      // ensureSessionModelBinding throws that reason, keeps the target error as its cause, and binds nothing
      const sessionId = `ensure-${failure.name}`;
      assert.throws(
        () => (agent as any).core.modelBindings.ensureSessionModelBinding(sessionId, failure.profileId),
        (error: any) => {
          assert.equal(error.message, failure.reason, failure.name);
          if (failure.code) {
            assert.ok(error.cause instanceof ModelTargetError, failure.name);
            assert.equal(error.cause.code, failure.code, failure.name);
          } else {
            assert.equal(error.cause, undefined, failure.name);
          }
          return true;
        },
      );
      assert.equal((agent as any).core.modelBindings.bindings.has(sessionId), false, failure.name);
    }
  });

  await runCase("a run whose model cannot be bound shows one chat error, leaves no active run behind and still fails", async () => {
    for (const failure of failures) {
      const sessionId = `run-${failure.name}`;
      harness.uiHistory.recordEvent(sessionId, { type: "user_input", content: "hello", messageId: `u-${sessionId}` } as any);
      const messagesBefore = harness.uiHistory.getMessages(sessionId).length;
      failure.setup(agent);
      harness.events.length = 0;
      await assert.rejects(
        agent.run(
          { sessionId, lockedProfileId: failure.profileId, metadata: { agentRunId: `agent-run-${sessionId}` } },
          "hello",
          new AbortController().signal,
        ),
        (error: any) => error?.message === failure.reason,
        failure.name,
      );
      assert.equal(harness.events.length, 1, `${failure.name}: exactly one event`);
      const [{ event, actions }] = harness.events;
      assert.equal(event.type, "error", failure.name);
      assert.equal(event.message, failure.reason, failure.name);
      assert.equal(typeof event.details, "string", failure.name);
      assert.ok(actions.some((action: any) => action.type === "DONE"), `${failure.name}: the chat stops waiting`);
      const messages = harness.uiHistory.getMessages(sessionId);
      assert.equal(messages.length, messagesBefore + 1, failure.name);
      const row = messages[messages.length - 1] as any;
      assert.equal(row.role, "system", failure.name);
      assert.equal(row.type, "error", failure.name);
      assert.equal(row.content, failure.reason, failure.name);
      assert.equal((agent as any).core.runs.agentRunIdBySession.has(sessionId), false, `${failure.name}: no stale active run`);
      assert.equal((agent as any).core.modelBindings.bindings.has(sessionId), false, failure.name);
    }
  });

  await runCase(
    "a run whose transcript cannot be read shows one chat error, leaves no active run or claim behind and still fails",
    async () => {
      agent.updateSettings(settingsWith([profileOf()], [item()]));
      const sessionId = "run-unreadable";
      harness.uiHistory.recordEvent(
        sessionId,
        { type: "user_input", content: "hello", messageId: "u-unreadable" } as any,
      );
      const messagesBefore = harness.uiHistory.getMessages(sessionId).length;
      harness.events.length = 0;
      const unreadable = new Error("history unreadable");
      const original = (harness.chatHistory as any).loadRuntimeSession;
      (harness.chatHistory as any).loadRuntimeSession = () => {
        throw unreadable;
      };
      try {
        await assert.rejects(
          agent.run(
            { sessionId, lockedProfileId: "p", metadata: { agentRunId: "agent-run-unreadable" } },
            "hello",
            new AbortController().signal,
          ),
          (error: unknown) => error === unreadable,
        );
      } finally {
        (harness.chatHistory as any).loadRuntimeSession = original;
      }
      assert.equal(harness.events.length, 1, "exactly one event");
      const [{ event, actions }] = harness.events;
      assert.equal(event.type, "error");
      assert.equal(event.message, "history unreadable");
      assert.ok(actions.some((action: any) => action.type === "DONE"), "the chat stops waiting");
      const messages = harness.uiHistory.getMessages(sessionId);
      assert.equal(messages.length, messagesBefore + 1);
      assert.equal((messages[messages.length - 1] as any).content, "history unreadable");
      assert.equal((agent as any).core.runs.agentRunIdBySession.has(sessionId), false, "no stale active run");
      assert.equal((agent as any).core.runs.scopes.size, 0, "no claim left");
    },
  );

  await runCase("a start failure whose chat report fails too fails with its own error; both are logged", async () => {
    agent.updateSettings(settingsWith([profileOf()], [item()]));
    const sessionId = "run-report-fails";
    harness.uiHistory.recordEvent(
      sessionId,
      { type: "user_input", content: "hello", messageId: "u-report-fails" } as any,
    );
    const messagesBefore = harness.uiHistory.getMessages(sessionId).length;
    const unreadable = new Error("transcript unreadable");
    const reportFailure = new Error("ui history write failed");
    const originalLoad = (harness.chatHistory as any).loadRuntimeSession;
    const originalError = console.error;
    const logged: unknown[][] = [];
    (harness.chatHistory as any).loadRuntimeSession = () => {
      throw unreadable;
    };
    agent.setEventPublisher(() => {
      throw reportFailure;
    });
    console.error = (...args: unknown[]) => {
      logged.push(args);
    };
    try {
      await assert.rejects(
        agent.run(
          { sessionId, lockedProfileId: "p", metadata: { agentRunId: "agent-run-report-fails" } },
          "hello",
          new AbortController().signal,
        ),
        (error: unknown) => error === unreadable,
      );
    } finally {
      console.error = originalError;
      (harness.chatHistory as any).loadRuntimeSession = originalLoad;
      agent.setEventPublisher(harness.publish);
    }
    assert.ok(
      logged.some((args) => args.includes(unreadable) && args.includes(reportFailure)),
      "the start error and the report failure are logged together",
    );
    assert.equal(harness.uiHistory.getMessages(sessionId).length, messagesBefore, "nothing reaches the chat");
    assert.equal((agent as any).core.runs.agentRunIdBySession.has(sessionId), false, "no stale active run");
    assert.equal((agent as any).core.runs.scopes.size, 0, "no claim left");
  });

  await runCase("a run with no profile set up shows one chat error saying what to fix, and fails", async () => {
    // the gateway locks a chat to the active profile, which settings only leave empty when there is no profile
    agent.updateSettings(settingsWith([], []));
    const reason = "No model profile is set up. Add a model and a profile in Settings > Model.";
    for (const lockedProfileId of ["", undefined]) {
      const sessionId = `run-no-profile-${lockedProfileId === undefined ? "unset" : "empty"}`;
      const userInput = { type: "user_input", content: "hello", messageId: `u-${sessionId}` };
      harness.uiHistory.recordEvent(sessionId, userInput as any);
      const messagesBefore = harness.uiHistory.getMessages(sessionId).length;
      harness.events.length = 0;
      const context = { sessionId, lockedProfileId, metadata: { agentRunId: `agent-run-${sessionId}` } };
      await assert.rejects(
        agent.run(context, "hello", new AbortController().signal),
        (error: any) => error?.message === reason,
        sessionId,
      );
      assert.equal(harness.events.length, 1, `${sessionId}: exactly one event`);
      const [{ event, actions }] = harness.events;
      assert.equal(event.type, "error", sessionId);
      assert.equal(event.message, reason, sessionId);
      assert.ok(actions.some((action: any) => action.type === "DONE"), `${sessionId}: the chat stops waiting`);
      const messages = harness.uiHistory.getMessages(sessionId);
      assert.equal(messages.length, messagesBefore + 1, sessionId);
      assert.equal((messages[messages.length - 1] as any).content, reason, sessionId);
      assert.equal((agent as any).core.runs.agentRunIdBySession.has(sessionId), false, `${sessionId}: no active run`);
      assert.equal((agent as any).core.runs.scopes.size, 0, `${sessionId}: no claim`);
      assert.equal((agent as any).core.modelBindings.bindings.has(sessionId), false, `${sessionId}: nothing bound`);
    }
  });

  await runCase(
    "a bindable profile starts the run: active run registered while it runs, no error event from the binding step",
    async () => {
      agent.updateSettings(settingsWith([profileOf()], [item({ capabilities: { imageInput: "forbidden" } })]));
      const sessionId = "run-ok";
      harness.uiHistory.recordEvent(sessionId, { type: "user_input", content: "hello", messageId: "u-ok" } as any);
      harness.events.length = 0;
      const stop = new Error("stop after binding");
      let activeWhileRunning: unknown;
      const original = (agent as any).core.graph.compiled;
      (agent as any).core.graph.compiled = {
        invoke: async () => {
          activeWhileRunning = (agent as any).core.runs.agentRunIdBySession.get(sessionId);
          throw stop;
        },
        // the failed run saves what its checkpoint holds: nothing here
        getState: async () => ({ values: { messages: [] } }),
      };
      const { error: originalError, warn: originalWarn } = console;
      const logged: unknown[][] = [];
      const warned: unknown[][] = [];
      console.error = (...args: unknown[]) => {
        logged.push(args);
      };
      console.warn = (...args: unknown[]) => {
        warned.push(args);
      };
      try {
        await assert.rejects(
          agent.run(
            { sessionId, lockedProfileId: "p", metadata: { agentRunId: "agent-run-ok" } },
            "hello",
            new AbortController().signal,
          ),
          (error: unknown) => error === stop,
        );
      } finally {
        console.error = originalError;
        console.warn = originalWarn;
        (agent as any).core.graph.compiled = original;
      }
      assert.deepEqual(
        logged.map(([line, error]) => [line, error]),
        [[`[AgentService_v2] Run task failed (sessionId=${sessionId}):`, stop]],
        "the run's failure is logged once",
      );
      assert.deepEqual(warned, [], "the failed run's checkpoint save does not fail");
      assert.equal(activeWhileRunning, "agent-run-ok");
      assert.equal((agent as any).core.runs.agentRunIdBySession.has(sessionId), false, "the run's end removes it");
      assert.deepEqual(
        harness.events.map(({ event }: any) => event.message),
        ["stop after binding"],
        "only the run's own failure is reported, not the binding step",
      );
      const binding = (agent as any).core.modelBindings.bindings.get(sessionId);
      assert.equal(binding.profileId, "p");
      assert.deepEqual(binding.readFileSupport, { image: false }, "the images switch decides");
    },
  );
} finally {
  harness.cleanup();
}
