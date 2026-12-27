import type { AgentService_v2 } from "../AgentService_v2";
import type { AgentSettingProfileService } from "../AgentSettingProfileService";
import type { FileSystemService } from "../FileSystemService";
import type { FileTransferService } from "../FileTransferService";
import type { ImageAttachmentService } from "../ImageAttachmentService";
import type {
  ICommandPolicyRuntime,
  IMcpRuntime,
  IMemoryRuntime,
  ISettingsRuntime,
  ISkillRuntime,
} from "../runtimeContracts";
import { isExperimentalToolConfirmationRequired } from "../settings/experimentalToolConsent";
import { createModelProfileBridge } from "../settings/modelProfileBridge";
import { createAutoTerminalConfig } from "../terminal/terminalConnectionSupport";
import type { TerminalCommandDraftService } from "../TerminalCommandDraftService";
import type { TerminalService } from "../TerminalService";
import type { UIHistoryService } from "../UIHistoryService";
import {
  broadcastAgentSettingResult,
  getActiveMemory,
  listBuiltInTools,
  readTerminalBufferDelta,
  setActiveMemoryContent,
  setBuiltInToolEnabled,
  setSkillEnabled,
  summarizeTerminal,
} from "./sharedOperations";
import { createRemoteControlBridge } from "./remoteControlBridge";
import { requireLiveTerminalBridgeTarget } from "./terminalBridgeAdmission";
import { buildSkillStatusSummary } from "./toolingSummary";
import type { IGatewayRuntime } from "./types";
import type { CompleteWebSocketGatewayBridges } from "./webSocket/bridges";

export interface WebSocketGatewayBridgeServices {
  /** Where this GyShell keeps its data: how a client tells one instance from another. */
  dataDir: string;
  gatewayService: IGatewayRuntime;
  terminalService: TerminalService;
  terminalCommandDraftService: Pick<
    TerminalCommandDraftService,
    "generateCommandDraft"
  >;
  fileSystemService: Pick<
    FileSystemService,
    | "listDirectory"
    | "readTextFile"
    | "readFileBase64"
    | "statPath"
    | "writeTextFile"
    | "writeFileBase64"
    | "transferEntries"
    | "readFileChunk"
    | "writeFileChunk"
    | "createDirectory"
    | "createFile"
    | "deletePath"
    | "renamePath"
  >;
  fileTransferService: Pick<
    FileTransferService,
    "startTransfer" | "getTransfer" | "listTransfers" | "cancelTransfer"
  >;
  agentService: Pick<
    AgentService_v2,
    "exportHistory" | "getAllChatHistory" | "loadChatSession"
  >;
  uiHistoryService: Pick<UIHistoryService, "getMessages" | "getFullMessagesByIds">;
  settingsService: ISettingsRuntime;
  agentSettingProfileService: Pick<
    AgentSettingProfileService,
    | "getState"
    | "saveCurrent"
    | "apply"
    | "overwrite"
    | "delete"
    | "applySettingsPatch"
    | "changeModelSettings"
    | "reloadSkills"
    | "createSkillFromTemplate"
    | "deleteSkillFile"
    | "setSkillEnabled"
    | "reloadMcpTools"
    | "setMcpToolEnabled"
    | "setBuiltInToolEnabled"
    | "addCommandPolicyRule"
    | "deleteCommandPolicyRule"
  >;
  commandPolicyService: Pick<ICommandPolicyRuntime, "getLists">;
  mcpToolService: Pick<IMcpRuntime, "getSummaries">;
  skillService: Pick<ISkillRuntime, "getAll" | "getEnabledSkills">;
  memoryService: Pick<IMemoryRuntime, "getMemorySnapshot" | "writeMemory">;
  imageAttachmentService: Pick<ImageAttachmentService, "saveImageAttachment">;
}

