import { shell } from "electron";
import {
  getActiveMemory,
  listBuiltInTools,
  readAcknowledgedExperimentalToolNames,
  setActiveMemoryContent,
  setBuiltInToolEnabled,
  setSkillEnabled,
} from "../../../../backend/src/services/Gateway/sharedOperations";
import type {
  MemoryIpcRequests,
  SkillIpcRequests,
  ToolIpcRequests,
} from "../ipcContract/toolingIpc";
import type { IpcRequestHandlers } from "../ipcRegistration";
import type { ElectronGatewayIpcServices } from "./services";

type ToolingHandlerServices = Pick<
  ElectronGatewayIpcServices,
  | "gateway"
  | "settingsService"
  | "skillService"
  | "memoryService"
  | "mcpToolService"
  | "agentSettingProfileService"
>;

/** What the agent works with: skills, memory, MCP servers and built-in tools. */
export function createToolingIpcHandlers(
  services: ToolingHandlerServices,
): IpcRequestHandlers<SkillIpcRequests & MemoryIpcRequests & ToolIpcRequests> {
  return {
    ...createSkillHandlers(services),
    ...createMemoryHandlers(services),
    ...createToolHandlers(services),
  };
}

function createSkillHandlers(
  services: ToolingHandlerServices,
): IpcRequestHandlers<SkillIpcRequests> {
  const { skillService, agentSettingProfileService } = services;
  return {
    "skills:openFolder": async () => {
      await skillService.openSkillsFolder();
    },
    "skills:reload": async () => {
      return await agentSettingProfileService.reloadSkills();
    },
    "skills:getAll": async () => {
      return await skillService.getAll();
    },
    "skills:getEnabled": async () => {
      return await skillService.getEnabledSkills();
    },
    "skills:create": async () => {
      return await agentSettingProfileService.createSkillFromTemplate();
    },
    "skills:openFile": async (_event, fileName) => {
      await skillService.openSkillFile(fileName);
    },
    "skills:delete": async (_event, fileName) => {
      return await agentSettingProfileService.deleteSkillFile(fileName);
    },
    "skills:setEnabled": (_event, name, enabled) =>
      setSkillEnabled(services, name, enabled),
  };
}

function createMemoryHandlers(
  services: ToolingHandlerServices,
): IpcRequestHandlers<MemoryIpcRequests> {
  const { gateway, memoryService } = services;
  return {
    "memory:get": () => getActiveMemory(services),
    "memory:setContent": async (_event, content) =>
      setActiveMemoryContent(services, String(content ?? "")),
    "memory:openFile": async () => {
      const snapshot = await getActiveMemory(services);
      await shell.openPath(snapshot.filePath);
    },
    "memory:list": async () => {
      const runtime = memoryService as any;
      if (typeof runtime.getAll === "function") {
        return await runtime.getAll();
      }
      const snapshot = await memoryService.getMemorySnapshot();
      return [snapshot];
    },
    "memory:setRule": async (_event, content) => {
      const runtime = memoryService as any;
      if (
        typeof runtime.setRuleContent === "function" &&
        typeof runtime.getRuleContent === "function"
      ) {
        await runtime.setRuleContent(String(content ?? ""));
        return await runtime.getRuleContent();
      }
      const snapshot = await memoryService.writeMemory(String(content ?? ""));
      gateway.broadcastRaw("memory:updated", snapshot);
      return snapshot.content;
    },
  };
}

function createToolHandlers(
  services: ToolingHandlerServices,
): IpcRequestHandlers<ToolIpcRequests> {
  const { settingsService, mcpToolService, agentSettingProfileService } =
    services;
  return {
    "tools:openMcpConfig": async () => {
      await mcpToolService.openConfigFile();
    },
    "tools:reloadMcp": async () => {
      return await agentSettingProfileService.reloadMcpTools();
    },
    "tools:getMcp": async () => {
      return mcpToolService.getSummaries();
    },
    "tools:setMcpEnabled": async (_event, name, enabled) => {
      return await agentSettingProfileService.setMcpToolEnabled(name, enabled);
    },
    "tools:getBuiltIn": async () => listBuiltInTools(settingsService),
    "tools:setBuiltInEnabled": (
      _event,
      name,
      enabled,
      acknowledgedExperimentalToolNames,
    ) =>
      setBuiltInToolEnabled(
        services,
        name,
        enabled,
        readAcknowledgedExperimentalToolNames(
          acknowledgedExperimentalToolNames,
        ),
      ),
  };
}
