import {
  action,
  computed,
  makeObservable,
  observable,
  runInAction,
  toJS,
} from "mobx";
import { v4 as uuidv4 } from "uuid";
import type { ITheme } from "@xterm/xterm";
import {
  DEFAULT_PANEL_TAB_DISPLAY_MODE,
  applyModelSettingsChange,
  isValidTerminalRuntimeId,
  modelApiKeyState,
  normalizeModelApiKey,
  normalizeModelCapabilityOverrides,
  normalizeModelReasoning,
  normalizeModelRequestParameters,
  readOpaqueNonBlankString,
  resolveModelEndpoint,
  resolveSshServerIdentity,
  type SshServerRoute,
  REMOTE_OPEN_MAX_BYTES,
  type DesktopFileOpenErrorCode,
  type ModelRole,
  type ModelSettingsChange,
  type PanelTabDisplayModePreference,
  type ReasoningEffort,
} from "@gyshell/shared";
import type {
  AppSettings,
  TerminalConfig,
  AppLanguage,
  ModelDefinition,
  MonitorSnapshot,
  FileTransferTaskSnapshot,
  ProxyEntry,
  TunnelEntry,
  TerminalViewMode,
  ChatRemoteImagesPolicy,
  FileOpenAction,
} from "../lib/ipcTypes";
import { applyAppThemeFromTerminalScheme } from "../theme/appTheme";
import { resolveTheme } from "../theme/themes";
import { toXtermTheme } from "../theme/xtermTheme";
import type { TerminalColorScheme } from "../theme/terminalColorSchemes";
import type { TerminalConnectionCapabilities } from "@gyshell/shared";
import {
  createImagePreviewDataUrl,
  readFileAsDataUrl,
  toInputImages,
  type InputImageAttachment,
  type UserInputPayload,
} from "../lib/userInput";
import { I18nStore } from "./I18nStore";
import { ChatStore } from "./ChatStore";
import { ChatDraftError } from "./ChatDraft";
import { ChatHistoryStore } from "./ChatHistoryStore";
import { LayoutStore } from "./LayoutStore";
import { FileEditorStore, type OpenFileEditorOptions } from "./FileEditorStore";
import { GyllSkillStore } from "./GyllSkillStore";
import { ChatMediaStore } from "./ChatMediaStore";
import {
  fileNameOfPath,
  planFileOpen,
  type FileOpenMode,
} from "../lib/fileOpenAction";
import {
  MEDIA_PREVIEW_MAX_BYTES,
  TEXT_PREVIEW_MAX_BYTES,
} from "../lib/filePreviewSupport";
import {
  buildLayoutTree,
  listPanels,
  normalizeWindowingTabIds,
  readWindowingTabId,
  type LayoutTree,
  type PanelKind,
} from "../layout";
import {
  abandonDetachedWindow,
  buildDetachedLayoutTree,
  WINDOW_CONTEXT,
  normalizeWindowingTerminalTabSnapshot,
  openDetachedWindowState,
  purgeLegacyDetachedWindowStateStorage,
  readDetachedWindowState,
  type DetachedWindowState,
  type WindowingTabOwnership,
  type WindowingTabTarget,
  type WindowingTerminalTabSnapshot,
} from "../lib/windowing";
import type {
  TerminalCommandRef,
  TerminalCommandTarget,
} from "../lib/terminalCommandTarget";
import {
  isRevealLine,
  type FileEditorSnapshot,
} from "../lib/fileEditorSnapshot";
import {
  canReconnectTerminalRuntime,
  resolveTerminalConnectionCapabilities,
  type TerminalConnectionRef,
} from "../lib/terminalConnectionModel";

const upsertById = <T extends { id: string }>(list: T[], entry: T): T[] => {
  const idx = list.findIndex((x) => x.id === entry.id);
  if (idx === -1) return [...list, entry];
  const next = list.slice();
  next[idx] = entry;
  return next;
};

const removeById = <T extends { id: string }>(list: T[], id: string): T[] =>
  list.filter((x) => x.id !== id);

const toErrorText = (error: unknown): string =>
  error instanceof Error && error.message.trim()
    ? error.message
    : String(error || "Operation failed.");

/** Opening a remote file larger than this with a local app asks first: it is downloaded. */
const REMOTE_OPEN_CONFIRM_BYTES = 64 * 1024 * 1024;

/** A file or folder on the machine of one terminal tab. */
export interface FileOpenTarget {
  terminalId: string;
  path: string;
  isDirectory?: boolean;
  size?: number;
  /** 1-based line to show in GyShell's editor. */
  line?: number;
}

/** `notice`: nothing went wrong, GyShell just cannot show the file (a status line, not an error). */
export type FileOpenOutcome =
  | { ok: true }
  | { ok: false; message: string; notice?: true };

/** A chat image shown in the window-wide lightbox; see openChatImageLightbox. */
export interface ChatImageLightboxRequest {
  /** ChatMediaStore key of the image, retained while the lightbox shows it. */
  mediaKey: string;
  url: string;
  alt: string;
  caption: string;
  /** File name offered by "Save Image As". */
  fileName: string;
  /** The image's type, which names the extension "Save Image As" adds when the name has none. */
  mimeType?: string;
  /** The terminal file the image was read from; absent for web images. */
  fileTarget?: FileOpenTarget;
}

/** A folder the Files panel lists next (and an entry it selects), set by revealInFileSystemPanel. */
export interface FileSystemRevealRequest {
  terminalId: string;
  path: string;
  selectPath?: string;
  nonce: number;
}

/** What became of showing a tab (openTab). */
export type OpenTabOutcome =
  /** This window shows it: its panel has it active already. */
  | "here"
  /** Another window has it, and came to the front with it. */
  | "other-window"
  /** No panel of this window can show it, and the layout has no room for one. */
  | "no-room"
  /** There is no such tab. */
  | "gone";

/** A command a terminal tab of this window shows as soon as it can, set by openTab. */
export interface TerminalCommandRequest extends TerminalCommandTarget {
  nonce: number;
}

/** The tab whose content takes the keyboard once its panel shows it, set by openTab. */
export interface TabFocusRequest {
  kind: "terminal" | "chat";
  tabId: string;
  nonce: number;
}

const normalizeTerminalTitle = (value: unknown, fallback: string): string => {
  const title = String(value || "").trim();
  return title || fallback;
};

const resolveUniqueTerminalTitle = (
  baseTitle: string,
  existingTitles: Iterable<string>,
): string => {
  const usedTitles = new Set(
    Array.from(existingTitles)
      .map((title) => String(title || "").trim())
      .filter((title) => title.length > 0),
  );
  const normalizedBaseTitle = normalizeTerminalTitle(baseTitle, "Terminal");
  if (!usedTitles.has(normalizedBaseTitle)) {
    return normalizedBaseTitle;
  }

  const rootTitle = normalizedBaseTitle;
  let counter = 1;
  let nextTitle = `${rootTitle} (${counter})`;
  while (usedTitles.has(nextTitle)) {
    counter += 1;
    nextTitle = `${rootTitle} (${counter})`;
  }
  return nextTitle;
};

const FILE_TRANSFER_STATUS_RANK: Record<string, number> = {
  queued: 0,
  scanning: 1,
  running: 2,
  success: 3,
  error: 3,
  cancelled: 3,
};

const shouldApplyFileTransferTaskSnapshot = (
  existing: FileTransferTaskSnapshot | undefined,
  incoming: FileTransferTaskSnapshot,
): boolean => {
  if (!existing) return true;
  const existingUpdatedAt = Number(existing.updatedAt) || 0;
  const incomingUpdatedAt = Number(incoming.updatedAt) || 0;
  if (incomingUpdatedAt > existingUpdatedAt) return true;
  if (incomingUpdatedAt < existingUpdatedAt) return false;

  const existingRank = FILE_TRANSFER_STATUS_RANK[existing.status] ?? 0;
  const incomingRank = FILE_TRANSFER_STATUS_RANK[incoming.status] ?? 0;
  if (incomingRank > existingRank) return true;
  if (incomingRank < existingRank) return false;

  const existingBytesDone = Number(existing.bytesDone) || 0;
  const incomingBytesDone = Number(incoming.bytesDone) || 0;
  return incomingBytesDone >= existingBytesDone;
};

type WindowScopedTabKind = "chat" | "terminal" | "filesystem" | "monitor";
const MONITOR_HISTORY_LIMIT = 64;
const MONITOR_POLL_INTERVAL_MS = 3500;
const LOCAL_MONITOR_SOURCE_KEY = "local://default";

/** As the backend names it (resolveMonitorIdentity), before it has. */
const deriveMonitorIdentityFromConfig = (
  config: Pick<TerminalConfig, "type"> | TerminalConfig,
): string | null => {
  if (config.type === "local") return LOCAL_MONITOR_SOURCE_KEY;
  return config.type === "ssh"
    ? resolveSshServerIdentity(config as SshServerRoute)
    : null;
};

const shouldInitializeLocalTerminalSilently = (): boolean => {
  if (typeof window === "undefined") {
    return false;
  }
  return window.gyshell?.system?.platform === "win32";
};

const toPlainTerminalConfig = (config: TerminalConfig): TerminalConfig =>
  JSON.parse(JSON.stringify(config)) as TerminalConfig;

/**
 * A model settings change as plain JSON data, the form every client sends. A change built from this window's copy
 * (a profile card saving `{ ...profile, name }`) still holds the store's observable objects, e.g. the profile's
 * `efforts`: MobX's toJS converts only an observable root, and Electron's IPC cannot clone an observable, so such a
 * change would never reach the backend while this window showed it applied.
 */
const toPlainModelSettingsChange = <Change>(change: Change): Change =>
  JSON.parse(JSON.stringify(change)) as Change;

type ModelSettings = AppSettings["models"];
type WindowModelSettingsChange = ModelSettingsChange<
  ModelDefinition,
  ModelSettings["profiles"][number]
>;

/** A model settings change of this window, sent to the backend and not answered yet. */
interface PendingModelSettingsChange {
  readonly change: WindowModelSettingsChange;
  /** How many settings:updated broadcasts this window had received when the change was sent. */
  readonly broadcastsBefore: number;
}

/**
 * `models` with the pending changes applied in the order made. A change that no longer applies to them (an effort
 * for a profile deleted meanwhile by another client) is left out: the backend refuses it too.
 */
const withModelSettingsChanges = (
  models: ModelSettings,
  pending: readonly PendingModelSettingsChange[],
): ModelSettings =>
  pending.reduce((current, { change }) => {
    try {
      return applyModelSettingsChange(current, change);
    } catch {
      return current;
    }
  }, models);

type SshConnectionEntry = AppSettings["connections"]["ssh"][number];
type SshTerminalConfig = Extract<TerminalConfig, { type: "ssh" }>;

const buildSshTerminalConfig = (
  entry: SshConnectionEntry,
  settings: AppSettings,
  options: {
    id: string;
    title: string;
    depth?: number;
    ancestorEntryIds?: ReadonlySet<string>;
  },
): SshTerminalConfig | null => {
  const depth = options.depth ?? 0;
  const ancestorEntryIds = options.ancestorEntryIds ?? new Set<string>();
  if (
    depth > 4 ||
    !isValidTerminalRuntimeId(options.id) ||
    ancestorEntryIds.has(entry.id)
  ) {
    return null;
  }

  const nextAncestorEntryIds = new Set(ancestorEntryIds);
  nextAncestorEntryIds.add(entry.id);
  const proxy = entry.proxyId
    ? settings.connections.proxies.find(
        (candidate) => candidate.id === entry.proxyId,
      )
    : undefined;
  const tunnels = (entry.tunnelIds ?? [])
    .map((tunnelId) =>
      settings.connections.tunnels.find(
        (candidate) => candidate.id === tunnelId,
      ),
    )
    .filter((tunnel): tunnel is TunnelEntry => Boolean(tunnel));
  const jumpHost = entry.jumpHost
    ? buildSshTerminalConfig(entry.jumpHost, settings, {
        id: entry.jumpHost.id,
        title: normalizeTerminalTitle(
          entry.jumpHost.name,
          `${entry.jumpHost.username}@${entry.jumpHost.host}`,
        ),
        depth: depth + 1,
        ancestorEntryIds: nextAncestorEntryIds,
      })
    : undefined;
  if (entry.jumpHost && !jumpHost) {
    return null;
  }

  return {
    type: "ssh",
    id: options.id,
    title: normalizeTerminalTitle(options.title, options.id),
    cols: 80,
    rows: 24,
    host: entry.host,
    port: entry.port,
    username: entry.username,
    authMethod: entry.authMethod,
    ...(typeof entry.password === "string"
      ? { password: entry.password }
      : {}),
    ...(typeof entry.privateKey === "string"
      ? { privateKey: entry.privateKey }
      : {}),
    ...(typeof entry.privateKeyPath === "string"
      ? { privateKeyPath: entry.privateKeyPath }
      : {}),
    ...(typeof entry.passphrase === "string"
      ? { passphrase: entry.passphrase }
      : {}),
    ...(proxy ? { proxy: toJS(proxy) as ProxyEntry } : {}),
    ...(tunnels.length > 0
      ? { tunnels: tunnels.map((tunnel) => toJS(tunnel) as TunnelEntry) }
      : {}),
    ...(jumpHost ? { jumpHost } : {}),
  };
};

const resolveSuppressionKinds = (kind: PanelKind): WindowScopedTabKind[] =>
  kind === "chat"
    ? ["chat"]
    : kind === "terminal"
      ? ["terminal"]
      : kind === "filesystem"
        ? ["filesystem"]
        : kind === "monitor"
          ? ["monitor"]
          : [];

export type AppView = "main" | "settings" | "connections";
export type SettingsSection =
  | "general"
  | "theme"
  | "models"
  | "security"
  | "tools"
  | "skills"
  | "memory"
  | "workflow"
  | "accessTokens"
  | "version";

export type McpToolSummary = Awaited<
  ReturnType<Window["gyshell"]["tools"]["getMcp"]>
>[number];
export type BuiltInToolSummary = Awaited<
  ReturnType<Window["gyshell"]["tools"]["getBuiltIn"]>
>[number];
export type SkillSummary = Awaited<
  ReturnType<Window["gyshell"]["skills"]["getAll"]>
>[number];
export type SkillStatusSummary = Awaited<
  ReturnType<Window["gyshell"]["skills"]["setEnabled"]>
>[number];
export type MemorySnapshot = Awaited<
  ReturnType<Window["gyshell"]["memory"]["get"]>
>;
export type AgentSettingState = Awaited<
  ReturnType<Window["gyshell"]["agentSettings"]["get"]>
>;
export type AgentSettingOperationResult = Awaited<
  ReturnType<Window["gyshell"]["agentSettings"]["saveCurrent"]>
>;
export type AgentSettingApplyResult = Awaited<
  ReturnType<Window["gyshell"]["agentSettings"]["apply"]>
>;
export type ExperimentalToolConfirmationRequired = Extract<
  AgentSettingApplyResult,
  { kind: "experimental_tool_confirmation_required" }
>;
export type AccessTokenSummary = Awaited<
  ReturnType<Window["gyshell"]["accessTokens"]["list"]>
>[number];
export type CommandPolicyLists = Awaited<
  ReturnType<Window["gyshell"]["settings"]["getCommandPolicyLists"]>
>;
export type VersionCheckResult = Awaited<
  ReturnType<Window["gyshell"]["version"]["check"]>
>;
export type HistoryMigrationSnapshot = Awaited<
  ReturnType<Window["gyshell"]["historyMigration"]["getState"]>
>;

export interface TerminalTabModel {
  id: string;
  title: string;
  config: TerminalConfig;
  capabilities: TerminalConnectionCapabilities;
  connectionRef?: TerminalConnectionRef;
  runtimeState?: "initializing" | "ready" | "exited";
  lastExitCode?: number;
  remoteOs?: TerminalListEntry["remoteOs"];
  systemInfo?: TerminalListEntry["systemInfo"];
  monitorIdentity?: string;
  /** Transient runtime metadata from the backend; never persisted. */
  connectionStatus?: TerminalListEntry["connectionStatus"];
  /** `updatedAt` of the connection card the user hid. */
  hiddenConnectionCardAt?: number;
}
type TerminalListPayload = Awaited<
  ReturnType<Window["gyshell"]["terminal"]["list"]>
>;
type TerminalListEntry = TerminalListPayload["terminals"][number];

export type FileSystemClipboardMode = "copy" | "move";

export interface FileSystemClipboardState {
  mode: FileSystemClipboardMode;
  sourceTerminalId: string;
  sourcePaths: string[];
  itemNames: string[];
  sourceBasePath: string;
  createdAt: number;
}

const cloneFileSystemClipboardState = (
  payload: FileSystemClipboardState | null,
): FileSystemClipboardState | null => {
  if (!payload || !isValidTerminalRuntimeId(payload.sourceTerminalId)) {
    return null;
  }
  return {
    mode: payload.mode === "move" ? "move" : "copy",
    sourceTerminalId: payload.sourceTerminalId,
    sourcePaths: Array.isArray(payload.sourcePaths)
      ? payload.sourcePaths
          .map((path) => String(path || ""))
          .filter((path) => path.length > 0)
      : [],
    itemNames: Array.isArray(payload.itemNames)
      ? payload.itemNames.map((name) => String(name || ""))
      : [],
    sourceBasePath:
      typeof payload.sourceBasePath === "string" &&
      payload.sourceBasePath.length > 0
        ? payload.sourceBasePath
        : ".",
    createdAt: Number.isFinite(payload.createdAt)
      ? Number(payload.createdAt)
      : Date.now(),
  };
};

export interface MonitorTerminalState {
  snapshot: MonitorSnapshot | null;
  lastError: string | null;
  cpuHistory: number[];
  memoryHistory: number[];
  rxHistory: number[];
  txHistory: number[];
}

const createMonitorTerminalState = (): MonitorTerminalState => ({
  snapshot: null,
  lastError: null,
  cpuHistory: [],
  memoryHistory: [],
  rxHistory: [],
  txHistory: [],
});

const appendMonitorHistoryValue = (
  history: number[],
  value: number,
): number[] => {
  if (!Number.isFinite(value)) {
    return history;
  }
  const next = [...history, value];
  return next.length > MONITOR_HISTORY_LIMIT
    ? next.slice(-MONITOR_HISTORY_LIMIT)
    : next;
};

export class AppStore {
  readonly windowRole = WINDOW_CONTEXT.role;
  readonly windowClientId = WINDOW_CONTEXT.clientId;
  readonly detachedSourceClientId = WINDOW_CONTEXT.sourceClientId;

  view: AppView = "main";
  settings: AppSettings | null = null;
  isBootstrapped = false;
  settingsSection: SettingsSection = "general";

