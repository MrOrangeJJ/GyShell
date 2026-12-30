import type { WebSocketRpcMethod } from "../../../backend/src/services/Gateway/webSocket/operations";
import type {
  GatewayIpcRequests,
  IpcMessages,
  IpcRequests,
  IpcSyncRequests,
} from "./ipcContract";
import type { AssertNone } from "./ipcContract/ipcShape";

/**
 * GyShell's gateway has two surfaces: the IPC of its own windows (ipcContract/, answered by ipcHandlers/) and the
 * WebSocket of remote clients, the phone and the CLI (backend services/Gateway/webSocket/, answered through
 * webSocketBridges.ts). An operation both have is named the same on both. This file says which have only one, and
 * where the two do the same operation differently on purpose. It holds types only, and does not compile while an
 * operation is on one surface without being listed here: forgetting the other surface is a decision made here.
 */

/** Everything a window can ask of the main process or tell it. */
type WindowOperation =
  | keyof IpcRequests
  | keyof IpcMessages
  | keyof IpcSyncRequests;

/** Operations only a window has. */
type WindowOnlyOperation =
  // the windows themselves, and what the main process does before the gateway is up
  | Exclude<keyof IpcRequests, keyof GatewayIpcRequests>
  // the transcript as a window pages, searches and copies it; remote clients read whole sessions
  | "agent:loadChatRuntimeSession"
  | "agent:getUiMessagePage"
  | "agent:getUiMessageGeometry"
  | "agent:searchUiMessages"
  | "agent:formatMessagesMarkdown"
  | "session:metadata"
  // a view that takes part in the output flow control; remote clients poll terminal:getBufferDelta
  | "terminal:attachOutputConsumer"
  | "terminal:detachOutputConsumer"
  | "terminal:acknowledgeOutput"
  | "terminal:reportOutputFailure"
  | "terminal:getSessionBoundaries"
  // opens something on the user's desktop
  | "filesystem:openWithSystem"
  | "filesystem:revealInOS"
  | "skills:openFolder"
  | "skills:openFile"
  | "memory:openFile"
  | "settings:openCommandPolicyFile"
  | "tools:openMcpConfig"
  | "themes:openCustomConfig"
  | "system:openExternal"
  | "system:startFileDrag"
  // a remote client must not open or close the gateway, or hand out access to it
  | "settings:setWsGatewayAccess"
  | "settings:setWsGatewayConfig"
  | "access-tokens:list"
  | "access-tokens:create"
  | "access-tokens:delete"
  | "mobileWeb:getStatus"
  | "mobileWeb:start"
  | "mobileWeb:stop"
  | "mobileWeb:setPort"
  // the last save of a window that is closing, which cannot wait for an answer
  | "settings:setSync"
  // the last drafts of a window that closes
  | "windowing:leaveChatDraftsForClose"
  // the desktop app's own looks, updates and image loading
  | "ui-settings:get"
  | "ui-settings:set"
  | "themes:reloadCustom"
  | "themes:getCustom"
  | "version:getState"
  | "version:check"
  | "system:fetchRemoteImage"
  // writes into the home folder of the desktop's user
  | "gyllSkill:getState"
  | "gyllSkill:install"
  | "gyllSkill:declineOffer"
  | "gyllSkill:installCommand"
  // unused leftovers
  | "memory:list"
  | "memory:setRule";

