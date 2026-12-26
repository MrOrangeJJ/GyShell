import {
  AIMessage,
  type BaseMessage,
  HumanMessage,
} from "@langchain/core/messages";
import { RunnableLambda } from "@langchain/core/runnables";
import { v4 as uuidv4 } from "uuid";
import type { z } from "zod";
import {
  CONTINUE_INSTRUCTION_TAG,
  createTaskCompletionDecisionUserPrompt,
  createTaskContinueInstructionUserPrompt,
  TASK_COMPLETION_DECISION_SCHEMA,
  TASK_CONTINUE_INSTRUCTION_SCHEMA,
} from "../../../AgentHelper/prompts";
import {
  buildUnfinishedExecCommandContinueInstruction,
  buildUnfinishedFileTransferContinueInstruction,
} from "../../../AgentHelper/queuedInsertions";
import { isAbortError } from "../../../llmCore/error_predicates";
import type { AgentEventSink } from "../../agentPorts";
import { normalizeLogReason } from "../../logReason";
import type { ModelDecisions } from "../../modelDecisions";
import type { RunInbox } from "../../run/runInbox";
import { emitRemoveMessageIfPresent } from "../../uiRetractions";
import {
  type AgentGraphState,
  type AgentGraphUpdate,
  type AgentNodeConfig,
  requireStateSessionId,
} from "../graphState";

export interface TaskCompletionGuardNodePorts {
  inbox: Pick<
    RunInbox,
    | "consumeUnfinishedBackgroundExecCommandsForGuard"
    | "consumeUnfinishedBackgroundFileTransfersForGuard"
    | "appendQueuedInsertionMessagesForContinue"
  >;
  decisions: Pick<ModelDecisions, "getThinkingModelDecision">;
  events: AgentEventSink;
}

type CompletionDecision = z.infer<typeof TASK_COMPLETION_DECISION_SCHEMA>;

/**
 * `task_completion_guard`: decides whether the turn may end. In this order, it goes on for unfinished background
 * commands, unfinished file transfers, queued insertions, and a task the thinking model finds incomplete.
 */
export function createTaskCompletionGuardNode(
  ports: TaskCompletionGuardNodePorts,
) {
  return RunnableLambda.from(
    async (
      state: AgentGraphState,
      config?: AgentNodeConfig,
    ): Promise<AgentGraphUpdate> => {
      const sessionId = requireStateSessionId(state);

      const messages: BaseMessage[] = [...state.messages];
      const lastMessage = messages[messages.length - 1];
      const lastMessageIsAi = AIMessage.isInstance(lastMessage);
      const guardMessages =
        lastMessageIsAi || messages.length === 0
          ? messages
          : messages.slice(0, -1);

      if (!lastMessageIsAi && lastMessage) {
        console.warn(
          `[AgentService_v2][task_guard] Last model response was not an AI message (type=${(lastMessage as any)?.type || "unknown"}). Dropping it before completion audit (sessionId=${sessionId}).`,
        );
      }

      const settle = (
        completionGuardDecision: "end" | "continue",
        nextMessages: BaseMessage[],
      ): AgentGraphUpdate => ({
        messages: nextMessages,
        sessionId,
        pendingToolCalls: [],
        completionGuardDecision,
      });
      /** Goes on with an instruction in place of the answer that wanted to end the turn. */
      const continueWithInstruction = (
        instruction: string,
        inputKind: string,
      ): AgentGraphUpdate => {
        emitRemoveMessageIfPresent(ports.events, sessionId, lastMessage);
        const continueMessage = new HumanMessage(
          `${CONTINUE_INSTRUCTION_TAG}${instruction}`,
        );
        (continueMessage as any).additional_kwargs = {
          _gyshellMessageId: uuidv4(),
          input_kind: inputKind,
        };
        return settle("continue", [...guardMessages, continueMessage]);
      };
      const takeQueuedInsertions = () =>
        ports.inbox.appendQueuedInsertionMessagesForContinue(
          sessionId,
          guardMessages,
          lastMessage,
        );

      if (guardMessages.length === 0) return settle("end", guardMessages);

      const guardTail = guardMessages[guardMessages.length - 1];
      const toolCalls: any[] = Array.isArray((guardTail as any)?.tool_calls)
        ? (guardTail as any).tool_calls
        : [];
      if (toolCalls.length > 0) return settle("continue", guardMessages);

      const unfinishedBackgroundCommands =
        ports.inbox.consumeUnfinishedBackgroundExecCommandsForGuard(sessionId);
      if (unfinishedBackgroundCommands.length > 0) {
        return continueWithInstruction(
          buildUnfinishedExecCommandContinueInstruction(
            unfinishedBackgroundCommands,
          ),
          "unfinished_background_exec_command_guard",
        );
      }

      const unfinishedBackgroundTransfers =
        ports.inbox.consumeUnfinishedBackgroundFileTransfersForGuard(sessionId);
      if (unfinishedBackgroundTransfers.length > 0) {
        return continueWithInstruction(
          buildUnfinishedFileTransferContinueInstruction(
            unfinishedBackgroundTransfers,
          ),
          "unfinished_background_file_transfer_guard",
        );
      }

      const queued = takeQueuedInsertions();
      if (queued.inserted) return settle("continue", queued.messages);

      const completionDecision = await auditCompletion(
        ports.decisions,
        sessionId,
        guardMessages,
        config?.signal,
      );
      if (completionDecision.is_fully_completed) {
        const queuedDuringAudit = takeQueuedInsertions();
        if (queuedDuringAudit.inserted) {
          return settle("continue", queuedDuringAudit.messages);
        }
        console.log(
          `[AgentService_v2][task_guard] Completion confirmed. reason=${normalizeLogReason(completionDecision.reason)}`,
        );
        return settle("end", guardMessages);
      }
      console.log(
        `[AgentService_v2][task_guard] Triggered continue. reason=${normalizeLogReason(completionDecision.reason)}`,
      );

      const continueInstruction = await requestContinueInstruction(
        ports.decisions,
        sessionId,
        guardMessages,
        completionDecision,
        config?.signal,
      );
      return continueWithInstruction(
        appendTaskGuardSummaryReminder(continueInstruction),
        "continue_instruction",
      );
    },
  );
}

