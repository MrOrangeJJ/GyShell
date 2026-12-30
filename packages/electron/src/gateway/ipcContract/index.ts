import type {
  AgentIpcEvents,
  AgentIpcRequests,
  SessionIpcRequests,
  SessionOwnershipIpcRequests,
} from "./agentIpc";
import type {
  GyllSkillIpcEvents,
  GyllSkillIpcRequests,
  HistoryMigrationIpcEvents,
  HistoryMigrationIpcRequests,
  MacOSPermissionIpcRequests,
  MobileWebIpcRequests,
  MonitorIpcEvents,
  MonitorIpcRequests,
  SystemIpcMessages,
  SystemIpcRequests,
  ThemeIpcRequests,
  VersionIpcRequests,
  WindowControlIpcRequests,
  WindowingIpcEvents,
  WindowingIpcRequests,
  WindowingIpcSyncRequests,
} from "./desktopIpc";
import type {
  FilesystemIpcEvents,
  FilesystemIpcRequests,
} from "./filesystemIpc";
import type {
  AccessTokenIpcRequests,
  AgentSettingsIpcRequests,
  SettingsIpcEvents,
  SettingsIpcRequests,
  SettingsIpcSyncRequests,
  UiSettingsIpcRequests,
} from "./settingsIpc";
import type {
  TerminalIpcEvents,
  TerminalIpcMessages,
  TerminalIpcRequests,
} from "./terminalIpc";
import type {
  MemoryIpcEvents,
  MemoryIpcRequests,
  SkillIpcEvents,
  SkillIpcRequests,
  ToolIpcEvents,
  ToolIpcRequests,
} from "./toolingIpc";

/** What ElectronGatewayIpcAdapter answers, from when the services are up. */
export interface GatewayIpcRequests
  extends
    AgentIpcRequests,
    SessionIpcRequests,
    TerminalIpcRequests,
    FilesystemIpcRequests,
    SettingsIpcRequests,
    UiSettingsIpcRequests,
    AccessTokenIpcRequests,
    AgentSettingsIpcRequests,
    ToolIpcRequests,
    SkillIpcRequests,
    MemoryIpcRequests,
    SystemIpcRequests,
    ThemeIpcRequests,
    VersionIpcRequests,
    GyllSkillIpcRequests,
    MobileWebIpcRequests {}

/** What the main process answers itself, each group from its own point of the startup on (startElectronMain). */
export interface MainProcessIpcRequests
  extends
    SessionOwnershipIpcRequests,
    HistoryMigrationIpcRequests,
    MacOSPermissionIpcRequests,
    WindowControlIpcRequests,
    WindowingIpcRequests,
    MonitorIpcRequests {}

export interface IpcRequests
  extends GatewayIpcRequests, MainProcessIpcRequests {}

export interface IpcMessages extends SystemIpcMessages, TerminalIpcMessages {}

/** Answered by ElectronGatewayIpcAdapter. */
export interface GatewayIpcSyncRequests extends SettingsIpcSyncRequests {}

/** Answered by the main process itself. */
export interface MainProcessIpcSyncRequests extends WindowingIpcSyncRequests {}

export interface IpcSyncRequests
  extends GatewayIpcSyncRequests, MainProcessIpcSyncRequests {}

export interface IpcEvents
  extends
    AgentIpcEvents,
    TerminalIpcEvents,
    FilesystemIpcEvents,
    SettingsIpcEvents,
    ToolIpcEvents,
    SkillIpcEvents,
    MemoryIpcEvents,
    HistoryMigrationIpcEvents,
    GyllSkillIpcEvents,
    WindowingIpcEvents,
    MonitorIpcEvents {}
