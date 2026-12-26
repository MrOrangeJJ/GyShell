import type { WsGatewaySettings } from "../../../../backend/src/types";
import type { ElectronGatewayIpcServices } from "./services";

/** Applies a WebSocket gateway policy to the running gateway, then stores it; a policy that cannot run is not stored. */
export async function applyWsGatewayConfig(
  {
    wsGatewayControlService,
    settingsService,
    agentService,
  }: Pick<
    ElectronGatewayIpcServices,
    "wsGatewayControlService" | "settingsService" | "agentService"
  >,
  ws: WsGatewaySettings,
): Promise<WsGatewaySettings> {
  if (
    ws.access !== "disabled" &&
    ws.access !== "localhost" &&
    ws.access !== "internet" &&
    ws.access !== "lan" &&
    ws.access !== "custom"
  ) {
    throw new Error(
      `Invalid websocket gateway access mode: ${String(ws.access)}`,
    );
  }
  const port = Number(ws.port);
  if (!Number.isInteger(port) || port <= 0 || port >= 65536) {
    throw new Error(`Invalid websocket gateway port: ${String(ws.port)}`);
  }
  const allowedCidrs = Array.isArray(ws.allowedCidrs)
    ? ws.allowedCidrs
        .map((value) => (typeof value === "string" ? value.trim() : ""))
        .filter((value) => value.length > 0)
    : [];
  const nextWs = {
    access: ws.access,
    port,
    allowedCidrs,
  };
  await wsGatewayControlService.applyPolicy(nextWs);
  settingsService.setSettings({
    gateway: {
      ws: nextWs,
    },
  });
  const nextSettings = settingsService.getSettings();
  agentService.updateSettings(nextSettings);
  return nextSettings.gateway.ws;
}