/**
 * The WebSocket gateway's bridges to the services, the same for the desktop app and the headless backend. Remote
 * clients are not GyShell's own windows: where they may do less, or are told something else, the bridge says so (the
 * whole list is in packages/electron/src/gateway/surfaces.ts).
 */
export function createWebSocketGatewayBridges(
  services: WebSocketGatewayBridgeServices,
): CompleteWebSocketGatewayBridges {
  return {
    terminalBridge: createTerminalBridge(services),
    filesystemBridge: createFilesystemBridge(services),
    profileBridge: createModelProfileBridge({
      settingsService: services.settingsService,
      agentSettingProfileService: services.agentSettingProfileService,
    }),
    agentBridge: createAgentBridge(services),
    systemBridge: createSystemBridge(services),
    skillBridge: createSkillBridge(services),
    memoryBridge: createMemoryBridge(services),
    agentSettingsBridge: createAgentSettingsBridge(services),
    settingsBridge: createSettingsBridge(services),
    commandPolicyBridge: createCommandPolicyBridge(services),
    toolsBridge: createToolsBridge(services),
    remoteControlBridge: createRemoteControlBridge(services),
  };
}

type Bridge<Name extends keyof CompleteWebSocketGatewayBridges> =
  CompleteWebSocketGatewayBridges[Name];

function createAgentBridge({
  gatewayService,
  agentService,
  uiHistoryService,
}: WebSocketGatewayBridgeServices): Bridge<"agentBridge"> {
  return {
    exportHistory: async (sessionId, mode) => {
      await gatewayService.waitForRunCompletion(sessionId);
      const exported = agentService.exportHistory(sessionId, mode);
      if (!exported) {
        throw new Error(`Session with ID ${sessionId} not found`);
      }
      return exported;
    },
    getAllChatHistory: () => agentService.getAllChatHistory(),
    loadChatSession: (sessionId) => agentService.loadChatSession(sessionId),
    getUiMessages: (sessionId) => uiHistoryService.getMessages(sessionId),
    getFullUiMessages: (sessionId, messageIds) =>
      uiHistoryService.getFullMessagesByIds(sessionId, messageIds),
  };
}

function createTerminalBridge({
  terminalService,
  terminalCommandDraftService,
}: WebSocketGatewayBridgeServices): Bridge<"terminalBridge"> {
  return {
    listTerminals: () =>
      terminalService
        .getDisplayTerminals()
        .map((terminal) => summarizeTerminal(terminalService, terminal)),
    createTab: async (config) => {
      const snapshot = terminalService.getDisplayTerminals();
      const normalized = createAutoTerminalConfig(snapshot, config);
      const tab = await terminalService.createTerminal(normalized as any);
      return { id: tab.id };
    },
    write: async (terminalId, data) => {
      requireLiveTerminalBridgeTarget(terminalService, terminalId);
      terminalService.write(terminalId, data);
    },
    writePaths: async (terminalId, paths) => {
      requireLiveTerminalBridgeTarget(terminalService, terminalId);
      terminalService.writePaths(terminalId, paths);
    },
    resize: async (terminalId, cols, rows) => {
      requireLiveTerminalBridgeTarget(terminalService, terminalId);
      terminalService.resize(terminalId, cols, rows);
    },
    kill: async (terminalId) => {
      requireLiveTerminalBridgeTarget(terminalService, terminalId);
      if (terminalService.getDisplayTerminals().length <= 1) {
        throw new Error("Cannot close the last terminal tab.");
      }
      terminalService.kill(terminalId);
    },
    reconnect: async (terminalId) => {
      const tab = await terminalService.reconnectTerminal(terminalId);
      return { id: tab.id };
    },
    setSelection: async (terminalId, selectionText) => {
      requireLiveTerminalBridgeTarget(terminalService, terminalId);
      terminalService.setSelection(terminalId, selectionText);
    },
    getBufferDelta: async (terminalId, fromOffset) => {
      requireLiveTerminalBridgeTarget(terminalService, terminalId);
      return readTerminalBufferDelta(terminalService, terminalId, fromOffset);
    },
    getActivities: async (terminalId) => {
      requireLiveTerminalBridgeTarget(terminalService, terminalId);
      return {
        activities: terminalService.getTerminalActivities(terminalId),
      };
    },
    generateCommandDraft: async (terminalId, prompt, profileId) => {
      return await terminalCommandDraftService.generateCommandDraft({
        terminalId,
        prompt,
        profileId,
      });
    },
  };
}

