import {
  contextBridge,
  ipcRenderer,
  webUtils,
  type IpcRendererEvent,
} from "electron";
import { subscribeToElectronGatewayAgentEvents } from "../../../../packages/electron/src/gateway/electronGatewayEventAdmission";
import type {
  IpcEvents,
  IpcMessages,
  IpcRequests,
  IpcSyncRequests,
} from "../../../../packages/electron/src/gateway/ipcContract";
import type { AgentEvent } from "../../../../packages/electron/src/gateway/ipcContract/agentIpc";
import type {
  GyShellAPI,
  RendererAnswer,
} from "../../../../packages/electron/src/gateway/ipcContract/gyshellApi";

export type { GyShellAPI };
export type {
  DesktopFileOpenResult,
  FileSystemEntry,
  FileSystemListResult,
  FileSystemStatResult,
  FileTransferTaskSnapshot,
  ReadBase64FileResult,
  ReadTextFileResult,
} from "../../../../packages/electron/src/gateway/ipcContract/filesystemIpc";
export type { RemoteImageFetchResult } from "../../../../packages/electron/src/gateway/ipcContract/desktopIpc";
export type {
  BaseConnectionConfig,
  ConnectionType,
  GenericConnectionConfig,
  LocalConnectionConfig,
  SSHConnectionConfig,
  TerminalConfig,
} from "../../../../packages/electron/src/gateway/ipcContract/terminalIpc";

/** Asks the main process and waits for its answer. */
const invoke = <Channel extends keyof IpcRequests>(
  channel: Channel,
  ...args: Parameters<IpcRequests[Channel]>
): Promise<RendererAnswer<Channel>> => ipcRenderer.invoke(channel, ...args);

/** Tells the main process, without an answer. */
const send = <Channel extends keyof IpcMessages>(
  channel: Channel,
  ...args: Parameters<IpcMessages[Channel]>
): void => ipcRenderer.send(channel, ...args);

/** Asks the main process and blocks the window until it answered. */
const sendSync = <Channel extends keyof IpcSyncRequests>(
  channel: Channel,
  ...args: Parameters<IpcSyncRequests[Channel]>
): ReturnType<IpcSyncRequests[Channel]> =>
  ipcRenderer.sendSync(channel, ...args);

/** Calls back with each event of the channel, until the returned function is called. */
const subscribe = <Channel extends keyof IpcEvents>(
  channel: Channel,
  callback: (payload: IpcEvents[Channel]) => void,
): (() => void) => {
  const handler = (_: IpcRendererEvent, payload: IpcEvents[Channel]) =>
    callback(payload);
  ipcRenderer.on(channel, handler);
  return () => ipcRenderer.off(channel, handler);
};