  terminalTabs: TerminalTabModel[] = [];
  terminalTabsHydrated = false;
  activeTerminalId: string | null = null;
  monitorStateByTerminalId: Record<string, MonitorTerminalState> = {};
  monitorEnabledSources: string[] = [];
  terminalSelections: Record<string, string> = {};
  fileSystemClipboard: FileSystemClipboardState | null = null;
  fileTransferTasks: Record<string, FileTransferTaskSnapshot> = {};
  fileSystemRevealRequest: FileSystemRevealRequest | null = null;
  private fileSystemRevealNonce = 0;
  tabFocusRequest: TabFocusRequest | null = null;
  private tabFocusNonce = 0;
  terminalCommandRequest: TerminalCommandRequest | null = null;
  private terminalCommandNonce = 0;
  /** The tabs last reported by publishMainWindowTabs, serialized. */
  private reportedMainWindowTabs = "";
  /**
   * The open chat image lightbox. Held here, not in the image's chat row, so
   * it stays open while the chat scrolls the row away (virtualization unmounts it).
   */
  chatImageLightbox: ChatImageLightboxRequest | null = null;
  private releaseChatImageLightboxMedia: (() => void) | null = null;

  xtermTheme: ITheme = {};
  customThemes: TerminalColorScheme[] = [];
  i18n = new I18nStore();
  chat = new ChatStore();
  readonly chatHistory = new ChatHistoryStore(this.chat);
  fileEditor = new FileEditorStore(this);
  layout = new LayoutStore(this);
  /** Blob URLs of images shown in chat replies (not observable: a cache). */
  readonly chatMedia = new ChatMediaStore();
  mcpTools: McpToolSummary[] = [];
  builtInTools: BuiltInToolSummary[] = [];
  skills: SkillSummary[] = [];
  memoryFilePath = "";
  memoryContent = "";
  agentSettingWarnings: string[] = [];
  accessTokens: AccessTokenSummary[] = [];
  commandPolicyLists: CommandPolicyLists = {
    allowlist: [],
    denylist: [],
    asklist: [],
  };
  versionInfo: VersionCheckResult | null = null;
  versionCheckInProgress = false;
  showVersionUpdateDialog = false;
  showMacOSFullDiskAccessPrompt = false;
  readonly gyllSkill = new GyllSkillStore(() => {
    this.reloadSkills().catch((error) =>
      console.error("Failed to reload the skills", error),
    );
  });
  historyMigrationState: HistoryMigrationSnapshot | null = null;
  mobileWebStatus: { running: boolean; port?: number; urls?: string[] } = {
    running: false,
  };
  private detachedVisibleTabIdsByKind: Record<
    "chat" | "terminal" | "filesystem" | "monitor",
    Set<string>
  > | null = null;
  private lastKnownChatSessionIds = new Set<string>();
  private suppressedTabIdsByKind: Record<
    "chat" | "terminal" | "filesystem" | "monitor",
    Set<string>
  > = {
    chat: new Set<string>(),
    terminal: new Set<string>(),
    filesystem: new Set<string>(),
    monitor: new Set<string>(),
  };
  private monitorRetainedTabIds = new Set<string>();
  private monitorSubscribedTabIds = new Set<string>();
  private monitorSnapshotUnsubscribe: (() => void) | null = null;
  /**
   * This window's model settings changes that wait for the backend's answer, in the order made, and the backend's
   * copy of the model settings they are shown on top of (null while none waits). The backend sends a copy of its
   * settings (a settings:updated broadcast, an operation's result, a read) also while such a change still waits in
   * its settings queue: a copy taken before the change ran, shown as it is, would undo it in this window until the
   * change's own copy arrived, or for good when the change failed. A copy received while changes wait becomes their
   * base; an answered change leaves the list, and a refused one is no longer shown. A read or an operation's result
   * answered after a broadcast or a change of this window may be older than both: its models are not shown
   * (showBackendSettingsRead).
   */
  private pendingModelSettingsChanges: PendingModelSettingsChange[] = [];
  private modelSettingsBase: ModelSettings | null = null;
  /**
   * settings:updated broadcasts received so far. The backend sends one after each change it stores, before that
   * change's answer (AgentSettingProfileService.changeModelSettings), so a change answered after a broadcast that
   * arrived since it was sent is shown by that broadcast or a newer one.
   */
  private modelSettingsBroadcasts = 0;
  /** Model settings changes this window has sent so far. */
  private modelSettingsChangesSent = 0;

  constructor() {
    makeObservable(this, {
      view: observable,
      settings: observable,
      isBootstrapped: observable,
      settingsSection: observable,
      terminalTabs: observable,
      terminalTabsHydrated: observable,
      activeTerminalId: observable,
      monitorStateByTerminalId: observable,
      monitorEnabledSources: observable,
      terminalSelections: observable,
      fileSystemClipboard: observable.ref,
      fileTransferTasks: observable,
      fileSystemRevealRequest: observable.ref,
      tabFocusRequest: observable.ref,
      terminalCommandRequest: observable.ref,
      chatImageLightbox: observable.ref,
      openChatImageLightbox: action,
      closeChatImageLightbox: action,
      xtermTheme: observable,
      customThemes: observable,
      i18n: observable,
      chat: observable,
      fileEditor: observable,
      layout: observable,
      mcpTools: observable,
      builtInTools: observable,
      skills: observable,
      memoryFilePath: observable,
      memoryContent: observable,
      agentSettingWarnings: observable,
      accessTokens: observable,
      commandPolicyLists: observable,
      versionInfo: observable,
      versionCheckInProgress: observable,
      showVersionUpdateDialog: observable,
      showMacOSFullDiskAccessPrompt: observable,
      historyMigrationState: observable.ref,
      isDetachedWindow: computed,
      canPublishDetachedWindowState: computed,
      isSettings: computed,
      isConnections: computed,
      activeTerminal: computed,
      fileSystemTabs: computed,
      monitorTabs: computed,
      panelTabDisplayMode: computed,
      chatDisplayMode: computed,
      chatRemoteImages: computed,
      fileOpenAction: computed,
      terminalViewMode: computed,
      preventSleepWhileRunning: computed,
      agentSettingState: computed,
      commandDraftProfileId: computed,
      openSettings: action,
      closeSettings: action,
      toggleSettings: action,
      openConnections: action,
      closeOverlay: action,
      bootstrap: action,
      createLocalTab: action,
      createSshTab: action,
      saveSshConnection: action,
      deleteSshConnection: action,
      reconnectTerminal: action,
      closeTab: action,
      setActiveTerminal: action,
      setHiddenConnectionCardAt: action,
      setTerminalViewMode: action,
      setTerminalSelection: action,
      setFileSystemClipboard: action,
      clearFileSystemClipboard: action,
      applyFileTransferTasks: action,
      applyFileTransferTaskUpdate: action,
      removeFileTransferTask: action,
      startFileTransfer: action,
      cancelFileTransferTask: action,
      setSettingsSection: action,
      setThemeId: action,
      setLanguage: action,
      setTerminalSettings: action,
      setPanelTabDisplayMode: action,
      setChatDisplayMode: action,
      setChatRemoteImages: action,
      setFileOpenAction: action,
      setPreventSleepWhileRunning: action,
      setCommandDraftProfileId: action,
      saveModel: action,
      deleteModel: action,
      saveProfile: action,
      deleteProfile: action,
      setActiveProfile: action,
      setProfileEffort: action,
      saveProxy: action,
      deleteProxy: action,
      saveTunnel: action,
      deleteTunnel: action,
      setCommandPolicyMode: action,
      openCommandPolicyFile: action,
      loadCommandPolicyLists: action,
      addCommandPolicyRule: action,
      deleteCommandPolicyRule: action,
      loadTools: action,
      loadSkills: action,
      openSkillsFolder: action,
      reloadSkills: action,
      createSkill: action,
      editSkill: action,
      deleteSkill: action,
      loadMemory: action,
      openMemoryFile: action,
      saveMemoryContent: action,
      loadAccessTokens: action,
      createAccessToken: action,
      deleteAccessToken: action,
      openCustomThemeFile: action,
      reloadCustomThemes: action,
      openMcpConfig: action,
      reloadMcpTools: action,
      setMcpToolEnabled: action,
      setBuiltInToolEnabled: action,
      setSkillEnabled: action,
      setMemoryEnabled: action,
      setDebugMode: action,
      mobileWebStatus: observable,
      setMobileWebStatus: action,
      startMobileWeb: action,
      stopMobileWeb: action,
      setMobileWebPort: action,
      setWsGatewayAccess: action,
      setWsGatewayPort: action,
      setWsGatewayCidrs: action,
      setWsGatewayCustomCidrs: action,
      setRuntimeThinkingCorrectionEnabled: action,
      setTaskFinishGuardEnabled: action,
      setFirstTurnThinkingModelEnabled: action,
      setExecCommandActionModelEnabled: action,
      setWriteStdinActionModelEnabled: action,
      saveCurrentAgentSetting: action,
      applyAgentSetting: action,
      deleteAgentSetting: action,
      clearAgentSettingWarnings: action,
      sendChatMessage: action,
      sendChatDraft: action,
      giveChatDraftsAway: action,
      leaveChatDraftsForClose: action,
      materializeTransferredTabs: action,
      ensureTabInventoryEntry: action,
      hydrateTransferredTabs: action,
      hydrateTransferredTabEntry: action,
      openChatSessionFromHistory: action,
      openTab: action,
      activateRequestedTab: action,
      consumeTabFocusRequest: action,
      focusShownTab: action,
      showCommandInTerminal: action,
      consumeTerminalCommandRequest: action,
      openFileEditorFromFileSystem: action,
      openFileTarget: action,
      revealInFileSystemPanel: action,
      consumeFileSystemRevealRequest: action,
      onPanelRemoved: action,
      suppressTabs: action,
      unsuppressTabs: action,
      prepareForLayoutSwitch: action,
      getUniqueTitle: action,
      loadVersionState: action,
      checkVersion: action,
      closeVersionUpdateDialog: action,
      openVersionDownload: action,
      reconcileTerminalTabs: action,
      setMonitorEnabled: action,
    });
    this.chat.setQueueRunner((sessionId, input) =>
      this.sendChatMessage(sessionId, input, { mode: "queue" }),
    );
    this.chat.setNextSessionResolver((closedId, isOpen) =>
      this.layout.getTabShownAfterClosing("chat", closedId, isOpen),
    );
    this.chat.setSessionsChangedListener((sessionIds) =>
      this.handleChatSessionsChanged(sessionIds),
    );
    this.lastKnownChatSessionIds = new Set(
      this.chat.sessions.map((session) => session.id),
    );
  }

  getMonitorTerminalState(terminalId: string): MonitorTerminalState | null {
    return this.monitorStateByTerminalId[terminalId] || null;
  }

  private normalizeMonitorEnabledSources(keys: unknown[]): string[] {
    const normalized: string[] = [];
    const seen = new Set<string>();
    keys.forEach((value) => {
      const rawKey = readOpaqueNonBlankString(value);
      if (!rawKey) {
        return;
      }
      const key = rawKey === "local" ? LOCAL_MONITOR_SOURCE_KEY : rawKey;
      if (seen.has(key)) {
        return;
      }
      seen.add(key);
      normalized.push(key);
    });
    return normalized;
  }

  private persistMonitorEnabledSources(): void {
    void window.gyshell?.uiSettings
      ?.set({
        monitorEnabledSources: [...this.monitorEnabledSources],
      })
      .catch(() => {});
  }

  resolveMonitorSourceKey(tab: TerminalTabModel): string {
    if (tab.monitorIdentity) return tab.monitorIdentity;
    const derivedIdentity = deriveMonitorIdentityFromConfig(tab.config);
    if (derivedIdentity) return derivedIdentity;
    return tab.connectionRef?.entryId || tab.id;
  }

  /** Tabs with the same key are on one server, with one account; null for a tab that is gone. */
  getTerminalServerKey(terminalId: string): string | null {
    const tab = this.getTerminalTabById(terminalId);
    return tab && this.resolveMonitorSourceKey(tab);
  }

  isMonitorSourceEnabled(terminalId: string): boolean {
    const tab = this.terminalTabs.find((entry) => entry.id === terminalId);
    if (!tab) return false;
    const key = this.resolveMonitorSourceKey(tab);
    return this.monitorEnabledSources.includes(key);
  }

  setMonitorEnabled(terminalId: string, enabled: boolean): void {
    const tab = this.terminalTabs.find((entry) => entry.id === terminalId);
    if (!tab) return;
    const key = this.resolveMonitorSourceKey(tab);

    if (enabled && !this.monitorEnabledSources.includes(key)) {
      this.monitorEnabledSources = [...this.monitorEnabledSources, key];
    } else if (!enabled) {
      this.monitorEnabledSources = this.monitorEnabledSources.filter(
        (k) => k !== key,
      );
    }
    this.monitorEnabledSources = this.normalizeMonitorEnabledSources(
      this.monitorEnabledSources,
    );

    this.syncMonitorSessions();
    this.persistMonitorEnabledSources();
  }

  private getAssignedMonitorTabIds(): string[] {
    const availableMonitorIds = new Set(this.monitorTabs.map((tab) => tab.id));
    const suppressedMonitorIds = this.suppressedTabIdsByKind.monitor;
    return (this.collectAssignedTabsByKind().monitor || []).filter(
      (terminalId) =>
        availableMonitorIds.has(terminalId) &&
        !suppressedMonitorIds.has(terminalId),
    );
  }

  private ensureMonitorListener(): void {
    if (
      this.monitorSnapshotUnsubscribe ||
      typeof window === "undefined" ||
      !window.gyshell?.monitor
    ) {
      return;
    }
    this.monitorSnapshotUnsubscribe = window.gyshell.monitor.onSnapshot(
      (snapshot: MonitorSnapshot) => {
        runInAction(() => {
          this.applyMonitorSnapshot(snapshot);
        });
      },
    );
  }

  private syncMonitorSnapshotSubscriptions(): void {
    if (
      !this.isBootstrapped ||
      typeof window === "undefined" ||
      !window.gyshell?.monitor
    ) {
      return;
    }

    const desiredSubscriptionIds = new Set(this.getAssignedMonitorTabIds());

    const nextMonitorState = { ...this.monitorStateByTerminalId };
    let stateChanged = false;
    Object.keys(nextMonitorState).forEach((terminalId) => {
      if (desiredSubscriptionIds.has(terminalId)) {
        return;
      }
      delete nextMonitorState[terminalId];
      stateChanged = true;
    });
    if (stateChanged) {
      this.monitorStateByTerminalId = nextMonitorState;
    }

    Array.from(this.monitorSubscribedTabIds).forEach((terminalId) => {
      if (desiredSubscriptionIds.has(terminalId)) {
        return;
      }
      this.monitorSubscribedTabIds.delete(terminalId);
      void window.gyshell.monitor.unsubscribe(terminalId).catch(() => {
        // Ignore unsubscribe failures; window-scoped delivery is best-effort.
      });
    });

    desiredSubscriptionIds.forEach((terminalId) => {
      if (this.monitorSubscribedTabIds.has(terminalId)) {
        return;
      }
      this.monitorSubscribedTabIds.add(terminalId);
      void window.gyshell.monitor.subscribe(terminalId).catch(() => {
        this.monitorSubscribedTabIds.delete(terminalId);
      });
    });
  }

  private syncMonitorSessions(): void {
    if (
      !this.isBootstrapped ||
      typeof window === "undefined" ||
      !window.gyshell?.monitor
    ) {
      return;
    }

    this.syncMonitorSnapshotSubscriptions();

    const enabledSourceSet = new Set(this.monitorEnabledSources);
    const assignedTabsBySource = new Map<string, TerminalTabModel[]>();

    this.getAssignedMonitorTabIds().forEach((terminalId) => {
      const tab = this.terminalTabs.find((entry) => entry.id === terminalId);
      if (!tab) {
        return;
      }
      const sourceKey = this.resolveMonitorSourceKey(tab);
      if (!enabledSourceSet.has(sourceKey)) {
        return;
      }
      const existingTabs = assignedTabsBySource.get(sourceKey);
      if (existingTabs) {
        existingTabs.push(tab);
      } else {
        assignedTabsBySource.set(sourceKey, [tab]);
      }
    });

    const desiredMonitorIdOrder: string[] = [];
    const desiredMonitorIdSet = new Set<string>();
    const addDesiredMonitorId = (terminalId: string): void => {
      if (desiredMonitorIdSet.has(terminalId)) {
        return;
      }
      desiredMonitorIdSet.add(terminalId);
      desiredMonitorIdOrder.push(terminalId);
    };

    assignedTabsBySource.forEach((assignedTabs, sourceKey) => {
      const readyRepresentative =
        assignedTabs.find((tab) => tab.runtimeState === "ready") ||
        this.monitorTabs.find(
          (tab) =>
            tab.runtimeState === "ready" &&
            this.resolveMonitorSourceKey(tab) === sourceKey,
        );
      if (!readyRepresentative) {
        return;
      }
      addDesiredMonitorId(readyRepresentative.id);
      assignedTabs.forEach((tab) => {
        addDesiredMonitorId(tab.id);
      });
    });

    Array.from(this.monitorRetainedTabIds).forEach((terminalId) => {
      if (desiredMonitorIdSet.has(terminalId)) {
        return;
      }
      this.monitorRetainedTabIds.delete(terminalId);
      void window.gyshell.monitor.stop(terminalId).catch(() => {
        // Ignore stop failures; the backend session is best-effort.
      });
    });

    desiredMonitorIdOrder.forEach((terminalId) => {
      if (this.monitorRetainedTabIds.has(terminalId)) {
        return;
      }
      this.monitorRetainedTabIds.add(terminalId);
      void window.gyshell.monitor
        .start(terminalId, MONITOR_POLL_INTERVAL_MS)
        .catch(() => {
          this.monitorRetainedTabIds.delete(terminalId);
        });
    });
  }

  private applyMonitorSnapshot(snapshot: MonitorSnapshot): void {
    const terminalId = isValidTerminalRuntimeId(snapshot?.terminalId)
      ? snapshot.terminalId
      : undefined;
    if (!terminalId) {
      return;
    }
    if (!this.monitorSubscribedTabIds.has(terminalId)) {
      return;
    }

    const currentState =
      this.monitorStateByTerminalId[terminalId] || createMonitorTerminalState();
    const nextState: MonitorTerminalState = {
      ...currentState,
      lastError: snapshot.error || null,
    };

    if (!snapshot.error) {
      nextState.snapshot = snapshot;
      if (typeof snapshot.cpu?.usagePercent === "number") {
        nextState.cpuHistory = appendMonitorHistoryValue(
          nextState.cpuHistory,
          snapshot.cpu.usagePercent,
        );
      }
      if (typeof snapshot.memory?.usagePercent === "number") {
        nextState.memoryHistory = appendMonitorHistoryValue(
          nextState.memoryHistory,
          snapshot.memory.usagePercent,
        );
      }
      if (snapshot.network && snapshot.network.length > 0) {
        const totals = snapshot.network.reduce(
          (
            acc: { rx: number; tx: number },
            entry: NonNullable<MonitorSnapshot["network"]>[number],
          ) => {
            acc.rx += Number.isFinite(entry.rxBytesPerSec)
              ? entry.rxBytesPerSec
              : 0;
            acc.tx += Number.isFinite(entry.txBytesPerSec)
              ? entry.txBytesPerSec
              : 0;
            return acc;
          },
          { rx: 0, tx: 0 },
        );
        nextState.rxHistory = appendMonitorHistoryValue(
          nextState.rxHistory,
          totals.rx,
        );
        nextState.txHistory = appendMonitorHistoryValue(
          nextState.txHistory,
          totals.tx,
        );
      }
    }

    this.monitorStateByTerminalId = {
      ...this.monitorStateByTerminalId,
      [terminalId]: nextState,
    };
  }

