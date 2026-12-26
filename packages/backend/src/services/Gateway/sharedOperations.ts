import type { AgentSettingProfileService } from "../AgentSettingProfileService";
import type { IMemoryRuntime, ISettingsRuntime } from "../runtimeContracts";
import { isExperimentalToolConfirmationRequired } from "../settings/experimentalToolConsent";
import type { TerminalService } from "../TerminalService";
import { buildBuiltInToolStatusSummary } from "./toolingSummary";
import type { IGatewayRuntime } from "./types";

/**
 * What the two gateway surfaces, the windows' IPC and the WebSocket, do in exactly the same way and that is more than
 * one service call. What they do differently on purpose is listed in packages/electron/src/gateway/surfaces.ts.
 */

type Broadcaster = Pick<IGatewayRuntime, "broadcastRaw">;
type SettingsReader = Pick<ISettingsRuntime, "getSettings">;
type DisplayedTerminal = ReturnType<
  TerminalService["getDisplayTerminals"]
>[number];

export function listSessions(
  gateway: Pick<IGatewayRuntime, "listSessionSummaries" | "getUiRevision">,
) {
  const sessions = gateway.listSessionSummaries();
  return {
    sessions,
    // an empty list still tells the client from which revision on UI updates are newer than it
    uiRevision: sessions[0]?.uiRevision ?? gateway.getUiRevision(),
  };
}

/** A terminal tab as `terminal:list` tells it on both surfaces. */
export function summarizeTerminal(
  terminalService: Pick<TerminalService, "getMonitorIdentity">,
  terminal: DisplayedTerminal,
) {
  return {
    id: terminal.id,
    title: terminal.title,
    type: terminal.type,
    cols: terminal.cols,
    rows: terminal.rows,
    runtimeState: terminal.runtimeState,
    lastExitCode: terminal.lastExitCode,
    connectionStatus: terminal.connectionStatus,
    monitorIdentity:
      terminalService.getMonitorIdentity(terminal.id) ?? undefined,
  };
}

export function readTerminalBufferDelta(
  terminalService: Pick<
    TerminalService,
    "getBufferDelta" | "getCurrentOffset" | "getRenderMetadata"
  >,
  terminalId: string,
  fromOffset: number,
) {
  const data = terminalService.getBufferDelta(terminalId, fromOffset);
  const offset = terminalService.getCurrentOffset(terminalId);
  return {
    data,
    offset,
    ...terminalService.getRenderMetadata(terminalId),
  };
}

/** The experimental tools a client says its user agreed to; anything that is no list of names is no agreement. */
export function readAcknowledgedExperimentalToolNames(raw: unknown): string[] {
  return Array.isArray(raw)
    ? raw.filter((name): name is string => typeof name === "string")
    : [];
}

export function listBuiltInTools(settingsService: SettingsReader) {
  const settings = settingsService.getSettings();
  return buildBuiltInToolStatusSummary(settings.tools?.builtIn);
}

export async function setBuiltInToolEnabled(
  services: {
    gateway: Broadcaster;
    agentSettingProfileService: Pick<
      AgentSettingProfileService,
      "setBuiltInToolEnabled"
    >;
  },
  name: string,
  enabled: boolean,
  acknowledgedExperimentalToolNames: string[],
) {
  const result =
    await services.agentSettingProfileService.setBuiltInToolEnabled(
      name,
      enabled,
      acknowledgedExperimentalToolNames,
    );
  if (!isExperimentalToolConfirmationRequired(result)) {
    services.gateway.broadcastRaw("tools:builtInUpdated", result);
  }
  return result;
}

export async function setSkillEnabled(
  services: {
    gateway: Broadcaster;
    agentSettingProfileService: Pick<
      AgentSettingProfileService,
      "setSkillEnabled"
    >;
  },
  name: string,
  enabled: boolean,
) {
  const summary = await services.agentSettingProfileService.setSkillEnabled(
    name,
    enabled,
  );
  services.gateway.broadcastRaw("skills:updated", summary);
  return summary;
}

/** The Agent Setting profile whose memory is in use; null is the shared memory. */
function getActiveMemoryProfileId(
  settingsService: SettingsReader,
): string | null {
  return settingsService.getSettings().agentSettings?.activeProfileId || null;
}

export async function getActiveMemory(services: {
  settingsService: SettingsReader;
  memoryService: Pick<IMemoryRuntime, "getMemorySnapshot">;
}) {
  return await services.memoryService.getMemorySnapshot(
    getActiveMemoryProfileId(services.settingsService),
  );
}

export async function setActiveMemoryContent(
  services: {
    gateway: Broadcaster;
    settingsService: SettingsReader;
    memoryService: Pick<IMemoryRuntime, "writeMemory">;
  },
  content: string,
) {
  const snapshot = await services.memoryService.writeMemory(
    content,
    getActiveMemoryProfileId(services.settingsService),
  );
  services.gateway.broadcastRaw("memory:updated", snapshot);
  return snapshot;
}

/** Tells every window and client what a saved, applied, overwritten or deleted Agent Setting profile left in effect. */
export function broadcastAgentSettingResult(
  gateway: Broadcaster,
  result: {
    settings: unknown;
    commandPolicyLists: unknown;
    mcpTools: unknown;
    builtInTools: unknown;
    skills: unknown;
    memory: unknown;
  },
): void {
  gateway.broadcastRaw("settings:updated", result.settings);
  gateway.broadcastRaw(
    "settings:commandPolicyListsUpdated",
    result.commandPolicyLists,
  );
  gateway.broadcastRaw("tools:mcpUpdated", result.mcpTools);
  gateway.broadcastRaw("tools:builtInUpdated", result.builtInTools);
  gateway.broadcastRaw("skills:updated", result.skills);
  gateway.broadcastRaw("memory:updated", result.memory);
}
