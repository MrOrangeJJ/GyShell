import type { TextEdit } from "@gyshell/shared";
import type {
  RemoteCommandText,
  RemoteCommandWait,
  RemoteInput,
} from "../remoteTerminals";
import { bridgeOperation, type WebSocketOperations } from "./operation";
import { badRequest } from "./rpcErrors";
import {
  readApprovalDecision,
  readInteger,
  readOptionalBoolean,
  readOptionalInteger,
  readOptionalPattern,
  readOptionalSessionId,
  readOptionalString,
  readSessionId,
  readString,
  readStringArray,
  readText,
  withoutUndefined,
  type RpcParams,
} from "./rpcParams";
import { readStartTaskInput } from "./taskInputParams";

/** Of one answer; a client that wants more asks for the next part. */
const MAX_OUTPUT_BYTES = 1024 * 1024;
const MAX_FILE_CHUNK_BYTES = 4 * 1024 * 1024;
/** Of one request; a client that wants to wait longer asks again. */
const MAX_WAIT_MS = 10 * 60 * 1000;
const MAX_SCREEN_LINES = 5_000;
/** They are sent one after the other, and hold the tab until the last one. */
const MAX_INPUT_ITEMS = 200;
const MAX_HISTORY_ENTRIES = 1_000;

/** What clients that act on their own (the `gyll` CLI) need beyond the operations the phone uses too. */
export const remoteControlOperations = {
  "gateway:describe": bridgeOperation(
    "remoteControlBridge",
    "describeInstance",
  ),

  "terminal:describe": bridgeOperation("remoteControlBridge", "describeTabs"),
  "terminal:open": bridgeOperation("remoteControlBridge", "openTab", {
    params: (params) => [
      withoutUndefined({
        connection: readOptionalString(params, "connection"),
        title: readOptionalString(params, "title"),
        cwd: readOptionalString(params, "cwd"),
        shell: readOptionalString(params, "shell"),
      }),
    ],
  }),
  "terminal:waitReady": bridgeOperation(
    "remoteControlBridge",
    "waitForTabReady",
    {
      params: (params, { signal }) => [
        readString(params, "terminalId"),
        readWaitMs(params),
        signal,
      ],
    },
  ),
  "terminal:runCommand": bridgeOperation("remoteControlBridge", "runCommand", {
    params: (params, { signal }) => [
      readString(params, "terminalId"),
      readCommandText(params),
      {
        ...readCommandWait(params),
        intent: readOptionalString(params, "intent"),
      },
      signal,
    ],
  }),
  "terminal:waitCommand": bridgeOperation(
    "remoteControlBridge",
    "waitForCommand",
    {
      params: (params, { signal }) => [
        readString(params, "commandId"),
        readCommandWait(params),
        signal,
      ],
    },
  ),
  "terminal:readCommandOutput": bridgeOperation(
    "remoteControlBridge",
    "readCommandOutput",
    {
      params: (params) => [
        readString(params, "commandId"),
        {
          maxBytes: readMaxBytes(params),
          ...withoutUndefined({
            fromLine: readPosition(params, "fromLine", 1),
            fromByte: readPosition(params, "fromByte", 0),
            lines: readPosition(params, "lines", 1),
            tail: readPosition(params, "tail", 1),
            forward: readOptionalBoolean(params, "forward"),
            raw: readOptionalBoolean(params, "raw"),
          }),
        },
      ],
    },
  ),
  "terminal:interruptCommand": bridgeOperation(
    "remoteControlBridge",
    "interruptCommand",
    {
      params: (params, { signal }) => [
        readString(params, "terminalId"),
        readOptionalString(params, "commandId"),
        readMaxBytes(params),
        signal,
      ],
    },
  ),
  "terminal:listCommands": bridgeOperation(
    "remoteControlBridge",
    "listCommands",
    {
      params: (params) => [
        readString(params, "terminalId"),
        readInteger(params, "limit", 1, MAX_HISTORY_ENTRIES),
      ],
    },
  ),
  "terminal:sendInput": bridgeOperation("remoteControlBridge", "sendInput", {
    params: (params, { signal }) => [
      readString(params, "terminalId"),
      readInput(params),
      // Without a wait the input is only sent.
      params.waitMs === undefined
        ? undefined
        : {
            waitMs: readWaitMs(params),
            idleMs: readInteger(params, "idleMs", 1, MAX_WAIT_MS),
            maxBytes: readMaxBytes(params),
          },
      signal,
    ],
  }),
  "terminal:readScreen": bridgeOperation("remoteControlBridge", "readScreen", {
    params: (params, { signal }) => [
      readString(params, "terminalId"),
      {
        waitMs: readWaitMs(params),
        ...withoutUndefined({
          lines: readOptionalInteger(params, "lines", 1, MAX_SCREEN_LINES),
          until: readOptionalPattern(params, "until"),
          idleMs: readOptionalInteger(params, "idleMs", 1, MAX_WAIT_MS),
        }),
      },
      signal,
    ],
  }),

  "filesystem:editTextFile": bridgeOperation(
    "remoteControlBridge",
    "editTextFile",
    {
      params: (params, { signal }) => [
        readString(params, "terminalId"),
        readString(params, "filePath"),
        readTextEdits(params),
        signal,
      ],
    },
  ),
  /** Files of any size, part by part. */
  "filesystem:readFileChunk": bridgeOperation(
    "remoteControlBridge",
    "readFileChunk",
    {
      params: (params) => [
        readString(params, "terminalId"),
        readString(params, "filePath"),
        readInteger(params, "offset", 0, Number.MAX_SAFE_INTEGER),
        readInteger(params, "length", 1, MAX_FILE_CHUNK_BYTES),
      ],
    },
  ),
  /** At offset 0 the file is created or emptied first, so that an empty one can be written too. */
  "filesystem:writeFileChunk": bridgeOperation(
    "remoteControlBridge",
    "writeFileChunk",
    {
      params: (params) => [
        readString(params, "terminalId"),
        readString(params, "filePath"),
        readInteger(params, "offset", 0, Number.MAX_SAFE_INTEGER),
        readFileContent(params),
        readOptionalBoolean(params, "last") === true,
        readOptionalInteger(params, "sourceMode", 0, 0o777),
      ],
    },
  ),

  "agent:runTask": bridgeOperation("remoteControlBridge", "runAgentTask", {
    params: (params, { signal }) => [
      {
        ...withoutUndefined({
          sessionId: readOptionalSessionId(params, "sessionId"),
        }),
        input: readStartTaskInput(params),
        waitMs: readWaitMs(params),
      },
      signal,
    ],
  }),
  "agent:waitForRun": bridgeOperation(
    "remoteControlBridge",
    "waitForAgentRun",
    {
      params: (params, { signal }) => [
        readSessionId(params, "sessionId"),
        readWaitMs(params),
        signal,
      ],
    },
  ),
  "agent:listApprovals": bridgeOperation(
    "remoteControlBridge",
    "listApprovals",
  ),
  /** Unlike agent:replyCommandApproval, refuses an answer that nobody waits for any more. */
  "agent:answerApproval": bridgeOperation(
    "remoteControlBridge",
    "answerApproval",
    {
      params: (params) => [
        readString(params, "approvalId"),
        readApprovalDecision(params),
      ],
    },
  ),
} satisfies WebSocketOperations;