  getUniqueTitle(baseTitle: string): string {
    return this.getUniqueTerminalTitle(baseTitle);
  }

  private getUniqueTerminalTitle(
    baseTitle: string,
    options?: { excludeTabId?: string },
  ): string {
    const existingTitles = this.terminalTabs
      .filter((tab) => tab.id !== options?.excludeTabId)
      .map((tab) => tab.title);
    return resolveUniqueTerminalTitle(baseTitle, existingTitles);
  }

  get isDetachedWindow(): boolean {
    return this.windowRole === "detached";
  }

  /**
   * A detached window publishes its tabs (to the main process) and its layout
   * snapshot (for reloads) only once it has booted from the state handed to
   * it. Before that its layout is the empty default tree: publishing it would
   * wipe the ownership the main process registered for the window, and storing
   * it as the window's snapshot would make the window boot the default (main)
   * workspace on reload.
   */
  get canPublishDetachedWindowState(): boolean {
    return this.isDetachedWindow && this.isBootstrapped && this.layout.isReady;
  }

  /**
   * Shows again the tabs this main window handed to a detached window that
   * closed (they were hidden while it showed them). Other windows ignore it.
   */
  reclaimDetachedTabs(
    sourceClientId: string,
    tabsByKind: WindowingTabOwnership | undefined,
  ): void {
    if (this.windowRole !== "main" || sourceClientId !== this.windowClientId) {
      return;
    }
    const tabs = tabsByKind || {};
    const chatTabIds = this.materializeTransferredTabs("chat", tabs.chat || []);
    this.unsuppressTabs("chat", chatTabIds);
    this.hydrateTransferredTabs("chat", chatTabIds);
    this.unsuppressTabs("terminal", tabs.terminal || []);
    this.unsuppressTabs("filesystem", tabs.filesystem || []);
    this.unsuppressTabs("monitor", tabs.monitor || []);
    // the tab worked in last comes back to the front
    if (this.activeTerminalId && tabs.terminal?.includes(this.activeTerminalId)) {
      this.layout.bringTabToFront("terminal", this.activeTerminalId);
    }
    const { activeSessionId } = this.chat;
    if (activeSessionId && chatTabIds.includes(activeSessionId)) {
      this.layout.bringTabToFront("chat", activeSessionId);
    }
  }

  /**
   * The tabs this window owns: the ones its layout shows, less the ones it
   * handed to another window (hidden here, possibly still in a panel that is
   * about to go).
   */
  collectOwnedTabsByKind(): WindowingTabOwnership {
    const assigned = this.collectAssignedTabsByKind();
    const owned: WindowingTabOwnership = {};
    (["chat", "terminal", "filesystem", "monitor"] as const).forEach((kind) => {
      const suppressed = this.suppressedTabIdsByKind[kind];
      owned[kind] = (assigned[kind] || []).filter((tabId) => !suppressed.has(tabId));
    });
    return owned;
  }

  /**
   * Reports this detached window's tabs to the main process (see
   * canPublishDetachedWindowState), which returns them to their source window
   * when this window closes. Settles once the main process has them.
   */
  async publishDetachedTabOwnership(): Promise<void> {
    if (!this.canPublishDetachedWindowState) return;
    try {
      await window.gyshell.windowing.updateTabOwnership(
        this.collectOwnedTabsByKind(),
      );
    } catch {
      // Unreported: the main process returns the tabs it last knew of.
    }
  }

  /**
   * Reports the terminals and chats that are this main window's to show, in a panel or not, so that a detached window
   * asked for one of them brings this window up (showTabInOtherWindow). The layout changes with every resize as well:
   * only a changed report is sent.
   */
  publishMainWindowTabs(): void {
    if (this.windowRole !== "main" || !this.isBootstrapped) return;
    const tabs: WindowingTabOwnership = {
      chat: this.getOwnedTabIds("chat"),
      terminal: this.getOwnedTabIds("terminal"),
    };
    const serialized = JSON.stringify(tabs);
    if (serialized === this.reportedMainWindowTabs) return;
    this.reportedMainWindowTabs = serialized;
    window.gyshell.windowing.updateTabOwnership(tabs).catch(() => {
      this.reportedMainWindowTabs = "";
    });
  }

  shouldPersistLayout(): boolean {
    return !this.isDetachedWindow;
  }

  private getTerminalTabById(tabId: string): TerminalTabModel | null {
    return this.terminalTabs.find((tab) => tab.id === tabId) ?? null;
  }

  private supportsFilesystemForTabId(tabId: string): boolean {
    const terminalTab = this.getTerminalTabById(tabId);
    if (!terminalTab) {
      return false;
    }
    return terminalTab.capabilities.supportsFilesystem;
  }

  private getVisibilityLinkedKindsForTab(
    kind: PanelKind,
    tabId: string,
  ): WindowScopedTabKind[] {
    if (kind === "chat") {
      return ["chat"];
    }
    if (kind === "filesystem") {
      return ["terminal", "filesystem"];
    }
    if (kind === "monitor") {
      return ["terminal", "monitor"];
    }
    if (kind !== "terminal") {
      return [];
    }
    const linkedKinds: WindowScopedTabKind[] = ["terminal"];
    if (this.supportsFilesystemForTabId(tabId)) {
      linkedKinds.push("filesystem");
    }
    const tab = this.terminalTabs.find((t) => t.id === tabId);
    if (tab?.capabilities.supportsMonitor) {
      linkedKinds.push("monitor");
    }
    return linkedKinds;
  }

  getOwnedTabIds(kind: PanelKind): string[] {
    const filterByDetachedVisibility = (
      tabIds: string[],
      scopedKind: WindowScopedTabKind,
    ): string[] => {
      if (!this.isDetachedWindow || !this.detachedVisibleTabIdsByKind) {
        return tabIds;
      }
      const visibleSet = this.detachedVisibleTabIdsByKind[scopedKind];
      return tabIds.filter((tabId) => visibleSet.has(tabId));
    };

    if (kind === "terminal") {
      const hidden = this.suppressedTabIdsByKind.terminal;
      const tabIds = this.terminalTabs
        .map((tab) => tab.id)
        .filter((id) => !hidden.has(id));
      return filterByDetachedVisibility(tabIds, "terminal");
    }
    if (kind === "filesystem") {
      const hidden = this.suppressedTabIdsByKind.filesystem;
      const tabIds = this.fileSystemTabs
        .map((tab) => tab.id)
        .filter((id) => !hidden.has(id));
      return filterByDetachedVisibility(tabIds, "filesystem");
    }
    if (kind === "monitor") {
      const hidden = this.suppressedTabIdsByKind.monitor;
      const tabIds = this.monitorTabs
        .map((tab) => tab.id)
        .filter((id) => !hidden.has(id));
      return filterByDetachedVisibility(tabIds, "monitor");
    }
    if (kind === "chat") {
      const hidden = this.suppressedTabIdsByKind.chat;
      const tabIds = this.chat.sessions
        .map((session) => session.id)
        .filter((id) => !hidden.has(id));
      return filterByDetachedVisibility(tabIds, "chat");
    }
    return [];
  }

  private collectDetachedVisibleTabIdsByKind(
    layoutTree: LayoutTree | null | undefined,
  ): Record<WindowScopedTabKind, Set<string>> | null {
    if (!this.isDetachedWindow) {
      return null;
    }
    if (!layoutTree) {
      return {
        chat: new Set<string>(),
        terminal: new Set<string>(),
        filesystem: new Set<string>(),
        monitor: new Set<string>(),
      };
    }

    const sets: Record<WindowScopedTabKind, Set<string>> = {
      chat: new Set<string>(),
      terminal: new Set<string>(),
      filesystem: new Set<string>(),
      monitor: new Set<string>(),
    };
    const panelKindById = new Map(
      listPanels(layoutTree).map(
        (panel) => [panel.panel.id, panel.panel.kind] as const,
      ),
    );

    Object.entries(layoutTree.panelTabs || {}).forEach(([panelId, binding]) => {
      const panelKind = panelKindById.get(panelId);
      if (!panelKind) {
        return;
      }
      const tabIds = normalizeWindowingTabIds(
        panelKind,
        Array.isArray(binding?.tabIds) ? binding.tabIds : [],
      );
      tabIds.forEach((tabId) => {
        this.getVisibilityLinkedKindsForTab(panelKind, tabId).forEach(
          (targetKind) => {
            sets[targetKind].add(tabId);
          },
        );
      });
    });

    return sets;
  }

  private updateDetachedVisibleTabIds(
    kind: PanelKind,
    tabIds: string[],
    mode: "add" | "delete",
  ): boolean {
    if (!this.isDetachedWindow || !this.detachedVisibleTabIdsByKind) {
      return false;
    }

    const normalizedIds = normalizeWindowingTabIds(kind, tabIds);
    if (normalizedIds.length === 0) {
      return false;
    }

    let changed = false;
    normalizedIds.forEach((tabId) => {
      this.getVisibilityLinkedKindsForTab(kind, tabId).forEach((targetKind) => {
        const setRef = this.detachedVisibleTabIdsByKind?.[targetKind];
        if (!setRef) return;
        if (mode === "add") {
          if (setRef.has(tabId)) return;
          setRef.add(tabId);
          changed = true;
          return;
        }
        if (!setRef.delete(tabId)) return;
        changed = true;
      });
    });
    return changed;
  }

  private handleChatSessionsChanged(sessionIds: string[]): void {
    const normalizedIds = normalizeWindowingTabIds("chat", sessionIds);
    const nextIds = new Set(normalizedIds);
    const addedIds = normalizedIds.filter(
      (sessionId) => !this.lastKnownChatSessionIds.has(sessionId),
    );
    const removedIds = Array.from(this.lastKnownChatSessionIds).filter(
      (sessionId) => !nextIds.has(sessionId),
    );

    // Detached chat windows keep a visibility filter separate from the global
    // chat inventory. Newly created sessions must be added here immediately or
    // the window creates the tab and then hides it from itself.
    if (addedIds.length > 0) {
      this.updateDetachedVisibleTabIds("chat", addedIds, "add");
    }
    if (removedIds.length > 0) {
      this.updateDetachedVisibleTabIds("chat", removedIds, "delete");
    }

    this.lastKnownChatSessionIds = nextIds;
    this.layout.syncPanelBindings();
  }

  private upsertTransferredTerminalTab(
    snapshot: WindowingTerminalTabSnapshot,
  ): void {
    const normalizedSnapshot = normalizeWindowingTerminalTabSnapshot(snapshot);
    if (!normalizedSnapshot) {
      return;
    }
    const normalizedId = normalizedSnapshot.id;
    const title = this.getUniqueTerminalTitle(
      normalizeTerminalTitle(normalizedSnapshot.title, normalizedId),
      { excludeTabId: normalizedId },
    );
    const config = {
      ...normalizedSnapshot.config,
      title,
    } as TerminalConfig;
    const nextTab: TerminalTabModel = {
      id: normalizedId,
      title,
      config,
      capabilities: resolveTerminalConnectionCapabilities(config),
      ...(normalizedSnapshot.connectionRef
        ? { connectionRef: normalizedSnapshot.connectionRef }
        : {}),
      ...(normalizedSnapshot.runtimeState
        ? { runtimeState: normalizedSnapshot.runtimeState }
        : {}),
      ...(typeof normalizedSnapshot.lastExitCode === "number"
        ? { lastExitCode: normalizedSnapshot.lastExitCode }
        : {}),
    };
    this.terminalTabs = upsertById(this.terminalTabs, nextTab);
    if (!this.activeTerminalId) {
      this.activeTerminalId = normalizedId;
    }
  }

  ensureTabInventoryEntry(
    kind: PanelKind,
    tabId: string,
    options?: {
      terminalTab?: WindowingTerminalTabSnapshot;
    },
  ): void {
    const normalizedTabId = readWindowingTabId(kind, tabId);
    if (!normalizedTabId) {
      return;
    }
    if (kind === "chat") {
      // Chat sessions are not backed by a shared runtime inventory like terminal
      // tabs. When a newly created chat tab crosses into another window, materialize
      // a placeholder session immediately so the target layout can render it before
      // any later backend/history hydration happens.
      this.chat.ensureSession(normalizedTabId);
      return;
    }
    if (
      (kind === "terminal" || kind === "filesystem" || kind === "monitor") &&
      options?.terminalTab?.id === normalizedTabId
    ) {
      // Terminal/filesystem tabs share backend inventory, but a target renderer
      // may still be one onTabsUpdated tick behind when a tab is dragged across
      // windows. Seed a lightweight placeholder so syncPanelBindings() does not
      // strip the transferred tab before backend state catches up.
      this.upsertTransferredTerminalTab(options.terminalTab);
    }
  }

  materializeTransferredTabs(
    kind: PanelKind,
    tabIds: string[],
    options?: {
      terminalTabs?: WindowingTerminalTabSnapshot[];
    },
  ): string[] {
    const normalizedTabIds = normalizeWindowingTabIds(kind, tabIds || []);
    if (normalizedTabIds.length === 0) {
      return normalizedTabIds;
    }
    const terminalTabById = new Map(
      (options?.terminalTabs || [])
        .map((terminalTab) => normalizeWindowingTerminalTabSnapshot(terminalTab))
        .filter(
          (
            terminalTab,
          ): terminalTab is WindowingTerminalTabSnapshot => !!terminalTab,
        )
        .map((terminalTab) => [terminalTab.id, terminalTab] as const),
    );
    // Cross-window transferred tabs must create owner inventory entries before
    // any layout sync runs, otherwise syncPanelBindings() can strip them back
    // out of the restored binding as "unknown" ids.
    normalizedTabIds.forEach((tabId) => {
      this.ensureTabInventoryEntry(kind, tabId, {
        terminalTab: terminalTabById.get(tabId),
      });
    });
    return normalizedTabIds;
  }

  hydrateTransferredTabEntry(kind: PanelKind, tabId: string): void {
    const normalizedTabId = readWindowingTabId(kind, tabId);
    if (!normalizedTabId || kind !== "chat") {
      return;
    }
    const session = this.chat.getSessionById(normalizedTabId);
    if (session && session.messageIds.length > 0) {
      return;
    }
    this.chat.ensureSession(normalizedTabId);
    void this.chat
      .hydrateSessionFromBackend(normalizedTabId, {
        activate: false,
        loadAgentContext: false,
      })
      .catch(() => {
        // A brand-new local chat may not exist in backend history yet. Keep the
        // placeholder session so cross-window tab/panel moves still succeed.
      });
  }

  hydrateTransferredTabs(kind: PanelKind, tabIds: string[]): string[] {
    const normalizedTabIds = normalizeWindowingTabIds(kind, tabIds || []);
    normalizedTabIds.forEach((tabId) => {
      this.hydrateTransferredTabEntry(kind, tabId);
    });
    return normalizedTabIds;
  }

  suppressTabs(
    kind: PanelKind,
    tabIds: string[],
    options?: { syncLayout?: boolean },
  ): void {
    if (!Array.isArray(tabIds) || tabIds.length === 0) return;
    const shouldSyncLayout = options?.syncLayout !== false;
    const targetKinds = resolveSuppressionKinds(kind);
    if (targetKinds.length === 0) return;

    let changed = false;
    const normalizedIds = normalizeWindowingTabIds(kind, tabIds);
    if (normalizedIds.length === 0) return;

    targetKinds.forEach((targetKind) => {
      const setRef = this.suppressedTabIdsByKind[targetKind];
      normalizedIds.forEach((tabId) => {
        if (setRef.has(tabId)) return;
        setRef.add(tabId);
        changed = true;
      });
    });
    if (this.updateDetachedVisibleTabIds(kind, normalizedIds, "delete")) {
      changed = true;
    }
    if (changed && kind === "chat") {
      normalizedIds.forEach((tabId) =>
        this.chat.unregisterSessionOwnership(tabId),
      );
    }
    if (kind === "chat") void this.giveChatDraftsAway(normalizedIds);
    if (changed && shouldSyncLayout) {
      this.layout.syncPanelBindings();
    }
    if (changed) {
      this.syncMonitorSessions();
    }
  }

  unsuppressTabs(
    kind: PanelKind,
    tabIds: string[],
    options?: { syncLayout?: boolean },
  ): void {
    if (!Array.isArray(tabIds) || tabIds.length === 0) return;
    const shouldSyncLayout = options?.syncLayout !== false;
    const targetKinds = resolveSuppressionKinds(kind);
    if (targetKinds.length === 0) return;

    let changed = false;
    const normalizedIds = normalizeWindowingTabIds(kind, tabIds);
    if (normalizedIds.length === 0) return;

    targetKinds.forEach((targetKind) => {
      const setRef = this.suppressedTabIdsByKind[targetKind];
      normalizedIds.forEach((tabId) => {
        if (!setRef.delete(tabId)) return;
        changed = true;
      });
    });
    if (this.updateDetachedVisibleTabIds(kind, normalizedIds, "add")) {
      changed = true;
    }
    if (changed && kind === "chat") {
      normalizedIds.forEach((tabId) =>
        this.chat.registerSessionOwnership(tabId),
      );
    }
    if (kind === "chat") void this.collectChatDrafts(normalizedIds);
    if (changed && shouldSyncLayout) {
      this.layout.syncPanelBindings();
    }
    if (changed) {
      this.syncMonitorSessions();
    }
  }

  /**
   * The drafts of chats that are shown in another window from now on go there: the text at once, images that are still
   * being read once they are.
   */
  async giveChatDraftsAway(sessionIds: readonly string[]): Promise<void> {
    await Promise.all(
      sessionIds.map(async (sessionId) => {
        const draft = this.chat.getSessionById(sessionId)?.draft;
        if (!draft) return;
        const leave = async () => {
          const parcel = draft.handOver(sessionId);
          if (!parcel) return;
          try {
            await window.gyshell.windowing.leaveChatDrafts([parcel]);
          } catch (error) {
            console.error("[AppStore] A draft could not be handed over:", error);
            draft.receive(parcel);
          }
        };
        const isOwned = () => this.getOwnedTabIds("chat").includes(sessionId);
        const wasOwned = isOwned();
        await leave();
        if (draft.images.length === 0) return;
        await draft.whenImagesAreRead();
        // unless the chat came back meanwhile
        if (wasOwned || !isOwned()) await leave();
      }),
    );
  }

