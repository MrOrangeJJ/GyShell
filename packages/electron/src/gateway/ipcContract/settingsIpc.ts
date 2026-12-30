import type {
  ModelApiType,
  ModelCapabilityOverrides,
  ModelDialectId,
  ModelProfileKind,
  ModelReasoning,
  ModelRequestParameters,
  ModelSettingsChange,
  PanelTabDisplayModePreference,
  ProfileEfforts,
} from "@gyshell/shared";
import type {
  BuiltInToolSummary,
  ExperimentalToolConfirmationRequired,
  McpToolSummary,
  MemorySnapshot,
  SkillStatusSummary,
} from "./toolingIpc";

export interface SSHConnectionEntry {
  id: string;
  name: string;
  host: string;
  port: number;
  username: string;
  authMethod: "password" | "privateKey";
  password?: string;
  privateKey?: string;
  privateKeyPath?: string;
  passphrase?: string;
  proxyId?: string;
  tunnelIds?: string[];
  jumpHost?: SSHConnectionEntry;
}

export interface BackendSettings {
  schemaVersion: 8;
  commandPolicyMode: "safe" | "standard" | "smart";
  memory?: {
    enabled: boolean;
  };
  agentSettings?: AgentSettingState;
  tools: {
    builtIn: Record<string, boolean>;
    skills?: Record<string, boolean>;
  };
  models: {
    items: Array<{
      id: string;
      name: string;
      model: string;
      apiKey?: string;
      baseUrl?: string;
      maxTokens: number;
      apiType: ModelApiType;
      provider?: string;
      dialect?: ModelDialectId;
      maxOutputTokens?: number;
      capabilities?: ModelCapabilityOverrides;
      reasoning?: ModelReasoning;
      requestParameters?: ModelRequestParameters;
    }>;
    profiles: Array<{
      id: string;
      name: string;
      kind: ModelProfileKind;
      globalModelId: string;
      actionModelId?: string;
      thinkingModelId?: string;
      compactionModelId?: string;
      efforts?: ProfileEfforts;
    }>;
    activeProfileId: string;
  };
  connections: {
    ssh: SSHConnectionEntry[];
    proxies: Array<{
      id: string;
      name: string;
      type: "socks5" | "http";
      host: string;
      port: number;
      username?: string;
      password?: string;
    }>;
    tunnels: Array<{
      id: string;
      name: string;
      type: "Local" | "Remote" | "Dynamic";
      host: string;
      port: number;
      targetAddress?: string;
      targetPort?: number;
      viaConnectionId?: string;
    }>;
  };
  model: string;
  baseUrl: string;
  apiKey: string;
  layout?: {
    window?: {
      width: number;
      height: number;
      x?: number;
      y?: number;
    };
    panelSizes?: number[];
    panelOrder?: string[];
    v2?: unknown;
    savedLayouts?: unknown;
    activeSavedLayoutId?: string | null;
  };
  recursionLimit?: number;
  debugMode?: boolean;
  experimental?: {
    runtimeThinkingCorrectionEnabled: boolean;
    loopGuardEnabled: boolean;
    taskFinishGuardEnabled: boolean;
    firstTurnThinkingModelEnabled: boolean;
    execCommandActionModelEnabled: boolean;
    writeStdinActionModelEnabled: boolean;
  };
  gateway: {
    ws: {
      access: "disabled" | "localhost" | "internet" | "lan" | "custom";
      port: number;
      allowedCidrs?: string[];
    };
    mobileWeb?: {
      port: number | null;
    };
  };
}

/** One change to the model settings, of the models and profiles this file's settings type has. */
export type BackendModelSettingsChange = ModelSettingsChange<
  BackendSettings["models"]["items"][number],
  BackendSettings["models"]["profiles"][number]
>;

export interface UiSettings {
  uiSchemaVersion: 1;
  language: "en" | "zh-CN";
  themeId: string;
  terminal: {
    fontSize: number;
    lineHeight: number;
    scrollback: number;
    saveHistory: boolean;
    viewMode: "classic" | "block";
    cursorStyle: "block" | "underline" | "bar";
    cursorBlink: boolean;
    copyOnSelect: boolean;
    rightClickToPaste: boolean;
    commandDraftShortcut: string;
  };
  panelTabs: {
    displayMode: PanelTabDisplayModePreference;
  };
  commandDraft: {
    profileId: string;
  };
  chat: {
    displayMode: "classic" | "seamless";
    remoteImages: "ask" | "always" | "never";
  };
  files: {
    openAction: "preferInternal" | "system" | "internal";
  };
  runtime?: {
    preventSleepWhileRunning?: boolean;
  };
  monitorEnabledSources?: string[];
  macosFullDiskAccessPromptedVersion?: string;
  macosFullDiskAccessCheckedInstallation?: string;
  gyllSkillOffer?: { appVersion: string; skillVersion: string };
}

