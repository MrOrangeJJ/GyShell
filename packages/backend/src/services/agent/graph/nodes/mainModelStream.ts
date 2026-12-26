import type { ModelRole } from "@gyshell/shared";
import type { BaseMessage } from "@langchain/core/messages";
import { v4 as uuidv4 } from "uuid";
import {
  isLoopGuardInterruption,
  LoopGuardInterruption,
  type LoopGuardTrip,
  ResponseLoopMonitor,
  type ResponseLoopMonitorOptions,
} from "../../../AgentHelper/utils/loop_guard";
import { prepareModelInputMessagesForInvocation } from "../../../AgentHelper/utils/model_messages";
import { isAbortError } from "../../../llmCore/error_predicates";
import { SKIPPED_EMPTY_GENERIC_CHUNKS_KEY } from "../../../llmCore/streamed_model_response";
import { extractText } from "../../../llmCore/text";
import type { ModelCallGate } from "../../../model/callGate";
import { rememberErrorClassification } from "../../../model/classifiedErrors";
import {
  isTerminalEvent,
  type NormalizedEvent,
  type PartialTurn,
  type ToolCallDelta,
  type TurnResult,
} from "../../../model/contracts";
import { ModelCallCancelledError } from "../../../model/errors";
import type { AgentEventSink } from "../../agentPorts";
import type { ModelInputSources } from "../../modelInputSources";
import type { NativeReplay } from "../../nativeReplay";
import type { AgentRunRegistry } from "../../run/runScope";
import { retractModelResponseFromUi } from "../../uiRetractions";
import { buildInterruptedReplyMessages } from "./interruptedModelStream";

/** Terminal event of one main-turn model call. */
type MainCallTerminal = Extract<
  NormalizedEvent,
  { type: "completed" | "failed" | "cancelled" }
>;

/** One main request, as every attempt of it sends it. */
export interface MainModelCall {
  sessionId: string;
  physicalRunId: string | undefined;
  gate: ModelCallGate;
  role: ModelRole;
  tools: any[];
  modelSupportsImage: boolean;
  signal: AbortSignal | undefined;
}

/** What an attempt leaves for the steps after it. */
export interface MainModelAttemptOutcome {
  /** the provider answered: resending the request (context recovery) is no longer safe */
  producedOutput: boolean;
  reasoningContent: string;
  debugRawChunks: any[];
  /** result of the call that produced the accepted response; null while there is none, and for a synthetic reply */
  turnResult: TurnResult | null;
}

export interface MainModelStreamPorts {
  events: AgentEventSink;
  modelInput: ModelInputSources;
  nativeReplay: Pick<NativeReplay, "replaySidecarsFor">;
  runs: Pick<AgentRunRegistry, "captureAbortedMessages">;
}

export interface MainModelStreamInput {
  call: MainModelCall;
  /** id of the reply's chat bubble, shared by every transport try of the attempt */
  messageId: string;
  attemptId: string;
  messages: BaseMessage[];
  loopGuard: ResponseLoopMonitorOptions | null;
  outcome: MainModelAttemptOutcome;
  /** banners of the attempt so far, over all its transport tries */
  openedReasoningBannerIds: string[];
}

/**
 * One transport try of a main request: shows the reply while it streams and returns the accepted message. A reply the
 * loop guard discards comes back as a LoopGuardInterruption with everything it showed retracted; an interrupted one
 * is kept for the run's abort save and its error thrown.
 */
export class MainModelStream {
  private readonly loopMonitor: ResponseLoopMonitor | null;
  // Lets the loop guard stop this stream without signalling a user
  // stop; a user stop still reaches the stream through the call's signal.
  private readonly loopAbortController = new AbortController();
  private activeReasoningBannerId: string | null = null;

  constructor(
    private readonly ports: MainModelStreamPorts,
    private readonly input: MainModelStreamInput,
  ) {
    this.loopMonitor = input.loopGuard
      ? new ResponseLoopMonitor(input.loopGuard)
      : null;
  }

  async read(): Promise<any> {
    const { call, outcome } = this.input;
    // Each delta is checked before it is shown, so the delta that
    // completes a loop never reaches the UI. Leaving the loop early
    // closes the provider stream.
    let terminal: MainCallTerminal | null = null;
    let trip: LoopGuardTrip | null = null;
    for await (const event of this.open()) {
      if (isTerminalEvent(event)) {
        terminal = event as MainCallTerminal;
        continue;
      }
      trip = this.showEvent(event);
      if (trip) {
        this.loopAbortController.abort();
        break;
      }
    }
    // Cancelling a stream the guard just stopped may surface as an
    // abort; it is still a loop interruption, not a user stop.
    if (trip) return this.discardLoopingReply(trip);
    if (!terminal) {
      throw new Error("Model call ended without a terminal event.");
    }
    if (terminalProducedOutput(terminal)) {
      outcome.producedOutput = true;
    }
    // The provider stream ended normally: final scans run before the
    // result (or its assembly failure) is used.
    const streamEndedNormally =
      terminal.type === "completed" ||
      (terminal.type === "failed" && terminal.afterStream === true);
    const finalTrip = streamEndedNormally
      ? (this.loopMonitor?.finish() ?? null)
      : null;
    if (finalTrip) return this.discardLoopingReply(finalTrip);
    this.finishReasoningBanner();
    if (terminal.type !== "completed") {
      this.captureInterruptedReply(terminal.partial);
      throw mainCallFailure(terminal, call.role);
    }
    return this.acceptResult(terminal.result);
  }

