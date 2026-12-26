import { RunnableLambda } from "@langchain/core/runnables";
import type { ISkillRuntime } from "../../../runtimeContracts";
import { type AgentEventSink, throwIfAborted } from "../../agentPorts";
import type { SessionModelBindings } from "../../modelBindings";
import type { ModelDecisions } from "../../modelDecisions";
import {
  type BuiltInToolCall,
  runCreateSkillToolCall,
  runSkillToolCall,
  runValidatedTool,
  runWriteStdinToolCall,
} from "../../tools/builtInToolRunners";
import {
  completeToolCallWithoutExecution,
  createSyntheticToolMessage,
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

export interface ToolsNodePorts {
  planning: Pick<ToolPlanning, "getDispatchRefusalReason">;
  executionContexts: Pick<ToolExecutionContexts, "createExecutionContext">;
  modelBindings: Pick<SessionModelBindings, "getSessionModelBinding">;
  decisions: Pick<ModelDecisions, "getActionModelPolicyDecision">;
  skillService: ISkillRuntime;
  events: AgentEventSink;
}

/** `tools`: the built-in tools without a node of their own, and every call the planner refused. */
export function createToolsNode(ports: ToolsNodePorts) {
  return RunnableLambda.from(
    async (
      state: AgentGraphState,
      config?: AgentNodeConfig,
    ): Promise<AgentGraphUpdate> => {
      const sessionId = requireStateSessionId(state);
      const signal = config?.signal;
      throwIfAborted(signal);

      const queue = pendingToolCallsOf(state);
      const toolCall = queue[0];
      if (!toolCall) return state;

      if (toolCall._gyshellExecution?.mode === "not_executed") {
        return completeToolCallWithoutExecution(
          ports.events,
          state,
          queue,
          toolCall,
          toolCall._gyshellExecution.reason ||
            "GyShell deferred this call at a model-visible execution boundary.",
          toolCall._gyshellExecution.retryable !== false,
        );
      }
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
      const executionContext = ports.executionContexts.createExecutionContext(
        sessionId,
        toolMessage.additional_kwargs._gyshellMessageId as string,
        config,
        toolCall,
      );
      const call: BuiltInToolCall = {
        toolCall,
        state,
        executionContext,
        signal,
      };
      let interruptedByQueuedInsertion = false;

      switch (toolCall.name) {
        case "skill":
          toolMessage.content = await runSkillToolCall(call, ports);
          break;
        case "create_skill":
          toolMessage.content = await runCreateSkillToolCall(call, ports);
          break;
        case "write_stdin": {
          const outcome = await runWriteStdinToolCall(call, ports);
          toolMessage.content = outcome.content;
          if (outcome.blocked) {
            return {
              messages: [...state.messages, toolMessage],
              sessionId,
              pendingToolCalls: queue.slice(1),
            };
          }
          break;
        }
        case "wait":
          executionContext.markWaitInterruptedByQueuedInsertion = () => {
            interruptedByQueuedInsertion = true;
          };
          toolMessage.content = await runValidatedTool(call);
          break;
        default:
          toolMessage.content = await runValidatedTool(call);
      }

      throwIfAborted(signal);
      const interruptedToolMessages = interruptedByQueuedInsertion
        ? queue.slice(1).map((pendingCall) =>
            createSyntheticToolMessage(pendingCall, {
              status: "not_executed",
              reason: `A queued user insertion interrupted the batch after tool call "${toolCall.id}". Replan this call after reading the inserted message.`,
              retryable: true,
            }),
          )
        : [];

      return {
        messages: [...state.messages, toolMessage, ...interruptedToolMessages],
        sessionId,
        pendingToolCalls: interruptedByQueuedInsertion ? [] : queue.slice(1),
      };
    },
  );
}