  /** Takes over the drafts that were left for chats this window shows. */
  private async collectChatDrafts(
    sessionIds: readonly string[],
  ): Promise<void> {
    if (sessionIds.length === 0) return;
    try {
      const parcels = await window.gyshell.windowing.collectChatDrafts([
        ...sessionIds,
      ]);
      parcels.forEach((parcel) =>
        this.chat.getSessionById(parcel.sessionId)?.draft.receive(parcel),
      );
      // a chat that went on to another window while the answer was on its way
      const owned = new Set(this.getOwnedTabIds("chat"));
      await this.giveChatDraftsAway(
        parcels
          .map((parcel) => parcel.sessionId)
          .filter((sessionId) => !owned.has(sessionId)),
      );
    } catch (error) {
      // They stay where they are left, for the next time.
      console.error("[AppStore] Drafts could not be taken over:", error);
    }
  }

  /** This window is unloaded: its drafts, and messages that have not left it yet, are kept in the main process. */
  leaveChatDraftsForClose(): void {
    const parcels = this.chat.sessions.flatMap((session) => {
      session.draft.recall();
      return session.draft.handOver(session.id, { last: true }) ?? [];
    });
    if (parcels.length > 0) {
      window.gyshell.windowing.leaveChatDraftsForClose(parcels);
    }
  }

  collectAssignedTabsByKind(): Partial<
    Record<"chat" | "terminal" | "filesystem" | "monitor", string[]>
  > {
    const collectForKind = (
      kind: Extract<PanelKind, "chat" | "terminal" | "filesystem" | "monitor">,
    ): string[] => {
      const ids = new Set<string>();
      this.layout.getPanelIdsByKind(kind).forEach((panelId) => {
        normalizeWindowingTabIds(
          kind,
          this.layout.getPanelTabIds(panelId),
        ).forEach((tabId) => ids.add(tabId));
      });
      return Array.from(ids);
    };

    return {
      chat: collectForKind("chat"),
      terminal: collectForKind("terminal"),
      filesystem: collectForKind("filesystem"),
      monitor: collectForKind("monitor"),
    };
  }

  async prepareForLayoutSwitch(): Promise<boolean> {
    let shouldRefreshTerminalInventory = false;
    const closeDetachedWindows =
      typeof window !== "undefined"
        ? window.gyshell?.windowing?.closeDetachedWindows
        : undefined;
    if (typeof closeDetachedWindows === "function") {
      try {
        const result = await closeDetachedWindows();
        if (!result?.ok) {
          return false;
        }
        const chatTabIds = this.materializeTransferredTabs(
          "chat",
          result.tabsByKind?.chat || [],
        );
        // with their drafts, also those of chats made in such a window, which were never hidden here
        this.unsuppressTabs("chat", chatTabIds, { syncLayout: false });
        this.hydrateTransferredTabs("chat", chatTabIds);
        shouldRefreshTerminalInventory = [
          ...(result.tabsByKind?.terminal || []),
          ...(result.tabsByKind?.filesystem || []),
          ...(result.tabsByKind?.monitor || []),
        ].length > 0;
      } catch (error) {
        console.error(
          "Failed to close detached windows before switching layout",
          error,
        );
        return false;
      }
    }

    const listTerminalTabs =
      shouldRefreshTerminalInventory && typeof window !== "undefined"
        ? window.gyshell?.terminal?.list
        : undefined;
    if (typeof listTerminalTabs === "function") {
      try {
        const snapshot = await listTerminalTabs();
        this.reconcileTerminalTabs(snapshot);
      } catch {
        // Existing renderer inventory remains sufficient for tabs detached from it.
      }
    }

    (
      ["chat", "terminal", "filesystem", "monitor"] as WindowScopedTabKind[]
    ).forEach((kind) => {
      this.unsuppressTabs(kind, Array.from(this.suppressedTabIdsByKind[kind]), {
        syncLayout: false,
      });
    });
    return true;
  }

  get isSettings(): boolean {
    return this.view === "settings";
  }

  get isConnections(): boolean {
    return this.view === "connections";
  }

  get activeTerminal(): TerminalTabModel | null {
    if (!this.activeTerminalId) return null;
    return (
      this.terminalTabs.find((t) => t.id === this.activeTerminalId) ?? null
    );
  }

  get fileSystemTabs(): TerminalTabModel[] {
    return this.terminalTabs.filter(
      (tab) => tab.capabilities.supportsFilesystem,
    );
  }

  get monitorTabs(): TerminalTabModel[] {
    return this.terminalTabs.filter((tab) => tab.capabilities.supportsMonitor);
  }

  get panelTabDisplayMode(): PanelTabDisplayModePreference {
    return (
      this.settings?.panelTabs?.displayMode ?? DEFAULT_PANEL_TAB_DISPLAY_MODE
    );
  }

  get chatDisplayMode(): "classic" | "seamless" {
    return this.settings?.chat?.displayMode ?? "classic";
  }

  get chatRemoteImages(): ChatRemoteImagesPolicy {
    return this.settings?.chat?.remoteImages ?? "ask";
  }

  get fileOpenAction(): FileOpenAction {
    return this.settings?.files?.openAction ?? "preferInternal";
  }

  /**
   * One view for every terminal tab and panel, so switching tabs never flips
   * between Classic and Block. Persisted as `terminal.viewMode`, so the last
   * choice survives a restart.
   */
  get terminalViewMode(): TerminalViewMode {
    return this.settings?.terminal?.viewMode === "block" ? "block" : "classic";
  }

  get preventSleepWhileRunning(): boolean {
    return this.settings?.runtime?.preventSleepWhileRunning !== false;
  }

  get agentSettingState(): AgentSettingState {
    return (
      this.settings?.agentSettings ?? {
        profiles: [],
        activeProfileId: null,
      }
    );
  }

  get commandDraftProfileId(): string {
    const profiles = this.settings?.models?.profiles ?? [];
    const storedId = String(
      this.settings?.commandDraft?.profileId || "",
    ).trim();
    if (storedId && profiles.some((profile) => profile.id === storedId)) {
      return storedId;
    }
    return profiles[0]?.id || "";
  }

  private collectPersistedChatInventoryState(
    layout: AppSettings["layout"] | undefined,
  ): {
    tabIds: string[];
    preferredActiveTabId: string | null;
  } {
    const emptyState = {
      tabIds: [],
      preferredActiveTabId: null,
    };

    try {
      const tree = buildLayoutTree(layout);
      const chatPanels = listPanels(tree).filter(
        (panel) => panel.panel.kind === "chat",
      );
      const chatPanelIds = chatPanels.map((panel) => panel.panel.id);
      if (chatPanelIds.length === 0) {
        return emptyState;
      }

      const chatPanelSet = new Set(chatPanelIds);
      const chatBindings = chatPanelIds.map((panelId) => {
        const binding = tree.panelTabs?.[panelId];
        const tabIds = normalizeWindowingTabIds(
          "chat",
          Array.isArray(binding?.tabIds) ? binding.tabIds : [],
        );
        const activeTabId =
          typeof binding?.activeTabId === "string" &&
          tabIds.includes(binding.activeTabId)
            ? binding.activeTabId
            : null;
        return {
          panelId,
          tabIds,
          activeTabId,
        };
      });
      const seen = new Set<string>();
      const tabIds: string[] = [];

      chatBindings.forEach(({ tabIds: bindingTabIds }) => {
        bindingTabIds.forEach((tabId) => {
          if (seen.has(tabId)) return;
          seen.add(tabId);
          tabIds.push(tabId);
        });
      });

      const focusedActiveTabId = (() => {
        const focusedPanelId = tree.focusedPanelId;
        if (!focusedPanelId || !chatPanelSet.has(focusedPanelId)) {
          return null;
        }
        return (
          chatBindings.find((binding) => binding.panelId === focusedPanelId)
            ?.activeTabId || null
        );
      })();

      const fallbackActiveTabId =
        chatBindings.find((binding) => !!binding.activeTabId)?.activeTabId ||
        null;
      const preferredActiveTabId =
        focusedActiveTabId || fallbackActiveTabId || tabIds[0] || null;

      return {
        tabIds,
        preferredActiveTabId,
      };
    } catch {
      return emptyState;
    }
  }

  private isFirstLaunchDefaultLayout(
    layout: AppSettings["layout"] | undefined,
  ): boolean {
    if (!layout) return true;
    if (layout.v2) return false;
    const panelOrder = Array.isArray(layout.panelOrder)
      ? layout.panelOrder
      : [];
    if (panelOrder.length === 0) {
      return true;
    }
    if (panelOrder.length !== 2) {
      return false;
    }
    return panelOrder[0] === "chat" && panelOrder[1] === "terminal";
  }

  private toTerminalConfig(item: {
    id: string;
    title: string;
    type: TerminalConfig["type"];
    cols: number;
    rows: number;
  }): TerminalConfig {
    return {
      type: item.type,
      id: item.id,
      title: item.title,
      cols: item.cols > 0 ? item.cols : 80,
      rows: item.rows > 0 ? item.rows : 24,
    } as TerminalConfig;
  }

  reconcileTerminalTabs(payload: TerminalListPayload): void {
    const firstHydration = this.terminalTabsHydrated !== true;
    const seenIncomingIds = new Set<string>();
    const incoming = (payload?.terminals || []).filter((item) => {
      if (!isValidTerminalRuntimeId(item?.id) || seenIncomingIds.has(item.id)) {
        return false;
      }
      seenIncomingIds.add(item.id);
      return true;
    });
    const incomingIds = incoming.map((item) => item.id);
    if (firstHydration) {
      const unresolvedPanelIds = this.layout.getPanelsWithMissingTabBindings(
        "terminal",
        incomingIds,
      );
      this.layout.pinPanelsAsRestorePlaceholder(unresolvedPanelIds);
    }
    const existingById = new Map(this.terminalTabs.map((tab) => [tab.id, tab]));
    let nextMonitorEnabledSources = this.monitorEnabledSources;
    const usedTitles = new Set<string>();
    const allocateIncomingTitle = (
      item: TerminalListEntry,
      existing: TerminalTabModel | undefined,
    ): string => {
      const backendTitle = normalizeTerminalTitle(item.title, item.id);
      if (!usedTitles.has(backendTitle)) {
        usedTitles.add(backendTitle);
        return backendTitle;
      }

      const existingTitle = existing
        ? normalizeTerminalTitle(existing.title, "")
        : "";
      if (existingTitle && !usedTitles.has(existingTitle)) {
        usedTitles.add(existingTitle);
        return existingTitle;
      }

      const uniqueTitle = resolveUniqueTerminalTitle(backendTitle, usedTitles);
      usedTitles.add(uniqueTitle);
      return uniqueTitle;
    };
    const nextTabs: TerminalTabModel[] = incoming.map((item) => {
      const existing = existingById.get(item.id);
      const title = allocateIncomingTitle(item, existing);
      if (existing) {
        if (item.monitorIdentity) {
          const previousSourceKey = this.resolveMonitorSourceKey(existing);
          if (previousSourceKey !== item.monitorIdentity) {
            const remappedMonitorSources = nextMonitorEnabledSources.map(
              (key) =>
                key === previousSourceKey ? item.monitorIdentity! : key,
            );
            nextMonitorEnabledSources = this.normalizeMonitorEnabledSources(
              remappedMonitorSources,
            );
          }
        }
        return {
          ...existing,
          title,
          runtimeState: item.runtimeState,
          lastExitCode: item.lastExitCode,
          connectionStatus: item.connectionStatus,
          remoteOs: item.remoteOs ?? existing.remoteOs,
          systemInfo: item.systemInfo ?? existing.systemInfo,
          monitorIdentity: item.monitorIdentity ?? existing.monitorIdentity,
          capabilities: resolveTerminalConnectionCapabilities({
            type: item.type,
          }),
          config: {
            ...existing.config,
            title,
            cols: item.cols > 0 ? item.cols : existing.config.cols,
            rows: item.rows > 0 ? item.rows : existing.config.rows,
          },
        };
      }
      return {
        id: item.id,
        title,
        config: this.toTerminalConfig({ ...item, title }),
        capabilities: resolveTerminalConnectionCapabilities({
          type: item.type,
        }),
        connectionRef: item.type === "local" ? { type: "local" } : undefined,
        monitorIdentity: item.monitorIdentity,
        runtimeState: item.runtimeState,
        lastExitCode: item.lastExitCode,
        connectionStatus: item.connectionStatus,
        remoteOs: item.remoteOs,
        systemInfo: item.systemInfo,
      };
    });

    let nextActive = this.activeTerminalId;
    const isOpen = (id: string): boolean =>
      nextTabs.some((tab) => tab.id === id);
    if (!nextActive || !isOpen(nextActive)) {
      // closed by another client, or the first list after a start: the layout is restored by then
      nextActive =
        this.layout.getTabShownAfterClosing("terminal", nextActive, isOpen) ??
        nextTabs[0]?.id ??
        null;
    }

    this.terminalTabs = nextTabs;
    this.terminalTabsHydrated = true;
    this.activeTerminalId = nextActive;
    if (nextMonitorEnabledSources !== this.monitorEnabledSources) {
      this.monitorEnabledSources = nextMonitorEnabledSources;
      this.persistMonitorEnabledSources();
    }
    this.layout.syncPanelBindings();
    this.syncMonitorSessions();
  }

  private async fetchCombinedSettings(): Promise<AppSettings> {
    const [backendSettings, uiSettings] = await Promise.all([
      window.gyshell.settings.get(),
      window.gyshell.uiSettings.get(),
    ]);
    return {
      ...backendSettings,
      ...uiSettings,
    };
  }

  private applySkillStatusUpdate(updates: SkillStatusSummary[]): void {
    const enabledByName = new Map<string, boolean>();
    updates.forEach((item) => {
      if (!item?.name) return;
      enabledByName.set(item.name, item.enabled !== false);
    });
    if (enabledByName.size === 0) return;

    this.skills = this.skills.map((skill) =>
      enabledByName.has(skill.name)
        ? {
            ...skill,
            enabled: enabledByName.get(skill.name),
          }
        : skill,
    );

    if (!this.settings) return;
    const nextToolsSkills = { ...(this.settings.tools?.skills ?? {}) };
    enabledByName.forEach((enabled, name) => {
      nextToolsSkills[name] = enabled;
    });
    this.settings = {
      ...this.settings,
      tools: {
        builtIn: this.settings.tools?.builtIn ?? {},
        skills: nextToolsSkills,
      },
    };
  }

  private applyBuiltInToolStatusUpdate(tools: BuiltInToolSummary[]): void {
    this.builtInTools = tools;
    if (!this.settings) return;
    const nextToolsBuiltIn = { ...(this.settings.tools?.builtIn ?? {}) };
    tools.forEach((tool) => {
      nextToolsBuiltIn[tool.name] = tool.enabled;
    });
    this.settings = {
      ...this.settings,
      tools: {
        builtIn: nextToolsBuiltIn,
        skills: this.settings.tools?.skills ?? {},
      },
    };
  }

  /**
   * An Agent Setting operation's result (the operation was sent when markModelSettingsRead returned `readMark`). Its
   * settings are a copy taken when the operation ended in the backend's settings queue: a model settings change queued
   * right behind it can be stored and broadcast before this result arrives, so its models are shown as a read's
   * (showBackendSettingsRead). The operation's own broadcast of the same copy always arrives before the result.
   */
  private applyAgentSettingOperationResult(
    result: AgentSettingOperationResult,
    readMark: number,
  ): void {
    runInAction(() => {
      this.mergeBackendSettings(
        this.showBackendSettingsRead(result.settings, readMark),
      );
      this.commandPolicyLists = result.commandPolicyLists;
      this.mcpTools = result.mcpTools;
      this.memoryFilePath = result.memory.filePath;
      this.memoryContent = result.memory.content;
      this.agentSettingWarnings = Array.isArray(result.warnings)
        ? [...result.warnings]
        : [];
      this.applyBuiltInToolStatusUpdate(result.builtInTools);
      this.applySkillStatusUpdate(result.skills);
    });
  }

  /** The backend's settings:updated broadcast, as the window's listener (bootstrap) receives it. */
  private applyBackendSettingsBroadcast(settings: Partial<AppSettings>): void {
    this.modelSettingsBroadcasts += 1;
    this.mergeBackendSettings(this.withPendingModelSettingsChanges(settings));
  }

  /** Backend settings (a broadcast, an operation's result), as this window shows them, over the window's settings. */
  private mergeBackendSettings(settings: Partial<AppSettings>): void {
    this.settings = {
      ...(this.settings || ({} as AppSettings)),
      ...settings,
    };
  }

  /**
   * `settings`, a copy the backend sent (a broadcast, an operation's result, a read), as this window shows it: its
   * models with this window's model settings changes that still wait applied on top; they become the changes' base.
   * See `pendingModelSettingsChanges`.
   */
  private withPendingModelSettingsChanges<
    Settings extends Partial<AppSettings>,
  >(settings: Settings): Settings {
    if (!settings.models) return settings;
    if (this.pendingModelSettingsChanges.length === 0) return settings;
    this.modelSettingsBase = settings.models;
    return {
      ...settings,
      models: withModelSettingsChanges(
        settings.models,
        this.pendingModelSettingsChanges,
      ),
    };
  }

  /** Taken before a read of the backend's settings is sent; given to showBackendSettingsRead with its answer. */
  private markModelSettingsRead(): number {
    return this.modelSettingsBroadcasts + this.modelSettingsChangesSent;
  }

  /**
   * `settings`, read from the backend or an Agent Setting operation's result (sent when markModelSettingsRead returned
   * `mark`), as this window shows it. A broadcast received or a model settings change sent since may be newer than
   * what the read found (a change stored, broadcast and answered while a slow read waits): its models are then not
   * taken, the window keeps the ones it shows. Otherwise as withPendingModelSettingsChanges.
   */
  private showBackendSettingsRead<Settings extends Partial<AppSettings>>(
    settings: Settings,
    mark: number,
  ): Settings {
    if (
      settings.models &&
      this.settings &&
      mark !== this.markModelSettingsRead()
    ) {
      return { ...settings, models: this.settings.models };
    }
    return this.withPendingModelSettingsChanges(settings);
  }

  /**
   * After a refused change the stored model settings are read again: a backend may store a change and then report it
   * failed (a step after the write threw) without broadcasting it. Only `models` is taken from the read, and not when
   * a broadcast arrived or a change was sent meanwhile (showBackendSettingsRead): such a broadcast was sent after the
   * failure and shows the change too. A window without the listener then shows it from its next read.
   */
  private rereadModelSettings(): void {
    const mark = this.markModelSettingsRead();
    void Promise.resolve()
      .then(() => window.gyshell.settings.get())
      .then((settings) => {
        runInAction(() => {
          if (!this.settings || !settings?.models) return;
          this.settings.models = this.showBackendSettingsRead(
            { models: settings.models },
            mark,
          ).models;
        });
      })
      .catch(() => undefined);
  }

