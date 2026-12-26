import type { IpcMainInvokeEvent } from "electron";
import type { SessionOwnershipIpcRequests } from "../ipcContract/agentIpc";
import { registerIpcRequests } from "../ipcRegistration";
import type { RendererSessionRegistrationOperation } from "../rendererSessionRegistrationGate";
import type { ElectronGatewayIpcServices } from "./services";

/** Which window has which chat open: a window that reloads, crashes or closes gives all of its chats back. */
class RendererSessionOwners {
  private registeredSessionOwnerWebContentsIds = new Set<number>();

  constructor(
    private readonly gateway: Pick<
      ElectronGatewayIpcServices["gateway"],
      "unregisterSessionOwner"
    >,
  ) {}

  getOwnerId(event: IpcMainInvokeEvent): string {
    const webContentsId = event.sender.id;
    const ownerId = `electron-webcontents:${webContentsId}`;
    if (this.registeredSessionOwnerWebContentsIds.has(webContentsId)) {
      return ownerId;
    }

    this.registeredSessionOwnerWebContentsIds.add(webContentsId);
    const releaseOwner = () => {
      this.gateway.unregisterSessionOwner(ownerId);
    };
    event.sender.on("did-navigate", releaseOwner);
    event.sender.on("render-process-gone", releaseOwner);
    event.sender.once("destroyed", () => {
      this.registeredSessionOwnerWebContentsIds.delete(webContentsId);
      releaseOwner();
    });
    return ownerId;
  }
}

export function registerSessionOwnershipHandlers({
  gateway,
  rendererSessionRegistrationGate,
}: Pick<
  ElectronGatewayIpcServices,
  "gateway" | "rendererSessionRegistrationGate"
>): void {
  const owners = new RendererSessionOwners(gateway);
  const handleSessionRegistration = async (
    event: IpcMainInvokeEvent,
    operation: RendererSessionRegistrationOperation,
    sessionId: string,
  ): Promise<void> => {
    // A renderer can die while its startup request is waiting behind history
    // migration. Do not create a stale backend owner for that renderer.
    if (
      typeof event.sender?.isDestroyed === "function" &&
      event.sender.isDestroyed()
    ) {
      return;
    }
    const ownerId = owners.getOwnerId(event);
    if (operation === "register") {
      gateway.registerSession(sessionId, ownerId);
    } else {
      gateway.unregisterSession(sessionId, ownerId);
    }
  };

  if (rendererSessionRegistrationGate) {
    rendererSessionRegistrationGate.setHandler(
      async (event, operation, sessionId) =>
        handleSessionRegistration(event, operation, sessionId),
    );
    return;
  }

  // Keep the direct registration path for non-Electron harnesses that build
  // the adapter without the startup gate.
  registerIpcRequests<SessionOwnershipIpcRequests>({
    "agent:registerSession": async (event, sessionId) =>
      handleSessionRegistration(event, "register", sessionId),
    "agent:unregisterSession": async (event, sessionId) =>
      handleSessionRegistration(event, "unregister", sessionId),
  });
}
