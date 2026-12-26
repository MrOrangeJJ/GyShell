import type { ModelRole } from "@gyshell/shared";
import { type BaseMessage, HumanMessage } from "@langchain/core/messages";
import { RunnableLambda } from "@langchain/core/runnables";
import { v4 as uuidv4 } from "uuid";
import { SELF_CORRECTION_INPUT_TAG } from "../../../AgentHelper/prompts";
import { markEphemeral } from "../../../AgentHelper/utils/common";
import {
  buildDebugRawResponse,
  RAW_RESPONSE_KEY,
} from "../../../llmCore/raw_response";
import {
  EMPTY_MALFORMED_TOOL_CALL_FINISH_KEY,
  extractStreamedResponseUsage,
  getStreamedResponseModelName,
  isEmptyMalformedToolCallFinish,
} from "../../../llmCore/streamed_model_response";
import type { ModelCallGate } from "../../../model/callGate";
import type { AgentEventSink } from "../../agentPorts";
import type { AgentSettingsState } from "../../agentSettingsState";
import type { MainRequestTools } from "../../mainRequestTools";
import {
  getNextMainRequestMaxTokens,
  getNextMainRequestRole,
  type SessionModelBindings,
} from "../../modelBindings";
import { attachCommittedTurnMeta } from "../../run/committedTurn";
import type { RunInbox } from "../../run/runInbox";
import type { AgentRunRegistry } from "../../run/runScope";
import type { SelfCorrectionAudits } from "../../run/selfCorrectionAudits";
import {
  type AgentGraphState,
  type AgentGraphUpdate,
  type AgentNodeConfig,
  requireStateSessionId,
} from "../graphState";
import type { MainModelCall } from "./mainModelStream";
import {
  type MainModelTurn,
  type MainModelTurnPorts,
  requestMainModelTurn,
} from "./mainModelTurn";

/** Every eighth pass of a turn is audited for a wrong course. */
const SELF_CORRECTION_AUDIT_INTERVAL = 8;

export interface ModelRequestNodePorts extends MainModelTurnPorts {
  modelBindings: Pick<SessionModelBindings, "getSessionModelBinding">;
  mainRequestTools: Pick<MainRequestTools, "buildMainRequestTools">;
  settings: Pick<AgentSettingsState, "shouldKeepDebugPayloadInPersistence">;
  selfCorrection: Pick<
    SelfCorrectionAudits,
    "consumePendingInstruction" | "spawnSelfCorrectionAudit"
  >;
  inbox: Pick<
    RunInbox,
    "ackQueuedInsertionMessagesInState" | "consumeQueuedInsertionMessages"
  >;
  runs: Pick<
    AgentRunRegistry,
    "find" | "captureAbortedMessages" | "dropAbortedMessages"
  >;
}

/** `model_request`: one pass of the main model over the history. */
export function createModelRequestNode(ports: ModelRequestNodePorts) {
  return RunnableLambda.from(
    async (
      state: AgentGraphState,
      config?: AgentNodeConfig,
    ): Promise<AgentGraphUpdate> => {
      const sessionId = requireStateSessionId(state);
      const physicalRunId = ports.runs.find(state.physicalRunId)?.physicalRunId;
      ports.inbox.ackQueuedInsertionMessagesInState(sessionId, state.messages);
      const sessionBinding =
        ports.modelBindings.getSessionModelBinding(sessionId);
      const selfCorrectionEnabled =
        state.runtimeThinkingCorrectionEnabled !== false;

      const historyMessages = addPendingInputs(
        ports,
        sessionId,
        state.messages,
        selfCorrectionEnabled,
      );
      const passCount =
        (typeof state.modelRequestPassCount === "number"
          ? state.modelRequestPassCount
          : 0) + 1;
      if (
        selfCorrectionEnabled &&
        passCount % SELF_CORRECTION_AUDIT_INTERVAL === 0
      ) {
        ports.selfCorrection.spawnSelfCorrectionAudit(
          sessionId,
          historyMessages,
          config?.signal,
          passCount,
        );
      }

      const call: MainModelCall = {
        sessionId,
        physicalRunId,
        gate: sessionBinding.gate,
        // the role and window the token check measured this request for
        role: getNextMainRequestRole(state),
        // Ensure we get the freshest list from disk
        tools: await ports.mainRequestTools.buildMainRequestTools(
          sessionBinding,
          true,
        ),
        modelSupportsImage: sessionBinding.readFileSupport.image,
        signal: config?.signal,
      };
      const turn = await requestMainModelTurn(ports, call, {
        historyMessages,
        maxTokens: getNextMainRequestMaxTokens(sessionBinding, state),
        loopGuardEnabled: state.loopGuardEnabled !== false,
      });

      // A successful attempt supersedes any interrupted attempt captured under
      // the same physical run. Keeping the stale bundle would let a later stop
      // append obsolete assistant/tool messages to the accepted checkpoint.
      ports.runs.dropAbortedMessages(physicalRunId);
      annotateResponse(ports, call, turn);
      const currentTokens = reportTokenUsage(ports.events, state, call, turn);

      // Always reset pendingToolCalls here to avoid stale queue influencing routing.
      return {
        messages: [...turn.historyMessages, turn.response],
        // the channel's reducer keeps max_tokens
        token_state: {
          current_tokens: currentTokens,
        } as AgentGraphState["token_state"],
        sessionId,
        pendingToolCalls: [],
        pendingToolSupplementMessages: [],
        modelRequestPassCount: passCount,
      };
    },
  );
}

