import {
  type PlannedToolCall,
  resolveToolCallTerminalIds,
} from "../../AgentHelper/tool_batch_planner";
import type { TerminalService } from "../../TerminalService";
import type { ToolPlanning } from "./toolPlanning";

export interface FileMutationTurnsPorts {
  planning: Pick<ToolPlanning, "createToolBatchPlanningEnvironment">;
  terminalService: Pick<TerminalService, "getTransferMachineIdentity">;
}

/** File edits on one machine run one after the other, across sessions. A machine's entry goes with its last turn. */
export class FileMutationTurns {
  private readonly tailByMachine = new Map<string, Promise<void>>();

  constructor(private readonly ports: FileMutationTurnsPorts) {}

  async acquireFileMutationTurn(
    toolCall: PlannedToolCall,
  ): Promise<() => void> {
    const machineKey = this.getFileMutationMachineKey(toolCall);
    const predecessor = this.tailByMachine.get(machineKey) ?? Promise.resolve();
    let releaseTurn: () => void = () => {};
    const turn = new Promise<void>((resolve) => {
      releaseTurn = resolve;
    });
    const queuedTail = predecessor.catch(() => {}).then(() => turn);
    this.tailByMachine.set(machineKey, queuedTail);

    await predecessor.catch(() => {});
    let released = false;
    return () => {
      if (released) return;
      released = true;
      releaseTurn();
      void queuedTail.then(() => {
        if (this.tailByMachine.get(machineKey) === queuedTail) {
          this.tailByMachine.delete(machineKey);
        }
      });
    };
  }

  private getFileMutationMachineKey(toolCall: PlannedToolCall): string {
    try {
      const environment =
        this.ports.planning.createToolBatchPlanningEnvironment();
      const terminalId = resolveToolCallTerminalIds(toolCall, environment)[0];
      if (!terminalId) return "unknown-machine";
      const machineId =
        this.ports.terminalService.getTransferMachineIdentity(terminalId);
      return machineId ? `machine:${machineId}` : `terminal:${terminalId}`;
    } catch {
      return "unknown-machine";
    }
  }
}
