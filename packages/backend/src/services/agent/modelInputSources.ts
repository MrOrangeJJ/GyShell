import type { TerminalReferenceMigrationResolver } from "../AgentHelper/utils/legacy_terminal_tool_calls";
import type { CommandOutputBackingSourceResolver } from "../AgentHelper/utils/model_messages";
import type { TerminalService } from "../TerminalService";

/**
 * Live terminal state the stored history is reconciled with before it is sent or saved: the output a command envelope
 * still has behind it, and the terminal an old reference names.
 */
export interface ModelInputSources {
  readonly getCommandOutputBackingSource: CommandOutputBackingSourceResolver;
  readonly terminalReferenceMigrationResolver: TerminalReferenceMigrationResolver;
}

export function createModelInputSources(
  terminalService: Pick<
    TerminalService,
    "getTerminalById" | "resolveTerminal" | "getCommandOutputSnapshot"
  >,
): ModelInputSources {
  return {
    getCommandOutputBackingSource: (terminalId, historyCommandMatchId) => {
      const getSnapshot = terminalService.getCommandOutputSnapshot;
      const snapshot =
        typeof getSnapshot === "function"
          ? getSnapshot.call(terminalService, terminalId, historyCommandMatchId)
          : undefined;
      return snapshot
        ? {
            terminalId,
            historyCommandMatchId,
            executionState: snapshot.executionState,
            ...(snapshot.exitCode !== undefined
              ? { exitCode: snapshot.exitCode }
              : {}),
            output: snapshot.output,
            capture: snapshot.capture,
          }
        : undefined;
    },
    terminalReferenceMigrationResolver: {
      resolveExactTerminalId: (reference: string): string | null =>
        terminalService.getTerminalById(reference)?.id || null,
      resolveLegacyTerminalReference: (reference: string): string | null =>
        terminalService.resolveTerminal(reference).bestMatch?.id || null,
    },
  };
}