function createFilesystemBridge({
  fileSystemService,
  fileTransferService,
}: WebSocketGatewayBridgeServices): Bridge<"filesystemBridge"> {
  return {
    listDirectory: async (terminalId, dirPath) => {
      return await fileSystemService.listDirectory(terminalId, dirPath);
    },
    readTextFile: async (terminalId, filePath, options) => {
      return await fileSystemService.readTextFile(
        terminalId,
        filePath,
        options,
      );
    },
    readFileBase64: async (terminalId, filePath, options) => {
      return await fileSystemService.readFileBase64(
        terminalId,
        filePath,
        options,
      );
    },
    statPath: async (terminalId, filePath) => {
      return await fileSystemService.statPath(terminalId, filePath);
    },
    writeTextFile: async (terminalId, filePath, content) => {
      await fileSystemService.writeTextFile(terminalId, filePath, content);
    },
    writeFileBase64: async (terminalId, filePath, contentBase64, options) => {
      await fileSystemService.writeFileBase64(
        terminalId,
        filePath,
        contentBase64,
        options,
      );
    },
    transferEntries: async (
      sourceTerminalId,
      sourcePaths,
      targetTerminalId,
      targetDirPath,
      options,
    ) => {
      return await fileSystemService.transferEntries(
        sourceTerminalId,
        sourcePaths,
        targetTerminalId,
        targetDirPath,
        options,
      );
    },
    // without allowPeerDirect: a transfer a remote client starts stays on the local relay route
    startTransfer: async (input) => {
      return fileTransferService.startTransfer(input);
    },
    getTransfer: async (transferId) => {
      return fileTransferService.getTransfer(transferId);
    },
    listTransfers: async (options) => {
      return fileTransferService.listTransfers(options);
    },
    cancelTransfer: async (transferId) => {
      return fileTransferService.cancelTransfer(transferId);
    },
    cancelTransferTask: async (transferId) => {
      return fileTransferService.cancelTransfer(transferId);
    },
    createDirectory: async (terminalId, dirPath) => {
      await fileSystemService.createDirectory(terminalId, dirPath);
    },
    createFile: async (terminalId, filePath) => {
      await fileSystemService.createFile(terminalId, filePath);
    },
    deletePath: async (terminalId, targetPath, options) => {
      await fileSystemService.deletePath(terminalId, targetPath, options);
    },
    renamePath: async (terminalId, sourcePath, targetPath) => {
      await fileSystemService.renamePath(terminalId, sourcePath, targetPath);
    },
  };
}

function createSystemBridge({
  imageAttachmentService,
}: WebSocketGatewayBridgeServices): Bridge<"systemBridge"> {
  return {
    saveImageAttachment: async (payload) => {
      return await imageAttachmentService.saveImageAttachment(payload);
    },
  };
}

function createSkillBridge({
  gatewayService,
  settingsService,
  agentSettingProfileService,
  skillService,
}: WebSocketGatewayBridgeServices): Bridge<"skillBridge"> {
  return {
    reload: async () => {
      return await agentSettingProfileService.reloadSkills();
    },
    getAll: async () => {
      return await skillService.getAll();
    },
    getEnabled: async () => {
      return await skillService.getEnabledSkills();
    },
    create: async () => {
      return await agentSettingProfileService.createSkillFromTemplate();
    },
    delete: async (fileName) => {
      return await agentSettingProfileService.deleteSkillFile(fileName);
    },
    listSkills: async () => {
      // the switches as they are before the skill files are read
      const enabledMap = settingsService.getSettings().tools?.skills;
      return buildSkillStatusSummary(await skillService.getAll(), enabledMap);
    },
    setSkillEnabled: (name, enabled) =>
      setSkillEnabled(
        { gateway: gatewayService, agentSettingProfileService },
        name,
        enabled,
      ),
  };
}