const api: GyShellAPI = {
  system: {
    platform: process.platform,
    getMacOSFullDiskAccessState: () =>
      invoke("system:getMacOSFullDiskAccessState"),
    openMacOSFullDiskAccessSettings: () =>
      invoke("system:openMacOSFullDiskAccessSettings"),
    openExternal: (url: string) => invoke("system:openExternal", url),
    fetchRemoteImage: (url: string) => invoke("system:fetchRemoteImage", url),
    saveImageAttachment: (payload) =>
      invoke("system:saveImageAttachment", payload),
    getPathForFile: (file: File) => {
      try {
        return webUtils.getPathForFile(file);
      } catch {
        return "";
      }
    },
    startFileDrag: (filePaths: string[]) => {
      const paths = Array.isArray(filePaths)
        ? filePaths.filter(
            (path): path is string =>
              typeof path === "string" && path.length > 0,
          )
        : [];
      if (paths.length === 0) return;
      send("system:startFileDrag", paths);
    },
  },
  gateway: {
    isSameMachine: () => invoke("gateway:isSameMachine"),
  },
  historyMigration: {
    getState: () => invoke("historyMigration:getState"),
    waitUntilSettled: () => invoke("historyMigration:waitUntilSettled"),
    onStateChanged: (callback) => subscribe("historyMigration:state", callback),
  },
  windowing: {
    openDetached: (detachedStateToken, sourceClientId, initialState, options) =>
      invoke(
        "windowing:openDetached",
        detachedStateToken,
        sourceClientId,
        initialState,
        options,
      ),
    getInitialState: (detachedStateToken) =>
      invoke("windowing:getInitialState", detachedStateToken),
    replaceStoredState: (detachedStateToken, state) =>
      invoke("windowing:replaceStoredState", detachedStateToken, state),
    updateTabOwnership: (ownership) =>
      invoke("windowing:updateTabOwnership", ownership),
    showTab: (target) => invoke("windowing:showTab", target),
    leaveChatDrafts: (parcels) => invoke("windowing:leaveChatDrafts", parcels),
    leaveChatDraftsForClose: (parcels) =>
      sendSync("windowing:leaveChatDraftsForClose", parcels),
    collectChatDrafts: (sessionIds) =>
      invoke("windowing:collectChatDrafts", sessionIds),
    onChatDraftsLeft: (callback) =>
      subscribe("windowing:chatDraftsLeft", callback),
    closeDetachedWindows: () => invoke("windowing:closeDetachedWindows"),
    onActivateTab: (callback) => subscribe("windowing:activateTab", callback),
    onReclaimDetachedTabs: (callback) =>
      subscribe("windowing:reclaimDetachedTabs", callback),
  },
  windowControls: {
    minimize: () => invoke("window:minimize"),
    maximize: () => invoke("window:maximize"),
    close: () => invoke("window:close"),
  },
  settings: {
    get: () => invoke("settings:get"),
    set: (settings) => invoke("settings:set", settings),
    changeModels: (change) => invoke("settings:changeModels", change),
    setSync: (settings) => {
      const result = sendSync("settings:setSync", settings);
      if (result?.ok === false) {
        throw new Error(result.error || "Failed to persist settings.");
      }
    },
    setWsGatewayAccess: (access) =>
      invoke("settings:setWsGatewayAccess", access),
    setWsGatewayConfig: (ws) => invoke("settings:setWsGatewayConfig", ws),
    openCommandPolicyFile: () => invoke("settings:openCommandPolicyFile"),
    getCommandPolicyLists: () => invoke("settings:getCommandPolicyLists"),
    onUpdated: (callback) => subscribe("settings:updated", callback),
    onCommandPolicyListsUpdated: (callback) =>
      subscribe("settings:commandPolicyListsUpdated", callback),
    addCommandPolicyRule: (listName, rule) =>
      invoke("settings:addCommandPolicyRule", listName, rule),
    deleteCommandPolicyRule: (listName, rule) =>
      invoke("settings:deleteCommandPolicyRule", listName, rule),
  },
  accessTokens: {
    list: () => invoke("access-tokens:list"),
    create: (name: string) => invoke("access-tokens:create", name),
    delete: (id: string) => invoke("access-tokens:delete", id),
  },
  uiSettings: {
    get: () => invoke("ui-settings:get"),
    set: (settings) => invoke("ui-settings:set", settings),
  },

  terminal: {
    list: () => invoke("terminal:list"),
    createTab: (config) => invoke("terminal:createTab", config),
    reconnect: (terminalId) => invoke("terminal:reconnect", terminalId),
    write: (terminalId, data) => invoke("terminal:write", terminalId, data),
    writePaths: (terminalId, paths) =>
      invoke("terminal:writePaths", terminalId, paths),
    resize: (terminalId, cols, rows) =>
      invoke("terminal:resize", terminalId, cols, rows),
    kill: (terminalId) => invoke("terminal:kill", terminalId),
    setSelection: (terminalId, selectionText) =>
      invoke("terminal:setSelection", terminalId, selectionText),
    getBufferDelta: (terminalId, fromOffset) =>
      invoke("terminal:getBufferDelta", terminalId, fromOffset),
    getActivities: (terminalId) => invoke("terminal:getActivities", terminalId),
    getSessionBoundaries: (terminalId) =>
      invoke("terminal:getSessionBoundaries", terminalId),
    attachOutputConsumer: (terminalId, consumerId) =>
      invoke("terminal:attachOutputConsumer", terminalId, consumerId),
    detachOutputConsumer: (terminalId, consumerId) =>
      send("terminal:detachOutputConsumer", terminalId, consumerId),
    acknowledgeOutput: (
      terminalId,
      consumerId,
      runtimeGeneration,
      outputSequence,
    ) =>
      send(
        "terminal:acknowledgeOutput",
        terminalId,
        consumerId,
        runtimeGeneration,
        outputSequence,
      ),
    reportOutputFailure: (
      terminalId,
      consumerId,
      runtimeGeneration,
      errorMessage,
    ) =>
      send(
        "terminal:reportOutputFailure",
        terminalId,
        consumerId,
        runtimeGeneration,
        errorMessage,
      ),
    generateCommandDraft: (terminalId, prompt, profileId) =>
      invoke("terminal:generateCommandDraft", terminalId, prompt, profileId),
    onData: (callback) => subscribe("terminal:data", callback),
    onActivity: (callback) => subscribe("terminal:activity", callback),
    onExit: (callback) => subscribe("terminal:exit", callback),
    onTabsUpdated: (callback) => subscribe("terminal:tabs", callback),
    onRecoveryHint: (callback) => subscribe("terminal:recoveryHint", callback),
  },

  filesystem: {
    list: (terminalId, dirPath) =>
      invoke("filesystem:list", terminalId, dirPath),
    readTextFile: (terminalId, filePath, options) =>
      invoke("filesystem:readTextFile", terminalId, filePath, options),
    readFileBase64: (terminalId, filePath, options) =>
      invoke("filesystem:readFileBase64", terminalId, filePath, options),
    stat: (terminalId, filePath) =>
      invoke("filesystem:stat", terminalId, filePath),
    openWithSystem: (terminalId, filePath) =>
      invoke("filesystem:openWithSystem", terminalId, filePath),
    revealInOS: (terminalId, filePath) =>
      invoke("filesystem:revealInOS", terminalId, filePath),
    writeTextFile: (terminalId, filePath, content) =>
      invoke("filesystem:writeTextFile", terminalId, filePath, content),
    writeFileBase64: (terminalId, filePath, contentBase64, options) =>
      invoke(
        "filesystem:writeFileBase64",
        terminalId,
        filePath,
        contentBase64,
        options,
      ),
    transferEntries: (
      sourceTerminalId,
      sourcePaths,
      targetTerminalId,
      targetDirPath,
      options,
    ) =>
      invoke(
        "filesystem:transferEntries",
        sourceTerminalId,
        sourcePaths,
        targetTerminalId,
        targetDirPath,
        options,
      ),
    cancelTransfer: (transferId) =>
      invoke("filesystem:cancelTransfer", transferId),
    startTransfer: (input) => invoke("filesystem:startTransfer", input),
    getTransfer: (transferId) => invoke("filesystem:getTransfer", transferId),
    listTransfers: (options) => invoke("filesystem:listTransfers", options),
    cancelTransferTask: (transferId) =>
      invoke("filesystem:cancelTransferTask", transferId),
    createDirectory: (terminalId, dirPath) =>
      invoke("filesystem:createDirectory", terminalId, dirPath),
    createFile: (terminalId, filePath) =>
      invoke("filesystem:createFile", terminalId, filePath),
    deletePath: (terminalId, targetPath, options) =>
      invoke("filesystem:deletePath", terminalId, targetPath, options),
    renamePath: (terminalId, sourcePath, targetPath) =>
      invoke("filesystem:renamePath", terminalId, sourcePath, targetPath),
    onTransferProgress: (callback) =>
      subscribe("filesystem:transferProgress", callback),
    onTransferTaskUpdated: (callback) =>
      subscribe("filesystem:transferTaskUpdated", callback),
    onTransferTaskRemoved: (callback) =>
      subscribe("filesystem:transferTaskRemoved", callback),
  },

  monitor: {
    start: (terminalId: string, intervalMs?: number) =>
      invoke("monitor:start", terminalId, intervalMs),
    stop: (terminalId: string) => invoke("monitor:stop", terminalId),
    subscribe: (terminalId: string) => invoke("monitor:subscribe", terminalId),
    unsubscribe: (terminalId: string) =>
      invoke("monitor:unsubscribe", terminalId),
    snapshot: (terminalId: string) => invoke("monitor:snapshot", terminalId),
    isMonitoring: (terminalId: string) =>
      invoke("monitor:isMonitoring", terminalId),
    onSnapshot: (callback) => subscribe("monitor:snapshot", callback),
  },

  agent: {
    registerSession: (sessionId) => invoke("agent:registerSession", sessionId),
    unregisterSession: (sessionId) =>
      invoke("agent:unregisterSession", sessionId),
    startTask: (sessionId, userInput, options) =>
      invoke("agent:startTask", sessionId, userInput, options),
    stopTask: (sessionId) => invoke("agent:stopTask", sessionId),
    getAllChatHistory: () => invoke("agent:getAllChatHistory"),
    listSessionSummaries: async () => {
      const payload = await invoke("session:list");
      return Array.isArray(payload?.sessions) ? payload.sessions : [];
    },
    getSessionMetadata: async (sessionId) => {
      const payload = await invoke("session:metadata", sessionId);
      return payload?.metadata ?? null;
    },
    loadChatSession: (sessionId) => invoke("agent:loadChatSession", sessionId),
    loadChatRuntimeSession: (sessionId) =>
      invoke("agent:loadChatRuntimeSession", sessionId),
    getUiMessages: (sessionId) => invoke("agent:getUiMessages", sessionId),
    getUiMessagePage: (sessionId, request) =>
      invoke("agent:getUiMessagePage", sessionId, request),
    getUiMessageGeometry: (sessionId) =>
      invoke("agent:getUiMessageGeometry", sessionId),
    getFullUiMessages: (sessionId, messageIds) =>
      invoke("agent:getFullUiMessages", sessionId, messageIds),
    searchUiMessages: (sessionId, query, limit) =>
      invoke("agent:searchUiMessages", sessionId, query, limit),
    getSessionSnapshot: async (sessionId) => {
      const payload = await invoke("session:get", sessionId);
      return payload?.session ?? null;
    },
    deleteChatSession: (sessionId) =>
      invoke("agent:deleteChatSession", sessionId),
    deleteChatSessions: (sessionIds) =>
      invoke("agent:deleteChatSessions", sessionIds),
    rollbackToMessage: (sessionId, messageId) =>
      invoke("agent:rollbackToMessage", sessionId, messageId),
    branchFromMessage: (sessionId, messageId) =>
      invoke("agent:branchFromMessage", sessionId, messageId),
    replyMessage: (messageId, payload) =>
      invoke("agent:replyMessage", messageId, payload),
    onEvent: (callback) =>
      subscribeToElectronGatewayAgentEvents(ipcRenderer, (admitted) => {
        callback({
          sessionId: admitted.sessionId,
          event: admitted.event as unknown as AgentEvent,
        });
      }),
    onUiUpdate: (callback) => subscribe("agent:ui-update", callback),
    exportHistory: (sessionId, mode) =>
      invoke("agent:exportHistory", sessionId, mode),
    formatMessagesMarkdown: (sessionId, messageIds) =>
      invoke("agent:formatMessagesMarkdown", sessionId, messageIds),
    renameSession: (sessionId, newTitle) =>
      invoke("agent:renameSession", sessionId, newTitle),
    replyCommandApproval: (approvalId, decision) =>
      invoke("agent:replyCommandApproval", approvalId, decision),
  },
  tools: {
    openMcpConfig: () => invoke("tools:openMcpConfig"),
    reloadMcp: () => invoke("tools:reloadMcp"),
    getMcp: () => invoke("tools:getMcp"),
    setMcpEnabled: (name, enabled) =>
      invoke("tools:setMcpEnabled", name, enabled),
    getBuiltIn: () => invoke("tools:getBuiltIn"),
    setBuiltInEnabled: (name, enabled, acknowledgedExperimentalToolNames) =>
      invoke(
        "tools:setBuiltInEnabled",
        name,
        enabled,
        acknowledgedExperimentalToolNames,
      ),
    onMcpUpdated: (callback) => subscribe("tools:mcpUpdated", callback),
    onBuiltInUpdated: (callback) => subscribe("tools:builtInUpdated", callback),
  },
  themes: {
    openCustomConfig: () => invoke("themes:openCustomConfig"),
    reloadCustom: () => invoke("themes:reloadCustom"),
    getCustom: () => invoke("themes:getCustom"),
  },
  skills: {
    openFolder: () => invoke("skills:openFolder"),
    reload: () => invoke("skills:reload"),
    getAll: () => invoke("skills:getAll"),
    getEnabled: () => invoke("skills:getEnabled"),
    create: () => invoke("skills:create"),
    openFile: (fileName) => invoke("skills:openFile", fileName),
    delete: (fileName) => invoke("skills:delete", fileName),
    setEnabled: (name: string, enabled: boolean) =>
      invoke("skills:setEnabled", name, enabled),
    onUpdated: (callback) => subscribe("skills:updated", callback),
  },
  memory: {
    get: () => invoke("memory:get"),
    setContent: (content: string) => invoke("memory:setContent", content),
    openFile: () => invoke("memory:openFile"),
    onUpdated: (callback) => subscribe("memory:updated", callback),
  },
  agentSettings: {
    get: () => invoke("agentSettings:get"),
    saveCurrent: () => invoke("agentSettings:saveCurrent"),
    apply: (profileId, acknowledgedExperimentalToolNames) =>
      invoke(
        "agentSettings:apply",
        profileId,
        acknowledgedExperimentalToolNames,
      ),
    overwrite: (profileId: string) =>
      invoke("agentSettings:overwrite", profileId),
    delete: (profileId: string) => invoke("agentSettings:delete", profileId),
  },
  version: {
    getState: () => invoke("version:getState"),
    check: () => invoke("version:check"),
  },
  gyllSkill: {
    getState: () => invoke("gyllSkill:getState"),
    install: () => invoke("gyllSkill:install"),
    declineOffer: () => invoke("gyllSkill:declineOffer"),
    installCommand: () => invoke("gyllSkill:installCommand"),
    onCommandChanged: (callback) =>
      subscribe("gyllSkill:commandChanged", callback),
  },
  mobileWeb: {
    getStatus: () => invoke("mobileWeb:getStatus"),
    start: () => invoke("mobileWeb:start"),
    stop: () => invoke("mobileWeb:stop"),
    setPort: (port) => invoke("mobileWeb:setPort", port),
  },
};

contextBridge.exposeInMainWorld("gyshell", api);
