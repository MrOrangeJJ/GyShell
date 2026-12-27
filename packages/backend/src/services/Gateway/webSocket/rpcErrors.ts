import { LinePatternError } from "../../terminal/commands/LinePattern";

import { ModelSettingsChangeRefusedError } from "@gyshell/shared";

export type WebSocketRpcErrorCode =
  | "BAD_JSON"
  | "BAD_REQUEST"
  | "NOT_FOUND"
  | "METHOD_NOT_FOUND"
  | "UNKNOWN_METHOD"
  /** Something else runs in the tab. */
  | "BUSY"
  /** The tab is not connected, or not yet. */
  | "NOT_READY"
  /** The tab can never do this. */
  | "UNSUPPORTED"
  | "INTERNAL_ERROR";

/** An error a client is sent as `{ code, message, details? }`; `details` lets it say what to do instead. */
export class WebSocketRpcError extends Error {
  constructor(
    public readonly code: WebSocketRpcErrorCode,
    message: string,
    public readonly details?: Record<string, unknown>,
  ) {
    super(message);
  }
}

export function badRequest(message: string): WebSocketRpcError {
  return new WebSocketRpcError("BAD_REQUEST", message);
}

/**
 * A refused model settings change is the client's own mistake (BAD_REQUEST); any other failure of one, such as the
 * settings not being written, stays an INTERNAL_ERROR.
 */
export function asModelSettingsRefusal(error: unknown): unknown {
  return error instanceof ModelSettingsChangeRefusedError
    ? badRequest(error.message)
    : error;
}

/** What the client is told about a failed request: anything but a WebSocketRpcError is an INTERNAL_ERROR. */
export function normalizeRpcError(error: unknown): WebSocketRpcError {
  if (error instanceof WebSocketRpcError) return error;
  if (error instanceof LinePatternError)
    return new WebSocketRpcError(
      "BAD_REQUEST",
      `The pattern cannot be used: ${error.message}`,
    );
  if (error instanceof Error)
    return new WebSocketRpcError("INTERNAL_ERROR", error.message);
  return new WebSocketRpcError(
    "INTERNAL_ERROR",
    "Unexpected websocket adapter error.",
  );
}
