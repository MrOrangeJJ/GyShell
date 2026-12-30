import type {
  RemoteImageErrorCode,
  TerminalColorScheme,
} from "@gyshell/shared";
import type { InputImageAttachment } from "./agentIpc";

export interface SaveImageAttachmentPayload {
  dataBase64: string;
  fileName?: string;
  mimeType?: string;
  previewDataUrl?: string;
}

export interface VersionCheckResult {
  status: "up-to-date" | "update-available" | "error";
  currentVersion: string;
  latestVersion?: string;
  downloadUrl: string;
  releaseNotes?: string;
  checkedAt: number;
  sourceUrl: string;
  warning?: string;
}

export interface HistoryMigrationState {
  status: "idle" | "running" | "done" | "error";
  ready: boolean;
  active: boolean;
  blocking: boolean;
  detectedLegacy: boolean;
  upgrading: boolean;
  phase:
    | "idle"
    | "detecting"
    | "reading"
    | "migrating-backend"
    | "migrating-ui"
    | "upgrading"
    | "finalizing"
    | "done"
    | "error";
  title: string;
  message: string;
  completedUnits: number;
  totalUnits: number;
  percent: number;
  error?: string;
}

export interface MacOSFullDiskAccessState {
  supported: boolean;
  granted: boolean;
  shouldPrompt: boolean;
  promptedVersion: string | null;
}

export type RemoteImageFetchResult =
  | { ok: true; contentBase64: string; mimeType: string }
  | { ok: false; error: string; code: RemoteImageErrorCode };

export type WindowingTabKind = "chat" | "terminal" | "filesystem" | "monitor";

export interface WindowingTabTarget {
  kind: WindowingTabKind;
  tabId: string;
  /** `false`: the tab is shown without giving it the keyboard. */
  focus?: boolean;
  /** A command to show in the terminal tab: its Activity, or the tool call that ran it. */
  command?: { activityId?: string; messageId?: string };
}

export type WindowingTabOwnership = Partial<Record<WindowingTabKind, string[]>>;

export interface OpenDetachedWindowOptions {
  tabOwnership?: WindowingTabOwnership;
  focusTarget?: WindowingTabTarget;
}

export interface MacOSPermissionIpcRequests {
  "system:getMacOSFullDiskAccessState": () => MacOSFullDiskAccessState;
  "system:openMacOSFullDiskAccessSettings": () => void;
}

export interface SystemIpcRequests {
  "system:openExternal": (url: string) => void;
  "system:fetchRemoteImage": (url: string) => RemoteImageFetchResult;
  "system:saveImageAttachment": (
    payload: SaveImageAttachmentPayload,
  ) => InputImageAttachment;
  "gateway:isSameMachine": () => { sameMachine: boolean };
}

export interface SystemIpcMessages {
  /** Drags local files out of the window, to the OS or another app. */
  "system:startFileDrag": (filePaths: string[]) => void;
}

export interface HistoryMigrationIpcRequests {
  "historyMigration:getState": () => HistoryMigrationState;
  "historyMigration:waitUntilSettled": () => HistoryMigrationState;
}

export interface HistoryMigrationIpcEvents {
  "historyMigration:state": HistoryMigrationState;
}

/** Why a message being written is still there, or not all there. */
export type ChatDraftProblem =
  /** An image could not be read; the message was not sent. */
  | { kind: "unreadable"; fileName: string; reason: string }
  /** An image could not be stored for sending; the message was not sent. */
  | { kind: "notStored"; fileName: string; reason: string }
  /** These images were still being read when the window that had the chat closed. */
  | { kind: "leftBehind"; fileNames: string[] };

/** The unsent message of a chat, for the window the chat goes to. */
export interface ChatDraftParcel {
  sessionId: string;
  body: { text: string; html?: string; caret?: readonly number[] };
  /** Images not stored yet bring their content. */
  images: (InputImageAttachment & { bytes?: Uint8Array })[];
  problem?: ChatDraftProblem;
}

