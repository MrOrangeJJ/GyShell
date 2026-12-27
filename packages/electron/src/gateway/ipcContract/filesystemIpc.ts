import type { DesktopFileOpenErrorCode } from "@gyshell/shared";
import type { Acknowledgement } from "./ipcShape";

export interface FileSystemEntry {
  name: string;
  path: string;
  isDirectory: boolean;
  isSymbolicLink: boolean;
  size: number;
  mode?: string;
  modifiedAt?: string;
}

export interface FileSystemListResult {
  path: string;
  entries: FileSystemEntry[];
}

export interface ReadTextFileResult {
  path: string;
  content: string;
  size: number;
  encoding: "utf8";
}

export interface ReadBase64FileResult {
  path: string;
  contentBase64: string;
  size: number;
  mimeType: string;
}

export interface FileSystemStatResult {
  /** Absolute path after resolving `~` and cwd-relative input on the terminal's machine. */
  path: string;
  exists: boolean;
  isDirectory: boolean;
  size?: number;
  /** Last modification, in milliseconds since the epoch, when the backend reports it. */
  modifiedAt?: number;
}

/** `code` says why opening failed, for the UI to word it. */
export type DesktopFileOpenResult =
  | { ok: true }
  | { ok: false; error: string; code?: DesktopFileOpenErrorCode };

export interface FileTransferTaskSnapshot {
  id: string;
  origin: "user" | "agent";
  mode: "copy" | "move";
  sourceTerminalId: string;
  sourceTerminalName: string;
  sourceMachineIdentity: string | null;
  sourcePaths: string[];
  targetTerminalId: string;
  targetTerminalName: string;
  targetMachineIdentity: string | null;
  targetDirPath: string;
  itemNames: string[];
  conflictStrategy: "error" | "overwrite" | "rename";
  status: "queued" | "scanning" | "running" | "success" | "error" | "cancelled";
  bytesDone: number;
  totalBytes: number;
  transferredFiles: number;
  totalFiles: number;
  percent: number;
  message: string | null;
  errorMessage: string | null;
  skippedLinks?: string[];
  cancelRequested: boolean;
  createdAt: number;
  updatedAt: number;
  startedAt?: number;
  completedAt?: number;
  sessionId?: string;
  agentRunId?: string;
  toolMessageId?: string;
}

export type FileTransferMode = FileTransferTaskSnapshot["mode"];
export type FileTransferConflictStrategy =
  FileTransferTaskSnapshot["conflictStrategy"];

export interface FilesystemIpcRequests {
  "filesystem:list": (
    terminalId: string,
    dirPath?: string,
  ) => FileSystemListResult;
  "filesystem:readTextFile": (
    terminalId: string,
    filePath: string,
    options?: { maxBytes?: number },
  ) => ReadTextFileResult;
  "filesystem:readFileBase64": (
    terminalId: string,
    filePath: string,
    options?: { maxBytes?: number },
  ) => ReadBase64FileResult;
  "filesystem:stat": (
    terminalId: string,
    filePath: string,
  ) => FileSystemStatResult;
  "filesystem:openWithSystem": (
    terminalId: string,
    filePath: string,
  ) => DesktopFileOpenResult;
  "filesystem:revealInOS": (
    terminalId: string,
    filePath: string,
  ) => DesktopFileOpenResult;
  "filesystem:writeTextFile": (
    terminalId: string,
    filePath: string,
    content: string,
  ) => Acknowledgement;
  "filesystem:writeFileBase64": (
    terminalId: string,
    filePath: string,
    contentBase64: string,
    options?: { maxBytes?: number },
  ) => Acknowledgement;
  "filesystem:createDirectory": (
    terminalId: string,
    dirPath: string,
  ) => Acknowledgement;
  "filesystem:createFile": (
    terminalId: string,
    filePath: string,
  ) => Acknowledgement;
  "filesystem:deletePath": (
    terminalId: string,
    targetPath: string,
    options?: { recursive?: boolean },
  ) => Acknowledgement;
  "filesystem:renamePath": (
    terminalId: string,
    sourcePath: string,
    targetPath: string,
  ) => Acknowledgement;

  /** A transfer the window waits for (older clients); filesystem:cancelTransfer aborts it. */
  "filesystem:transferEntries": (
    sourceTerminalId: string,
    sourcePaths: string[],
    targetTerminalId: string,
    targetDirPath: string,
    options?: {
      mode?: FileTransferMode;
      transferId?: string;
      chunkSize?: number;
      overwrite?: boolean;
      conflictStrategy?: FileTransferConflictStrategy;
    },
  ) => {
    mode: FileTransferMode;
    totalBytes: number;
    transferredFiles: number;
    totalFiles: number;
  };
  "filesystem:cancelTransfer": (transferId: string) => { ok: boolean };

  /** A transfer that runs as a task of its own; filesystem:cancelTransferTask cancels it. */
  "filesystem:startTransfer": (input: {
    origin: FileTransferTaskSnapshot["origin"];
    mode?: FileTransferMode;
    sourceTerminalId: string;
    sourcePaths: string[];
    targetTerminalId: string;
    targetDirPath: string;
    transferId?: string;
    chunkSize?: number;
    overwrite?: boolean;
    conflictStrategy?: FileTransferConflictStrategy;
    requireDistinctMachine?: boolean;
    sessionId?: string;
    agentRunId?: string;
    toolMessageId?: string;
  }) => FileTransferTaskSnapshot;
  "filesystem:getTransfer": (
    transferId: string,
  ) => FileTransferTaskSnapshot | null;
  "filesystem:listTransfers": (options?: {
    includeCompleted?: boolean;
    origin?: FileTransferTaskSnapshot["origin"];
    terminalId?: string;
    sessionId?: string;
    agentRunId?: string;
  }) => FileTransferTaskSnapshot[];
  "filesystem:cancelTransferTask": (
    transferId: string,
  ) => FileTransferTaskSnapshot | null;
}

export interface FilesystemIpcEvents {
  /** The progress of a filesystem:transferEntries, to the window that waits for it. */
  "filesystem:transferProgress": {
    transferId: string;
    mode: FileTransferMode;
    sourceTerminalId: string;
    targetTerminalId: string;
    targetDirPath: string;
    sourcePaths: string[];
    bytesTransferred: number;
    totalBytes: number;
    transferredFiles: number;
    totalFiles: number;
    eof: boolean;
  };
  "filesystem:transferTaskUpdated": FileTransferTaskSnapshot;
  "filesystem:transferTaskRemoved": { transferId: string };
}
