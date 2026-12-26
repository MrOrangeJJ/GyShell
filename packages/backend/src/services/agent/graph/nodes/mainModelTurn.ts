import type { ModelRole } from "@gyshell/shared";
import type { BaseMessage, HumanMessage } from "@langchain/core/messages";
import { v4 as uuidv4 } from "uuid";
import {
  buildExhaustedLoopGuardResponse,
  createLoopGuardRedirectMessage,
  isLoopGuardInterruption,
  LOOP_GUARD_MAX_ATTEMPTS,
  LOOP_GUARD_RETRY_DELAYS_MS,
  type ResponseLoopMonitorOptions,
} from "../../../AgentHelper/utils/loop_guard";
import {
  buildDynamicRequestHistory,
  invokeWithRetryAndSanitizedInput,
} from "../../../AgentHelper/utils/model_messages";
import { delayUnlessAborted } from "../../../AgentHelper/utils/runtime";
import {
  isAbortError,
  isContextWindowExceededError,
} from "../../../llmCore/error_predicates";
import { extractText } from "../../../llmCore/text";
import type { ModelCallRetrier } from "../../agentPorts";
import type { HistoryCompactor } from "../../compaction/historyCompactor";
import { MODEL_RETRY_DELAYS_MS, MODEL_RETRY_MAX } from "../../modelRetryPolicy";
import type { AgentRunRegistry } from "../../run/runScope";
import {
  type MainModelAttemptOutcome,
  type MainModelCall,
  MainModelStream,
  type MainModelStreamPorts,
} from "./mainModelStream";

export interface MainModelTurnPorts extends MainModelStreamPorts {
  retrier: ModelCallRetrier;
  compactor: Pick<HistoryCompactor, "tryCompactHistory">;
  runs: Pick<
    AgentRunRegistry,
    "captureAbortedMessages" | "dropAbortedMessages"
  >;
}

export interface MainModelTurn {
  response: any;
  /** id of the reply's chat bubble, and of the message it is committed as */
  messageId: string;
  /** the history the reply answers; shorter than the one asked with when context recovery compacted it */
  historyMessages: BaseMessage[];
  outcome: MainModelAttemptOutcome;
}

/**
 * Asks the model for one reply. Loop guard: a looping attempt comes back as a LoopGuardInterruption. It is
 * re-requested with the same history plus one hidden redirect note (replaced, never stacked), at most
 * LOOP_GUARD_MAX_ATTEMPTS times.
 */
export async function requestMainModelTurn(
  ports: MainModelTurnPorts,
  call: MainModelCall,
  turn: {
    historyMessages: BaseMessage[];
    maxTokens: number;
    loopGuardEnabled: boolean;
  },
): Promise<MainModelTurn> {
  const { sessionId, physicalRunId, signal } = call;
  let historyMessages = turn.historyMessages;
  let loopGuardRedirect: HumanMessage | null = null;
  for (let loopAttempt = 1; ; loopAttempt += 1) {
    const messageId = uuidv4();
    const outcome: MainModelAttemptOutcome = {
      producedOutput: false,
      reasoningContent: "",
      debugRawChunks: [],
      turnResult: null,
    };
    const loopGuard: ResponseLoopMonitorOptions | null = turn.loopGuardEnabled
      ? { finalAttempt: loopAttempt >= LOOP_GUARD_MAX_ATTEMPTS }
      : null;
    const redirect = loopGuardRedirect;
    const reply = await invokeMainModelWithContextRecovery(ports, {
      sessionId,
      historyMessages,
      modelSupportsImage: call.modelSupportsImage,
      maxTokens: turn.maxTokens,
      physicalRunId,
      role: call.role,
      signal,
      canRecover: () => !outcome.producedOutput,
      // The redirect note is added to the request only, after any context
      // compaction, so it never enters history and no later request
      // inherits it.
      request: (requestMessages) =>
        requestWithTransportRetries(ports, call, {
          messages: redirect ? [...requestMessages, redirect] : requestMessages,
          messageId,
          loopGuard,
          outcome,
        }),
    });
    historyMessages = reply.historyMessages;
    if (!isLoopGuardInterruption(reply.response)) {
      return { response: reply.response, messageId, historyMessages, outcome };
    }

    const { trip } = reply.response;
    // The discarded attempt supersedes any failed transport attempt that
    // was captured for stop persistence.
    ports.runs.dropAbortedMessages(physicalRunId);
    console.warn(
      `[AgentService_v2] Loop guard discarded a looping model response (sessionId=${sessionId}, kind=${trip.kind}, attempt=${loopAttempt}/${LOOP_GUARD_MAX_ATTEMPTS}): ${trip.detail}.`,
    );
    if (loopAttempt >= LOOP_GUARD_MAX_ATTEMPTS) {
      const response: any = buildExhaustedLoopGuardResponse(trip);
      if (!response) {
        throw new Error(
          `Model stream ended with an empty unusable response (the model kept repeating itself in ${LOOP_GUARD_MAX_ATTEMPTS} attempts).`,
        );
      }
      ports.events.sendEvent(sessionId, {
        messageId,
        type: "say",
        content: extractText(response.content),
      });
      return { response, messageId, historyMessages, outcome };
    }
    loopGuardRedirect = createLoopGuardRedirectMessage(trip, loopAttempt + 1);
    await delayUnlessAborted(
      LOOP_GUARD_RETRY_DELAYS_MS[loopAttempt - 1] ?? 0,
      signal,
    );
  }
}

