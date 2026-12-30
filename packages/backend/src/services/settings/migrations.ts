import type {
  BackendSettings,
  CommandPolicyMode,
  ModelDefinition,
  ModelProfile,
  WsGatewayAccess,
} from "../../types";
import {
  DEFAULT_MODEL_MAX_TOKENS,
  isModelApiType,
  normalizeModelApiKey,
  normalizeModelEndpointSettings,
  normalizeModelReasoning,
  normalizeModelRequestParameters,
} from "@gyshell/shared";
import { BUILTIN_TOOL_INFO } from "../AgentHelper/builtInToolMetadata";
import {
  AGENT_RECURSION_LIMIT,
  normalizeAgentSettingState,
} from "./agentSettings";
import {
  capabilitySwitchesV8,
  migrateModelItemToV8,
  normalizeModelProfileV8,
  withoutPreV8ModelFields,
} from "./modelSettingsV8";
import { deepMerge, isObject } from "./objectMerge";

export const BACKEND_SETTINGS_SCHEMA_VERSION = 8;

/** Command Policy Mode for new installs (schema v6+). */
const DEFAULT_COMMAND_POLICY_MODE: CommandPolicyMode = "smart";
/** Default every pre-v6 install ran with; kept for upgrades that never stored a mode. */
const PRE_V6_DEFAULT_COMMAND_POLICY_MODE: CommandPolicyMode = "standard";

const DEFAULT_BUILTIN_TOOLS = BUILTIN_TOOL_INFO.reduce(
  (acc: Record<string, boolean>, tool) => {
    acc[tool.name] = tool.defaultEnabled ?? true;
    return acc;
  },
  {},
);

/**
 * The skill of the gyll command teaches other agents to work in GyShell's tabs. GyShell's own agent has the tabs
 * itself, and commands it ran with gyll would not go through its command policy: it gets the skill only when asked for.
 */
const DEFAULT_SKILLS: Record<string, boolean> = { gyll: false };

export const DEFAULT_BACKEND_SETTINGS: BackendSettings = {
  schemaVersion: BACKEND_SETTINGS_SCHEMA_VERSION,
  commandPolicyMode: DEFAULT_COMMAND_POLICY_MODE,
  tools: {
    builtIn: DEFAULT_BUILTIN_TOOLS,
    skills: DEFAULT_SKILLS,
  },
  model: "",
  baseUrl: "",
  apiKey: "",
  models: {
    items: [],
    profiles: [],
    activeProfileId: "",
  },
  connections: {
    ssh: [],
    proxies: [],
    tunnels: [],
  },
  gateway: {
    ws: {
      access: "localhost",
      port: 17888,
      allowedCidrs: [],
    },
    mobileWeb: {
      port: null,
    },
  },
  layout: {
    panelSizes: [50, 50],
    panelOrder: ["chat", "terminal"],
    savedLayouts: [],
    activeSavedLayoutId: null,
  },
  recursionLimit: AGENT_RECURSION_LIMIT,
  memory: {
    enabled: true,
  },
  agentSettings: {
    profiles: [],
    activeProfileId: null,
  },
  debugMode: false,
  experimental: {
    runtimeThinkingCorrectionEnabled: true,
    loopGuardEnabled: true,
    taskFinishGuardEnabled: true,
    firstTurnThinkingModelEnabled: false,
    execCommandActionModelEnabled: true,
    writeStdinActionModelEnabled: true,
  },
};

function pickBackendSnapshot(raw: unknown): Partial<BackendSettings> {
  if (!isObject(raw)) return {};
  return {
    schemaVersion: raw.schemaVersion,
    commandPolicyMode: raw.commandPolicyMode,
    model: raw.model,
    baseUrl: raw.baseUrl,
    apiKey: raw.apiKey,
    models: raw.models,
    connections: raw.connections,
    tools: raw.tools,
    gateway: raw.gateway,
    layout: raw.layout,
    recursionLimit: raw.recursionLimit,
    memory: raw.memory,
    agentSettings: raw.agentSettings,
    debugMode: raw.debugMode,
    experimental: raw.experimental,
  } as Partial<BackendSettings>;
}

/** Id of a list entry for a log line; never the entry itself (a model carries its API key). */
function entryIdForLog(entry: unknown): string {
  return isObject(entry) && typeof entry.id === "string"
    ? JSON.stringify(entry.id)
    : "(no id)";
}