/** Methods only a remote client has. */
type RemoteOnlyMethod =
  // a window makes its own session ids and registers them (agent:registerSession)
  | "gateway:createSession"
  | "gateway:ping"
  // answered when the task is dispatched, where agent:startTask is answered when it ended
  | "agent:startTaskAsync"
  // a window reads the skills and their switches from skills:getAll and the settings
  | "skills:list"
  // a window reads and changes the profiles as part of the settings (settings:changeModels)
  | "models:getProfiles"
  | "models:setActiveProfile"
  | "models:setProfileEffort"
  // for clients that act on their own (the gyll CLI): one bounded answer instead of a stream to watch, and waits that
  // end with the connection. A window shows the terminal and the chat themselves
  | "gateway:describe"
  | "terminal:describe"
  | "terminal:open"
  | "terminal:waitReady"
  | "terminal:runCommand"
  | "terminal:waitCommand"
  | "terminal:readCommandOutput"
  | "terminal:interruptCommand"
  | "terminal:listCommands"
  | "terminal:sendInput"
  | "terminal:readScreen"
  | "filesystem:editTextFile"
  | "filesystem:readFileChunk"
  | "filesystem:writeFileChunk"
  | "agent:runTask"
  | "agent:waitForRun"
  | "agent:listApprovals"
  | "agent:answerApproval";

type SharedOperation = WindowOperation & WebSocketRpcMethod;

/**
 * What a remote client gets otherwise than a window, operation by operation. For all of them: a remote client's
 * parameters are checked and refused with an error code, a window's are the preload's and taken as they are; and an
 * operation without a result answers a remote client `{ ok: true }`, and a window nothing.
 */
export interface DeliberateDifferences {
  "terminal:list": "a window is told remoteOs and systemInfo too";
  "terminal:createTab": "a window sends the whole config; a remote client's is completed (id, title, size)";
  "terminal:write": OpenTerminalOnly;
  "terminal:writePaths": OpenTerminalOnly;
  "terminal:resize": OpenTerminalOnly;
  "terminal:setSelection": OpenTerminalOnly;
  "terminal:getBufferDelta": OpenTerminalOnly;
  "terminal:getActivities": OpenTerminalOnly;
  "terminal:kill": [
    OpenTerminalOnly,
    "a remote client cannot close the last tab",
  ];
  "filesystem:startTransfer": "only a window's transfer may go directly between two SSH hosts";
  "filesystem:transferEntries": "a window is sent the progress and can abort it";
  "filesystem:cancelTransfer": "a window aborts its filesystem:transferEntries; a remote client cancels a task";
  "filesystem:writeTextFile": NoEmptyContent;
  "filesystem:writeFileBase64": NoEmptyContent;
  "agent:exportHistory": "a window's user picks a file; a remote client is answered with the export";
  "settings:set": [AnswersWithSettings, "only a window can change gateway.ws"];
  "settings:changeModels": AnswersWithSettings;
  "memory:setContent": "a window's content is made a string; a remote client's must be one";
  "agentSettings:saveCurrent": RefreshesAgentFirst;
  "agentSettings:apply": RefreshesAgentFirst;
  "agentSettings:overwrite": RefreshesAgentFirst;
  "agentSettings:delete": RefreshesAgentFirst;
  "skills:setEnabled": "a remote client is answered with { skills }";
  "gateway:isSameMachine": "a window always is; a remote client is when it connects from a loopback address";
}

type OpenTerminalOnly =
  "a remote client is refused for a terminal that is not open; a window is not (its resize may come first)";
type NoEmptyContent =
  "a remote client cannot write an empty file; it has filesystem:createFile";
type AnswersWithSettings =
  "a window is answered with nothing; a remote client with the stored settings";
type RefreshesAgentFirst =
  "a window's change also hands the agent the settings again before the broadcasts";

/** The checks. Each names the operations that still have to be placed above, or are placed wrongly. */
export type UnplacedOperations = AssertNone<
  | Exclude<WindowOperation, WebSocketRpcMethod | WindowOnlyOperation>
  | Exclude<WebSocketRpcMethod, WindowOperation | RemoteOnlyMethod>
>;
export type StalePlacements = AssertNone<
  | Exclude<WindowOnlyOperation, WindowOperation>
  | Extract<WindowOnlyOperation, WebSocketRpcMethod>
  | Exclude<RemoteOnlyMethod, WebSocketRpcMethod>
  | Extract<RemoteOnlyMethod, WindowOperation>
  | Exclude<keyof DeliberateDifferences, SharedOperation>
>;