  /**
   * The backend answered `entry`: it leaves the waiting changes, and the window shows the base with the changes still
   * waiting. A stored change becomes part of the base only when no broadcast arrived since it was sent (a backend that
   * sends none, a window without the listener): otherwise that broadcast already shows it, or a newer edit made elsewhere
   * (the backend broadcasts after each stored change, before the change's answer). A refused change is shown no more;
   * the changes after it still are.
   */
  private settleModelSettingsChange(
    entry: PendingModelSettingsChange,
    stored: boolean,
  ): void {
    runInAction(() => {
      const index = this.pendingModelSettingsChanges.indexOf(entry);
      if (index === -1 || this.modelSettingsBase === null) return;
      this.pendingModelSettingsChanges.splice(index, 1);
      if (stored && this.modelSettingsBroadcasts === entry.broadcastsBefore) {
        this.modelSettingsBase = withModelSettingsChanges(
          this.modelSettingsBase,
          [entry],
        );
      }
      const shown = withModelSettingsChanges(
        this.modelSettingsBase,
        this.pendingModelSettingsChanges,
      );
      if (this.pendingModelSettingsChanges.length === 0) {
        this.modelSettingsBase = null;
      }
      // unchanged (the usual case: the copy already shows the change): the shown copy is kept as it is
      if (
        this.settings &&
        JSON.stringify(shown) !== JSON.stringify(toJS(this.settings.models))
      ) {
        this.settings.models = shown;
      }
    });
  }

  private applyCommandPolicyListsUpdate(lists: CommandPolicyLists): void {
    this.commandPolicyLists = lists;
  }

  private applyMemorySnapshotUpdate(snapshot: MemorySnapshot): void {
    this.memoryFilePath = snapshot.filePath;
    this.memoryContent = snapshot.content;
  }

  clearAgentSettingWarnings(): void {
    this.agentSettingWarnings = [];
  }

  async saveCurrentAgentSetting(): Promise<AgentSettingOperationResult> {
    const readMark = this.markModelSettingsRead();
    const result = await window.gyshell.agentSettings.saveCurrent();
    this.applyAgentSettingOperationResult(result, readMark);
    return result;
  }

  async applyAgentSetting(
    profileId: string,
    acknowledgedExperimentalToolNames: string[] = [],
  ): Promise<AgentSettingApplyResult> {
    const readMark = this.markModelSettingsRead();
    const result = await window.gyshell.agentSettings.apply(
      profileId,
      acknowledgedExperimentalToolNames,
    );
    if (!("kind" in result)) {
      this.applyAgentSettingOperationResult(result, readMark);
    }
    return result;
  }

  async deleteAgentSetting(
    profileId: string,
  ): Promise<AgentSettingOperationResult> {
    const readMark = this.markModelSettingsRead();
    const result = await window.gyshell.agentSettings.delete(profileId);
    this.applyAgentSettingOperationResult(result, readMark);
    return result;
  }

  openSettings(): void {
    this.view = "settings";
  }

  closeSettings(): void {
    this.view = "main";
  }

  toggleSettings(): void {
    this.view = this.view === "settings" ? "main" : "settings";
  }

  openConnections(): void {
    this.view = "connections";
  }

  closeOverlay(): void {
    this.view = "main";
  }

  setSettingsSection(section: SettingsSection): void {
    this.settingsSection = section;
  }

  async loadVersionState(): Promise<void> {
    try {
      const state = await window.gyshell.version.getState();
      runInAction(() => {
        this.versionInfo = state;
      });
    } catch (err) {
      console.error("Failed to load version state", err);
    }
  }

  async checkVersion(options?: {
    showPopupOnVersionChange?: boolean;
  }): Promise<void> {
    if (this.versionCheckInProgress) return;
    runInAction(() => {
      this.versionCheckInProgress = true;
    });
    try {
      const result = await window.gyshell.version.check();
      runInAction(() => {
        this.versionInfo = result;
        const hasVersionDifference =
          result.status !== "error" &&
          typeof result.latestVersion === "string" &&
          result.latestVersion.length > 0 &&
          result.latestVersion !== result.currentVersion;
        const shouldShowPopup = options?.showPopupOnVersionChange ?? true;
        if (hasVersionDifference && shouldShowPopup) {
          this.showVersionUpdateDialog = true;
        }
      });
    } catch (err) {
      console.error("Failed to check version", err);
    } finally {
      runInAction(() => {
        this.versionCheckInProgress = false;
      });
    }
  }

  closeVersionUpdateDialog(): void {
    this.showVersionUpdateDialog = false;
  }

  async openVersionDownload(): Promise<void> {
    const url = this.versionInfo?.downloadUrl;
    if (!url) return;
    await window.gyshell.system.openExternal(url);
  }

  async setLanguage(lang: AppLanguage): Promise<void> {
    this.i18n.setLocale(lang);
    runInAction(() => {
      if (this.settings) {
        this.settings = { ...this.settings, language: lang };
      }
    });
    await window.gyshell.uiSettings.set({ language: lang });
  }

  async setTerminalSettings(
    terminal: Partial<AppSettings["terminal"]>,
  ): Promise<void> {
    let nextTerminal: AppSettings["terminal"] | undefined;
    runInAction(() => {
      if (this.settings) {
        this.settings.terminal = {
          ...this.settings.terminal,
          ...terminal,
        };
        nextTerminal = toJS(this.settings.terminal);
      }
    });
    if (nextTerminal) {
      await window.gyshell.uiSettings.set({ terminal: nextTerminal });
    }
  }

  async setPanelTabDisplayMode(
    displayMode: PanelTabDisplayModePreference,
  ): Promise<void> {
    const nextPanelTabs = { displayMode };
    runInAction(() => {
      if (!this.settings) return;
      this.settings = {
        ...this.settings,
        panelTabs: nextPanelTabs,
      };
    });
    await window.gyshell.uiSettings.set({ panelTabs: nextPanelTabs });
  }

  async setChatDisplayMode(displayMode: "classic" | "seamless"): Promise<void> {
    await this.setChatUiSettings({ displayMode });
  }

  async setChatRemoteImages(remoteImages: ChatRemoteImagesPolicy): Promise<void> {
    await this.setChatUiSettings({ remoteImages });
  }

  /**
   * Sends only the changed chat fields: the main process merges them, so a
   * window holding an older copy of the other fields cannot undo them.
   */
  private async setChatUiSettings(
    patch: Partial<AppSettings["chat"]>,
  ): Promise<void> {
    runInAction(() => {
      if (!this.settings) return;
      this.settings = {
        ...this.settings,
        chat: {
          displayMode: this.chatDisplayMode,
          remoteImages: this.chatRemoteImages,
          ...patch,
        },
      };
    });
    await window.gyshell.uiSettings.set({
      chat: patch as AppSettings["chat"],
    });
  }

  async setFileOpenAction(openAction: FileOpenAction): Promise<void> {
    const nextFiles = { openAction };
    runInAction(() => {
      if (!this.settings) return;
      this.settings = {
        ...this.settings,
        files: nextFiles,
      };
    });
    await window.gyshell.uiSettings.set({ files: nextFiles });
  }

  async setPreventSleepWhileRunning(enabled: boolean): Promise<void> {
    const nextRuntime = {
      ...(this.settings?.runtime || {}),
      preventSleepWhileRunning: enabled,
    };
    runInAction(() => {
      if (!this.settings) return;
      this.settings = {
        ...this.settings,
        runtime: nextRuntime,
      };
    });
    await window.gyshell.uiSettings.set({ runtime: nextRuntime });
  }

  async setCommandDraftProfileId(profileId: string): Promise<void> {
    const nextCommandDraft = {
      profileId,
    };
    runInAction(() => {
      if (!this.settings) return;
      this.settings = {
        ...this.settings,
        commandDraft: nextCommandDraft,
      };
    });
    await window.gyshell.uiSettings.set({ commandDraft: nextCommandDraft });
  }

  async setThemeId(themeId: string): Promise<void> {
    // optimistic UI: apply immediately
    const theme = resolveTheme(themeId, this.customThemes);
    applyAppThemeFromTerminalScheme(theme.terminal);
    const xtermTheme = toXtermTheme(theme.terminal, {
      transparentBackground: true,
    });
    runInAction(() => {
      this.xtermTheme = xtermTheme;
      if (this.settings) {
        this.settings = { ...this.settings, themeId };
      }
    });

    try {
      await window.gyshell.uiSettings.set({ themeId });
    } catch (err) {
      console.error("Failed to persist themeId", err);
      // best-effort rollback by reloading
      try {
        const readMark = this.markModelSettingsRead();
        const [backendSettings, uiSettings] = await Promise.all([
          window.gyshell.settings.get(),
          window.gyshell.uiSettings.get(),
        ]);
        const settings = {
          ...backendSettings,
          ...uiSettings,
        };
        const t = resolveTheme(settings.themeId, this.customThemes);
        applyAppThemeFromTerminalScheme(t.terminal);
        runInAction(() => {
          this.settings = this.showBackendSettingsRead(settings, readMark);
          this.xtermTheme = toXtermTheme(t.terminal, {
            transparentBackground: true,
          });
        });
      } catch {
        // ignore
      }
    }
  }

  async setCommandPolicyMode(
    mode: AppSettings["commandPolicyMode"],
  ): Promise<void> {
    runInAction(() => {
      if (this.settings) {
        this.settings = { ...this.settings, commandPolicyMode: mode };
      }
    });
    await window.gyshell.settings.set({ commandPolicyMode: mode });
  }

  async openCommandPolicyFile(): Promise<void> {
    await window.gyshell.settings.openCommandPolicyFile();
  }

  async loadCommandPolicyLists(): Promise<void> {
    try {
      const lists = await window.gyshell.settings.getCommandPolicyLists();
      runInAction(() => {
        this.commandPolicyLists = lists;
      });
    } catch (err) {
      console.error("Failed to load command policy lists", err);
    }
  }

  async addCommandPolicyRule(
    listName: "allowlist" | "denylist" | "asklist",
    rule: string,
  ): Promise<void> {
    const lists = await window.gyshell.settings.addCommandPolicyRule(
      listName,
      rule,
    );
    runInAction(() => {
      this.commandPolicyLists = lists;
    });
  }

  async deleteCommandPolicyRule(
    listName: "allowlist" | "denylist" | "asklist",
    rule: string,
  ): Promise<void> {
    const lists = await window.gyshell.settings.deleteCommandPolicyRule(
      listName,
      rule,
    );
    runInAction(() => {
      this.commandPolicyLists = lists;
    });
  }

  async loadTools(): Promise<void> {
    try {
      const [mcpTools, builtInTools] = await Promise.all([
        window.gyshell.tools.getMcp(),
        window.gyshell.tools.getBuiltIn(),
      ]);
      runInAction(() => {
        this.mcpTools = mcpTools;
        this.builtInTools = builtInTools;
      });
    } catch (err) {
      console.error("Failed to load tools status", err);
    }
  }

  async loadSkills(): Promise<void> {
    try {
      const readMark = this.markModelSettingsRead();
      const [skills, enabledSkills, settings] = await Promise.all([
        window.gyshell.skills.getAll(),
        window.gyshell.skills.getEnabled(),
        this.fetchCombinedSettings(),
      ]);
      const enabledByName = new Set(enabledSkills.map((skill) => skill.name));
      runInAction(() => {
        this.settings = this.showBackendSettingsRead(settings, readMark);
        this.skills = skills.map((skill) => ({
          ...skill,
          enabled: enabledByName.has(skill.name),
        }));
      });
    } catch (err) {
      console.error("Failed to load skills", err);
    }
  }

  async openSkillsFolder(): Promise<void> {
    await window.gyshell.skills.openFolder();
  }

  async reloadSkills(): Promise<void> {
    const readMark = this.markModelSettingsRead();
    const [skills, enabledSkills, settings] = await Promise.all([
      window.gyshell.skills.reload(),
      window.gyshell.skills.getEnabled(),
      this.fetchCombinedSettings(),
    ]);
    const enabledByName = new Set(enabledSkills.map((skill) => skill.name));
    runInAction(() => {
      this.settings = this.showBackendSettingsRead(settings, readMark);
      this.skills = skills.map((skill) => ({
        ...skill,
        enabled: enabledByName.has(skill.name),
      }));
    });
  }

  async createSkill(): Promise<void> {
    await window.gyshell.skills.create();
    await this.reloadSkills();
  }

  async editSkill(fileName: string): Promise<void> {
    await window.gyshell.skills.openFile(fileName);
  }

  async deleteSkill(fileName: string): Promise<void> {
    const skills = await window.gyshell.skills.delete(fileName);
    runInAction(() => {
      this.skills = skills;
    });
  }

  async loadMemory(): Promise<MemorySnapshot | null> {
    try {
      const snapshot = await window.gyshell.memory.get();
      runInAction(() => {
        this.memoryFilePath = snapshot.filePath;
        this.memoryContent = snapshot.content;
      });
      return snapshot;
    } catch (err) {
      console.error("Failed to load memory.md", err);
      return null;
    }
  }

  async openMemoryFile(): Promise<void> {
    await window.gyshell.memory.openFile();
  }

  async saveMemoryContent(content: string): Promise<MemorySnapshot | null> {
    try {
      const snapshot = await window.gyshell.memory.setContent(content);
      runInAction(() => {
        this.memoryFilePath = snapshot.filePath;
        this.memoryContent = snapshot.content;
      });
      return snapshot;
    } catch (err) {
      console.error("Failed to save memory.md", err);
      return null;
    }
  }

  async loadAccessTokens(): Promise<void> {
    try {
      const items = await window.gyshell.accessTokens.list();
      runInAction(() => {
        this.accessTokens = [...items].sort(
          (left, right) => right.createdAt - left.createdAt,
        );
      });
    } catch (error) {
      console.error("Failed to load access tokens", error);
    }
  }

  async createAccessToken(
    name: string,
  ): Promise<Awaited<ReturnType<Window["gyshell"]["accessTokens"]["create"]>>> {
    const created = await window.gyshell.accessTokens.create(name);
    runInAction(() => {
      this.accessTokens = [
        { id: created.id, name: created.name, createdAt: created.createdAt },
        ...this.accessTokens.filter((item) => item.id !== created.id),
      ];
    });
    return created;
  }

  async deleteAccessToken(id: string): Promise<boolean> {
    const deleted = await window.gyshell.accessTokens.delete(id);
    if (!deleted) return false;
    runInAction(() => {
      this.accessTokens = this.accessTokens.filter((item) => item.id !== id);
    });
    return true;
  }

  async openMcpConfig(): Promise<void> {
    await window.gyshell.tools.openMcpConfig();
  }

  async reloadMcpTools(): Promise<void> {
    const mcpTools = await window.gyshell.tools.reloadMcp();
    runInAction(() => {
      this.mcpTools = mcpTools;
    });
  }

  async setMcpToolEnabled(name: string, enabled: boolean): Promise<void> {
    const mcpTools = await window.gyshell.tools.setMcpEnabled(name, enabled);
    runInAction(() => {
      this.mcpTools = mcpTools;
    });
  }

  async setBuiltInToolEnabled(
    name: string,
    enabled: boolean,
    acknowledgedExperimentalToolNames: string[] = [],
  ): Promise<
    BuiltInToolSummary[] | ExperimentalToolConfirmationRequired
  > {
    const result = await window.gyshell.tools.setBuiltInEnabled(
      name,
      enabled,
      acknowledgedExperimentalToolNames,
    );
    if (Array.isArray(result)) {
      runInAction(() => {
        this.applyBuiltInToolStatusUpdate(result);
      });
    }
    return result;
  }

  async setSkillEnabled(name: string, enabled: boolean): Promise<void> {
    const skills = await window.gyshell.skills.setEnabled(name, enabled);
    const readMark = this.markModelSettingsRead();
    const settings = await this.fetchCombinedSettings();
    runInAction(() => {
      this.settings = this.showBackendSettingsRead(settings, readMark);
      this.applySkillStatusUpdate(skills);
    });
  }

  async setMemoryEnabled(enabled: boolean): Promise<void> {
    runInAction(() => {
      if (this.settings) {
        this.settings = {
          ...this.settings,
          memory: {
            enabled,
          },
        };
      }
    });
    await window.gyshell.settings.set({
      memory: {
        enabled,
      },
    });
  }

  async setDebugMode(enabled: boolean): Promise<void> {
    runInAction(() => {
      if (this.settings) {
        this.settings.debugMode = enabled;
      }
    });
    await window.gyshell.settings.set({ debugMode: enabled });
  }

  setMobileWebStatus(status: {
    running: boolean;
    port?: number;
    urls?: string[];
  }): void {
    this.mobileWebStatus = status;
  }

  async loadMobileWebStatus(): Promise<void> {
    try {
      const status = await window.gyshell.mobileWeb.getStatus();
      runInAction(() => {
        this.mobileWebStatus = status;
      });
    } catch (error) {
      console.error("Failed to load mobile web status", error);
    }
  }

  async startMobileWeb(): Promise<void> {
    try {
      const status = await window.gyshell.mobileWeb.start();
      runInAction(() => {
        this.mobileWebStatus = status;
      });
    } catch (error) {
      console.error("Failed to start mobile web server", error);
    }
  }

  async stopMobileWeb(): Promise<void> {
    try {
      await window.gyshell.mobileWeb.stop();
      runInAction(() => {
        this.mobileWebStatus = { running: false };
      });
    } catch (error) {
      console.error("Failed to stop mobile web server", error);
    }
  }

  async setMobileWebPort(port: number | null): Promise<void> {
    const current = this.settings?.gateway?.mobileWeb;
    runInAction(() => {
      if (this.settings) {
        this.settings = {
          ...this.settings,
          gateway: {
            ...this.settings.gateway,
            mobileWeb: { port },
          },
        };
      }
    });
    try {
      await window.gyshell.mobileWeb.setPort(port);
    } catch (error) {
      runInAction(() => {
        if (this.settings && current !== undefined) {
          this.settings = {
            ...this.settings,
            gateway: {
              ...this.settings.gateway,
              mobileWeb: current,
            },
          };
        }
      });
      console.error("Failed to set mobile web port", error);
    }
  }

  private async updateWsGatewaySettings(
    nextWs: NonNullable<AppSettings["gateway"]>["ws"],
  ): Promise<void> {
    const previous = this.settings?.gateway?.ws;
    runInAction(() => {
      if (this.settings) {
        this.settings = {
          ...this.settings,
          gateway: {
            ...this.settings.gateway,
            ws: nextWs,
          },
        };
      }
    });
    try {
      const plainNextWs = {
        access: nextWs.access,
        port: nextWs.port,
        allowedCidrs: Array.from(nextWs.allowedCidrs ?? []),
      };
      const next =
        await window.gyshell.settings.setWsGatewayConfig(plainNextWs);
      runInAction(() => {
        if (this.settings) {
          this.settings = {
            ...this.settings,
            gateway: {
              ...this.settings.gateway,
              ws: next,
            },
          };
        }
      });
    } catch (error) {
      runInAction(() => {
        if (this.settings && previous) {
          this.settings = {
            ...this.settings,
            gateway: {
              ...this.settings.gateway,
              ws: previous,
            },
          };
        }
      });
      console.error("Failed to update websocket gateway settings", error);
    }
  }

