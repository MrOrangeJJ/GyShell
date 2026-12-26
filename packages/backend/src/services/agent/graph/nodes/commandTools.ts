import { RunnableLambda } from "@langchain/core/runnables";
import type { z } from "zod";
import type { TerminalTab } from "../../../../types";
import { deferTerminalMutationsAfterRuntimeBoundary } from "../../../AgentHelper/tool_batch_planner";
import {
  execCommandSchema,
  toolImplementations,
} from "../../../AgentHelper/tools";
import { parseCommandOutputEnvelopeContract } from "../../../AgentHelper/tools/command_output_contract";
import {
  formatTerminalUnavailableForTool,
  resolveTerminalForTool,
} from "../../../AgentHelper/tools/terminal_runtime_guard";
import type { ToolExecutionContext } from "../../../AgentHelper/types";
import type { TerminalService } from "../../../TerminalService";
import { isAbortError } from "../../../llmCore/error_predicates";
import { type AgentEventSink, throwIfAborted } from "../../agentPorts";
import type { ModelDecisions } from "../../modelDecisions";
import {
  commandSettlementRank,
  type CommandSettlements,
} from "../../run/commandSettlements";
import type { AgentRunRegistry } from "../../run/runScope";
import { NowaitAudit } from "../../tools/nowaitAudit";
import {
  completeToolCallWithoutExecution,
  createToolMessage,
} from "../../tools/toolCallResults";
import type { ToolExecutionContexts } from "../../tools/toolExecutionContexts";
import type { ToolPlanning } from "../../tools/toolPlanning";
import {
  type AgentGraphState,
  type AgentGraphUpdate,
  type AgentNodeConfig,
  pendingToolCallsOf,
  requireStateSessionId,
} from "../graphState";

export interface CommandToolsNodePorts {
  terminalService: Pick<TerminalService, "getRecentOutput" | "getActiveTaskId">;
  planning: Pick<
    ToolPlanning,
    "getDispatchRefusalReason" | "createToolBatchPlanningEnvironment"
  >;
  executionContexts: Pick<ToolExecutionContexts, "createExecutionContext">;
  settlements: Pick<CommandSettlements, "persistSettledExecCommandToolResult">;
  decisions: Pick<ModelDecisions, "getActionModelPolicyDecision">;
  runs: Pick<AgentRunRegistry, "find" | "captureAbortedMessages">;
  events: AgentEventSink;
}

type CommandResultReport = Parameters<
  NonNullable<ToolExecutionContext["replaceExecCommandToolResult"]>
>[0];

/** `command_tools`: runs exec_command. */
export function createCommandToolsNode(ports: CommandToolsNodePorts) {
  return RunnableLambda.from(
    async (
      state: AgentGraphState,
      config?: AgentNodeConfig,
    ): Promise<AgentGraphUpdate> => {
      const sessionId = requireStateSessionId(state);
      const physicalRunId = ports.runs.find(state.physicalRunId)?.physicalRunId;
      const signal = config?.signal;
      throwIfAborted(signal);

      const queue = pendingToolCallsOf(state);
      const toolCall = queue[0];
      if (!toolCall || toolCall.name !== "exec_command") return state;
      const refusalReason = ports.planning.getDispatchRefusalReason(toolCall);
      if (refusalReason) {
        return completeToolCallWithoutExecution(
          ports.events,
          state,
          queue,
          toolCall,
          refusalReason,
        );
      }

      const toolMessage = createToolMessage(toolCall);
      const messageId = toolMessage.additional_kwargs
        ._gyshellMessageId as string;
      const executionContext = ports.executionContexts.createExecutionContext(
        sessionId,
        messageId,
        config,
        toolCall,
      );
      const settleWith = (content: string): AgentGraphUpdate => {
        toolMessage.content = content;
        return {
          messages: [...state.messages, toolMessage],
          sessionId,
          pendingToolCalls: queue.slice(1),
        };
      };

      let validated: z.infer<typeof execCommandSchema>;
      try {
        validated = execCommandSchema.parse(toolCall.args || {});
      } catch (err) {
        return settleWith(
          `Parameter validation error for exec_command: ${(err as Error).message}`,
        );
      }

      const resolvedTerminal = resolveTerminalForTool(
        executionContext,
        validated.terminalId,
      );
      if (!resolvedTerminal.ok) return settleWith(resolvedTerminal.message);
      const terminal = resolvedTerminal.terminal;
      const liveResult = new LiveCommandResult(terminal.id, (report) => {
        toolMessage.content = report.content;
      });
      // stays connected after this node ended: a command left running settles its stored result later
      executionContext.replaceExecCommandToolResult = (report) => {
        if (!liveResult.accept(report) || !liveResult.isSettled()) return;
        ports.settlements.persistSettledExecCommandToolResult({
          sessionId,
          messageId,
          ...report,
        });
      };
      if (!resolvedTerminal.snapshot.canRunCommand) {
        return settleWith(
          formatTerminalUnavailableForTool(
            resolvedTerminal.snapshot,
            "run commands in this terminal",
          ),
        );
      }

      let outcome: CommandOutcome;
      try {
        outcome =
          validated.waitMode === "nowait"
            ? {
                resultText: await toolImplementations.runCommandNowait(
                  validated,
                  executionContext,
                ),
                leavesTerminalBusy: false,
              }
            : await runWaitedCommand(ports, {
                state,
                signal,
                terminal,
                validated,
                executionContext,
              });
      } catch (error) {
        if (isAbortError(error) && liveResult.text !== undefined) {
          ports.runs.captureAbortedMessages(physicalRunId, toolMessage);
        }
        throw error;
      }

      const activeTaskId =
        typeof ports.terminalService.getActiveTaskId === "function"
          ? ports.terminalService.getActiveTaskId(terminal.id)
          : undefined;
      const leavesTerminalBusy =
        outcome.leavesTerminalBusy || Boolean(activeTaskId);
      if (leavesTerminalBusy) {
        deferTerminalMutationsAfterRuntimeBoundary(
          queue.slice(1),
          terminal.id,
          toolCall,
          ports.planning.createToolBatchPlanningEnvironment(),
        );
      }

      return {
        ...settleWith(liveResult.text ?? outcome.resultText),
        ...(state._gyshellParallelToolIsolation === true && leavesTerminalBusy
          ? { _gyshellRuntimeTerminalBoundaryId: terminal.id }
          : {}),
      };
    },
  );
}