  private open(): AsyncIterable<NormalizedEvent> {
    const { call, messageId, attemptId, messages } = this.input;
    const { modelInput, nativeReplay } = this.ports;
    return call.gate.stream({
      role: call.role,
      callSite: "main_turn",
      messages,
      // a recovery request inside the call (non-stream fallback) sends
      // a freshly sanitized view of the same request
      refreshMessages: () =>
        prepareModelInputMessagesForInvocation(messages, {
          modelSupportsImage: call.modelSupportsImage,
          getCommandOutputBackingSource:
            modelInput.getCommandOutputBackingSource,
          terminalReferenceMigrationResolver:
            modelInput.terminalReferenceMigrationResolver,
        }),
      tools: call.tools,
      nativeSidecars: nativeReplay.replaySidecarsFor(
        call.sessionId,
        call.physicalRunId,
        messages,
      ),
      run: {
        sessionId: call.sessionId,
        turnId: messageId,
        physicalRunId: call.physicalRunId || "",
        attemptId,
      },
      signal: call.signal
        ? AbortSignal.any([call.signal, this.loopAbortController.signal])
        : this.loopAbortController.signal,
    });
  }

  /** Checks one delta with the loop guard, then shows it. Returns the trip of a delta that completes a loop. */
  private showEvent(event: NormalizedEvent): LoopGuardTrip | null {
    const { call, messageId, outcome } = this.input;
    if (event.type === "reasoning_delta") {
      outcome.producedOutput = true;
      const trip = this.loopMonitor?.observeReasoning(event.delta) ?? null;
      if (!trip) this.appendReasoningDelta(event.delta);
      return trip;
    }
    if (event.type === "text_delta") {
      outcome.producedOutput = true;
      this.finishReasoningBanner();
      const trip = this.loopMonitor?.observeContent(event.delta) ?? null;
      if (!trip) {
        this.ports.events.sendEvent(call.sessionId, {
          messageId,
          type: "say",
          content: event.delta,
        });
      }
      return trip;
    }
    if (event.type === "tool_call_delta") {
      outcome.producedOutput = true;
      this.finishReasoningBanner();
      return (
        this.loopMonitor?.observeToolCallChunks(
          toolCallChunksOf(event.toolCalls),
        ) ?? null
      );
    }
    if (event.type === "usage") {
      outcome.producedOutput = true;
    }
    return null;
  }

  private appendReasoningDelta(delta: string): void {
    if (!delta) return;
    const { call, openedReasoningBannerIds } = this.input;
    if (!this.activeReasoningBannerId) {
      this.activeReasoningBannerId = uuidv4();
      openedReasoningBannerIds.push(this.activeReasoningBannerId);
      this.ports.events.sendEvent(call.sessionId, {
        messageId: this.activeReasoningBannerId,
        type: "sub_tool_started",
        title: "Reasoning...",
        hint: "",
      });
    }
    this.ports.events.sendEvent(call.sessionId, {
      messageId: this.activeReasoningBannerId,
      type: "sub_tool_delta",
      outputDelta: delta,
    });
  }

  private finishReasoningBanner(): void {
    if (!this.activeReasoningBannerId) return;
    this.ports.events.sendEvent(this.input.call.sessionId, {
      messageId: this.activeReasoningBannerId,
      type: "sub_tool_finished",
    });
    this.activeReasoningBannerId = null;
  }

  /**
   * A looping attempt is discarded whole: nothing is captured for persistence and everything it showed is retracted
   * from the UI.
   */
  private discardLoopingReply(trip: LoopGuardTrip): LoopGuardInterruption {
    const { call, messageId, openedReasoningBannerIds } = this.input;
    this.loopAbortController.abort();
    this.finishReasoningBanner();
    retractModelResponseFromUi(
      this.ports.events,
      call.sessionId,
      messageId,
      openedReasoningBannerIds,
    );
    return new LoopGuardInterruption(trip);
  }

  private captureInterruptedReply(partial: PartialTurn | undefined): void {
    const { call, messageId } = this.input;
    const abortedMessages = buildInterruptedReplyMessages(partial, messageId);
    if (
      abortedMessages.length > 0 &&
      this.ports.runs.captureAbortedMessages(
        call.physicalRunId,
        abortedMessages,
      )
    ) {
      console.log(
        `[AgentService_v2] Captured ${abortedMessages.length} interrupted model-stream message(s) for checkpoint persistence.`,
      );
    }
  }

