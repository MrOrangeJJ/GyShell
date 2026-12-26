/**
 * How this folder describes the IPC between GyShell's windows and its main process. Each domain file maps a channel to
 * the signature of what goes over it: `XxxIpcRequests` (the window asks and waits for the answer), `XxxIpcMessages` (the
 * window tells and does not wait), `XxxIpcSyncRequests` (the window blocks on the answer) and `XxxIpcEvents` (main tells
 * the windows; the type is the payload). One entry there is the definition of an operation: the main process does not
 * compile without its handler (../ipcRegistration.ts), nor the preload without its window.gyshell method
 * (./gyshellApi.ts), nor ../surfaces.ts until it says whether WebSocket clients have it too.
 *
 * Types only: the sandboxed preload and the web project import these files. The types of @gyshell/shared are imported;
 * the others are copies of their backend or Electron owners, because the web project compiles neither. A handler that
 * answers with its owner's type stops compiling once the copy does not fit it any more.
 */

/** The answer of a request that has nothing to tell; window.gyshell only says when it is done. */
export interface Acknowledgement {
  ok: true;
}

/** Compiles only when nothing is left in `Rest`; the error names what is. */
export type AssertNone<Rest extends never> = Rest;