interface CommandOutcome {
  resultText: string;
  /** the command went on in the background, or its terminal runtime changed */
  leavesTerminalBusy: boolean;
}

async function runWaitedCommand(
  ports: Pick<CommandToolsNodePorts, "terminalService" | "decisions">,
  command: {
    state: AgentGraphState;
    signal: AbortSignal | undefined;
    terminal: TerminalTab;
    validated: z.infer<typeof execCommandSchema>;
    executionContext: ToolExecutionContext;
  },
): Promise<CommandOutcome> {
  const { state, signal, terminal, validated, executionContext } = command;
  const audit = new NowaitAudit(ports.decisions, {
    state,
    sessionId: executionContext.sessionId,
    command: validated.command,
    terminal,
    recentOutput: ports.terminalService.getRecentOutput(terminal.id) || "",
    signal,
  });
  const outcome: CommandOutcome = { resultText: "", leavesTerminalBusy: false };
  const markBusy = () => {
    outcome.leavesTerminalBusy = true;
  };
  try {
    outcome.resultText = await toolImplementations.runCommand(
      validated,
      executionContext,
      {
        shouldSkipWait: () => audit.shouldSkipWait(),
        getSkipWaitReason: () => audit.getSkipWaitReason(),
        onContinuesInBackground: markBusy,
        onRuntimeBoundary: markBusy,
      },
    );
  } finally {
    await audit.stop();
  }
  return outcome;
}

/** The newest state a command reported for its tool result. Reports only move it forward (commandSettlementRank). */
class LiveCommandResult {
  text: string | undefined;
  private contract: ReturnType<typeof parseCommandOutputEnvelopeContract>;

  constructor(
    private readonly terminalId: string,
    private readonly onAccepted: (report: CommandResultReport) => void,
  ) {}

  /** False: the report is not of this command, or not newer than what is known. */
  accept(report: CommandResultReport): boolean {
    const contract = parseCommandOutputEnvelopeContract(report.content);
    if (
      !contract ||
      report.terminalId !== this.terminalId ||
      contract.terminalId !== report.terminalId ||
      contract.historyCommandMatchId !== report.historyCommandMatchId ||
      (this.contract !== undefined &&
        (commandSettlementRank(this.contract) >
          commandSettlementRank(contract) ||
          (commandSettlementRank(this.contract) ===
            commandSettlementRank(contract) &&
            this.contract.executionState !== "running")))
    ) {
      return false;
    }
    this.text = report.content;
    this.contract = contract;
    this.onAccepted(report);
    return true;
  }

  isSettled(): boolean {
    return (
      this.contract !== undefined && this.contract.executionState !== "running"
    );
  }
}