  async setWsGatewayAccess(
    access: NonNullable<AppSettings["gateway"]>["ws"]["access"],
  ): Promise<void> {
    const current = this.settings?.gateway?.ws || {
      access: "localhost" as const,
      port: 17888,
      allowedCidrs: [] as string[],
    };
    await this.updateWsGatewaySettings({
      access,
      port: current.port,
      allowedCidrs: current.allowedCidrs ?? [],
    });
  }

  async setWsGatewayPort(port: number): Promise<void> {
    const current = this.settings?.gateway?.ws || {
      access: "localhost" as const,
      port: 17888,
      allowedCidrs: [] as string[],
    };
    const rounded = Math.floor(port);
    if (!Number.isInteger(rounded) || rounded <= 0 || rounded >= 65536) {
      return;
    }
    await this.updateWsGatewaySettings({
      access: current.access,
      port: rounded,
      allowedCidrs: current.allowedCidrs ?? [],
    });
  }

  private parseWsGatewayCidrsInput(cidrs: string): string[] {
    return cidrs
      .split(/[\n,]/)
      .map((s) => s.trim())
      .filter((s) => s.length > 0);
  }

  async setWsGatewayCidrs(cidrs: string): Promise<boolean> {
    const parsed = this.parseWsGatewayCidrsInput(cidrs);
    const current = this.settings?.gateway?.ws || {
      access: "localhost" as const,
      port: 17888,
      allowedCidrs: [] as string[],
    };
    if (current.access === "custom" && parsed.length === 0) {
      return false;
    }
    await this.updateWsGatewaySettings({
      access: current.access,
      port: current.port,
      allowedCidrs: parsed,
    });
    return true;
  }

  async setWsGatewayCustomCidrs(cidrs: string): Promise<boolean> {
    const parsed = this.parseWsGatewayCidrsInput(cidrs);
    if (parsed.length === 0) {
      return false;
    }
    const current = this.settings?.gateway?.ws || {
      access: "localhost" as const,
      port: 17888,
      allowedCidrs: [] as string[],
    };
    await this.updateWsGatewaySettings({
      access: "custom",
      port: current.port,
      allowedCidrs: parsed,
    });
    return true;
  }

  private getExperimentalSettingsSnapshot(): NonNullable<
    AppSettings["experimental"]
  > {
    return {
      runtimeThinkingCorrectionEnabled:
        this.settings?.experimental?.runtimeThinkingCorrectionEnabled !== false,
      loopGuardEnabled: this.settings?.experimental?.loopGuardEnabled !== false,
      taskFinishGuardEnabled:
        this.settings?.experimental?.taskFinishGuardEnabled !== false,
      firstTurnThinkingModelEnabled:
        this.settings?.experimental?.firstTurnThinkingModelEnabled === true,
      execCommandActionModelEnabled:
        this.settings?.experimental?.execCommandActionModelEnabled !== false,
      writeStdinActionModelEnabled:
        this.settings?.experimental?.writeStdinActionModelEnabled !== false,
    };
  }

  private async updateExperimentalSettings(
    patch: Partial<NonNullable<AppSettings["experimental"]>>,
  ): Promise<void> {
    const next = {
      ...this.getExperimentalSettingsSnapshot(),
      ...patch,
    };
    runInAction(() => {
      if (this.settings) {
        this.settings.experimental = next;
      }
    });
    await window.gyshell.settings.set({
      experimental: next,
    });
  }

  async setRuntimeThinkingCorrectionEnabled(enabled: boolean): Promise<void> {
    await this.updateExperimentalSettings({
      runtimeThinkingCorrectionEnabled: enabled,
    });
  }

  async setLoopGuardEnabled(enabled: boolean): Promise<void> {
    await this.updateExperimentalSettings({
      loopGuardEnabled: enabled,
    });
  }

  async setTaskFinishGuardEnabled(enabled: boolean): Promise<void> {
    await this.updateExperimentalSettings({
      taskFinishGuardEnabled: enabled,
    });
  }

  async setFirstTurnThinkingModelEnabled(enabled: boolean): Promise<void> {
    await this.updateExperimentalSettings({
      firstTurnThinkingModelEnabled: enabled,
    });
  }

  async setExecCommandActionModelEnabled(enabled: boolean): Promise<void> {
    await this.updateExperimentalSettings({
      execCommandActionModelEnabled: enabled,
    });
  }

  async setWriteStdinActionModelEnabled(enabled: boolean): Promise<void> {
    await this.updateExperimentalSettings({
      writeStdinActionModelEnabled: enabled,
    });
  }

  async openCustomThemeFile(): Promise<void> {
    await window.gyshell.themes.openCustomConfig();
  }

  async reloadCustomThemes(): Promise<void> {
    const themes = await window.gyshell.themes.reloadCustom();
    runInAction(() => {
      this.customThemes = themes;
    });
    this.ensureThemeExists();
  }

  async bootstrap(): Promise<void> {
    if (this.isBootstrapped) return;
    try {
      window.gyshell.historyMigration.onStateChanged((state) => {
        runInAction(() => {
          this.historyMigrationState = state;
        });
      });
      const initialHistoryMigrationState =
        await window.gyshell.historyMigration.getState();
      runInAction(() => {
        this.historyMigrationState = initialHistoryMigrationState;
      });

      const settledHistoryMigrationState =
        await window.gyshell.historyMigration.waitUntilSettled();
      runInAction(() => {
        this.historyMigrationState = settledHistoryMigrationState;
      });

      if (settledHistoryMigrationState.status === "error") {
        // The main window shows the error; a detached window has nothing to show.
        if (this.isDetachedWindow) {
          abandonDetachedWindow();
        }
        return;
      }

      const readMark = this.markModelSettingsRead();
      const [backendSettings, uiSettings, customThemes] = await Promise.all([
        window.gyshell.settings.get(),
        window.gyshell.uiSettings.get(),
        window.gyshell.themes.getCustom(),
      ]);
      const settings = {
        ...backendSettings,
        ...uiSettings,
      };
      let detachedWindowState: DetachedWindowState | null = null;
      if (this.isDetachedWindow) {
        const bootstrap = WINDOW_CONTEXT.detachedStateToken
          ? await readDetachedWindowState(WINDOW_CONTEXT.detachedStateToken)
          : ({ status: "unavailable" } as const);
        if (bootstrap.status !== "ready") {
          // A detached window shows only the panels handed to it. Without them it
          // would boot the main workspace's layout as a duplicate window.
          console.error(
            "[AppStore] Detached window state is unavailable; closing the window.",
          );
          abandonDetachedWindow();
          return;
        }
        detachedWindowState = bootstrap.state;
      }
      if (!this.isDetachedWindow) {
        purgeLegacyDetachedWindowStateStorage();
      }
      const detachedTerminalSnapshots = Array.from(
        new Map(
          (detachedWindowState?.terminalTabs || [])
            .map((snapshot) => normalizeWindowingTerminalTabSnapshot(snapshot))
            .filter(
              (
                snapshot,
              ): snapshot is WindowingTerminalTabSnapshot => !!snapshot,
            )
            .map((snapshot) => [snapshot.id, snapshot] as const),
        ).values(),
      );
      const buildTerminalSnapshotForBootstrap = (
        snapshot: TerminalListPayload,
      ): TerminalListPayload => {
        if (detachedTerminalSnapshots.length === 0) {
          return snapshot;
        }
        const incomingIds = new Set(
          snapshot.terminals
            .map((entry) => entry.id)
            .filter((id): id is string => typeof id === "string"),
        );
        const placeholderEntries = detachedTerminalSnapshots
          .filter((entry) => !incomingIds.has(entry.id))
          .map((entry) => {
            const configType = String(
              (entry.config as { type?: string }).type || "local",
            );
            return {
              id: entry.id,
              title: entry.title,
              type: configType,
              cols: entry.config.cols > 0 ? entry.config.cols : 80,
              rows: entry.config.rows > 0 ? entry.config.rows : 24,
              runtimeState: entry.runtimeState || "initializing",
              ...(typeof entry.lastExitCode === "number"
                ? { lastExitCode: entry.lastExitCode }
                : {}),
            } as TerminalListEntry;
          });
        if (placeholderEntries.length === 0) {
          return snapshot;
        }
        return {
          ...snapshot,
          terminals: [...snapshot.terminals, ...placeholderEntries],
        };
      };
      const effectiveLayout = detachedWindowState
        ? {
            ...(settings.layout || {}),
            v2: detachedWindowState.layoutTree,
          }
        : settings.layout;
      const normalizedSettings = effectiveLayout
        ? {
            ...settings,
            layout: effectiveLayout,
          }
        : settings;
      const persistedChatInventoryState =
        this.collectPersistedChatInventoryState(effectiveLayout);
      const detachedVisibleTabIdsByKind =
        this.collectDetachedVisibleTabIdsByKind(
          detachedWindowState?.layoutTree,
        );
      const theme = resolveTheme(settings.themeId, customThemes);
      applyAppThemeFromTerminalScheme(theme.terminal);
      const xtermTheme = toXtermTheme(theme.terminal, {
        transparentBackground: true,
      });
      const persistedMonitorSources = Array.isArray(
        uiSettings.monitorEnabledSources,
      )
        ? this.normalizeMonitorEnabledSources(uiSettings.monitorEnabledSources)
        : [];

      runInAction(() => {
        this.settings = this.showBackendSettingsRead(
          normalizedSettings,
          readMark,
        );
        this.xtermTheme = xtermTheme;
        this.isBootstrapped = true;
        this.detachedVisibleTabIdsByKind = detachedVisibleTabIdsByKind;
        this.monitorEnabledSources = persistedMonitorSources;
        this.i18n.setLocale(normalizedSettings.language);
        this.customThemes = customThemes;
        this.chat.hydrateSessionInventoryFromLayout(
          persistedChatInventoryState.tabIds,
          persistedChatInventoryState.preferredActiveTabId,
        );
        this.layout.bootstrap();
        if (detachedWindowState?.fileEditorSnapshot) {
          this.fileEditor.restoreSnapshot(
            detachedWindowState.fileEditorSnapshot,
          );
        }
      });

      window.gyshell.windowing.onChatDraftsLeft?.(({ sessionIds }) => {
        const owned = new Set(this.getOwnedTabIds("chat"));
        void this.collectChatDrafts(
          sessionIds.filter((sessionId) => owned.has(sessionId)),
        );
      });

      // Listen to the backend's settings from the moment they are shown, before any edit can be made: a broadcast
      // while the chats load below is not dropped, and the broadcast of each model settings change of this window is
      // received before the change's answer (settleModelSettingsChange).
      window.gyshell.settings.onUpdated?.((settings) => {
        runInAction(() => {
          this.applyBackendSettingsBroadcast(settings);
        });
      });

      window.gyshell.gyllSkill.onCommandChanged?.(() => {
        void this.gyllSkill.load();
      });

      // macOS TCC has no public status API. The main process performs a
      // best-effort protected-path probe and only asks once per installation.
      // Detached windows do not own onboarding and older preload contexts may
      // not expose this optional API yet.
      const getMacOSFullDiskAccessState =
        !this.isDetachedWindow
          ? window.gyshell?.system?.getMacOSFullDiskAccessState
          : undefined;
      let fullDiskAccessCheck: Promise<void> | undefined;
      if (typeof getMacOSFullDiskAccessState === "function") {
        fullDiskAccessCheck = getMacOSFullDiskAccessState()
          .then((state) => {
            if (!state?.shouldPrompt) return;
            runInAction(() => {
              this.showMacOSFullDiskAccessPrompt = true;
            });
          })
          .catch(() => {
            // Permission guidance must never block normal startup.
          });
      }

      // Setup deterministic UI update listener (backend is the source of truth).
      // Register before awaiting hydration to avoid dropping updates emitted during startup.
      window.gyshell.agent.onUiUpdate((action) => {
        runInAction(() => {
          this.chat.handleUiUpdate(action);
          this.chatHistory.noteUiUpdate(action);
        });
      });

      // before the chats are checked against the stored ones: one with a draft is kept even when it was never sent to
      await this.collectChatDrafts(this.getOwnedTabIds("chat"));
      if (persistedChatInventoryState.tabIds.length > 0) {
        await this.chat.hydrateSessionsFromBackend(
          persistedChatInventoryState.tabIds,
          persistedChatInventoryState.preferredActiveTabId,
        );
      }
      // Terminal exit should not auto-close tabs. UI tab lifecycle is user-driven.
      window.gyshell.terminal.onExit(() => {
        // No-op: runtime state is synchronized through terminal:tabs updates.
      });

      window.gyshell.terminal.onTabsUpdated((payload) => {
        runInAction(() => {
          this.reconcileTerminalTabs(payload);
        });
      });
      this.ensureMonitorListener();

      window.gyshell.settings.onCommandPolicyListsUpdated?.((lists) => {
        runInAction(() => {
          this.applyCommandPolicyListsUpdate(lists);
        });
      });

      // MCP tool status updates
      window.gyshell.tools.onMcpUpdated((mcpTools) => {
        runInAction(() => {
          this.mcpTools = mcpTools;
        });
      });

      window.gyshell.tools.onBuiltInUpdated((tools) => {
        runInAction(() => {
          this.applyBuiltInToolStatusUpdate(tools);
        });
      });

      // Skill status updates
      window.gyshell.skills.onUpdated((skills) => {
        runInAction(() => {
          this.applySkillStatusUpdate(skills);
        });
      });

      window.gyshell.memory.onUpdated?.((snapshot) => {
        runInAction(() => {
          this.applyMemorySnapshotUpdate(snapshot);
        });
      });

      window.gyshell.filesystem.onTransferTaskUpdated((task) => {
        runInAction(() => {
          this.applyFileTransferTaskUpdate(task);
        });
      });

      window.gyshell.filesystem.onTransferTaskRemoved(({ transferId }) => {
        runInAction(() => {
          this.removeFileTransferTask(transferId);
        });
      });

      const transferTasks = await window.gyshell.filesystem.listTransfers({
        includeCompleted: true,
      });
      runInAction(() => {
        this.applyFileTransferTasks(transferTasks);
      });

      const terminalSnapshot = buildTerminalSnapshotForBootstrap(
        await window.gyshell.terminal.list(),
      );
      if (terminalSnapshot.terminals.length > 0) {
        runInAction(() => {
          if (detachedTerminalSnapshots.length > 0) {
            this.materializeTransferredTabs(
              "terminal",
              detachedTerminalSnapshots.map((snapshot) => snapshot.id),
              { terminalTabs: detachedTerminalSnapshots },
            );
          }
          this.reconcileTerminalTabs(terminalSnapshot);
          if (this.isDetachedWindow && detachedWindowState?.layoutTree) {
            this.detachedVisibleTabIdsByKind =
              this.collectDetachedVisibleTabIdsByKind(
                detachedWindowState.layoutTree,
              );
            this.layout.syncPanelBindings();
            this.activeTerminalId =
              this.layout.shownTerminalIds[0] ?? this.activeTerminalId;
          }
        });
        if (detachedWindowState?.terminalCommand) {
          this.requestTerminalCommand(detachedWindowState.terminalCommand);
        }
      } else {
        runInAction(() => {
          this.terminalTabs = [];
          this.terminalTabsHydrated = true;
          this.activeTerminalId = null;
        });
        this.syncMonitorSessions();
        const ensurePanelForDefault =
          this.windowRole === "main" &&
          this.isFirstLaunchDefaultLayout(effectiveLayout);
        const targetPanelId =
          this.layout.getPrimaryPanelId("terminal") ||
          (ensurePanelForDefault
            ? this.layout.ensurePrimaryPanelForKind("terminal")
            : null) ||
          undefined;
        this.createLocalTab(targetPanelId, {
          ensurePanel: ensurePanelForDefault,
        });
      }

      // Load tools status
      void this.loadTools();
      void this.loadSkills();
      void this.loadMemory();
      void this.loadCommandPolicyLists();
      void this.loadAccessTokens();
      void this.loadVersionState();
      void this.loadMobileWebStatus();
      const versionCheck = this.checkVersion({ showPopupOnVersionChange: true });
      if (!this.isDetachedWindow) {
        // one question at a time: the dialogs of these two are up by then (App.tsx shows this one after them)
        void Promise.all([fullDiskAccessCheck, versionCheck]).then(() =>
          this.gyllSkill.offer(),
        );
      }
    } catch (err) {
      if (this.isDetachedWindow && !this.canPublishDetachedWindowState) {
        // The fallback below boots a default workspace with a new local tab:
        // in a detached window that is a duplicate of the main workspace.
        console.error("[AppStore] Detached window failed to boot; closing the window.", err);
        abandonDetachedWindow();
        return;
      }
      runInAction(() => {
        if (
          this.historyMigrationState &&
          (this.historyMigrationState.blocking ||
            this.historyMigrationState.status === "error")
        ) {
          this.historyMigrationState = {
            ...this.historyMigrationState,
            status: "error",
            ready: false,
            active: false,
            blocking: true,
            phase: "error",
            error: err instanceof Error ? err.message : String(err),
          };
        }
      });
      console.error("Failed to bootstrap settings", err);
      // A detached window that booted from its state keeps the panels it
      // shows; the empty inventory and new local tab are the main window's
      // fallback.
      if (!this.isDetachedWindow) {
        runInAction(() => {
          this.isBootstrapped = true;
          this.chat.hydrateSessionInventoryFromLayout([]);
        });
        if (this.terminalTabs.length === 0) {
          this.createLocalTab(undefined, { ensurePanel: true });
        }
      }
      void this.loadTools();
      void this.loadSkills();
      void this.loadMemory();
      void this.loadCommandPolicyLists();
      void this.loadAccessTokens();
      void this.loadVersionState();
      void this.loadMobileWebStatus();
      void this.checkVersion({ showPopupOnVersionChange: true });
    }
  }

  closeMacOSFullDiskAccessPrompt(): void {
    this.showMacOSFullDiskAccessPrompt = false;
  }

  async openMacOSFullDiskAccessSettings(): Promise<void> {
    const openSettings = window.gyshell?.system?.openMacOSFullDiskAccessSettings;
    if (typeof openSettings !== "function") return;
    await openSettings();
    this.closeMacOSFullDiskAccessPrompt();
  }

  createLocalTab(
    targetPanelId?: string,
    options?: { ensurePanel?: boolean; startRuntime?: boolean },
  ): string {
    const id = `local-${uuidv4()}`;
    const title = this.getUniqueTitle("Local");
    const shouldStartRuntime = options?.startRuntime === true;
    const cfg: TerminalConfig = {
      type: "local",
      id,
      title,
      cols: 80,
      rows: 24,
    };
    const tab: TerminalTabModel = {
      id,
      title,
      config: cfg,
      capabilities: resolveTerminalConnectionCapabilities(cfg),
      connectionRef: { type: "local" },
      runtimeState: shouldStartRuntime || shouldInitializeLocalTerminalSilently()
        ? "initializing"
        : "ready",
    };
    this.terminalTabs.push(tab);
    this.terminalTabsHydrated = true;
    this.activeTerminalId = id;
    this.unsuppressTabs("terminal", [id], { syncLayout: false });
    const shouldEnsurePanel = options?.ensurePanel === true;
    const resolvedPanelId =
      targetPanelId ||
      this.layout.getPrimaryPanelId("terminal") ||
      (shouldEnsurePanel
        ? this.layout.ensurePrimaryPanelForKind("terminal")
        : null) ||
      undefined;
    if (resolvedPanelId) {
      this.layout.attachTabToPanel("terminal", id, resolvedPanelId);
    } else {
      this.layout.syncPanelBindings();
    }
    if (shouldStartRuntime) {
      void this.startTerminalRuntime(tab);
    }
    return id;
  }