function errorMessageForLog(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * The entries of a stored model or profile list, each normalized on its own. A list that is not an array is empty
 * and an entry that is not an object is dropped: neither can be a model or a profile. An entry whose normalization
 * fails is kept as `fallback` makes it. Never throws, so one odd entry cannot cost the user the rest of the settings.
 */
function normalizeSettingsList<T>(
  label: "model" | "profile",
  list: unknown,
  normalize: (entry: T) => T,
  fallback: (entry: T) => T,
): T[] {
  if (list === undefined) return [];
  if (!Array.isArray(list)) {
    console.warn(
      `[settings] The stored ${label} list is not a list (${typeof list}); it is read as empty.`,
    );
    return [];
  }
  const out: T[] = [];
  for (const entry of list) {
    if (!isObject(entry)) {
      console.warn(
        `[settings] Dropped a stored ${label} entry that is not an object (${entry === null ? "null" : typeof entry}).`,
      );
      continue;
    }
    try {
      out.push(normalize(entry as T));
    } catch (error) {
      console.warn(
        `[settings] Kept ${label} ${entryIdForLog(entry)} as stored; it could not be normalized: ${errorMessageForLog(error)}`,
      );
      out.push(fallback(entry as T));
    }
  }
  return out;
}

function normalizeModelItem(item: ModelDefinition): ModelDefinition {
  const endpoint = normalizeModelEndpointSettings(item);
  const requestParameters = normalizeModelRequestParameters(
    item.requestParameters,
  );
  return withoutPreV8ModelFields({
    ...item,
    // the stored form of the key (whitespace around it removed), on every read and write, so a file written by any
    // client or an older build is canonical after the next start. A key that cannot be sent is kept as entered (it
    // is the user's data) and refused when a model is bound.
    ...(typeof item.apiKey === "string"
      ? { apiKey: normalizeModelApiKey(item.apiKey) }
      : {}),
    // v7 endpoint fields; invalid overrides are dropped so they resolve again.
    ...endpoint,
    // v8: every model has the image switch; pre-v8 probe results become switches (modelSettingsV8.ts).
    capabilities: capabilitySwitchesV8(item, endpoint.capabilities),
    // v8: the levels a reasoning model offers; invalid parts are dropped (absent = not a reasoning model).
    reasoning: normalizeModelReasoning(item.reasoning, endpoint.apiType),
    maxTokens:
      typeof item.maxTokens === "number" && item.maxTokens > 0
        ? item.maxTokens
        : DEFAULT_MODEL_MAX_TOKENS,
    requestParameters:
      Object.keys(requestParameters).length > 0 ? requestParameters : undefined,
  });
}

function normalizeBackendSettings(settings: BackendSettings): BackendSettings {
  const next = deepMerge(DEFAULT_BACKEND_SETTINGS, settings);

  const storedModels: Record<string, any> = isObject(next.models)
    ? next.models
    : {};
  const items = normalizeSettingsList<ModelDefinition>(
    "model",
    storedModels.items,
    normalizeModelItem,
    withoutPreV8ModelFields,
  );
  const modelIds = new Set(
    items
      .map((item) => item.id)
      .filter((id): id is string => typeof id === "string"),
  );
  next.models = {
    ...storedModels,
    items,
    profiles: normalizeSettingsList<ModelProfile>(
      "profile",
      storedModels.profiles,
      (profile) => normalizeModelProfileV8(profile, modelIds),
      // composable keeps every role the profile names
      (profile) => ({ ...profile, kind: "composable" }),
    ),
    activeProfileId:
      typeof storedModels.activeProfileId === "string"
        ? storedModels.activeProfileId
        : "",
  };

  const builtIn = { ...(next.tools?.builtIn ?? {}) };
  if (builtIn.send_char !== undefined && builtIn.write_stdin === undefined) {
    builtIn.write_stdin = builtIn.send_char;
  }
  delete builtIn.send_char;

  next.tools = {
    builtIn: {
      ...DEFAULT_BUILTIN_TOOLS,
      ...builtIn,
    },
    skills: {
      ...DEFAULT_SKILLS,
      ...(next.tools?.skills ?? {}),
    },
  };

  if (!next.models.activeProfileId && next.models.profiles.length > 0) {
    next.models.activeProfileId = next.models.profiles[0].id;
  }

  const activeProfile = next.models.profiles.find(
    (profile) => profile.id === next.models.activeProfileId,
  );
  const activeModel = activeProfile
    ? next.models.items.find((item) => item.id === activeProfile.globalModelId)
    : undefined;

  next.model = activeModel?.model || "";
  next.baseUrl = activeModel?.baseUrl || "";
  next.apiKey = activeModel?.apiKey || "";

  // Not user-configurable: any stored, patched or profile-applied value is
  // pinned back to INF.
  next.recursionLimit = AGENT_RECURSION_LIMIT;

  next.memory = {
    enabled: next.memory?.enabled !== false,
  };

  next.agentSettings = normalizeAgentSettingState(next.agentSettings, {
    experimental: next.experimental ?? DEFAULT_BACKEND_SETTINGS.experimental!,
  });

  next.debugMode = next.debugMode === true;

  next.experimental = {
    runtimeThinkingCorrectionEnabled:
      next.experimental?.runtimeThinkingCorrectionEnabled !== false,
    loopGuardEnabled: next.experimental?.loopGuardEnabled !== false,
    taskFinishGuardEnabled: next.experimental?.taskFinishGuardEnabled !== false,
    firstTurnThinkingModelEnabled:
      next.experimental?.firstTurnThinkingModelEnabled === true,
    execCommandActionModelEnabled:
      next.experimental?.execCommandActionModelEnabled !== false,
    writeStdinActionModelEnabled:
      next.experimental?.writeStdinActionModelEnabled !== false,
  };

  const access = next.gateway?.ws?.access;
  const normalizedAccess: WsGatewayAccess =
    access === "disabled" ||
    access === "internet" ||
    access === "localhost" ||
    access === "lan" ||
    access === "custom"
      ? access
      : "localhost";
  const port = Number(next.gateway?.ws?.port);
  const allowedCidrs = Array.isArray(next.gateway?.ws?.allowedCidrs)
    ? (next.gateway!.ws.allowedCidrs as string[])
        .map((s) => (typeof s === "string" ? s.trim() : ""))
        .filter((s): s is string => s.length > 0)
    : [];

  const mobileWebPort = next.gateway?.mobileWeb?.port;
  const normalizedMobileWebPort =
    typeof mobileWebPort === "number" &&
    Number.isInteger(mobileWebPort) &&
    mobileWebPort > 0 &&
    mobileWebPort < 65536
      ? mobileWebPort
      : null;

  next.gateway = {
    ws: {
      access: normalizedAccess,
      port: Number.isInteger(port) && port > 0 && port < 65536 ? port : 17888,
      allowedCidrs,
    },
    mobileWeb: {
      port: normalizedMobileWebPort,
    },
  };

  next.schemaVersion = BACKEND_SETTINGS_SCHEMA_VERSION;
  return next;
}

function migrateBackendToV3(
  settings: Partial<BackendSettings>,
): Partial<BackendSettings> {
  const next = { ...(settings as any) };
  delete (next as any).language;
  delete (next as any).themeId;
  delete (next as any).terminal;
  next.schemaVersion = 3;
  return next;
}

function migrateBackendToV4(
  settings: Partial<BackendSettings>,
): Partial<BackendSettings> {
  const next = { ...(settings as any) };
  next.agentSettings = isObject(next.agentSettings)
    ? next.agentSettings
    : { profiles: [], activeProfileId: null };
  next.schemaVersion = 4;
  return next;
}

function migrateBackendToV5(
  settings: Partial<BackendSettings>,
): Partial<BackendSettings> {
  return { ...(settings as any), schemaVersion: 5 };
}

function isCommandPolicyMode(value: unknown): value is CommandPolicyMode {
  return value === "safe" || value === "standard" || value === "smart";
}

/**
 * v6 (GyShell 2.0.0)
 * - The Agent recursion limit is no longer a setting: every upgrading install
 *   is forced to INF, whatever it stored before. Saved Agent Setting profile
 *   snapshots are pinned by normalizeAgentSettingState in the same pass.
 * - New installs default Command Policy Mode to "smart". `settings` already
 *   carries that new default, so an upgrade must restore the mode the user
 *   actually ran with: the stored one, else the pre-v6 default.
 */
function migrateBackendToV6(
  settings: Partial<BackendSettings>,
  upgrade: { storedCommandPolicyMode: CommandPolicyMode | undefined } | null,
): Partial<BackendSettings> {
  const next: Partial<BackendSettings> = {
    ...(settings as any),
    recursionLimit: AGENT_RECURSION_LIMIT,
    schemaVersion: 6,
  };
  if (upgrade) {
    next.commandPolicyMode =
      upgrade.storedCommandPolicyMode ?? PRE_V6_DEFAULT_COMMAND_POLICY_MODE;
  }
  return next;
}

/**
 * v7 (model layer v2)
 * - Model definitions gain endpoint fields. apiType selects the wire API and endpoint of an item, and GyShell (not
 *   the client library) picks the transport for it. Before v7 every item was served by Chat Completions
 *   (POST {baseUrl}/chat/completions), so this step writes apiType 'openai-chat' on every existing item that has no
 *   valid apiType. Upgraded items keep their endpoint, including model names that LangChain would route to the
 *   Responses API on its own.
 * - A valid apiType on a pre-v7 file is kept: no pre-v7 build ever wrote the field, but a pre-v7 build that reads a
 *   v7 file keeps the fields it does not know and stores the file as v6. Without this, a downgrade and upgrade
 *   would silently move an Anthropic or Responses item back to Chat Completions. Any other value is replaced.
 *   The step writes 'openai-chat' itself instead of leaving it to normalizeBackendSettings: what a pre-v7 item meant
 *   is fixed, while the normalization default belongs to the current schema.
 * - Optional provider/dialect overrides (absent = resolved from apiType + baseUrl), maxOutputTokens and capability
 *   overrides start absent; values kept through such a round trip are validated like any other.
 * - normalizeBackendSettings validates those fields on every read and write; an item written later without an
 *   apiType (by a client that predates v7) gets 'openai-chat' there.
 */
function migrateBackendToV7(
  settings: Partial<BackendSettings>,
): Partial<BackendSettings> {
  const next: Partial<BackendSettings> = {
    ...(settings as any),
    schemaVersion: 7,
  };
  const models = settings.models;
  if (models && Array.isArray(models.items)) {
    next.models = {
      ...models,
      items: models.items.map((item) =>
        isObject(item)
          ? {
              ...item,
              apiType: isModelApiType(item.apiType)
                ? item.apiType
                : "openai-chat",
            }
          : item,
      ),
    };
  }
  return next;
}

/**
 * v8 (model flow)
 * - Raw reasoning request parameters become the model's reasoning section (one level, the same value), but only
 *   when the converted model sends the same reasoning fields (a Responses model at a level whose request parameters
 *   set no summary also asks for one on chat turns and the thinking pass): any other form stays raw and is sent as
 *   before.
 * - Capability names of development v7 files that v8 does not store (thinking, JSON-schema output, forced tool,
 *   sampling, reasoning summary) go.
 * - normalizeBackendSettings does the rest on every read and write, because old-shaped models and profiles can also
 *   arrive later (a raw settings write, an older client, the env bootstrap, a file a pre-v8 build stored again):
 *   probe results become the image and reasoning-replay switches, the structured-output and probe fields are deleted (a
 *   merge cannot delete them, it skips undefined), and each profile gets its kind (modelSettingsV8.ts).
 * - Each model is converted on its own and the step never throws: one it cannot convert is kept as stored.
 */
function migrateBackendToV8(
  settings: Partial<BackendSettings>,
): Partial<BackendSettings> {
  const next: Partial<BackendSettings> = {
    ...(settings as any),
    schemaVersion: 8,
  };
  const models = settings.models;
  if (isObject(models) && Array.isArray(models.items)) {
    next.models = {
      ...models,
      items: models.items.map((item) => {
        if (!isObject(item)) return item;
        try {
          return migrateModelItemToV8(item);
        } catch (error) {
          console.warn(
            `[settings] Kept model ${entryIdForLog(item)} as stored; it could not be upgraded to v8: ${errorMessageForLog(error)}`,
          );
          return item;
        }
      }),
    };
  }
  return next;
}

export function migrateBackendSettings(
  raw: unknown,
  legacyRaw?: unknown,
): BackendSettings {
  const legacySnapshot = pickBackendSnapshot(legacyRaw);
  const rawSnapshot = pickBackendSnapshot(raw);

  const rawVersion =
    isObject(raw) && typeof raw.schemaVersion === "number"
      ? raw.schemaVersion
      : 0;
  const legacyVersion =
    isObject(legacyRaw) && typeof legacyRaw.schemaVersion === "number"
      ? legacyRaw.schemaVersion
      : 0;

  let merged = deepMerge(DEFAULT_BACKEND_SETTINGS, legacySnapshot);
  merged = deepMerge(merged, rawSnapshot);

  const fromVersion = Math.max(rawVersion, legacyVersion);
  // A versioned store or a legacy settings file means an existing install;
  // absent or unversioned input is a fresh install that takes the new defaults.
  const isUpgrade =
    fromVersion > 0 ||
    (isObject(legacyRaw) && Object.keys(legacyRaw).length > 0);
  if (fromVersion < 3) {
    merged = deepMerge(merged, migrateBackendToV3(merged as any) as any);
  }
  if (fromVersion < 4) {
    merged = deepMerge(merged, migrateBackendToV4(merged as any) as any);
  }
  if (fromVersion < 5) {
    merged = deepMerge(merged, migrateBackendToV5(merged as any) as any);
  }
  if (fromVersion < 6) {
    const storedCommandPolicyMode = [
      rawSnapshot.commandPolicyMode,
      legacySnapshot.commandPolicyMode,
    ].find(isCommandPolicyMode);
    merged = deepMerge(
      merged,
      migrateBackendToV6(
        merged as any,
        isUpgrade ? { storedCommandPolicyMode } : null,
      ) as any,
    );
  }
  if (fromVersion < 7) {
    merged = deepMerge(merged, migrateBackendToV7(merged as any) as any);
  }
  if (fromVersion < 8) {
    merged = deepMerge(merged, migrateBackendToV8(merged as any) as any);
  }

  return normalizeBackendSettings(merged);
}
