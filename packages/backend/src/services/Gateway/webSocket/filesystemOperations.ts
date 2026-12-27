import type { FilesystemBridge } from "./bridges";
import {
  acknowledged,
  bridgeOperation,
  unavailable,
  type WebSocketOperation,
  type WebSocketOperations,
} from "./operation";
import {
  readOptionalBoolean,
  readOptionalConflictStrategy,
  readOptionalPositiveInteger,
  readOptionalSessionId,
  readOptionalString,
  readOptionalTransferMode,
  readOptionalTransferOrigin,
  readString,
  readStringArray,
  withoutUndefined,
  type RpcParams,
} from "./rpcParams";

type BridgeParams<Method extends keyof FilesystemBridge> = Parameters<
  NonNullable<FilesystemBridge[Method]>
>;

/** Both cancel methods cancel a task of filesystem:startTransfer, through whichever of the two the bridge has. */
const cancelTransferTask: WebSocketOperation = async (
  params,
  { method, bridges },
) => {
  const bridge = bridges.filesystemBridge;
  const cancel = bridge?.cancelTransferTask || bridge?.cancelTransfer;
  if (!cancel) {
    throw unavailable(method);
  }
  const transferId = readString(params, "transferId");
  return await cancel(transferId);
};

export const filesystemOperations = {
  "filesystem:list": bridgeOperation("filesystemBridge", "listDirectory", {
    params: (params) => [
      readString(params, "terminalId"),
      params.dirPath === null
        ? undefined
        : readOptionalString(params, "dirPath"),
    ],
  }),
  "filesystem:readTextFile": bridgeOperation(
    "filesystemBridge",
    "readTextFile",
    {
      params: (params) => [
        readString(params, "terminalId"),
        readString(params, "filePath"),
        readMaxBytesOption(params),
      ],
    },
  ),
  "filesystem:readFileBase64": bridgeOperation(
    "filesystemBridge",
    "readFileBase64",
    {
      params: (params) => [
        readString(params, "terminalId"),
        readString(params, "filePath"),
        readMaxBytesOption(params),
      ],
    },
  ),
  "filesystem:stat": bridgeOperation("filesystemBridge", "statPath", {
    params: (params) => [
      readString(params, "terminalId"),
      readString(params, "filePath"),
    ],
  }),
  "filesystem:writeTextFile": bridgeOperation(
    "filesystemBridge",
    "writeTextFile",
    {
      params: (params) => [
        readString(params, "terminalId"),
        readString(params, "filePath"),
        readString(params, "content"),
      ],
      answer: acknowledged,
    },
  ),
  "filesystem:writeFileBase64": bridgeOperation(
    "filesystemBridge",
    "writeFileBase64",
    {
      params: (params) => [
        readString(params, "terminalId"),
        readString(params, "filePath"),
        readString(params, "contentBase64"),
        readMaxBytesOption(params),
      ],
      answer: acknowledged,
    },
  ),
  "filesystem:transferEntries": bridgeOperation(
    "filesystemBridge",
    "transferEntries",
    { params: readTransferEntriesParams },
  ),
  "filesystem:startTransfer": bridgeOperation(
    "filesystemBridge",
    "startTransfer",
    { params: readStartTransferParams },
  ),
  "filesystem:getTransfer": bridgeOperation("filesystemBridge", "getTransfer", {
    params: (params) => [readString(params, "transferId")],
  }),
  "filesystem:listTransfers": bridgeOperation(
    "filesystemBridge",
    "listTransfers",
    {
      params: (params) => [
        withoutUndefined({
          includeCompleted: readOptionalBoolean(params, "includeCompleted"),
          origin: readOptionalTransferOrigin(params),
          terminalId: readOptionalString(params, "terminalId"),
          sessionId: readOptionalSessionId(params, "sessionId"),
          agentRunId: readOptionalString(params, "agentRunId"),
        }),
      ],
    },
  ),
  "filesystem:cancelTransfer": cancelTransferTask,
  "filesystem:cancelTransferTask": cancelTransferTask,
  "filesystem:createDirectory": bridgeOperation(
    "filesystemBridge",
    "createDirectory",
    {
      params: (params) => [
        readString(params, "terminalId"),
        readString(params, "dirPath"),
      ],
      answer: acknowledged,
    },
  ),
  "filesystem:createFile": bridgeOperation("filesystemBridge", "createFile", {
    params: (params) => [
      readString(params, "terminalId"),
      readString(params, "filePath"),
    ],
    answer: acknowledged,
  }),
  "filesystem:deletePath": bridgeOperation("filesystemBridge", "deletePath", {
    params: (params) => {
      const terminalId = readString(params, "terminalId");
      const targetPath = readString(params, "targetPath");
      const recursive = readOptionalBoolean(params, "recursive");
      return [
        terminalId,
        targetPath,
        recursive === undefined ? undefined : { recursive },
      ];
    },
    answer: acknowledged,
  }),
  "filesystem:renamePath": bridgeOperation("filesystemBridge", "renamePath", {
    params: (params) => [
      readString(params, "terminalId"),
      readString(params, "sourcePath"),
      readString(params, "targetPath"),
    ],
    answer: acknowledged,
  }),
} satisfies WebSocketOperations;

function readMaxBytesOption(
  params: RpcParams,
): { maxBytes: number } | undefined {
  const maxBytes = readOptionalPositiveInteger(params, "maxBytes");
  return maxBytes ? { maxBytes } : undefined;
}

function readTransferEndpoints(params: RpcParams) {
  return {
    sourceTerminalId: readString(params, "sourceTerminalId"),
    targetTerminalId: readString(params, "targetTerminalId"),
    targetDirPath: readString(params, "targetDirPath"),
    sourcePaths: readStringArray(
      params,
      "sourcePaths",
      "sourcePaths must be string[].",
    ),
  };
}

function readTransferEntriesParams(
  params: RpcParams,
): BridgeParams<"transferEntries"> {
  const { sourceTerminalId, sourcePaths, targetTerminalId, targetDirPath } =
    readTransferEndpoints(params);
  return [
    sourceTerminalId,
    sourcePaths,
    targetTerminalId,
    targetDirPath,
    withoutUndefined({
      mode: readOptionalTransferMode(params),
      transferId: readOptionalString(params, "transferId"),
      overwrite: readOptionalBoolean(params, "overwrite"),
      conflictStrategy: readOptionalConflictStrategy(params),
      chunkSize: readOptionalPositiveInteger(params, "chunkSize"),
    }),
  ];
}

function readStartTransferParams(
  params: RpcParams,
): BridgeParams<"startTransfer"> {
  const { sourceTerminalId, sourcePaths, targetTerminalId, targetDirPath } =
    readTransferEndpoints(params);
  return [
    {
      origin: readOptionalTransferOrigin(params) ?? "user",
      sourceTerminalId,
      sourcePaths,
      targetTerminalId,
      targetDirPath,
      ...withoutUndefined({
        mode: readOptionalTransferMode(params),
        targetName: readOptionalString(params, "targetName"),
        transferId: readOptionalString(params, "transferId"),
        overwrite: readOptionalBoolean(params, "overwrite"),
        requireDistinctMachine: readOptionalBoolean(
          params,
          "requireDistinctMachine",
        ),
        conflictStrategy: readOptionalConflictStrategy(params),
        chunkSize: readOptionalPositiveInteger(params, "chunkSize"),
        sessionId: readOptionalSessionId(params, "sessionId"),
        agentRunId: readOptionalString(params, "agentRunId"),
        toolMessageId: readOptionalString(params, "toolMessageId"),
      }),
    },
  ];
}
