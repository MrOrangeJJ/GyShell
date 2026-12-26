import type { AgentHelpers } from "../AgentHelper/helpers";
import type { RetryCapableHelpers } from "../AgentHelper/utils/model_messages";

/** Publishes an agent event of a session (the gateway records it in the UI history and forwards it). */
export type AgentEventSink = Pick<AgentHelpers, "sendEvent">;

/** Runs the transport retries of a model call. */
export type ModelCallRetrier = RetryCapableHelpers;

export function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) {
    throw new Error("AbortError");
  }
}
