import type {
  TerminalActivitySnapshot,
  TerminalConnectionStatus,
  TerminalSessionBoundary,
} from "@gyshell/shared";
import type { BackendSettings } from "./settingsIpc";

export type TerminalRecoveryReason =
  | "resume"
  | "unlock-screen"
  | "display-metrics-changed";

export interface TerminalSystemInfo {
  os: string;
  platform: string;
  release: string;
  arch: string;
  hostname: string;
  isRemote: boolean;
  shell?: string;
}

export interface TerminalRenderMetadata {
  remoteOs?: "unix" | "windows";
  windowsRelease?: string;
}

export interface TerminalSummary {
  id: string;
  title: string;
  type: ConnectionType;
  cols: number;
  rows: number;
  runtimeState?: "initializing" | "ready" | "exited";
  lastExitCode?: number;
  remoteOs?: "unix" | "windows";
  systemInfo?: TerminalSystemInfo;
  monitorIdentity?: string;
  /** Transient connection progress/failure; runtime metadata only. */
  connectionStatus?: TerminalConnectionStatus;
}

// Connection Config Types
export type ConnectionType = string;

export interface BaseConnectionConfig {
  type: ConnectionType;
  id: string;
  /** Display name for UI/agent/system prompts (required, no legacy fallback) */
  title: string;
  cols: number;
  rows: number;
}

export interface LocalConnectionConfig extends BaseConnectionConfig {
  type: "local";
  cwd?: string;
  shell?: string;
}

export interface SSHConnectionConfig extends BaseConnectionConfig {
  type: "ssh";
  /** Id of the saved connection the tab was opened from; the settings may have changed or lost that one since. */
  savedConnectionId?: string;
  host: string;
  port: number;
  username: string;
  authMethod: "password" | "privateKey";
  password?: string;
  privateKey?: string;
  privateKeyPath?: string;
  passphrase?: string;
  proxy?: BackendSettings["connections"]["proxies"][number];
  tunnels?: BackendSettings["connections"]["tunnels"][number][];
  jumpHost?: SSHConnectionConfig;
}

export interface GenericConnectionConfig extends BaseConnectionConfig {
  [key: string]: unknown;
}

export type TerminalConfig =
  | LocalConnectionConfig
  | SSHConnectionConfig
  | GenericConnectionConfig;

export interface TerminalBufferDelta extends TerminalRenderMetadata {
  data: string;
  offset: number;
}

export interface TerminalIpcRequests {
  "terminal:list": () => { terminals: TerminalSummary[] };
  "terminal:createTab": (config: TerminalConfig) => { id: string };
  "terminal:reconnect": (terminalId: string) => { id: string };
  "terminal:write": (terminalId: string, data: string) => void;
  "terminal:writePaths": (terminalId: string, paths: string[]) => void;
  "terminal:resize": (terminalId: string, cols: number, rows: number) => void;
  "terminal:kill": (terminalId: string) => void;
  "terminal:setSelection": (terminalId: string, selectionText: string) => void;
  "terminal:getBufferDelta": (
    terminalId: string,
    fromOffset: number,
  ) => TerminalBufferDelta;
  "terminal:getActivities": (terminalId: string) => {
    activities: TerminalActivitySnapshot[];
  };
  "terminal:getSessionBoundaries": (terminalId: string) => {
    boundaries: TerminalSessionBoundary[];
  };
  "terminal:attachOutputConsumer": (
    terminalId: string,
    consumerId: string,
  ) => TerminalBufferDelta & {
    runtimeGeneration?: number;
    sessionBoundaries?: TerminalSessionBoundary[];
  };
  "terminal:generateCommandDraft": (
    terminalId: string,
    prompt: string,
    profileId: string,
  ) => { command: string };
}

/** The output flow control of an attached consumer: main holds output back until the window acknowledged enough. */
export interface TerminalIpcMessages {
  "terminal:detachOutputConsumer": (
    terminalId: string,
    consumerId: string,
  ) => void;
  "terminal:acknowledgeOutput": (
    terminalId: string,
    consumerId: string,
    runtimeGeneration: number,
    outputSequence: number,
  ) => void;
  "terminal:reportOutputFailure": (
    terminalId: string,
    consumerId: string,
    runtimeGeneration: number,
    errorMessage: string,
  ) => void;
}

export interface TerminalIpcEvents {
  "terminal:data": {
    terminalId: string;
    data: string;
    offset?: number;
    outputSequence?: number;
    runtimeGeneration?: number;
  } & TerminalRenderMetadata;
  "terminal:activity": { activity: TerminalActivitySnapshot };
  "terminal:exit": { terminalId: string; code: number };
  "terminal:tabs": { terminals: TerminalSummary[] };
  "terminal:recoveryHint": { reason: TerminalRecoveryReason };
}
