import { v4 as uuidv4 } from "uuid";
import {
  getToolCallRuntimeBindingDriftReason,
  type PlannedToolCall,
  type ToolBatchPlanningEnvironment,
} from "../../AgentHelper/tool_batch_planner";
import type { TerminalService } from "../../TerminalService";
import type { IMcpRuntime } from "../../runtimeContracts";
import type { AgentSettingsState } from "../agentSettingsState";

export interface ToolPlanningPorts {
  terminalService: Pick<
    TerminalService,
    | "getTerminalById"
    | "getTerminalRuntimeGeneration"
    | "getTransferMachineIdentity"
  >;
  mcpToolService: Pick<IMcpRuntime, "isMcpToolName" | "getActiveTools">;
  settings: Pick<AgentSettingsState, "isBuiltInToolEnabled">;
}

/** What planning a tool batch, and checking the plan right before dispatch, asks of the live runtime. */
export class ToolPlanning {
  constructor(private readonly ports: ToolPlanningPorts) {}

  createToolBatchPlanningEnvironment(): ToolBatchPlanningEnvironment {
    const resolveTerminalId = (reference: string): string | null =>
      this.ports.terminalService.getTerminalById(reference)?.id || null;
    return {
      isToolEnabled: (toolName) => {
        if (this.ports.mcpToolService.isMcpToolName(toolName)) return true;
        return this.ports.settings.isBuiltInToolEnabled(toolName);
      },
      isMcpTool: (toolName) =>
        this.ports.mcpToolService.isMcpToolName(toolName),
      isMcpToolReadOnly: (toolName) =>
        this.isMcpToolExplicitlyReadOnly(toolName),
      resolveTerminalId,
      resolveTerminalRuntimeGeneration: (reference) => {
        const terminalId = resolveTerminalId(reference);
        if (!terminalId) return undefined;
        const getRuntimeGeneration = (this.ports.terminalService as any)
          .getTerminalRuntimeGeneration;
        return typeof getRuntimeGeneration === "function"
          ? getRuntimeGeneration.call(this.ports.terminalService, terminalId)
          : undefined;
      },
      resolveMachineId: (reference) => {
        const terminalId = resolveTerminalId(reference);
        return terminalId
          ? this.ports.terminalService.getTransferMachineIdentity(terminalId)
          : null;
      },
      createParallelGroupId: uuidv4,
    };
  }

  /**
   * Why a planned built-in call must not run any more: its tool was disabled, or its terminal changed since the batch
   * was planned. Null: it may run.
   */
  getDispatchRefusalReason(toolCall: PlannedToolCall): string | null {
    if (!this.ports.settings.isBuiltInToolEnabled(toolCall.name)) {
      return `Tool "${toolCall.name}" was disabled before execution.`;
    }
    return getToolCallRuntimeBindingDriftReason(
      toolCall,
      this.createToolBatchPlanningEnvironment(),
    );
  }

  private isMcpToolExplicitlyReadOnly(toolName: string): boolean {
    const tool = this.ports.mcpToolService
      .getActiveTools()
      .find((candidate: any) => candidate?.name === toolName) as any;
    const annotations = tool?.metadata?.annotations ?? tool?.annotations;
    return annotations?.readOnlyHint === true;
  }
}
