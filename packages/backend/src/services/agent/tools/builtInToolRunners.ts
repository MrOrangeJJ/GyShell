import type { z } from "zod";
import {
  createWriteStdinPolicyUserPrompt,
  USEFUL_SKILL_TAG,
  WRITE_STDIN_POLICY_DECISION_SCHEMA,
} from "../../AgentHelper/prompts";
import type { PlannedToolCall } from "../../AgentHelper/tool_batch_planner";
import {
  closeTerminalTabSchema,
  copyBetweenTabsSchema,
  createSkillSchema,
  createTerminalTabSchema,
  readCommandOutputSchema,
  readFileTransferStatusSchema,
  readTerminalTabSchema,
  reconnectTerminalTabSchema,
  skillToolSchema,
  toolImplementations,
  waitSchema,
  waitTerminalIdleSchema,
  writeStdinSchema,
} from "../../AgentHelper/tools";
import { runSkillTool } from "../../AgentHelper/tools/skill_tools";
import {
  formatTerminalUnavailableForTool,
  resolveTerminalForTool,
} from "../../AgentHelper/tools/terminal_runtime_guard";
import type { ToolExecutionContext } from "../../AgentHelper/types";
import { isAbortError } from "../../llmCore/error_predicates";
import { parseStrictJsonObject } from "../../llmCore/text";
import type { ISkillRuntime } from "../../runtimeContracts";
import { type AgentEventSink, throwIfAborted } from "../agentPorts";
import type { AgentGraphState } from "../graph/graphState";
import type { SessionModelBindings } from "../modelBindings";
import type { ModelDecisions } from "../modelDecisions";
import { buildActionModelHistoryBeforeActiveToolBatch } from "./actionModelHistory";

/** One call of the `tools` node. */
export interface BuiltInToolCall {
  toolCall: PlannedToolCall;
  state: AgentGraphState;
  executionContext: ToolExecutionContext;
  signal: AbortSignal | undefined;
}

type ValidatedToolRunner = (
  args: unknown,
  context: ToolExecutionContext,
) => Promise<string>;

/** Tools that only need their arguments validated. */
const VALIDATED_TOOL_RUNNERS: ReadonlyMap<string, ValidatedToolRunner> =
  new Map<string, ValidatedToolRunner>([
    [
      "read_terminal_tab",
      (args, context) =>
        toolImplementations.readTerminalTab(
          readTerminalTabSchema.parse(args),
          context,
        ),
    ],
    [
      "read_command_output",
      (args, context) =>
        toolImplementations.readCommandOutput(
          readCommandOutputSchema.parse(args),
          context,
        ),
    ],
    [
      "reconnect_terminal_tab",
      (args, context) =>
        toolImplementations.reconnectTerminalTab(
          reconnectTerminalTabSchema.parse(args),
          context,
        ),
    ],
    [
      "create_terminal_tab",
      (args, context) =>
        toolImplementations.createTerminalTab(
          createTerminalTabSchema.parse(args),
          context,
        ),
    ],
    [
      "close_terminal_tab",
      (args, context) =>
        toolImplementations.closeTerminalTab(
          closeTerminalTabSchema.parse(args),
          context,
        ),
    ],
    [
      "wait",
      (args, context) =>
        toolImplementations.wait(waitSchema.parse(args), context),
    ],
    [
      "wait_terminal_idle",
      (args, context) =>
        toolImplementations.waitTerminalIdle(
          waitTerminalIdleSchema.parse(args),
          context,
        ),
    ],
    [
      "copy_between_tabs",
      (args, context) =>
        toolImplementations.copyBetweenTabs(
          copyBetweenTabsSchema.parse(args),
          context,
        ),
    ],
    [
      "read_file_transfer_status",
      (args, context) =>
        toolImplementations.readFileTransferStatus(
          readFileTransferStatusSchema.parse(args),
          context,
        ),
    ],
  ]);

/** Runs a tool of VALIDATED_TOOL_RUNNERS; every failure but a stop becomes the call's result. */
export async function runValidatedTool(call: BuiltInToolCall): Promise<string> {
  const { toolCall, executionContext, signal } = call;
  const run = VALIDATED_TOOL_RUNNERS.get(toolCall.name);
  if (!run) return `Tool "${toolCall.name}" is not supported.`;
  try {
    return await run(toolCall.args || {}, executionContext);
  } catch (err) {
    rethrowIfStopped(err, signal);
    return `Parameter validation error for ${toolCall.name}: ${(err as Error).message}`;
  }
}

export async function runSkillToolCall(
  call: BuiltInToolCall,
  ports: { skillService: ISkillRuntime; events: AgentEventSink },
): Promise<string> {
  const { sessionId, messageId } = call.executionContext;
  const validatedArgs = skillToolSchema.safeParse(
    parseObjectArgs(call.toolCall.args),
  );
  if (!validatedArgs.success) {
    return `Parameter validation error for skill: ${validatedArgs.error.message}`;
  }
  const args = validatedArgs.data;
  ports.events.sendEvent(sessionId, {
    messageId,
    type: "sub_tool_started",
    title: "Skill",
    hint: `${args.name}...`,
    input: JSON.stringify(args),
  });
  const outcome = await runSkillTool(args, ports.skillService, call.signal);
  throwIfAborted(call.signal);
  const result = outcome.message;

  // Only emit content delta on success: error messages do not contain USEFUL_SKILL_TAG
  // and splitting by it would yield undefined at index [1].
  if (outcome.kind === "text") {
    const skillContent = result.split(USEFUL_SKILL_TAG)[1].trim();
    ports.events.sendEvent(sessionId, {
      messageId,
      type: "sub_tool_delta",
      outputDelta: skillContent,
    });
  }

  ports.events.sendEvent(sessionId, {
    messageId,
    type: "sub_tool_finished",
  });
  return result;
}