function createMemoryBridge({
  gatewayService,
  settingsService,
  memoryService,
}: WebSocketGatewayBridgeServices): Bridge<"memoryBridge"> {
  return {
    get: () => getActiveMemory({ settingsService, memoryService }),
    setContent: (content) =>
      setActiveMemoryContent(
        { gateway: gatewayService, settingsService, memoryService },
        content,
      ),
  };
}

function createAgentSettingsBridge({
  gatewayService,
  agentSettingProfileService,
}: WebSocketGatewayBridgeServices): Bridge<"agentSettingsBridge"> {
  return {
    get: () => agentSettingProfileService.getState(),
    saveCurrent: async () => {
      const result = await agentSettingProfileService.saveCurrent();
      broadcastAgentSettingResult(gatewayService, result);
      return result;
    },
    apply: async (profileId, acknowledgedExperimentalToolNames) => {
      const result = await agentSettingProfileService.apply(
        profileId,
        acknowledgedExperimentalToolNames,
      );
      if (!isExperimentalToolConfirmationRequired(result)) {
        broadcastAgentSettingResult(gatewayService, result);
      }
      return result;
    },
    overwrite: async (profileId) => {
      const result = await agentSettingProfileService.overwrite(profileId);
      broadcastAgentSettingResult(gatewayService, result);
      return result;
    },
    delete: async (profileId) => {
      const result = await agentSettingProfileService.delete(profileId);
      broadcastAgentSettingResult(gatewayService, result);
      return result;
    },
  };
}

function createSettingsBridge({
  settingsService,
  agentSettingProfileService,
}: WebSocketGatewayBridgeServices): Bridge<"settingsBridge"> {
  return {
    getSettings: () => settingsService.getSettings(),
    setSettings: async (patch) => {
      if (patch?.gateway?.ws) {
        throw new Error(
          "settings.gateway.ws is not configurable via websocket RPC.",
        );
      }
      const next = await agentSettingProfileService.applySettingsPatch(patch);
      return next;
    },
    changeModels: (change) =>
      agentSettingProfileService.changeModelSettings(change),
  };
}

function createCommandPolicyBridge({
  commandPolicyService,
  agentSettingProfileService,
}: WebSocketGatewayBridgeServices): Bridge<"commandPolicyBridge"> {
  return {
    getLists: async () => {
      return await commandPolicyService.getLists();
    },
    addRule: async (listName, rule) => {
      return await agentSettingProfileService.addCommandPolicyRule(
        listName,
        rule,
      );
    },
    deleteRule: async (listName, rule) => {
      return await agentSettingProfileService.deleteCommandPolicyRule(
        listName,
        rule,
      );
    },
  };
}

function createToolsBridge({
  gatewayService,
  settingsService,
  agentSettingProfileService,
  mcpToolService,
}: WebSocketGatewayBridgeServices): Bridge<"toolsBridge"> {
  return {
    reloadMcp: async () => {
      return await agentSettingProfileService.reloadMcpTools();
    },
    getMcp: () => mcpToolService.getSummaries(),
    setMcpEnabled: async (name, enabled) => {
      return await agentSettingProfileService.setMcpToolEnabled(name, enabled);
    },
    getBuiltIn: () => listBuiltInTools(settingsService),
    setBuiltInEnabled: (name, enabled, acknowledgedExperimentalToolNames) =>
      setBuiltInToolEnabled(
        { gateway: gatewayService, agentSettingProfileService },
        name,
        enabled,
        acknowledgedExperimentalToolNames,
      ),
  };
}
