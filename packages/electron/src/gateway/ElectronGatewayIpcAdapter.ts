import type {
  GatewayIpcRequests,
  GatewayIpcSyncRequests,
  IpcMessages,
} from "./ipcContract";
import { createAgentIpcHandlers } from "./ipcHandlers/agentIpcHandlers";
import { createDesktopIpcHandlers } from "./ipcHandlers/desktopIpcHandlers";
import { createFilesystemIpcHandlers } from "./ipcHandlers/filesystemIpcHandlers";
import type { ElectronGatewayIpcServices } from "./ipcHandlers/services";
import { registerSessionOwnershipHandlers } from "./ipcHandlers/sessionOwnership";
import { createSettingsIpcHandlers } from "./ipcHandlers/settingsIpcHandlers";
import { createTerminalIpcHandlers } from "./ipcHandlers/terminalIpcHandlers";
import { createToolingIpcHandlers } from "./ipcHandlers/toolingIpcHandlers";
import {
  registerIpcMessages,
  registerIpcRequests,
  registerIpcSyncRequests,
} from "./ipcRegistration";

export type { ElectronGatewayIpcServices };

/**
 * GyShell's own windows on the gateway: answers their IPC (ipcContract/) with the services. The other surface, for
 * remote clients, is the WebSocketGatewayAdapter; surfaces.ts says how the two differ.
 */
export class ElectronGatewayIpcAdapter {
  constructor(private readonly services: ElectronGatewayIpcServices) {}

  registerHandlers(): void {
    const terminal = createTerminalIpcHandlers(this.services);
    const settings = createSettingsIpcHandlers(this.services);
    const desktop = createDesktopIpcHandlers(this.services);

    registerSessionOwnershipHandlers(this.services);
    registerIpcRequests<GatewayIpcRequests>({
      ...createAgentIpcHandlers(this.services),
      ...terminal.requests,
      ...createFilesystemIpcHandlers(this.services),
      ...settings.requests,
      ...createToolingIpcHandlers(this.services),
      ...desktop.requests,
    });
    registerIpcMessages<IpcMessages>({
      ...terminal.messages,
      ...desktop.messages,
    });
    registerIpcSyncRequests<GatewayIpcSyncRequests>(settings.syncRequests);
  }
}