const readWaitMs = (params: RpcParams): number =>
  readInteger(params, "waitMs", 0, MAX_WAIT_MS);

const readMaxBytes = (params: RpcParams): number =>
  readInteger(params, "maxBytes", 4, MAX_OUTPUT_BYTES);

const readPosition = (
  params: RpcParams,
  name: string,
  min: number,
): number | undefined =>
  readOptionalInteger(params, name, min, Number.MAX_SAFE_INTEGER);

function readCommandWait(params: RpcParams): RemoteCommandWait {
  return {
    waitMs: readWaitMs(params),
    maxBytes: readMaxBytes(params),
    ...withoutUndefined({
      fromLine: readPosition(params, "fromLine", 1),
      until: readOptionalPattern(params, "until"),
    }),
  };
}

function readCommandText(params: RpcParams): RemoteCommandText {
  if (params.args === undefined)
    return { command: readString(params, "command") };
  const args = readStringArray(params, "args", "args must be string[].");
  if (args.length === 0 || params.command !== undefined) {
    throw badRequest("Provide either command or a non-empty args.");
  }
  return { args };
}

function readInput(params: RpcParams): RemoteInput[] {
  if (!Array.isArray(params.input) || params.input.length === 0) {
    throw badRequest("input must be a non-empty array.");
  }
  if (params.input.length > MAX_INPUT_ITEMS) {
    throw badRequest(`input has more than ${MAX_INPUT_ITEMS} texts and keys.`);
  }
  return params.input.map((item: unknown) => {
    const { text, key } = (item ?? {}) as { text?: unknown; key?: unknown };
    if (typeof text === "string" && key === undefined) return { text };
    if (typeof key === "string" && text === undefined) return { key };
    throw badRequest("Each input is { text } or { key }.");
  });
}

function readTextEdits(params: RpcParams): TextEdit[] {
  if (!Array.isArray(params.edits) || params.edits.length === 0) {
    throw badRequest("edits must be a non-empty array.");
  }
  return params.edits.map((edit: RpcParams) => ({
    oldText: readString(edit ?? {}, "oldText"),
    newText: readText(edit, "newText"),
    ...withoutUndefined({
      replaceAll: readOptionalBoolean(edit, "replaceAll"),
      wholeLines: readOptionalBoolean(edit, "wholeLines"),
    }),
  }));
}

function readFileContent(params: RpcParams): Buffer {
  const content = Buffer.from(readText(params, "contentBase64"), "base64");
  if (content.length > MAX_FILE_CHUNK_BYTES) {
    throw badRequest("Parameter out of range: contentBase64");
  }
  return content;
}
