import {
  getToolCallExecutionMetadata,
  type PlannedToolCall,
} from "../../AgentHelper/tool_batch_planner";
import { buildTerminalConfigFromSavedConnection } from "../../AgentHelper/tools";
import type { ToolExecutionContext } from "../../AgentHelper/types";
import type { FileTransferService } from "../../FileTransferService";
import type { TerminalService } from "../../TerminalService";
import type { ICommandPolicyRuntime } from "../../runtimeContracts";
import type { AgentEventSink } from "../agentPorts";
import type { AgentSettingsState } from "../agentSettingsState";
import type { AgentHostCallbacks } from "../hostCallbacks";
import type { AgentRunRegistry } from "../run/runScope";

export interface ToolExecutionContextsPorts {
  terminalService: TerminalService;
  fileTransferService: FileTransferService | null;
  commandPolicyService: ICommandPolicyRuntime;
  settings: Pick<AgentSettingsState, "current">;
  host: Readonly<AgentHostCallbacks>;
  runs: Pick<AgentRunRegistry, "agentRunIdOf">;
  events: AgentEventSink;
}

/** Builds what a tool implementation gets to work with for one call. */
export class ToolExecutionContexts {
  constructor(private readonly ports: ToolExecutionContextsPorts) {}

  createExecutionContext(
    sessionId: string,
    messageId: string,
    config: any,
    toolCall?: PlannedToolCall,
  ): ToolExecutionContext {
    const agentRunId = this.ports.runs.agentRunIdOf(sessionId);
    return {
      sessionId,
      messageId,
      terminalService: this.ports.terminalService,
      expectedTerminalRuntimeBindings:
        toolCall &&
        getToolCallExecutionMetadata(toolCall)?.terminalRuntimeBindings
          ? new Map(
              getToolCallExecutionMetadata(
                toolCall,
              )!.terminalRuntimeBindings!.map((binding) => [
                binding.terminalId,
                binding.runtimeGeneration,
              ]),
            )
          : undefined,
      createTerminalFromSavedConnection: async (connectionId) => {
        const terminalConfig = buildTerminalConfigFromSavedConnection(
          this.ports.settings.current,
          connectionId,
        );
        if (!terminalConfig) return null;
        return await this.ports.terminalService.createTerminalWithRuntimeGuard(
          terminalConfig,
        );
      },
      fileTransferService: this.ports.fileTransferService ?? undefined,
      sendEvent: this.ports.events.sendEvent.bind(this.ports.events),
      waitForFeedback: this.ports.host.waitForFeedback ?? undefined,
      commandPolicyService: this.ports.commandPolicyService,
      commandPolicyMode:
        this.ports.settings.current?.commandPolicyMode || "standard",
      agentRunId,
      waitForQueuedInsertion: this.ports.host.queuedInsertionAvailabilityWaiter
        ? (signal) =>
            agentRunId
              ? this.ports.host.queuedInsertionAvailabilityWaiter?.(
                  sessionId,
                  agentRunId,
                  signal,
                ) || Promise.resolve(false)
              : Promise.resolve(false)
        : undefined,
      enqueueQueuedInsertion: this.ports.host.queuedInsertionEnqueuer
        ? (insertion) =>
            this.ports.host.queuedInsertionEnqueuer?.(sessionId, {
              ...insertion,
              originAgentRunId: insertion.originAgentRunId || agentRunId,
            })
        : undefined,
      registerBackgroundExecCommand: this.ports.host
        .backgroundExecCommandRegistrar
        ? (command) =>
            this.ports.host.backgroundExecCommandRegistrar?.(sessionId, {
              ...command,
              originAgentRunId: command.originAgentRunId || agentRunId,
            })
        : undefined,
      completeBackgroundExecCommand: this.ports.host
        .backgroundExecCommandCompleter
        ? (command) =>
            this.ports.host.backgroundExecCommandCompleter?.(sessionId, {
              ...command,
              originAgentRunId: command.originAgentRunId || agentRunId,
            })
        : undefined,
      registerBackgroundFileTransfer: this.ports.host
        .backgroundFileTransferRegistrar
        ? (transfer) =>
            this.ports.host.backgroundFileTransferRegistrar?.(sessionId, {
              ...transfer,
              originAgentRunId: transfer.originAgentRunId || agentRunId,
            })
        : undefined,
      completeBackgroundFileTransfer: this.ports.host
        .backgroundFileTransferCompleter
        ? (transfer) =>
            this.ports.host.backgroundFileTransferCompleter?.(sessionId, {
              ...transfer,
              originAgentRunId: transfer.originAgentRunId || agentRunId,
            })
        : undefined,
      signal: config?.signal,
    };
  }
}