export async function runCreateSkillToolCall(
  call: BuiltInToolCall,
  ports: { skillService: ISkillRuntime; events: AgentEventSink },
): Promise<string> {
  const { sessionId, messageId } = call.executionContext;
  const validatedArgs = createSkillSchema.safeParse(
    parseObjectArgs(call.toolCall.args),
  );
  if (!validatedArgs.success) {
    return `Parameter validation error for create_skill: ${validatedArgs.error.message}`;
  }
  const args = validatedArgs.data;
  // the next model_request re-reads the skills, so the new one needs no reload here
  const outcome = await toolImplementations.runCreateSkillTool(
    args,
    ports.skillService,
    call.signal,
  );
  throwIfAborted(call.signal);
  ports.events.sendEvent(sessionId, {
    messageId,
    type: "tool_call",
    toolName: "create_skill",
    input: JSON.stringify(args),
    output: outcome.message,
  });
  return outcome.message;
}

/** `blocked`: the action model refused the input; nothing was sent to the terminal. */
export async function runWriteStdinToolCall(
  call: BuiltInToolCall,
  ports: {
    modelBindings: Pick<SessionModelBindings, "getSessionModelBinding">;
    decisions: Pick<ModelDecisions, "getActionModelPolicyDecision">;
  },
): Promise<{ content: string; blocked: boolean }> {
  const { toolCall, state, executionContext, signal } = call;
  const { sessionId } = executionContext;
  const sessionBinding = ports.modelBindings.getSessionModelBinding(sessionId);
  try {
    const validatedArgs = writeStdinSchema.parse(toolCall.args || {});
    const refuse = (output: string) => {
      executionContext.sendEvent(sessionId, {
        messageId: executionContext.messageId,
        type: "tool_call",
        toolName: "write_stdin",
        input: JSON.stringify(validatedArgs.sequence ?? []),
        output,
      });
      return { content: output, blocked: false };
    };
    const resolvedTerminal = resolveTerminalForTool(
      executionContext,
      validatedArgs.terminalId,
    );
    if (!resolvedTerminal.ok) return refuse(resolvedTerminal.message);
    if (!resolvedTerminal.snapshot.canWrite) {
      return refuse(
        formatTerminalUnavailableForTool(
          resolvedTerminal.snapshot,
          "send input to this terminal",
        ),
      );
    }

    if (
      state.writeStdinActionModelEnabled !== false &&
      sessionBinding.gate.roles.includes("action")
    ) {
      const finalMessagesForActionModel = [
        ...buildActionModelHistoryBeforeActiveToolBatch(state),
        createWriteStdinPolicyUserPrompt({
          chars: validatedArgs.sequence ?? [],
        }),
      ];

      let decision: z.infer<typeof WRITE_STDIN_POLICY_DECISION_SCHEMA>;
      try {
        decision = await ports.decisions.getActionModelPolicyDecision(
          sessionId,
          finalMessagesForActionModel,
          WRITE_STDIN_POLICY_DECISION_SCHEMA,
          signal,
          "write_stdin",
          "action_write_stdin",
        );
      } catch (err: any) {
        rethrowIfStopped(err, signal);
        console.warn(
          "[AgentService_v2] Action model decision for write_stdin failed after retries, falling back to allow:",
          err,
        );
        decision = { decision: "allow", reason: "Action model error" };
      }

      if (decision.decision === "block") {
        const blockReason = `This call was blocked because the auditor found issues: ${decision.reason}\n\nActually, your intention might be different. Please re-read the description of the write_stdin tool to confirm what you really want to do, and then call write_stdin again with the correct parameters.`;
        console.log(
          "[AgentService_v2] Action model decision for write_stdin blocked:",
          blockReason,
        );
        return { content: blockReason, blocked: true };
      }
    }

    return {
      content: await toolImplementations.writeStdin(
        validatedArgs,
        executionContext,
      ),
      blocked: false,
    };
  } catch (err) {
    rethrowIfStopped(err, signal);
    return {
      content: `Parameter validation error for write_stdin: ${(err as Error).message}`,
      blocked: false,
    };
  }
}

/** A stop (the error itself, or the run's signal) ends the node; it is never a tool result. */
function rethrowIfStopped(
  error: unknown,
  signal: AbortSignal | undefined,
): void {
  if (isAbortError(error)) throw error;
  throwIfAborted(signal);
}

/** Arguments a provider sent as JSON text are read as the object they encode; unreadable text as no arguments. */
function parseObjectArgs(rawArgs: unknown): unknown {
  const args = rawArgs || {};
  if (typeof args !== "string") return args;
  try {
    return parseStrictJsonObject(args);
  } catch {
    return {};
  }
}