  createSshTab(
    entryId: string,
    targetPanelId?: string,
    options?: {
      ensurePanel?: boolean;
      attachToPanel?: boolean;
      startRuntime?: boolean;
    },
  ): string | null {
    const entry = this.settings?.connections?.ssh?.find(
      (x) => x.id === entryId,
    );
    if (!entry) {
      console.warn("SSH entry not found", entryId);
      return null;
    }
    const id = `ssh-${uuidv4()}`;
    const baseTitle = entry.name || `${entry.username}@${entry.host}`;
    const title = this.getUniqueTitle(baseTitle);
    const settings = this.settings;
    if (!settings) return null;
    const cfg = buildSshTerminalConfig(toJS(entry), toJS(settings), {
      id,
      title,
    });
    if (!cfg) {
      console.warn("SSH entry contains an invalid jump-host chain", entryId);
      return null;
    }
    const tab: TerminalTabModel = {
      id,
      title,
      config: { ...cfg, savedConnectionId: entryId },
      capabilities: resolveTerminalConnectionCapabilities(cfg),
      connectionRef: { type: "ssh", entryId },
      runtimeState: "initializing",
    };
    this.terminalTabs.push(tab);
    this.terminalTabsHydrated = true;
    this.activeTerminalId = id;
    this.unsuppressTabs("terminal", [id], { syncLayout: false });
    const shouldAttachToPanel = options?.attachToPanel !== false;
    if (options?.startRuntime === true) {
      void this.startTerminalRuntime(tab);
    }
    const shouldEnsurePanel = options?.ensurePanel !== false;
    const resolvedPanelId = shouldAttachToPanel
      ? targetPanelId ||
        this.layout.getPrimaryPanelId("terminal") ||
        (shouldEnsurePanel
          ? this.layout.ensurePrimaryPanelForKind("terminal")
          : null) ||
        undefined
      : undefined;
    if (resolvedPanelId) {
      this.layout.attachTabToPanel("terminal", id, resolvedPanelId);
    } else {
      this.layout.syncPanelBindings();
    }
    return id;
  }

  private async startTerminalRuntime(tab: TerminalTabModel): Promise<void> {
    if (typeof window === "undefined") {
      return;
    }
    const terminalApi = window.gyshell?.terminal;
    if (typeof terminalApi?.createTab !== "function") {
      return;
    }
    try {
      await terminalApi.createTab(toPlainTerminalConfig(tab.config));
      const snapshot = await terminalApi.list();
      runInAction(() => {
        this.reconcileTerminalTabs(snapshot);
      });
    } catch (error) {
      console.error("Failed to start terminal runtime", error);
      runInAction(() => {
        const current = this.terminalTabs.find((entry) => entry.id === tab.id);
        if (!current) return;
        current.runtimeState = "exited";
      });
    }
  }

  async saveSshConnection(
    entry: AppSettings["connections"]["ssh"][number],
  ): Promise<void> {
    const current = this.settings ?? (await this.fetchCombinedSettings());
    const plainEntry = toJS(entry);
    const list = current.connections.ssh.slice().map((x) => toJS(x));
    const nextList = upsertById(list, plainEntry);

    const nextConnections = { ...toJS(current.connections), ssh: nextList };

    runInAction(() => {
      if (this.settings) {
        this.settings.connections.ssh = nextList as any;
      }
    });

    await window.gyshell.settings.set({ connections: nextConnections });
  }

  async deleteSshConnection(id: string): Promise<void> {
    const current = this.settings ?? (await this.fetchCombinedSettings());
    const list = removeById(current.connections.ssh, id).map((x) => toJS(x));
    const nextConnections = { ...toJS(current.connections), ssh: list };
    runInAction(() => {
      if (this.settings) {
        this.settings.connections.ssh = list as any;
      }
    });
    await window.gyshell.settings.set({ connections: nextConnections });
  }

  /**
   * Applies one change to the model settings (a model or profile saved or deleted, the active profile chosen): at
   * once to the copy this window shows, and in the backend to the settings as they are stored when the change runs
   * there, in its settings queue (same function on both sides). A change names only what it changes, so it never
   * undoes another edit from this window, another window or another client (a whole-models write built from an older
   * copy would restore older models and drop other edits). Changes from this window
   * reach the backend in the order they are made, as plain data (both sides apply the same copy). Until the backend
   * answers, the change stays shown over every copy of the settings the backend sends meanwhile; a refused change is
   * then shown no more (`pendingModelSettingsChanges`). A failed write rejects; a change that cannot apply to the
   * models shown (a profile that does not exist, an effort for a role a global profile does not have or whose model
   * has no levels) throws before anything is sent.
   */
  private changeModelSettings(
    change: ModelSettingsChange<
      ModelDefinition,
      AppSettings["models"]["profiles"][number]
    >,
  ): Promise<void> {
    const plainChange = toPlainModelSettingsChange(change);
    const entry = runInAction((): PendingModelSettingsChange | null => {
      if (!this.settings) return null;
      const shown = toJS(this.settings.models);
      const next = applyModelSettingsChange(shown, plainChange);
      if (this.pendingModelSettingsChanges.length === 0) {
        this.modelSettingsBase = shown;
      }
      const waiting: PendingModelSettingsChange = {
        change: plainChange,
        broadcastsBefore: this.modelSettingsBroadcasts,
      };
      this.pendingModelSettingsChanges.push(waiting);
      this.settings.models = next;
      return waiting;
    });
    let sent: Promise<void>;
    try {
      sent = window.gyshell.settings.changeModels(plainChange);
    } catch (error) {
      // not sent (the call threw before sending, as the context bridge's copy of an argument it cannot copy may; a
      // failure inside Electron's invoke rejects instead, handled below as a refusal): shown no more, and the caller
      // gets the error
      if (entry) this.settleModelSettingsChange(entry, false);
      throw error;
    }
    // counted once sent, before any answer can arrive: a read in flight may then be answered with or without it
    this.modelSettingsChangesSent += 1;
    if (!entry) return sent;
    return sent.then(
      () => this.settleModelSettingsChange(entry, true),
      (error: unknown) => {
        this.settleModelSettingsChange(entry, false);
        this.rereadModelSettings();
        throw error;
      },
    );
  }

  /**
   * Saves a model as edited: one upsert, nothing is sent to the model. The key is saved in its stored form
   * (whitespace around it removed); a key that cannot be sent is refused before the write (the editor does not offer
   * Save for one).
   */
  async saveModel(model: ModelDefinition): Promise<void> {
    const {
      capabilities: editedCapabilities,
      reasoning: editedReasoning,
      ...modelSnapshot
    } = toJS(model);
    if (modelApiKeyState(modelSnapshot.apiKey) === "invalid") {
      throw new Error(
        "The API key contains a line break, a control character or a non-ASCII character and cannot be sent. Enter it again.",
      );
    }
    // capability switches set in the editor; none left -> the field is omitted (settings normalization sets images)
    const capabilities = normalizeModelCapabilityOverrides(editedCapabilities);
    // the reasoning section in the form settings normalization stores (this window then shows what is stored); none
    // -> the field is omitted (not a reasoning model)
    const reasoning = normalizeModelReasoning(
      editedReasoning,
      resolveModelEndpoint(modelSnapshot).apiType,
    );
    const nextModel: ModelDefinition = {
      ...modelSnapshot,
      ...(typeof modelSnapshot.apiKey === "string"
        ? { apiKey: normalizeModelApiKey(modelSnapshot.apiKey) }
        : {}),
      ...(capabilities ? { capabilities } : {}),
      ...(reasoning ? { reasoning } : {}),
      requestParameters: (() => {
        const normalized = normalizeModelRequestParameters(
          modelSnapshot.requestParameters,
        );
        return Object.keys(normalized).length > 0 ? normalized : undefined;
      })(),
    };
    await this.changeModelSettings({ type: "upsertModel", model: nextModel });
  }

  async deleteModel(id: string): Promise<void> {
    await this.changeModelSettings({ type: "removeModel", id });
  }

  async saveProfile(
    profile: AppSettings["models"]["profiles"][number],
  ): Promise<void> {
    await this.changeModelSettings({ type: "upsertProfile", profile });
  }

  async deleteProfile(id: string): Promise<void> {
    const current = this.settings ?? (await this.fetchCombinedSettings());
    const remaining = removeById(current.models.profiles, id);
    const currentCommandDraftProfileId = String(
      current.commandDraft?.profileId || "",
    ).trim();
    const nextCommandDraftProfileId =
      currentCommandDraftProfileId === id
        ? remaining[0]?.id || ""
        : currentCommandDraftProfileId;

    runInAction(() => {
      if (this.settings) {
        this.settings.commandDraft = {
          profileId: nextCommandDraftProfileId,
        };
      }
    });
    await Promise.all([
      // the active profile is deleted: the first one left becomes active
      this.changeModelSettings({ type: "removeProfile", id }),
      window.gyshell.uiSettings.set({
        commandDraft: {
          profileId: nextCommandDraftProfileId,
        },
      }),
    ]);
  }

  async setActiveProfile(id: string): Promise<void> {
    await this.changeModelSettings({ type: "setActiveProfile", id });
  }

  /**
   * Sets the effort of one role of a profile, as chosen (calls clamp it to the model): the chat effort switch and the
   * profile cards both call this. One named change, so a profile edited meanwhile elsewhere is kept; it applies from
   * the next run. A role other than main of a global profile, and a role whose model has no effort levels, are refused
   * before anything is written.
   */
  async setProfileEffort(
    profileId: string,
    role: ModelRole,
    effort: ReasoningEffort,
  ): Promise<void> {
    await this.changeModelSettings({
      type: "setProfileEffort",
      profileId,
      role,
      effort,
    });
  }

  async saveProxy(entry: ProxyEntry): Promise<void> {
    const current = this.settings ?? (await this.fetchCombinedSettings());
    const plainEntry = toJS(entry);
    const list = current.connections.proxies.slice().map((x) => toJS(x));
    const nextList = upsertById(list, plainEntry);

    const nextConnections = { ...toJS(current.connections), proxies: nextList };
    runInAction(() => {
      if (this.settings) {
        this.settings.connections.proxies = nextList as any;
      }
    });
    await window.gyshell.settings.set({ connections: nextConnections });
  }

  async deleteProxy(id: string): Promise<void> {
    const current = this.settings ?? (await this.fetchCombinedSettings());
    const list = removeById(current.connections.proxies, id).map((x) =>
      toJS(x),
    );
    const nextConnections = { ...toJS(current.connections), proxies: list };
    runInAction(() => {
      if (this.settings) {
        this.settings.connections.proxies = list as any;
      }
    });
    await window.gyshell.settings.set({ connections: nextConnections });
  }

  async saveTunnel(entry: TunnelEntry): Promise<void> {
    const current = this.settings ?? (await this.fetchCombinedSettings());
    const plainEntry = toJS(entry);
    const list = current.connections.tunnels.slice().map((x) => toJS(x));
    const nextList = upsertById(list, plainEntry);

    const nextConnections = { ...toJS(current.connections), tunnels: nextList };
    runInAction(() => {
      if (this.settings) {
        this.settings.connections.tunnels = nextList as any;
      }
    });
    await window.gyshell.settings.set({ connections: nextConnections });
  }

  async deleteTunnel(id: string): Promise<void> {
    const current = this.settings ?? (await this.fetchCombinedSettings());
    const list = removeById(current.connections.tunnels, id).map((x) =>
      toJS(x),
    );
    const nextConnections = { ...toJS(current.connections), tunnels: list };
    runInAction(() => {
      if (this.settings) {
        this.settings.connections.tunnels = list as any;
      }
    });
    await window.gyshell.settings.set({ connections: nextConnections });
  }

  async reconnectTerminal(tabId: string): Promise<boolean> {
    const tab = this.terminalTabs.find((entry) => entry.id === tabId);
    if (!tab || !canReconnectTerminalRuntime(tab.config, tab.runtimeState)) {
      return false;
    }

    runInAction(() => {
      const current = this.terminalTabs.find((entry) => entry.id === tabId);
      if (!current) return;
      current.runtimeState = "initializing";
      current.lastExitCode = undefined;
      current.connectionStatus = undefined;
    });

    try {
      await window.gyshell.terminal.reconnect(tabId);
      const snapshot = await window.gyshell.terminal.list();
      runInAction(() => {
        this.reconcileTerminalTabs(snapshot);
      });
      return true;
    } catch (error) {
      console.error("Failed to reconnect terminal", error);
      try {
        const snapshot = await window.gyshell.terminal.list();
        runInAction(() => {
          this.reconcileTerminalTabs(snapshot);
        });
      } catch {
        runInAction(() => {
          const current = this.terminalTabs.find((entry) => entry.id === tabId);
          if (!current) return;
          current.runtimeState = "exited";
        });
      }
      return false;
    }
  }

  async closeTab(tabId: string): Promise<void> {
    const idx = this.terminalTabs.findIndex((t) => t.id === tabId);
    if (idx < 0) return;

    const wasActive = this.activeTerminalId === tabId;
    const nextTabs = this.terminalTabs.slice();
    nextTabs.splice(idx, 1);

    let nextActive: string | null = this.activeTerminalId;
    if (wasActive) {
      nextActive =
        this.layout.getTabShownAfterClosing("terminal", tabId, (id) =>
          nextTabs.some((tab) => tab.id === id),
        ) ??
        nextTabs[idx]?.id ??
        nextTabs[idx - 1]?.id ??
        null;
    }

    runInAction(() => {
      this.terminalTabs = nextTabs;
      this.activeTerminalId = nextActive;
    });
    this.unsuppressTabs("terminal", [tabId], { syncLayout: false });
    this.layout.syncPanelBindings();
    this.syncMonitorSessions();

    // Kill backend session (best-effort)
    try {
      await window.gyshell.terminal.kill(tabId);
    } catch {
      // ignore
    }
  }

  async openFileEditorFromFileSystem(
    terminalId: string,
    filePath: string,
    options?: OpenFileEditorOptions & { activateTerminal?: boolean },
  ): Promise<boolean> {
    const hasTerminal = this.fileSystemTabs.some(
      (tab) => tab.id === terminalId,
    );
    if (!hasTerminal) {
      return false;
    }
    if (options?.activateTerminal !== false) {
      this.setActiveTerminal(terminalId);
    }
    return await this.fileEditor.openFromFileSystem(
      terminalId,
      filePath,
      options?.line !== undefined ? { line: options.line } : undefined,
    );
  }

  /**
   * The one way GyShell opens a file or folder of a terminal's machine (file
   * panel double-click, chat file links). Folders open in the Files panel;
   * files follow the "Open Files With" setting, or `options.mode` when the user
   * picked a way explicitly. `invert` (Cmd/Ctrl held) uses the other way.
   */
  async openFileTarget(
    target: FileOpenTarget,
    options?: {
      invert?: boolean;
      mode?: FileOpenMode;
      /**
       * Make the file's terminal the active one when the file opens in the
       * editor (default: yes, as a Files panel double-click does). A chat link
       * leaves the user's terminal alone then. (A folder is shown in its Files
       * tab, which makes that terminal active either way.)
       */
      activateTerminal?: boolean;
    },
  ): Promise<FileOpenOutcome> {
    const t = this.i18n.t;
    if (!this.fileSystemTabs.some((tab) => tab.id === target.terminalId)) {
      return { ok: false, message: t.fileOpen.terminalUnavailable };
    }

    const plan = planFileOpen({
      path: target.path,
      isDirectory: target.isDirectory,
      size: target.size,
      action: this.fileOpenAction,
      invert: options?.invert,
      mode: options?.mode,
      canOpenFolderWithSystem:
        this.terminalTabs.find((tab) => tab.id === target.terminalId)?.config
          ?.type === "local",
    });
    if (plan.kind === "filesPanel") {
      return this.revealInFileSystemPanel(target.terminalId, target.path);
    }
    if (plan.kind === "system") {
      return await this.openFileWithSystem(target);
    }
    if (plan.kind === "unsupported") {
      const name = fileNameOfPath(target.path);
      const maxBytes =
        plan.preview.kind === "image" || plan.preview.kind === "pdf"
          ? MEDIA_PREVIEW_MAX_BYTES
          : TEXT_PREVIEW_MAX_BYTES;
      return {
        ok: false,
        notice: true,
        message:
          plan.preview.reason === "fileTooLarge"
            ? t.filesystem.previewTooLarge(
                name,
                Math.floor(maxBytes / (1024 * 1024)),
              )
            : t.filesystem.previewUnsupportedType(name),
      };
    }
    try {
      // false = the user kept unsaved edits of another file open: nothing to report
      await this.openFileEditorFromFileSystem(target.terminalId, target.path, {
        line: target.line,
        activateTerminal: options?.activateTerminal,
      });
      return { ok: true };
    } catch (error) {
      return { ok: false, message: t.fileOpen.failed(toErrorText(error)) };
    }
  }

  async revealFileInOS(target: FileOpenTarget): Promise<FileOpenOutcome> {
    try {
      const result = await window.gyshell.filesystem.revealInOS(
        target.terminalId,
        target.path,
      );
      return result.ok
        ? { ok: true }
        : { ok: false, message: this.describeFileOpenError(result) };
    } catch (error) {
      return {
        ok: false,
        message: this.i18n.t.fileOpen.failed(toErrorText(error)),
      };
    }
  }

  private describeFileOpenError(result: {
    error: string;
    code?: DesktopFileOpenErrorCode;
  }): string {
    const errors = this.i18n.t.fileOpen.errors;
    switch (result.code) {
      case "tooLarge":
        return errors.tooLarge(REMOTE_OPEN_MAX_BYTES / (1024 * 1024));
      case undefined:
        return this.i18n.t.fileOpen.failed(result.error);
      default:
        return errors[result.code];
    }
  }

  private async openFileWithSystem(
    target: FileOpenTarget,
  ): Promise<FileOpenOutcome> {
    const isRemote =
      this.terminalTabs.find((tab) => tab.id === target.terminalId)?.config
        ?.type !== "local";
    if (isRemote && !target.isDirectory) {
      const size = target.size ?? 0;
      if (size > REMOTE_OPEN_MAX_BYTES) {
        return {
          ok: false,
          message: this.describeFileOpenError({ error: "", code: "tooLarge" }),
        };
      }
      if (
        size > REMOTE_OPEN_CONFIRM_BYTES &&
        !window.confirm(
          this.i18n.t.fileOpen.confirmLargeDownload(
            fileNameOfPath(target.path),
            Math.ceil(size / (1024 * 1024)),
          ),
        )
      ) {
        return { ok: true };
      }
    }
    try {
      const result = await window.gyshell.filesystem.openWithSystem(
        target.terminalId,
        target.path,
      );
      return result.ok
        ? { ok: true }
        : { ok: false, message: this.describeFileOpenError(result) };
    } catch (error) {
      return {
        ok: false,
        message: this.i18n.t.fileOpen.failed(toErrorText(error)),
      };
    }
  }