/** Whether the task is done, by the thinking model. An audit that fails ends the turn. */
async function auditCompletion(
  decisions: TaskCompletionGuardNodePorts["decisions"],
  sessionId: string,
  guardMessages: BaseMessage[],
  signal: AbortSignal | undefined,
): Promise<CompletionDecision> {
  try {
    return await decisions.getThinkingModelDecision(
      sessionId,
      [...guardMessages, createTaskCompletionDecisionUserPrompt()],
      TASK_COMPLETION_DECISION_SCHEMA,
      signal,
      "task_completion_guard",
      "guard_task_completion",
    );
  } catch (err) {
    if (isAbortError(err) || signal?.aborted) {
      console.log(
        "[AgentService_v2][task_guard] Abort trigger received during completion audit.",
      );
      throw err;
    }
    console.log(
      "[AgentService_v2][task_guard] Completion audit unavailable. fallback=end.",
    );
    return {
      is_fully_completed: true,
      reason: "Completion audit unavailable",
    };
  }
}

async function requestContinueInstruction(
  decisions: TaskCompletionGuardNodePorts["decisions"],
  sessionId: string,
  guardMessages: BaseMessage[],
  completionDecision: CompletionDecision,
  signal: AbortSignal | undefined,
): Promise<string> {
  try {
    const { continue_instruction } = await decisions.getThinkingModelDecision(
      sessionId,
      [
        ...guardMessages,
        createTaskCompletionDecisionUserPrompt(),
        new AIMessage({
          content: JSON.stringify(completionDecision),
        }),
        createTaskContinueInstructionUserPrompt({
          completionReason: completionDecision.reason,
        }),
      ],
      TASK_CONTINUE_INSTRUCTION_SCHEMA,
      signal,
      "task_continue_instruction",
      "guard_task_continue",
    );
    return continue_instruction;
  } catch (err) {
    if (isAbortError(err) || signal?.aborted) {
      console.log(
        "[AgentService_v2][task_guard] Abort trigger received during continue-instruction generation.",
      );
      throw err;
    }
    console.log(
      "[AgentService_v2][task_guard] Continue instruction generation unavailable. use generic instruction.",
    );
    return "Continue the task. Re-check unmet requirements, choose the next best tool/approach, execute it, and verify result.";
  }
}

function appendTaskGuardSummaryReminder(instruction: string): string {
  const reminder =
    "- Once finished, please re-provide a full complete summary again, disregarding the previous summary.";
  const trimmed = String(instruction || "").trim();
  if (!trimmed) return reminder;
  if (trimmed.includes(reminder)) return trimmed;
  return `${trimmed}\n${reminder}`;
}
