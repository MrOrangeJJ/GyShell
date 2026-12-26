import type {
  ModelSettingsChange,
  TerminalActivitySnapshot,
} from "@gyshell/shared";
import type { CommandPolicyListName } from "../../CommandPolicy/CommandPolicyService";
import type { FileTransferConflictStrategy } from "../../FileSystemService";
import type {
  FileTransferTaskSnapshot,
  ListFileTransfersOptions,
  StartFileTransferInput,
} from "../../FileTransferService";
import type { ModelProfileBridge } from "../../settings/modelProfileBridge";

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
}

/** Every bridge with every method: what a runtime has to provide. */
export type CompleteWebSocketGatewayBridges = {
  [Name in keyof WebSocketGatewayBridges]-?: Required<
    NonNullable<WebSocketGatewayBridges[Name]>
  >;
};

type MaybePromise<T> = T | Promise<T>;

export interface AgentBridge {
  exportHistory?: (sessionId: string, mode: "simple" | "detailed") => unknown;
  getAllChatHistory?: () => unknown;
  loadChatSession?: (sessionId: string) => unknown;
  getUiMessages?: (sessionId: string) => unknown;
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
