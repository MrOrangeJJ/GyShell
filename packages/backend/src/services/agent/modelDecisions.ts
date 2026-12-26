import type { BaseMessage } from "@langchain/core/messages";
import { v4 as uuidv4 } from "uuid";
import type { z } from "zod";
import { invokeDecisionWithRetry } from "../AgentHelper/utils/model_decision";
import { buildDynamicRequestHistory } from "../AgentHelper/utils/model_messages";
import type { CallSite } from "../model/contracts";
import { DECISION_STRATEGY } from "../model/decisionOutput";
import { ModelCallError, ModelGateError } from "../model/errors";
import type { ModelCallRetrier } from "./agentPorts";
import type { SessionModelBindings } from "./modelBindings";
import type { ModelInputSources } from "./modelInputSources";
import { MODEL_RETRY_DELAYS_MS, MODEL_RETRY_MAX } from "./modelRetryPolicy";

export interface ModelDecisionsPorts {
  modelBindings: Pick<SessionModelBindings, "getSessionModelBinding">;
  retrier: ModelCallRetrier;
  modelInput: ModelInputSources;
}

/** Schema decisions of the action, thinking and compaction roles (policy checks, guards, audits, summaries). */
export class ModelDecisions {
  constructor(private readonly ports: ModelDecisionsPorts) {}

  async getActionModelPolicyDecision<T extends z.ZodTypeAny>(
    sessionId: string,
    messages: BaseMessage[],
    schema: T,
    signal: AbortSignal | undefined,
    decisionName: string,
    callSite: CallSite,
  ): Promise<z.infer<T>> {
    return await this.invokeModelDecision({
      sessionId,
      role: "action",
      callSite,
      decisionName,
      messages,
      schema,
      signal,
    });
  }

  async getThinkingModelDecision<T extends z.ZodTypeAny>(
    sessionId: string,
    messages: BaseMessage[],
    schema: T,
    signal: AbortSignal | undefined,
    decisionName: string,
    callSite: CallSite,
  ): Promise<z.infer<T>> {
    const sessionBinding =
      this.ports.modelBindings.getSessionModelBinding(sessionId);
    return await this.invokeModelDecision({
      sessionId,
      role: "thinking",
      callSite,
      decisionName,
      messages: buildDynamicRequestHistory(messages, {
        modelSupportsImage: sessionBinding.readFileSupport.image,
      }),
      schema,
      signal,
    });
  }

  async getCompactionModelDecision<T extends z.ZodTypeAny>(
    sessionId: string,
    messages: BaseMessage[],
    schema: T,
    signal: AbortSignal | undefined,
    decisionName: string,
    callSite: CallSite,
  ): Promise<z.infer<T>> {
    const sessionBinding =
      this.ports.modelBindings.getSessionModelBinding(sessionId);
    return await this.invokeModelDecision({
      sessionId,
      role: "compaction",
      callSite,
      decisionName,
      messages: buildDynamicRequestHistory(messages, {
        modelSupportsImage: sessionBinding.readFileSupport.image,
      }),
      schema,
      signal,
    });
  }

  /**
   * One decision through the session's gate (action, guard, self-correction and compaction decisions): one plain
   * decision tool call on the role's model, each attempt on a freshly sanitized request view (invokeDecisionWithRetry).
   * A failure is rethrown as the original provider/transport error.
   */
  async invokeModelDecision<T extends z.ZodTypeAny>(input: {
    sessionId: string;
    role: "action" | "thinking" | "compaction";
    callSite: CallSite;
    decisionName: string;
    messages: BaseMessage[];
    schema: T;
    signal: AbortSignal | undefined;
  }): Promise<z.infer<T>> {
    const sessionBinding = this.ports.modelBindings.getSessionModelBinding(
      input.sessionId,
    );
    return await invokeDecisionWithRetry({
      gate: sessionBinding.gate,
      role: input.role,
      callSite: input.callSite,
      decisionName: input.decisionName,
      schema: input.schema,
      messages: input.messages,
      run: { sessionId: input.sessionId, turnId: uuidv4() },
      signal: input.signal,
      helpers: this.ports.retrier,
      maxRetries: MODEL_RETRY_MAX,
      delaysMs: MODEL_RETRY_DELAYS_MS,
      onRetry: (attempt) => {
        console.log(
          `[AgentService_v2] Retrying plain-tool-stream ${input.role} decision for ${input.decisionName} (attempt ${attempt + 1})...`,
        );
      },
      onAttemptError: (error) => warnMissingDecisionToolCall(error, input.role),
      modelSupportsImage: sessionBinding.readFileSupport.image,
      getCommandOutputBackingSource:
        this.ports.modelInput.getCommandOutputBackingSource,
      terminalReferenceMigrationResolver:
        this.ports.modelInput.terminalReferenceMigrationResolver,
    });
  }
}

/** Diagnostics of a decision that came back without a tool call (the same details on every API). */
export function warnMissingDecisionToolCall(
  error: unknown,
  kind: string,
): void {
  const original = error instanceof ModelCallError ? error.cause : error;
  if (
    !(original instanceof ModelGateError) ||
    original.details.strategy !== DECISION_STRATEGY
  ) {
    return;
  }
  const details = original.details as Record<string, any>;
  const rawToolCalls: any[] = Array.isArray(details.rawToolCalls)
    ? details.rawToolCalls
    : [];
  console.warn("[AgentService_v2] No tool call returned for schema decision.", {
    decisionName: details.decisionName,
    kind,
    modelToolName: details.modelToolName,
    strategy: details.strategy,
    responseText: details.responseText,
    parsedToolCalls: details.parsedToolCalls,
    rawToolCalls,
    invalidToolCalls: details.invalidToolCalls,
    firstRawFunctionArguments: rawToolCalls[0]?.function?.arguments,
  });
}
