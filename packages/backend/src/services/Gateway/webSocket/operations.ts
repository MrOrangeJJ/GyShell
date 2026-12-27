import { filesystemOperations } from "./filesystemOperations";
import type { WebSocketOperation } from "./operation";
import { remoteControlOperations } from "./remoteControlOperations";
import { sessionOperations } from "./sessionOperations";
import { settingsOperations } from "./settingsOperations";
import { terminalOperations } from "./terminalOperations";
import { toolingOperations } from "./toolingOperations";

/** Every method a WebSocket client can call. */
export const webSocketOperations = {
  ...sessionOperations,
  ...terminalOperations,
  ...filesystemOperations,
  ...settingsOperations,
  ...toolingOperations,
  ...remoteControlOperations,
};

export type WebSocketRpcMethod = keyof typeof webSocketOperations;

export function findWebSocketOperation(
  method: string,
): WebSocketOperation | undefined {
  return Object.prototype.hasOwnProperty.call(webSocketOperations, method)
    ? webSocketOperations[method as WebSocketRpcMethod]
    : undefined;
}