  private acceptResult(result: TurnResult): any {
    const { outcome } = this.input;
    outcome.reasoningContent = result.reasoningText;
    // the streamed reply is reviewed first, also when a non-stream
    // fallback replaced it inside the call
    let response: any = result.fallback
      ? result.fallback.streamedMessage
      : result.message;
    if (this.loopMonitor) {
      const review = this.loopMonitor.reviewToolCalls(response);
      if ("trip" in review) return this.discardLoopingReply(review.trip);
      response = review.response;
    }
    this.reportStreamIntegrity(result.integrity);

    if (result.fallback) {
      response = this.acceptFallbackReply(result.message);
      if (isLoopGuardInterruption(response)) return response;
    } else if (result.skippedEmptyChunks) {
      response.additional_kwargs = {
        ...(response.additional_kwargs || {}),
        [SKIPPED_EMPTY_GENERIC_CHUNKS_KEY]: result.skippedEmptyChunks,
      };
    }

    outcome.debugRawChunks = [...result.rawChunks];
    outcome.turnResult = result;
    return response;
  }

  private reportStreamIntegrity(
    streamIntegrity: TurnResult["integrity"],
  ): void {
    const { call, messageId } = this.input;
    if (streamIntegrity?.status === "malformed_with_identity") {
      console.warn(
        `[AgentService_v2] Preserved ${streamIntegrity.rawCallCount} malformed streamed tool call(s) as explicit error results (sessionId=${call.sessionId}).`,
        streamIntegrity.issues,
      );
      this.ports.events.sendEvent(call.sessionId, {
        type: "alert",
        message:
          "The model provider returned an inconsistent tool-call stream. GyShell preserved every identifiable call and will return explicit error results without executing malformed calls.",
        level: "warning",
        messageId: `stream-tool-integrity-${messageId}`,
      });
    } else if (streamIntegrity && streamIntegrity.issues.length > 0) {
      console.warn(
        `[AgentService_v2] Reconstructed streamed tool calls from raw SSE (sessionId=${call.sessionId}).`,
        streamIntegrity.issues,
      );
    }
  }

  /**
   * The non-stream reply that replaced a stream ending without usable tool calls. It never streamed, so it is checked
   * whole before it is shown.
   */
  private acceptFallbackReply(reply: any): any {
    const { call, messageId, loopGuard } = this.input;
    console.warn(
      `[AgentService_v2] Stream ended with malformed empty tool-call finish; the same request was retried with non-stream invoke (sessionId=${call.sessionId}).`,
    );
    let accepted = reply;
    const replyText = extractText(reply.content);
    if (loopGuard) {
      const fallbackMonitor = new ResponseLoopMonitor(loopGuard);
      const textTrip = replyText
        ? (fallbackMonitor.observeContent(replyText) ??
          fallbackMonitor.finish())
        : null;
      if (textTrip) return this.discardLoopingReply(textTrip);
      const review = fallbackMonitor.reviewToolCalls(reply);
      if ("trip" in review) return this.discardLoopingReply(review.trip);
      accepted = review.response;
    }
    if (replyText) {
      this.ports.events.sendEvent(call.sessionId, {
        messageId,
        type: "say",
        content: replyText,
      });
    }
    return accepted;
  }
}

/** LangChain `tool_call_chunks` shape of one tool-call delta (what the loop guard reads). */
function toolCallChunksOf(
  toolCalls: readonly ToolCallDelta[],
): Array<Record<string, unknown>> {
  return toolCalls.map((call) => ({
    ...(call.index !== undefined ? { index: call.index } : {}),
    ...(call.wireCallId !== undefined ? { id: call.wireCallId } : {}),
    ...(call.wireToolName !== undefined ? { name: call.wireToolName } : {}),
    ...(call.argsDelta !== undefined ? { args: call.argsDelta } : {}),
  }));
}

/**
 * The provider produced output before the call ended: at least one provider
 * chunk arrived. Context recovery must not resend the request after that.
 */
function terminalProducedOutput(terminal: MainCallTerminal): boolean {
  if (terminal.type === "completed" || terminal.afterStream === true) {
    return true;
  }
  const stage =
    terminal.type === "failed" ? terminal.classification.stage : terminal.stage;
  return stage === "streaming";
}

/**
 * The error a failed or cancelled main-turn call rethrows: the provider or
 * transport error itself (its own message and details), with the gate's
 * classification remembered for the retry loop.
 */
function mainCallFailure(
  terminal: Exclude<MainCallTerminal, { type: "completed" }>,
  role: ModelRole,
): unknown {
  if (terminal.type === "failed") {
    rememberErrorClassification(terminal.error, terminal.classification);
    return terminal.error;
  }
  if (isAbortError(terminal.error)) return terminal.error;
  return new ModelCallCancelledError(
    terminal.reason,
    terminal.stage ?? "pre-request",
    { role, callSite: "main_turn", callId: terminal.callId },
    terminal.error,
  );
}
