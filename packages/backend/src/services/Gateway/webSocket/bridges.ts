import type {
  AgentRunReport,
  CommandHistoryEntry,
  CommandReport,
  GatewayInstanceDescription,
  ModelSettingsChange,
  PendingApprovalDescription,
  SavedConnectionDescription,
  TerminalActivitySnapshot,
  TerminalInputReport,
  TerminalScreenReport,
  TerminalTabDescription,
  TextEdit,
  TextEditReport,
} from "@gyshell/shared";
import type { CommandPolicyListName } from "../../CommandPolicy/CommandPolicyService";
import type { FileTransferConflictStrategy } from "../../FileSystemService";
import type {
  FileTransferTaskSnapshot,
  ListFileTransfersOptions,
  StartFileTransferInput,
} from "../../FileTransferService";
import type { ModelProfileBridge } from "../../settings/modelProfileBridge";
import type {
  RemoteCommandText,
  RemoteCommandWait,
  RemoteInput,
  RemoteInputFollow,
  RemoteOutputRequest,
} from "../remoteTerminals";
import type { LinePattern } from "../../terminal/commands/LinePattern";
import type { OpenTerminalRequest } from "../openSavedTerminal";
import type { StartTaskInput } from "../types";

/**
 * What the WebSocket operations call. A gateway may leave out a bridge, or an optional method of one: the operations
 * that need it answer METHOD_NOT_FOUND. The runtimes leave out none (createWebSocketGatewayBridges).
 */
export interface WebSocketGatewayBridges {
  agentBridge?: AgentBridge;
  terminalBridge?: TerminalBridge;
  filesystemBridge?: FilesystemBridge;
  profileBridge?: ModelProfileBridge;
  systemBridge?: SystemBridge;
  skillBridge?: SkillBridge;
  memoryBridge?: MemoryBridge;
  agentSettingsBridge?: AgentSettingsBridge;
  settingsBridge?: SettingsBridge;
  commandPolicyBridge?: CommandPolicyBridge;
  toolsBridge?: ToolsBridge;
  remoteControlBridge?: RemoteControlBridge;
}

/** Every bridge with every method: what a runtime has to provide. */
export type CompleteWebSocketGatewayBridges = {
  [Name in keyof WebSocketGatewayBridges]-?: Required<
    NonNullable<WebSocketGatewayBridges[Name]>
  >;
};

type MaybePromise<T> = T | Promise<T>;

/** For clients that act on their own. A `signal` is the client's connection: it ends a wait, never the work. */
export interface RemoteControlBridge {
  describeInstance?: () => GatewayInstanceDescription;
  describeTabs?: () => {
    tabs: TerminalTabDescription[];
    savedConnections: SavedConnectionDescription[];
  };
  openTab?: (request: OpenTerminalRequest) => Promise<TerminalTabDescription>;
  waitForTabReady?: (
    terminalId: string,
    waitMs: number,
    signal: AbortSignal,
  ) => Promise<TerminalTabDescription>;
  runCommand?: (
    terminalId: string,
    text: RemoteCommandText,
    wait: RemoteCommandWait & { intent?: string },
    signal: AbortSignal,
  ) => Promise<CommandReport>;
  waitForCommand?: (
    commandId: string,
    wait: RemoteCommandWait,
    signal: AbortSignal,
  ) => Promise<CommandReport>;
  readCommandOutput?: (
    commandId: string,
    request: RemoteOutputRequest,
  ) => CommandReport;
  interruptCommand?: (
    terminalId: string,
    commandId: string | undefined,
    maxBytes: number,
    signal: AbortSignal,
  ) => Promise<{
    interrupted: boolean;
    tab: TerminalTabDescription;
    report?: CommandReport;
  }>;
  listCommands?: (
    terminalId: string,
    limit: number,
  ) => { commands: CommandHistoryEntry[] };
  sendInput?: (
    terminalId: string,
    input: readonly RemoteInput[],
    follow: RemoteInputFollow | undefined,
    signal: AbortSignal,
  ) => Promise<TerminalInputReport>;
  readScreen?: (
    terminalId: string,
    request: {
      lines?: number;
      waitMs: number;
      until?: LinePattern;
      idleMs?: number;
    },
    signal: AbortSignal,
  ) => Promise<TerminalScreenReport>;
  editTextFile?: (
    terminalId: string,
    filePath: string,
    edits: readonly TextEdit[],
    signal: AbortSignal,
  ) => Promise<TextEditReport>;
  readFileChunk?: (
    terminalId: string,
    filePath: string,
    offset: number,
    length: number,
  ) => Promise<{
    contentBase64: string;
    nextOffset: number;
    totalSize: number;
    eof: boolean;
  }>;
  writeFileChunk?: (
    terminalId: string,
    filePath: string,
    offset: number,
    content: Buffer,
    last: boolean,
    sourceMode?: number,
  ) => Promise<{ nextOffset: number }>;
  runAgentTask?: (
    request: { sessionId?: string; input: StartTaskInput; waitMs: number },
    signal: AbortSignal,
  ) => Promise<AgentRunReport>;
  waitForAgentRun?: (
    sessionId: string,
    waitMs: number,
    signal: AbortSignal,
  ) => Promise<AgentRunReport>;
  listApprovals?: () => { approvals: PendingApprovalDescription[] };
  answerApproval?: (
    approvalId: string,
    decision: "allow" | "deny",
  ) => PendingApprovalDescription;
}

