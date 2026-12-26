import { ipcMain } from "electron";
import type { IpcMainEvent, IpcMainInvokeEvent, WebContents } from "electron";
import type { IpcEvents } from "./ipcContract";

/**
 * Registers the main process's side of the IPC contract (ipcContract/). Each function takes the handlers of a whole
 * group of channels, so a channel without a handler, a handler for no channel, or one with other arguments or another
 * answer does not compile. The arguments come from a window, not from the compiler: a handler still checks what it
 * must not trust.
 */

type MaybePromise<T> = T | Promise<T>;

export type IpcRequestHandlers<Requests> = {
  [Channel in keyof Requests]: Requests[Channel] extends (
    ...args: infer Args
  ) => infer Answer
    ? (event: IpcMainInvokeEvent, ...args: Args) => MaybePromise<Answer>
    : never;
};

export type IpcMessageHandlers<Messages> = {
  [Channel in keyof Messages]: Messages[Channel] extends (
    ...args: infer Args
  ) => unknown
    ? (event: IpcMainEvent, ...args: Args) => MaybePromise<void>
    : never;
};

export type IpcSyncRequestHandlers<Requests> = {
  [Channel in keyof Requests]: Requests[Channel] extends (
    ...args: infer Args
  ) => infer Answer
    ? (event: IpcMainEvent, ...args: Args) => Answer
    : never;
};

type AnyHandler = (event: any, ...args: any[]) => any;

export function registerIpcRequests<Requests>(
  handlers: IpcRequestHandlers<Requests>,
): void {
  for (const [channel, handler] of Object.entries<AnyHandler>(handlers)) {
    ipcMain.handle(channel, handler);
  }
}

export function registerIpcMessages<Messages>(
  handlers: IpcMessageHandlers<Messages>,
): void {
  for (const [channel, handler] of Object.entries<AnyHandler>(handlers)) {
    ipcMain.on(channel, handler);
  }
}

export function registerIpcSyncRequests<Requests>(
  handlers: IpcSyncRequestHandlers<Requests>,
): void {
  for (const [channel, handler] of Object.entries<AnyHandler>(handlers)) {
    ipcMain.on(channel, (event, ...args) => {
      event.returnValue = handler(event, ...args);
    });
  }
}

/** Tells one window. What every window and remote client is told goes through the gateway (`broadcastRaw`) instead. */
export function sendIpcEvent<Channel extends keyof IpcEvents>(
  window: WebContents,
  channel: Channel,
  payload: IpcEvents[Channel],
): void {
  window.send(channel, payload);
}