  /**
   * Shows a folder of a terminal's machine in this window's Files panel
   * (creating the panel when there is none), optionally selecting one of its
   * entries. A Files tab another window holds stays there. Making the tab the
   * panel's active one makes its terminal the active terminal, as a click on
   * that tab does.
   */
  revealInFileSystemPanel(
    terminalId: string,
    dirPath: string,
    selectPath?: string,
  ): FileOpenOutcome {
    const t = this.i18n.t;
    if (!this.getOwnedTabIds("filesystem").includes(terminalId)) {
      return { ok: false, message: t.fileOpen.tabInOtherWindow };
    }
    const holdingPanelId = this.layout
      .getPanelIdsByKind("filesystem")
      .find((id) => this.layout.getPanelTabIds(id).includes(terminalId));
    const panelId =
      holdingPanelId ?? this.layout.ensurePrimaryPanelForKind("filesystem");
    if (!panelId) return { ok: false, message: t.fileOpen.filesPanelUnavailable };
    // attaching moves a tab to the end: only a tab no panel holds is attached
    if (!holdingPanelId) {
      this.layout.attachTabToPanel("filesystem", terminalId, panelId);
    }
    this.layout.setPanelActiveTab(panelId, terminalId);
    this.fileSystemRevealRequest = {
      terminalId,
      path: dirPath,
      ...(selectPath ? { selectPath } : {}),
      nonce: ++this.fileSystemRevealNonce,
    };
    return { ok: true };
  }

  consumeFileSystemRevealRequest(nonce: number): void {
    if (this.fileSystemRevealRequest?.nonce === nonce) {
      this.fileSystemRevealRequest = null;
    }
  }

  openChatImageLightbox(request: ChatImageLightboxRequest): void {
    const release = this.chatMedia.retain(request.mediaKey);
    this.releaseChatImageLightboxMedia?.();
    this.releaseChatImageLightboxMedia = release;
    this.chatImageLightbox = request;
  }

  closeChatImageLightbox(): void {
    this.chatImageLightbox = null;
    this.releaseChatImageLightboxMedia?.();
    this.releaseChatImageLightboxMedia = null;
  }

  /**
   * Shows a terminal or chat tab wherever it is: in the panel that has it, in a panel opened for it when none has, or
   * in the window it was moved to. `focus` (default) also gives its terminal or composer the keyboard; `command` is
   * shown in the terminal. A tab of this window is shown before the call returns.
   */
  async openTab(
    kind: "terminal" | "chat",
    tabId: string,
    options?: { focus?: boolean; command?: TerminalCommandRef },
  ): Promise<OpenTabOutcome> {
    const id = readWindowingTabId(kind, tabId);
    const isKnown =
      kind === "chat"
        ? !!this.chat.getSessionById(id ?? null)
        : this.terminalTabs.some((tab) => tab.id === id);
    if (!id || !isKnown) return "gone";
    const target: WindowingTabTarget & { kind: typeof kind } = {
      kind,
      tabId: id,
      focus: options?.focus !== false,
      ...(options?.command ? { command: options.command } : {}),
    };
    if (!this.getOwnedTabIds(kind).includes(id)) {
      if (await this.showTabInOtherWindow(target)) {
        return "other-window";
      }
      // the window it was moved to closed the tab without this one hearing of it: it is shown here again
      this.unsuppressTabs(kind, [id]);
    }
    return this.showOwnedTab(target);
  }

  /** Another window asked for a tab this one has (windowing:activateTab); it brought this window to the front. */
  activateRequestedTab(target: WindowingTabTarget): OpenTabOutcome {
    const tabId = readWindowingTabId(target.kind, target.tabId);
    if (!tabId) return "gone";
    if (target.kind === "terminal" || target.kind === "chat") {
      return this.showOwnedTab({ ...target, kind: target.kind, tabId });
    }
    const panelId = this.findPanelOfTab(target.kind, tabId);
    if (!panelId) return "gone";
    this.layout.setPanelActiveTab(panelId, tabId);
    return "here";
  }

  private findPanelOfTab(kind: PanelKind, tabId: string): string | undefined {
    return this.layout
      .getPanelIdsByKind(kind)
      .find((panelId) => this.layout.getPanelTabIds(panelId).includes(tabId));
  }

  private async showTabInOtherWindow(
    target: WindowingTabTarget,
  ): Promise<boolean> {
    try {
      return (await window.gyshell.windowing.showTab(target)).ok;
    } catch {
      // The main process could not say: the tab is shown here instead.
      return false;
    }
  }

  private showOwnedTab({
    kind,
    tabId,
    focus = true,
    command,
  }: WindowingTabTarget & { kind: "terminal" | "chat" }): OpenTabOutcome {
    const holdingPanelId = this.findPanelOfTab(kind, tabId);
    const panelId =
      holdingPanelId ?? this.layout.ensurePrimaryPanelForKind(kind);
    if (!panelId) return "no-room";
    // attaching moves a tab to the end: only a tab no panel holds is attached
    if (!this.layout.getPanelTabIds(panelId).includes(tabId)) {
      this.layout.attachTabToPanel(kind, tabId, panelId);
    }
    this.layout.setPanelActiveTab(panelId, tabId);
    // Settings and Connections cover the workspace
    this.closeOverlay();
    if (focus) {
      runInAction(() => {
        this.tabFocusRequest = { kind, tabId, nonce: ++this.tabFocusNonce };
      });
    }
    if (command) this.requestTerminalCommand({ terminalId: tabId, command });
    return "here";
  }

  /**
   * Shows a command of a chat in the terminal that ran it: its tab comes up, in whichever window it is, and scrolls to
   * the command in the view that is on. The keyboard stays where it is: the user asked to see the command, and what
   * they type next must not go to a program that may still run there.
   */
  showCommandInTerminal({
    terminalId,
    command,
  }: TerminalCommandTarget): Promise<OpenTabOutcome> {
    return this.openTab("terminal", terminalId, { focus: false, command });
  }

  private requestTerminalCommand(target: TerminalCommandTarget): void {
    runInAction(() => {
      this.terminalCommandRequest = {
        ...target,
        nonce: ++this.terminalCommandNonce,
      };
    });
  }

  consumeTerminalCommandRequest(nonce: number): void {
    if (this.terminalCommandRequest?.nonce === nonce) {
      this.terminalCommandRequest = null;
    }
  }

  consumeTabFocusRequest(nonce: number): void {
    if (this.tabFocusRequest?.nonce === nonce) {
      this.tabFocusRequest = null;
    }
  }

  /** Gives the keyboard to the tab this window shows, for a place that had it and has nowhere to give it back to. */
  focusShownTab(): void {
    for (const kind of ["terminal", "chat"] as const) {
      const panelId = this.layout.getPrimaryPanelId(kind);
      const tabId = panelId && this.layout.getPanelActiveTabId(panelId);
      if (tabId) {
        this.tabFocusRequest = { kind, tabId, nonce: ++this.tabFocusNonce };
        return;
      }
    }
  }

  /**
   * Opens a stored chat: the tab that has it open, in this window or another, or a new tab. `title` names the new tab
   * while its messages load.
   */
  async openChatSessionFromHistory(
    sessionId: string,
    options?: { title?: string },
  ): Promise<OpenTabOutcome> {
    const id = readWindowingTabId("chat", sessionId);
    if (!id) return "gone";
    const opened = await this.openTab("chat", id);
    if (opened !== "gone") return opened;
    if (await this.showTabInOtherWindow({ kind: "chat", tabId: id })) {
      return "other-window";
    }
    // deleted since the caller listed it: it must not come back as an empty chat
    if (!(await this.chat.isStoredSession(id))) return "gone";

    this.chat.ensureSession(id, options?.title);
    this.unsuppressTabs("chat", [id]);
    // started first, so that showing the tab does not start a second load
    const loading = this.chat.loadChatHistory(id);
    const outcome = this.showOwnedTab({ kind: "chat", tabId: id });
    await loading;
    return outcome;
  }

  async openDetachedFileEditorForPath(
    terminalId: string,
    filePath: string,
    options?: OpenFileEditorOptions,
  ): Promise<boolean> {
    const snapshot: FileEditorSnapshot = {
      terminalId,
      filePath,
      mode: "loading",
      content: "",
      dirty: false,
      errorMessage: null,
      statusMessage: null,
      // an invalid line would make the new window reject the whole state
      ...(isRevealLine(options?.line) ? { revealLine: options.line } : {}),
    };

    return await openDetachedWindowState({
      sourceClientId: this.windowClientId,
      layoutTree: buildDetachedLayoutTree("fileEditor"),
      createdAt: Date.now(),
      fileEditorSnapshot: snapshot,
    });
  }

  canClosePanel(kind: PanelKind): boolean {
    // This guard is intentionally scoped to explicit in-workspace panel removal
    // flows (close, detach, cross-window move). Full window/app shutdown does
    // not block on dirty file editors.
    if (kind !== "fileEditor") {
      return true;
    }
    if (this.fileEditor.mode !== "text" || !this.fileEditor.dirty) {
      return true;
    }
    return window.confirm(this.i18n.t.fileEditor.unsavedChangesConfirm);
  }

  onPanelRemoved(kind: PanelKind): void {
    if (kind === "fileEditor") {
      this.fileEditor.clear();
    }
  }

  private sanitizeImageAttachmentForSend(
    image: InputImageAttachment,
  ): InputImageAttachment {
    const attachmentId = String(image.attachmentId || "").trim();
    const fileName = String(image.fileName || "").trim();
    const mimeType = String(image.mimeType || "").trim();
    const previewDataUrl = String(image.previewDataUrl || "").trim();
    const sha256 = String(image.sha256 || "").trim();
    const status =
      image.status === "ready" || image.status === "missing"
        ? image.status
        : undefined;
    return {
      ...(attachmentId ? { attachmentId } : {}),
      ...(fileName ? { fileName } : {}),
      ...(mimeType ? { mimeType } : {}),
      ...(typeof image.sizeBytes === "number" &&
      Number.isFinite(image.sizeBytes)
        ? { sizeBytes: image.sizeBytes }
        : {}),
      ...(sha256 ? { sha256 } : {}),
      ...(previewDataUrl ? { previewDataUrl } : {}),
      ...(status ? { status } : {}),
    };
  }

  private async resolveInputImagesForSend(
    images: InputImageAttachment[] | undefined,
  ): Promise<InputImageAttachment[]> {
    if (!Array.isArray(images) || images.length === 0) return [];
    const resolved: InputImageAttachment[] = [];
    for (const image of images) {
      const attachmentId = String(image.attachmentId || "").trim();
      if (attachmentId) {
        resolved.push(this.sanitizeImageAttachmentForSend(image));
        continue;
      }

      const localFile = (image as any).localFile;
      if (localFile instanceof File) {
        try {
          const previewDataUrl =
            String(image.previewDataUrl || "").trim() ||
            (await createImagePreviewDataUrl(localFile).catch(() => ""));
          const saved = await window.gyshell.system.saveImageAttachment({
            dataBase64: await readFileAsDataUrl(localFile),
            fileName: image.fileName || localFile.name || undefined,
            mimeType: image.mimeType || localFile.type || undefined,
            ...(previewDataUrl ? { previewDataUrl } : {}),
          });
          resolved.push(
            this.sanitizeImageAttachmentForSend({
              ...saved,
              fileName: image.fileName || saved.fileName,
              mimeType: image.mimeType || saved.mimeType,
              sizeBytes: image.sizeBytes || saved.sizeBytes,
              previewDataUrl: previewDataUrl || saved.previewDataUrl,
            }),
          );
        } catch (error) {
          throw new ChatDraftError({
            kind: "notStored",
            fileName: image.fileName || localFile.name,
            reason: toErrorText(error),
          });
        }
        continue;
      }
    }
    return resolved;
  }

  private async resolveUserInputPayloadForSend(
    content: string | UserInputPayload,
  ): Promise<string | UserInputPayload> {
    if (typeof content === "string") return content;
    const text = typeof content?.text === "string" ? content.text : "";
    const images = await this.resolveInputImagesForSend(content?.images);
    return {
      text,
      ...(images.length > 0 ? { images } : {}),
    };
  }

  async sendChatMessage(
    sessionId: string,
    content: string | UserInputPayload,
    options?: { mode?: "normal" | "queue" },
  ): Promise<boolean> {
    const mode = options?.mode || "normal";
    let targetSessionId = sessionId;
    if (!targetSessionId) {
      targetSessionId = this.chat.createSession();
    }

    const session = this.chat.sessions.find((s) => s.id === targetSessionId);
    const wasBusy = !!session?.isSessionBusy;
    if (mode === "queue" && session?.isSessionBusy) {
      console.warn("[AppStore] Session is busy, ignoring message.");
      return false;
    }

    let resolvedContent: string | UserInputPayload;
    try {
      resolvedContent = await this.resolveUserInputPayloadForSend(content);
    } catch (error) {
      console.error(
        "[AppStore] Failed to resolve image attachments before send:",
        error,
      );
      return false;
    }

    void this.startChatTask(
      targetSessionId,
      resolvedContent,
      wasBusy && mode === "normal" ? "inserted" : "normal",
      wasBusy,
    );
    return true;
  }

  /**
   * Sends the message written in a chat, or adds it to the chat's queue. Whatever keeps it from leaving, it is in the
   * draft again, which says why; when the chat went to another window meanwhile, in the one there.
   */
  async sendChatDraft(
    sessionId: string,
    options: { toQueue: boolean },
  ): Promise<void> {
    const draft = this.chat.getSessionById(sessionId)?.draft;
    if (!draft) return;
    await draft.send(async ({ body, images }, claim) => {
      if (options.toQueue) {
        if (claim()) {
          this.chat.addQueueItem(sessionId, body.text, toInputImages(images));
        }
        return;
      }
      const stored = await this.resolveInputImagesForSend(
        toInputImages(images),
      );
      if (!claim()) return;
      const isBusy = !!this.chat.getSessionById(sessionId)?.isSessionBusy;
      // the next message of this draft waits for this one: right behind it, it would stop a run that has no input yet
      await this.startChatTask(
        sessionId,
        {
          text: body.text,
          ...(stored.length > 0 ? { images: stored } : {}),
        },
        isBusy ? "inserted" : "normal",
        isBusy,
      );
    });
    if (!this.getOwnedTabIds("chat").includes(sessionId)) {
      await this.giveChatDraftsAway([sessionId]);
    }
  }

  /** Settles once the backend has taken the message: it is in the chat, or its task is over. */
  private async startChatTask(
    sessionId: string,
    content: string | UserInputPayload,
    startMode: "normal" | "inserted",
    wasBusy: boolean,
  ): Promise<void> {
    this.chat.setThinking(true, sessionId);
    this.chat.setSessionBusy(true, sessionId);
    if (!wasBusy) {
      const activeProfileId = this.settings?.models.activeProfileId || "";
      this.chat.setSessionLockedProfile(sessionId, activeProfileId || null);
    }
    await this.chat.untilUserMessage(
      sessionId,
      window.gyshell.agent.startTask(sessionId, content, { startMode }),
    );
  }

  /** Used by the terminal footer switch and Settings → General → Terminal. */
  setTerminalViewMode(viewMode: TerminalViewMode): void {
    if (this.settings?.terminal?.viewMode === viewMode) return;
    void this.setTerminalSettings({ viewMode });
  }

  setHiddenConnectionCardAt(tabId: string, updatedAt?: number): void {
    const tab = this.terminalTabs.find((entry) => entry.id === tabId);
    if (tab) tab.hiddenConnectionCardAt = updatedAt;
  }

  setActiveTerminal(id: string): void {
    this.activeTerminalId = id;
  }

  getPreferredLocalTerminalId(): string | null {
    const active = this.activeTerminal;
    if (active?.config?.type === "local") {
      return active.id;
    }
    const fallback = this.terminalTabs.find(
      (tab) => tab.config?.type === "local",
    );
    return fallback?.id || null;
  }

  setFileSystemClipboard(payload: FileSystemClipboardState | null): void {
    this.fileSystemClipboard = cloneFileSystemClipboardState(payload);
  }

  clearFileSystemClipboard(): void {
    this.fileSystemClipboard = null;
  }

  applyFileTransferTasks(tasks: FileTransferTaskSnapshot[]): void {
    const next: Record<string, FileTransferTaskSnapshot> = {
      ...this.fileTransferTasks,
    };
    tasks.forEach((task) => {
      if (shouldApplyFileTransferTaskSnapshot(next[task.id], task)) {
        next[task.id] = task;
      }
    });
    this.fileTransferTasks = next;
  }

  applyFileTransferTaskUpdate(task: FileTransferTaskSnapshot): void {
    if (
      !shouldApplyFileTransferTaskSnapshot(
        this.fileTransferTasks[task.id],
        task,
      )
    ) {
      return;
    }
    this.fileTransferTasks = {
      ...this.fileTransferTasks,
      [task.id]: task,
    };
  }

  removeFileTransferTask(transferId: string): void {
    if (!this.fileTransferTasks[transferId]) return;
    const next = { ...this.fileTransferTasks };
    delete next[transferId];
    this.fileTransferTasks = next;
  }

  async startFileTransfer(
    input: Parameters<Window["gyshell"]["filesystem"]["startTransfer"]>[0],
  ): Promise<FileTransferTaskSnapshot> {
    const task = await window.gyshell.filesystem.startTransfer(input);
    runInAction(() => {
      this.applyFileTransferTaskUpdate(task);
    });
    return task;
  }

  async cancelFileTransferTask(
    transferId: string,
  ): Promise<FileTransferTaskSnapshot | null> {
    const task = await window.gyshell.filesystem.cancelTransferTask(transferId);
    if (task) {
      runInAction(() => {
        this.applyFileTransferTaskUpdate(task);
      });
    }
    return task;
  }

  setTerminalSelection(terminalId: string, selectionText: string): void {
    this.terminalSelections = {
      ...this.terminalSelections,
      [terminalId]: selectionText,
    };
  }

  getTerminalSelection(terminalId: string): string {
    return this.terminalSelections[terminalId] || "";
  }

  private ensureThemeExists(): void {
    if (!this.settings) return;
    const themeId = this.settings.themeId;
    const theme = resolveTheme(themeId, this.customThemes);
    if (theme.id !== themeId) {
      void this.setThemeId(theme.id);
    } else {
      applyAppThemeFromTerminalScheme(theme.terminal);
      runInAction(() => {
        this.xtermTheme = toXtermTheme(theme.terminal, {
          transparentBackground: true,
        });
      });
    }
  }
}
