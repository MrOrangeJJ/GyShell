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
  "windowing:closeDetachedWindows": () => {
    ok: boolean;
    closed: number;
    tabsByKind: WindowingTabOwnership;
  };
}

export interface WindowingIpcEvents {
  "windowing:activateTab": WindowingTabTarget;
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