export interface WindowingIpcRequests {
  /** `initialState` is the new window's serialized detached state; a reused window ignores it. */
  "windowing:openDetached": (
    detachedStateToken: string,
    sourceClientId: string,
    initialState: string,
    options?: OpenDetachedWindowOptions,
  ) => { ok: boolean; reused?: boolean };
  /**
   * The serialized state this detached window boots from. Null in any other window or for a token it was not
   * opened under.
   */
  "windowing:getInitialState": (detachedStateToken: string) => string | null;
  /** Hands this detached window's latest serialized state to the main process, to boot from on a reload. */
  "windowing:replaceStoredState": (
    detachedStateToken: string,
    state: string,
  ) => { ok: boolean };
  "windowing:updateTabOwnership": (ownership: WindowingTabOwnership) => {
    ok: boolean;
    registered: boolean;
  };
  /**
   * Shows a tab another window has: that window comes to the front and gets windowing:activateTab. Not ok when no
   * other window has the tab.
   */
  "windowing:showTab": (target: WindowingTabTarget) => { ok: boolean };
  /** Leaves the drafts of chats this window gives away for the window that gets them. */
  "windowing:leaveChatDrafts": (parcels: ChatDraftParcel[]) => void;
  /** Takes over the drafts left for these chats. Each is handed out once. */
  "windowing:collectChatDrafts": (sessionIds: string[]) => ChatDraftParcel[];
  "windowing:closeDetachedWindows": () => {
    ok: boolean;
    closed: number;
    tabsByKind: WindowingTabOwnership;
  };
}

export interface WindowingIpcSyncRequests {
  /**
   * The drafts of a window that is being unloaded, when there is no time left to wait for an answer. They are given
   * away only if it closes; a reloaded window collects them itself.
   */
  "windowing:leaveChatDraftsForClose": (parcels: ChatDraftParcel[]) => void;
}

export interface WindowingIpcEvents {
  "windowing:activateTab": WindowingTabTarget;
  /** Drafts were left for these chats: the window that has one of them collects it. */
  "windowing:chatDraftsLeft": { sessionIds: string[] };
  /** Tabs of a detached window that closed, for the window that handed them over. */
  "windowing:reclaimDetachedTabs": {
    sourceClientId: string;
    tabsByKind: WindowingTabOwnership;
  };
}

export interface WindowControlIpcRequests {
  "window:minimize": () => void;
  "window:maximize": () => void;
  "window:close": () => void;
}

export interface ThemeIpcRequests {
  "themes:openCustomConfig": () => void;
  "themes:reloadCustom": () => TerminalColorScheme[];
  "themes:getCustom": () => TerminalColorScheme[];
}

export interface VersionIpcRequests {
  "version:getState": () => VersionCheckResult;
  "version:check": () => VersionCheckResult;
}

/** The skill that teaches the agents on this computer to use gyll. */
export interface GyllSkillState {
  status: "missing" | "outdated" | "current";
  /** The version this GyShell brings. */
  version: string;
  /** Left out when there is none, or it is from before there were versions. */
  installedVersion?: string;
  /** Where it is, or would be written. */
  path: string;
  /** Agents outside GyShell cannot call gyll yet, and the skill alone does not help: see `gyllSkill:installCommand`. */
  isCommandMissing: boolean;
  /** There is something to install, and the user has not declined it. */
  shouldOffer: boolean;
}

export interface GyllSkillInstallResult {
  state: GyllSkillState;
  /** Why not everything could be done. */
  error?: string;
}

export interface GyllSkillIpcRequests {
  "gyllSkill:getState": () => GyllSkillState;
  /** Writes this GyShell's skill to the `path`, unless there is a newer one. */
  "gyllSkill:install": () => GyllSkillInstallResult;
  "gyllSkill:declineOffer": () => void;
  /** Installs the gyll command for agents outside GyShell, and says in a dialog how it went. */
  "gyllSkill:installCommand": () => void;
}

export interface GyllSkillIpcEvents {
  /** The user has installed or removed the gyll command. */
  "gyllSkill:commandChanged": undefined;
}

export interface MobileWebStatus {
  running: boolean;
  port?: number;
  urls?: string[];
}

export interface MobileWebIpcRequests {
  "mobileWeb:getStatus": () => MobileWebStatus;
  "mobileWeb:start": () => MobileWebStatus;
  "mobileWeb:stop": () => { ok: boolean };
  "mobileWeb:setPort": (port: number | null) => { ok: boolean };
}

export interface MonitorIpcRequests {
  "monitor:start": (terminalId: string, intervalMs?: number) => { ok: boolean };
  "monitor:stop": (terminalId: string) => { ok: boolean };
  "monitor:subscribe": (terminalId: string) => { ok: boolean };
  "monitor:unsubscribe": (terminalId: string) => { ok: boolean };
  "monitor:snapshot": (terminalId: string) => any;
  "monitor:isMonitoring": (terminalId: string) => { monitoring: boolean };
}

export interface MonitorIpcEvents {
  "monitor:snapshot": any;
}