export interface AgentBridge {
  exportHistory?: (sessionId: string, mode: "simple" | "detailed") => unknown;
  getAllChatHistory?: () => unknown;
  loadChatSession?: (sessionId: string) => unknown;
  getUiMessages?: (sessionId: string) => unknown;
  getFullUiMessages?: (sessionId: string, messageIds: string[]) => unknown;
}

export interface TerminalBridge {
  listTerminals: () => Array<{ id: string; title: string; type: string }>;
  createTab?: (config: Record<string, any>) => MaybePromise<{ id: string }>;
  write?: (terminalId: string, data: string) => MaybePromise<void>;
  writePaths?: (terminalId: string, paths: string[]) => MaybePromise<void>;
  resize?: (
    terminalId: string,
    cols: number,
    rows: number,
  ) => MaybePromise<void>;
  kill?: (terminalId: string) => MaybePromise<void>;
  reconnect?: (terminalId: string) => MaybePromise<{ id: string }>;
  setSelection?: (
    terminalId: string,
    selectionText: string,
  ) => MaybePromise<void>;
  getBufferDelta?: (
    terminalId: string,
    fromOffset: number,
  ) => MaybePromise<{
    data: string;
    offset: number;
    remoteOs?: "unix" | "windows";
    windowsRelease?: string;
  }>;
  getActivities?: (
    terminalId: string,
  ) => MaybePromise<{ activities: TerminalActivitySnapshot[] }>;
  generateCommandDraft?: (
    terminalId: string,
    prompt: string,
    profileId: string,
  ) => MaybePromise<{ command: string }>;
}