export type SyncSettingsPatch = {
  layout: NonNullable<BackendSettings["layout"]>;
};

export interface CommandPolicyLists {
  allowlist: string[];
  denylist: string[];
  asklist: string[];
}

export type AgentSettingSlotNumber = 1 | 2 | 3 | 4 | 5;

export interface AgentSettingSnapshot {
  version: 1;
  security: {
    commandPolicyMode: BackendSettings["commandPolicyMode"];
    commandPolicyLists: CommandPolicyLists;
  };
  tools: {
    builtIn: Record<string, boolean>;
    mcp: Record<string, boolean>;
  };
  skills: Record<string, boolean>;
  memory: {
    enabled: boolean;
  };
  workflow: {
    recursionLimit: number;
    experimental: NonNullable<BackendSettings["experimental"]>;
  };
  model: {
    activeProfileId: string;
    activeProfileName?: string;
  };
}

export interface AgentSettingProfile {
  id: string;
  slotNumber: AgentSettingSlotNumber;
  createdAt: number;
  updatedAt: number;
  snapshot: AgentSettingSnapshot;
}

export interface AgentSettingState {
  profiles: AgentSettingProfile[];
  activeProfileId: string | null;
}

export interface AgentSettingOperationResult {
  settings: BackendSettings;
  agentSettings: AgentSettingState;
  commandPolicyLists: CommandPolicyLists;
  mcpTools: McpToolSummary[];
  builtInTools: BuiltInToolSummary[];
  skills: SkillStatusSummary[];
  memory: MemorySnapshot;
  warnings: string[];
}

export type AgentSettingApplyResult =
  | AgentSettingOperationResult
  | ExperimentalToolConfirmationRequired;

export interface AccessTokenSummary {
  id: string;
  name: string;
  createdAt: number;
}

export interface CreateAccessTokenResult extends AccessTokenSummary {
  token: string;
}

export type CommandPolicyListName = keyof CommandPolicyLists;

export interface SettingsIpcRequests {
  "settings:get": () => BackendSettings;
  "settings:set": (settings: Partial<BackendSettings>) => void;
  /** applies one change to the model settings as they are stored when it runs */
  "settings:changeModels": (change: BackendModelSettingsChange) => void;
  "settings:setWsGatewayAccess": (
    access: BackendSettings["gateway"]["ws"]["access"],
  ) => BackendSettings["gateway"]["ws"];
  "settings:setWsGatewayConfig": (
    ws: BackendSettings["gateway"]["ws"],
  ) => BackendSettings["gateway"]["ws"];
  "settings:openCommandPolicyFile": () => void;
  "settings:getCommandPolicyLists": () => CommandPolicyLists;
  "settings:addCommandPolicyRule": (
    listName: CommandPolicyListName,
    rule: string,
  ) => CommandPolicyLists;
  "settings:deleteCommandPolicyRule": (
    listName: CommandPolicyListName,
    rule: string,
  ) => CommandPolicyLists;
}

export interface SettingsIpcSyncRequests {
  /** The layout as a window closes, when there is no time left to wait for an answer. */
  "settings:setSync": (
    settings: SyncSettingsPatch,
  ) => { ok: true } | { ok: false; error: string };
}

export interface SettingsIpcEvents {
  "settings:updated": BackendSettings;
  "settings:commandPolicyListsUpdated": CommandPolicyLists;
}

export interface UiSettingsIpcRequests {
  "ui-settings:get": () => UiSettings;
  "ui-settings:set": (settings: Partial<UiSettings>) => void;
}

export interface AccessTokenIpcRequests {
  "access-tokens:list": () => AccessTokenSummary[];
  "access-tokens:create": (name: string) => CreateAccessTokenResult;
  "access-tokens:delete": (id: string) => boolean;
}

export interface AgentSettingsIpcRequests {
  "agentSettings:get": () => AgentSettingState;
  "agentSettings:saveCurrent": () => AgentSettingOperationResult;
  "agentSettings:apply": (
    profileId: string,
    acknowledgedExperimentalToolNames?: string[],
  ) => AgentSettingApplyResult;
  "agentSettings:overwrite": (profileId: string) => AgentSettingOperationResult;
  "agentSettings:delete": (profileId: string) => AgentSettingOperationResult;
}