/** Sends one attempt's request; a failed transport try is repeated under the same message id. */
async function requestWithTransportRetries(
  ports: MainModelTurnPorts,
  call: MainModelCall,
  attempt: {
    messages: BaseMessage[];
    messageId: string;
    loopGuard: ResponseLoopMonitorOptions | null;
    outcome: MainModelAttemptOutcome;
  },
): Promise<any> {
  const { messageId, loopGuard, outcome } = attempt;
  // Every transport retry of this attempt shares `messageId`, so a loop
  // retraction must also remove the banners of earlier transport tries.
  const openedReasoningBannerIds: string[] = [];
  let transportAttempt = 0;
  return await invokeWithRetryAndSanitizedInput({
    helpers: ports.retrier,
    messages: attempt.messages,
    modelSupportsImage: call.modelSupportsImage,
    signal: call.signal,
    operation: (messages) => {
      transportAttempt += 1;
      return new MainModelStream(ports, {
        call,
        messageId,
        attemptId: `${messageId}#${transportAttempt}`,
        messages,
        loopGuard,
        outcome,
        openedReasoningBannerIds,
      }).read();
    },
    onRetry: (retry) => {
      ports.events.sendEvent(call.sessionId, {
        type: "alert",
        message: `Retrying (${retry}/${MODEL_RETRY_MAX})...`,
        level: "info",
        messageId: `retry-${messageId}-${retry}`,
      });
    },
    maxRetries: MODEL_RETRY_MAX,
    delaysMs: MODEL_RETRY_DELAYS_MS,
    getCommandOutputBackingSource:
      ports.modelInput.getCommandOutputBackingSource,
    terminalReferenceMigrationResolver:
      ports.modelInput.terminalReferenceMigrationResolver,
  });
}

/** Sends a request; when the provider refuses it for its length before answering, compacts the history and sends once more. */
export async function invokeMainModelWithContextRecovery<T>(
  ports: Pick<MainModelTurnPorts, "compactor">,
  options: {
    sessionId: string;
    historyMessages: BaseMessage[];
    modelSupportsImage: boolean;
    maxTokens: number;
    physicalRunId?: string;
    /** role serving the request (main when omitted) */
    role?: ModelRole;
    signal?: AbortSignal;
    canRecover: () => boolean;
    request: (requestMessages: BaseMessage[]) => Promise<T>;
  },
): Promise<{ response: T; historyMessages: BaseMessage[] }> {
  const buildRequest = (historyMessages: BaseMessage[]) =>
    buildDynamicRequestHistory(historyMessages, {
      modelSupportsImage: options.modelSupportsImage,
    });

  try {
    return {
      response: await options.request(buildRequest(options.historyMessages)),
      historyMessages: options.historyMessages,
    };
  } catch (error) {
    if (
      isAbortError(error) ||
      options.signal?.aborted ||
      !isContextWindowExceededError(error) ||
      !options.canRecover()
    ) {
      throw error;
    }

    const compaction = await ports.compactor.tryCompactHistory(
      options.sessionId,
      options.historyMessages,
      options.signal,
      {
        maxTokens: options.maxTokens,
        physicalRunId: options.physicalRunId,
        role: options.role,
        providerRejected: true,
      },
    );
    if (!compaction.changed) {
      throw error;
    }

    console.log(
      `[AgentService_v2] Provider rejected the main request for context length; retrying once with compacted history (sessionId=${options.sessionId}).`,
    );
    return {
      response: await options.request(buildRequest(compaction.messages)),
      historyMessages: compaction.messages,
    };
  }
}
