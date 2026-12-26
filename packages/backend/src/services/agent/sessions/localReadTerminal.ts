import type { TerminalTab } from "../../../types";
import { buildTerminalConfigFromSavedConnection } from "../../AgentHelper/tools";
import type { TerminalService } from "../../TerminalService";
import { throwIfAborted } from "../agentPorts";
import type { AgentSettingsState } from "../agentSettingsState";

export interface LocalReadTerminalPorts {
  terminalService: Pick<
    TerminalService,
    "getDisplayTerminals" | "getTerminalRuntimeSnapshot" | "createTerminal"
  >;
  settings: Pick<AgentSettingsState, "current">;
}

/** The local terminal tab whose filesystem the model reads exported histories through. */
export class LocalReadTerminal {
  constructor(private readonly ports: LocalReadTerminalPorts) {}

  findLocalTerminalForRead(): TerminalTab | null {
    return (
      this.ports.terminalService.getDisplayTerminals().find((terminal) => {
        if (
          terminal.type !== "local" ||
          terminal.capabilities?.supportsFilesystem !== true
        ) {
          return false;
        }
        const snapshot = this.ports.terminalService.getTerminalRuntimeSnapshot(
          terminal.id,
        );
        return snapshot?.canUseFilesystem === true;
      }) || null
    );
  }

  async ensureLocalTerminalForRead(
    signal: AbortSignal | undefined,
  ): Promise<TerminalTab> {
    const existing = this.findLocalTerminalForRead();
    if (existing) return existing;

    throwIfAborted(signal);
    const localConfig = buildTerminalConfigFromSavedConnection(
      this.ports.settings.current,
      "local",
    );
    if (!localConfig) {
      throw new Error(
        "Zero-retention recovery could not create a local terminal for reading the exported history.",
      );
    }

    const created =
      await this.ports.terminalService.createTerminal(localConfig);
    throwIfAborted(signal);
    const snapshot = this.ports.terminalService.getTerminalRuntimeSnapshot(
      created.id,
    );
    if (
      created.type !== "local" ||
      created.capabilities?.supportsFilesystem !== true ||
      snapshot?.canUseFilesystem !== true
    ) {
      throw new Error(
        "Zero-retention recovery created a local terminal, but local filesystem access is unavailable.",
      );
    }
    return created;
  }
}
