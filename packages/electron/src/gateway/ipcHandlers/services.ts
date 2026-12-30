import type { IpcMainInvokeEvent } from "electron";
import type { AgentService_v2 } from "../../../../backend/src/services/AgentService_v2";
import type { AgentSettingProfileService } from "../../../../backend/src/services/AgentSettingProfileService";
import type { CommandPolicyService } from "../../../../backend/src/services/CommandPolicy/CommandPolicyService";
import type { FileSystemService } from "../../../../backend/src/services/FileSystemService";
import type { FileTransferService } from "../../../../backend/src/services/FileTransferService";
import type { IGatewayRuntime } from "../../../../backend/src/services/Gateway/types";
import type { WebSocketGatewayControlService } from "../../../../backend/src/services/Gateway/WebSocketGatewayControlService";
import type { ImageAttachmentService } from "../../../../backend/src/services/ImageAttachmentService";
import type { McpToolService } from "../../../../backend/src/services/McpToolService";
import type { MemoryService } from "../../../../backend/src/services/MemoryService";
import type { SettingsService } from "../../../../backend/src/services/SettingsService";
import type { SkillService } from "../../../../backend/src/services/SkillService";
import type { TerminalCommandDraftService } from "../../../../backend/src/services/TerminalCommandDraftService";
import type { TerminalService } from "../../../../backend/src/services/TerminalService";
import type { UIHistoryService } from "../../../../backend/src/services/UIHistoryService";
import type { VersionService } from "../../../../backend/src/services/VersionService";
import type { GyllSkillService } from "../../services/GyllSkillService";
import type { MobileWebServerService } from "../../services/MobileWebServerService";
import type { UiSettingsStore } from "../../settings/UiSettingsStore";
import type { ThemeConfigStore } from "../../theme/ThemeConfigStore";
import type { RendererSessionRegistrationGate } from "../rendererSessionRegistrationGate";

export interface AccessTokenRuntime {
  listTokens: () => Promise<
    Array<{ id: string; name: string; createdAt: number }>
  >;
  createToken: (
    name: string,
  ) => Promise<{ id: string; name: string; createdAt: number; token: string }>;
  deleteToken: (id: string) => Promise<boolean>;
}

/** What the IPC handlers work with. Each domain names the ones it uses (`Pick`). */
export interface ElectronGatewayIpcServices {
  gateway: IGatewayRuntime;
  terminalService: TerminalService;
  terminalCommandDraftService: TerminalCommandDraftService;
  agentService: AgentService_v2;
  uiHistoryService: UIHistoryService;
  commandPolicyService: CommandPolicyService;
  imageAttachmentService: ImageAttachmentService;
  skillService: SkillService;
  memoryService: MemoryService;
  settingsService: SettingsService;
  uiSettingsStore: UiSettingsStore;
  mcpToolService: McpToolService;
  themeStore: ThemeConfigStore;
  versionService: VersionService;
  gyllSkillService: GyllSkillService;
  wsGatewayControlService: WebSocketGatewayControlService;
  agentSettingProfileService: AgentSettingProfileService;
  /** Left out: there are no access tokens, and none can be created. */
  accessTokenService?: AccessTokenRuntime;
  fileSystemService?: FileSystemService;
  fileTransferService?: FileTransferService;
  mobileWebServerService?: MobileWebServerService;
  /** Takes the session ownership requests from before these handlers exist; without it they are registered here. */
  rendererSessionRegistrationGate?: RendererSessionRegistrationGate<IpcMainInvokeEvent>;
}