/** The history with what arrived since the last pass: a self-correction instruction, then queued insertions. */
function addPendingInputs(
  ports: Pick<ModelRequestNodePorts, "selfCorrection" | "inbox">,
  sessionId: string,
  messages: BaseMessage[],
  selfCorrectionEnabled: boolean,
): BaseMessage[] {
  const historyMessages: BaseMessage[] = [...messages];
  // taken even when the feature is off, so that no later pass gets it
  const pendingInstruction =
    ports.selfCorrection.consumePendingInstruction(sessionId);
  if (pendingInstruction && selfCorrectionEnabled) {
    const selfCorrectionMessage = new HumanMessage(
      `${SELF_CORRECTION_INPUT_TAG}${pendingInstruction.instruction}`,
    );
    (selfCorrectionMessage as any).additional_kwargs = {
      _gyshellMessageId: uuidv4(),
      input_kind: "self_correction",
    };
    historyMessages.push(selfCorrectionMessage);
  }
  historyMessages.push(
    ...ports.inbox.consumeQueuedInsertionMessages(sessionId),
  );
  return historyMessages;
}

/** Gives the accepted response its id, reasoning, turn metadata and (in debug mode) raw payload. */
function annotateResponse(
  ports: Pick<ModelRequestNodePorts, "runs" | "settings">,
  call: MainModelCall,
  turn: MainModelTurn,
): void {
  const { response, messageId, outcome } = turn;
  response.additional_kwargs = {
    ...(response.additional_kwargs || {}),
    _gyshellMessageId: messageId,
  };
  if (outcome.reasoningContent) {
    response.additional_kwargs.reasoning_content = outcome.reasoningContent;
  }
  if (outcome.turnResult) {
    attachCommittedTurnMeta({
      response,
      messageId,
      gate: call.gate,
      role: call.role,
      result: outcome.turnResult,
      sessionId: call.sessionId,
      run: ports.runs.find(call.physicalRunId),
    });
  }
  if (isEmptyMalformedToolCallFinish(response, outcome.debugRawChunks)) {
    response.additional_kwargs = {
      ...(response.additional_kwargs || {}),
      [EMPTY_MALFORMED_TOOL_CALL_FINISH_KEY]: true,
    };
    markEphemeral(response);
  }
  if (ports.settings.shouldKeepDebugPayloadInPersistence()) {
    const persistedRawResponse = buildDebugRawResponse(outcome.debugRawChunks);
    if (typeof persistedRawResponse !== "undefined") {
      response.additional_kwargs[RAW_RESPONSE_KEY] = persistedRawResponse;
    }
  } else if (response.additional_kwargs?.[RAW_RESPONSE_KEY]) {
    delete response.additional_kwargs[RAW_RESPONSE_KEY];
  }
}

/** Shows the usage the provider reported, if any, and returns the token count the next token check starts from. */
function reportTokenUsage(
  events: AgentEventSink,
  state: AgentGraphState,
  call: MainModelCall,
  turn: MainModelTurn,
): number {
  const { response, outcome } = turn;
  const usageInfo = extractStreamedResponseUsage(
    response,
    outcome.debugRawChunks,
  );
  if (!usageInfo) return state.token_state.current_tokens;
  const modelName =
    getStreamedResponseModelName(response, outcome.debugRawChunks) ||
    modelNameOfRole(call.gate, call.role) ||
    "unknown";
  events.sendEvent(call.sessionId, {
    type: "tokens_count",
    modelName,
    totalTokens: usageInfo.totalTokens,
    maxTokens: state.token_state.max_tokens, // Use static max from state
  });
  return usageInfo.totalTokens;
}

function modelNameOfRole(
  gate: ModelCallGate,
  role: ModelRole,
): string | undefined {
  try {
    return gate.target(role).model;
  } catch {
    return undefined;
  }
}