export interface FilesystemBridge {
  listDirectory?: (
    terminalId: string,
    dirPath?: string,
  ) => MaybePromise<{ path: string; entries: Array<Record<string, any>> }>;
  readTextFile?: (
    terminalId: string,
    filePath: string,
    options?: { maxBytes?: number },
  ) => MaybePromise<{
    path: string;
    content: string;
    size: number;
    encoding: "utf8";
  }>;
  readFileBase64?: (
    terminalId: string,
    filePath: string,
    options?: { maxBytes?: number },
  ) => MaybePromise<{
    path: string;
    contentBase64: string;
    size: number;
    mimeType: string;
  }>;
  statPath?: (
    terminalId: string,
    filePath: string,
  ) => MaybePromise<{
    path: string;
    exists: boolean;
    isDirectory: boolean;
    isSpecial?: boolean;
    isSymbolicLink?: boolean;
    mode?: number;
    size?: number;
  }>;
  writeTextFile?: (
    terminalId: string,
    filePath: string,
    content: string,
  ) => MaybePromise<void>;
  writeFileBase64?: (
    terminalId: string,
    filePath: string,
    contentBase64: string,
    options?: { maxBytes?: number },
  ) => MaybePromise<void>;
  transferEntries?: (
    sourceTerminalId: string,
    sourcePaths: string[],
    targetTerminalId: string,
    targetDirPath: string,
    options?: {
      mode?: "copy" | "move";
      transferId?: string;
      chunkSize?: number;
      overwrite?: boolean;
      conflictStrategy?: FileTransferConflictStrategy;
    },
  ) => MaybePromise<{
    mode: "copy" | "move";
    totalBytes: number;
    transferredFiles: number;
    totalFiles: number;
  }>;
  startTransfer?: (
    input: StartFileTransferInput,
  ) => MaybePromise<FileTransferTaskSnapshot>;
  getTransfer?: (
    transferId: string,
  ) => MaybePromise<FileTransferTaskSnapshot | null>;
  listTransfers?: (
    options?: ListFileTransfersOptions,
  ) => MaybePromise<FileTransferTaskSnapshot[]>;
  /** Both cancel methods cancel a task of startTransfer; a bridge may have only one of them. */
  cancelTransfer?: (
    transferId: string,
  ) => MaybePromise<FileTransferTaskSnapshot | null>;
  cancelTransferTask?: (
    transferId: string,
  ) => MaybePromise<FileTransferTaskSnapshot | null>;
  createDirectory?: (terminalId: string, dirPath: string) => MaybePromise<void>;
  createFile?: (terminalId: string, filePath: string) => MaybePromise<void>;
  deletePath?: (
    terminalId: string,
    targetPath: string,
    options?: { recursive?: boolean },
  ) => MaybePromise<void>;
  renamePath?: (
    terminalId: string,
    sourcePath: string,
    targetPath: string,
  ) => MaybePromise<void>;
}

export interface SystemBridge {
  saveImageAttachment?: (payload: {
    dataBase64: string;
    fileName?: string;
    mimeType?: string;
    previewDataUrl?: string;
  }) => unknown;
}

export interface SkillStatus {
  name: string;
  description?: string;
  enabled: boolean;
}

export interface SkillBridge {
  reload?: () => unknown;
  getAll?: () => unknown;
  getEnabled?: () => unknown;
  create?: () => unknown;
  delete?: (fileName: string) => unknown;
  listSkills: () => MaybePromise<SkillStatus[]>;
  setSkillEnabled?: (
    name: string,
    enabled: boolean,
  ) => MaybePromise<SkillStatus[]>;
}

export interface MemoryBridge {
  get?: () => MaybePromise<{ filePath: string; content: string }>;
  setContent?: (
    content: string,
  ) => MaybePromise<{ filePath: string; content: string }>;
}

export interface AgentSettingsBridge {
  get?: () => unknown;
  saveCurrent?: () => unknown;
  apply?: (
    profileId: string,
    acknowledgedExperimentalToolNames: string[],
  ) => unknown;
  overwrite?: (profileId: string) => unknown;
  delete?: (profileId: string) => unknown;
}

export interface SettingsBridge {
  getSettings?: () => unknown;
  setSettings?: (settings: Record<string, any>) => unknown;
  changeModels?: (change: ModelSettingsChange) => unknown;
}

export interface CommandPolicyBridge {
  getLists?: () => unknown;
  addRule?: (listName: CommandPolicyListName, rule: string) => unknown;
  deleteRule?: (listName: CommandPolicyListName, rule: string) => unknown;
}

export interface ToolsBridge {
  reloadMcp?: () => unknown;
  getMcp?: () => unknown;
  setMcpEnabled?: (name: string, enabled: boolean) => unknown;
  getBuiltIn?: () => unknown;
  setBuiltInEnabled?: (
    name: string,
    enabled: boolean,
    acknowledgedExperimentalToolNames: string[],
  ) => unknown;
}
