import type { ToolDefinition } from '@langchain/core/language_models/base'
import type { AIMessage, AIMessageChunk, BaseMessage } from '@langchain/core/messages'
import type {
  ModelApiType,
  ModelCapabilityName,
  ModelCapabilityOverrides,
  ModelCapabilityStates,
  ModelDialectId,
  ModelReasoning,
  ModelRole,
  ReasoningEffort,
  ReasoningWireValue
} from '@gyshell/shared'
import type { ModelDefinition } from '../../types'
import type { NativeSidecarDraft, NativeSidecarRecord, SidecarBody } from './nativeSidecar'
import type { ToolIdentityMapSnapshot } from './toolIdentityMap'
import type { ProviderEventMeta } from './turnAssembler'

/**
 * Model-layer contracts. Everything that crosses the ModelCallGate boundary is typed here so
 * call sites, adapters, persistence and tests share one vocabulary. The endpoint vocabulary (API types, dialects,
 * capabilities) is owned by @gyshell/shared/modelEndpoints and the roles by @gyshell/shared/modelRoles, because
 * settings and every client use them too.
 */

/** Per-dialect capability defaults an adapter declares; a dialect without an entry uses the API defaults only. */
export type DialectCapabilityDefaults = Readonly<Partial<Record<ModelDialectId, Readonly<ModelCapabilityOverrides>>>>

/** Immutable identity of one model endpoint as resolved by the registry. Never carries credentials. */
export interface TargetIdentity {
  readonly apiType: ModelApiType
  /** e.g. openai, anthropic, openrouter, deepseek, moonshot, zhipu, custom */
  readonly provider: string
  readonly model: string
  /** ModelDefinition.id the target was resolved from */
  readonly modelItemId: string
  /** normalized base URL (no trailing slash); undefined = SDK default */
  readonly baseUrl?: string
  readonly dialect: ModelDialectId
  /** non-reversible account reference (hash of the credential); binds encrypted provider material to an account */
  readonly credentialRef: string
  readonly capabilities: ModelCapabilityStates
  readonly contextWindow: number
  readonly maxOutputTokens?: number
  /** digest of the user's request-body overrides (ModelDefinition.requestParameters); absent when there are none */
  readonly requestParametersDigest?: string
  /** the definition's reasoning section in stored form (normalizeModelReasoning); absent = not a reasoning model */
  readonly reasoning?: ModelReasoning
  readonly adapterVersion: string
  /** sha256 over every field above */
  readonly targetFingerprint: string
}

export const CALL_SITES = [
  'main_turn',
  'action_write_stdin',
  'action_exec_parallel_audit',
  'guard_task_completion',
  'guard_task_continue',
  'self_correction_audit',
  'self_correction_instruction',
  'compaction',
  'compaction_turn_prefix',
  'terminal_command_draft'
] as const
export type CallSite = (typeof CALL_SITES)[number]

/**
 * Static, versioned part of a provider registration: which API contract an
 * adapter speaks, its wire version and the API-level capability defaults. ProviderRegistrationV1 (below) adds the
 * adapter behaviour.
 */
export interface ProviderDescriptorV1 {
  readonly v: 1
  readonly apiType: ModelApiType
  /** bumped whenever the adapter's wire construction changes; part of every targetFingerprint */
  readonly adapterVersion: string
  /** API-level defaults; the registry layers the dialect defaults and the user's switches on top */
  readonly defaultCapabilities: ModelCapabilityStates
  /**
   * Documented defaults of one vendor dialect, layered over the API defaults for targets of that dialect (user
   * overrides still win). Only openai-chat targets resolve to a dialect other than `none`.
   */
  readonly dialectCapabilities?: DialectCapabilityDefaults
  /** releases adapter resources; called once when the registration is removed */
  readonly dispose?: () => void
}

/**
 * Reasoning of one call: the level it runs at (the calling role's requested level clamped to what the model offers)
 * and the value the model's reasoning section sends for that level. `effort: 'off'` turns thinking off.
 */
export interface CallReasoning {
  readonly effort: ReasoningEffort
  readonly value: ReasoningWireValue
}

/** Request policy of one call, resolved from the call site and its target's capabilities. */
export interface ResolvedCallPolicy {
  readonly v: 1
  readonly callSite: CallSite
  /** the target the policy was resolved against; a request for any other target is refused */
  readonly targetFingerprint: string
  /** role whose target serves the call */
  readonly role: ModelRole
  /** role whose model definition backs that target (roles without their own model inherit main/thinking) */
  readonly backingRole: ModelRole
  /** null = the target has no reasoning section: no reasoning field is sent (the provider's default applies) */
  readonly reasoning: CallReasoning | null
  /** session = the caller's tool set; decision = one decision tool (a decision: one plain tool call, no tool_choice) */
  readonly tools: 'session' | 'decision'
}

/** Whether a policy is a decision: answered by one call of the decision tool, never by free text or a forced tool. */
export function isDecisionPolicy(policy: Pick<ResolvedCallPolicy, 'tools'>): boolean {
  return policy.tools === 'decision'
}

/** What prepareForTarget changed while projecting the canonical transcript; feeds redacted observability spans. */
export interface ProjectionReport {
  /** additional_kwargs members removed (bookkeeping, raw responses, unbound native reasoning) */
  readonly strippedKwargs: number
  /** native reasoning content blocks removed from assistant content (no replay authority) */
  readonly strippedNativeBlocks: number
  /** synthetic unknown_outcome results added for unmatched tool calls */
  readonly syntheticToolResults: number
  /** tool results without a batch-local call, excluded from the request */
  readonly orphanToolResults: number
  /** repeated results for one call, excluded after the first */
  readonly duplicateToolResults: number
  /** assistant tool calls with a blank or duplicate id, given a deterministic gyshell_repaired_* id (then closed) */
  readonly repairedToolCallIds: number
  /** assistant tool calls with a blank name, renamed to the persistence-time invalid-call name */
  readonly repairedToolCallNames: number
  /** parsed tool_calls entries that are not call objects; the converter cannot serialize them */
  readonly droppedToolCalls: number
  /** legacy additional_kwargs.function_call carriers projected as parsed calls (their function results as tool results) */
  readonly legacyFunctionCalls: number
  readonly toolNameRewrites: number
  readonly toolIdRewrites: number
  /** system messages after the first non-system message; kept, the adapter projects them per target contract */
  readonly midHistorySystemMessages: number
}

/** Native material a registration's projectReplay attached to one assistant message of a prepared request. */
export interface NativeReplayEntry {
  /** index into PreparedRequest.messages (an assistant message) */
  readonly messageIndex: number
  readonly sidecarId: string
  readonly body: SidecarBody
}

/** Output of prepareForTarget: everything an adapter needs, nothing that aliases stored history. */
export interface PreparedRequest {
  readonly v: 1
  readonly target: TargetIdentity
  readonly policy: ResolvedCallPolicy
  /** fresh projected copies; mutating them can never reach the caller's transcript */
  readonly messages: readonly BaseMessage[]
  /**
   * persisted message id (additional_kwargs._gyshellMessageId of the source message) of each entry of `messages`;
   * undefined for messages the projection synthesized and for sources without one
   */
  readonly messageIds: readonly (string | undefined)[]
  /** validated native material projected for assistant messages (projectReplay); empty from prepareForTarget */
  readonly nativeReplay: readonly NativeReplayEntry[]
  /** OpenAI-shaped function tools under their wire names */
  readonly tools: readonly ToolDefinition[]
  /** app <-> wire tool names and call ids used by `messages` and `tools` */
  readonly toolMap: ToolIdentityMapSnapshot
  readonly replayKey: string
  /**
   * digest of target, policy, neutral message form, tools and tool map (plus the replayed sidecars after
   * projectReplay); equal requests have equal fingerprints
   */
  readonly requestFingerprint: string
  readonly report: ProjectionReport
}

/** Identity of one physical model call. `callId` is unique per gate invocation. */
export interface RunIdentity {
  readonly sessionId: string
  /** logical assistant turn (the persisted assistant message id for main turns) */
  readonly turnId: string
  readonly physicalRunId: string
  /** one retry/loop-guard attempt of the turn */
  readonly attemptId: string
  readonly callId: string
  readonly callSite: CallSite
  readonly targetFingerprint: string
}

export type FailureStage = 'pre-request' | 'pre-header' | 'streaming' | 'tool-dispatch' | 'commit'
/** Whether repeating the failed step can duplicate side effects. Model requests are side-effect free. */
export type RetrySafety = 'safe' | 'unsafe' | 'unknown'
export type ErrorKind =
  | 'abort'
  | 'context_window'
  | 'auth'
  | 'permission'
  | 'not_found'
  | 'invalid_request'
  | 'rate_limit'
  | 'server'
  | 'timeout'
  | 'network'
  | 'malformed_stream'
  | 'empty_response'
  /** the response arrived but does not satisfy the requested output contract (a decision without a valid tool call) */
  | 'invalid_output'
  | 'capability'
  | 'unknown'

export interface ErrorClassification {
  readonly kind: ErrorKind
  /** a later identical attempt may succeed */
  readonly retryable: boolean
  readonly safety: RetrySafety
  readonly stage: FailureStage
  readonly status?: number
  readonly code?: string
}

export interface NormalizedUsage {
  readonly inputTokens?: number
  readonly outputTokens?: number
  readonly totalTokens?: number
  readonly reasoningTokens?: number
  readonly cachedInputTokens?: number
}

export interface ToolCallDelta {
  /**
   * position of the call within the assistant message; absent when the provider fragment carried no usable index
   * (consumers then key the fragment by wireCallId, or by its position in the delta)
   */
  readonly index?: number
  readonly wireCallId?: string
  readonly wireToolName?: string
  readonly argsDelta?: string
}

export type CancelReason = 'caller_abort' | 'superseded' | 'timeout'

export interface PartialTurn {
  /**
   * provider message accumulated so far, tool calls reconciled and expressed in application tool identities; null when
   * nothing usable arrived or reconciliation failed
   */
  readonly message: AIMessageChunk | AIMessage | null
  readonly rawChunks: readonly unknown[]
  /** visible text received so far (trustworthy even when `message` is null) */
  readonly partialText: string
  readonly reasoningText: string
  /** set when reconciling the partial message failed; `message` is then null */
  readonly integrityError?: unknown
}

export interface StreamIntegritySummary {
  readonly status: string
  readonly issues: readonly unknown[]
  readonly rawCallCount?: number
}

export interface TurnResult {
  readonly message: AIMessage | AIMessageChunk
  /** readable reasoning text (UI + readable history); never opaque provider material */
  readonly reasoningText: string
  readonly stop?: { readonly reason: string }
  readonly usage?: NormalizedUsage
  /** opaque/readable provider-native material to persist through validated sidecars */
  readonly sidecars: readonly NativeSidecarDraft[]
  readonly requestFingerprint: string
  /** raw provider chunks; callers persist them only in debug mode */
  readonly rawChunks: readonly unknown[]
  readonly integrity?: StreamIntegritySummary
  /** set when a non-stream fallback replaced the streamed response inside this attempt */
  readonly fallback?: { readonly reason: 'non_stream_fallback'; readonly streamedMessage: AIMessage | AIMessageChunk }
  readonly skippedEmptyChunks?: number
}

export type StreamDeltaBody =
  | { readonly type: 'text_delta'; readonly blockId: string; readonly delta: string }
  | { readonly type: 'reasoning_delta'; readonly blockId: string; readonly delta: string }
  | { readonly type: 'tool_call_delta'; readonly blockId: string; readonly toolCalls: readonly ToolCallDelta[] }
  | { readonly type: 'usage'; readonly usage: NormalizedUsage }

/**
 * `started` opens every call's event sequence. It is emitted when the provider stream yields its first chunk, and
 * synthesized right before the terminal when the call ends earlier; whether the provider produced output is told by
 * the deltas and by the terminal's stage (`streaming` = at least one provider chunk arrived).
 *
 * `afterStream` marks a terminal that arrived after the provider stream ended normally: the failure happened while
 * assembling the response or in a recovery request (non-stream fallback) made inside the same call.
 */
export type NormalizedEventBody =
  | { readonly type: 'started' }
  | StreamDeltaBody
  | { readonly type: 'completed'; readonly result: TurnResult }
  | {
      readonly type: 'failed'
      readonly error: unknown
      readonly classification: ErrorClassification
      readonly partial?: PartialTurn
      readonly afterStream?: boolean
    }
  | {
      readonly type: 'cancelled'
      readonly reason: CancelReason
      readonly partial?: PartialTurn
      /** the abort error the transport raised, when there was one */
      readonly error?: unknown
      readonly stage?: FailureStage
      readonly afterStream?: boolean
    }

export interface EventEnvelope {
  readonly sessionId: string
  readonly turnId: string
  readonly physicalRunId: string
  readonly attemptId: string
  readonly callId: string
  /** monotonic per call, starting at 0 with `started` */
  readonly seq: number
  readonly providerEventId?: string
  /** epoch ms when the gate emitted the event */
  readonly at: number
}

export type NormalizedEvent = EventEnvelope & NormalizedEventBody
export type TerminalEventType = 'completed' | 'failed' | 'cancelled'

export function isTerminalEvent(
  event: NormalizedEvent
): event is NormalizedEvent & { type: TerminalEventType } {
  return event.type === 'completed' || event.type === 'failed' || event.type === 'cancelled'
}

/**
 * Provider adapters. The ModelCallGate is the only caller: it resolves
 * the policy, runs prepareForTarget, builds the role's transport and then drives one registration through
 * buildRequest -> decodeStream -> assembleResponse (free-form calls) or invokeDecision (decisions). Everything an
 * adapter needs arrives in explicit arguments; adapters hold no per-call state outside the objects they return.
 */

/** Client built by a role's transportFactory (one per role binding). Each adapter checks the shape it needs. */
export type ModelTransport = unknown

export interface AdapterCallContext {
  readonly prepared: PreparedRequest
  readonly transport: ModelTransport
  readonly signal?: AbortSignal
}

/** One provider request built from a PreparedRequest. */
export interface AdapterStreamRequest {
  /** opens the provider stream; rejects before the first chunk on request/connection/HTTP errors */
  open(): Promise<AsyncIterable<unknown>>
  /**
   * one non-streaming request with the same wire options for a fresh projection of the same call (recovery inside the
   * attempt); absent when the transport cannot make one
   */
  readonly invoke?: (prepared: PreparedRequest) => Promise<unknown>
}

export interface DecodedDelta {
  readonly body: StreamDeltaBody
  readonly meta?: ProviderEventMeta
}

/** Stateful decoder for one provider stream. */
export interface StreamDecoder {
  /** records one provider chunk and returns its deltas in provider order */
  decode(chunk: unknown): readonly DecodedDelta[]
  /** deltas held back until the provider stream ended normally (called once, before assembleResponse) */
  flush(): readonly DecodedDelta[]
  /** what arrived so far, for failed/cancelled terminals */
  partial(): PartialTurn
}

export interface AssembleContext extends AdapterCallContext {
  readonly request: AdapterStreamRequest
  readonly decoder: StreamDecoder
  /** fresh projection of the same call (the caller's request view is rebuilt), for a recovery request */
  readonly reprepare: () => PreparedRequest
}

export type AssembleOutcome =
  | { readonly ok: true; readonly result: TurnResult }
  | { readonly ok: false; readonly error: unknown; readonly partial?: PartialTurn }

/** One decision: the model must answer with exactly one call of the prepared decision tool (no tool_choice is sent). */
export interface DecisionInvocation {
  /** zod schema of the decision */
  readonly schema: unknown
  readonly decisionName: string
  /** wire name of the decision tool (the only entry of PreparedRequest.tools) */
  readonly toolName: string
}

export interface CapabilityViolation {
  readonly capability: ModelCapabilityName | 'policy'
  readonly reason: string
}

export interface ReplayProjection {
  readonly prepared: PreparedRequest
  /** sidecars whose native material was projected into the request */
  readonly injected: number
  readonly skipped: ReadonlyArray<{ readonly sidecarId: string; readonly reason: string }>
}

export interface ErrorContext {
  readonly stage: FailureStage
  /** the caller's signal had aborted when the error surfaced */
  readonly aborted: boolean
}

export interface ProviderRegistrationV1 extends ProviderDescriptorV1 {
  /**
   * Client for one model definition of this apiType. The adapter picks the client class, and with it the endpoint;
   * the client library never picks an endpoint from the model name.
   */
  createTransport(definition: Readonly<ModelDefinition>): ModelTransport
  /** policy/target combinations this adapter cannot serve; empty = serviceable. Checked before any request. */
  validateCapabilities(target: TargetIdentity, policy: ResolvedCallPolicy): readonly CapabilityViolation[]
  /** wire construction for a free-form call (tools bound as prepared, no implicit tool_choice) */
  buildRequest(ctx: AdapterCallContext): AdapterStreamRequest
  decodeStream(prepared: PreparedRequest): StreamDecoder
  /** turns the decoded stream into the call's result after the provider stream ended */
  assembleResponse(ctx: AssembleContext): Promise<AssembleOutcome>
  /** one decision through the prepared plain decision tool (streamed); resolves to the schema-validated value */
  invokeDecision(ctx: AdapterCallContext, invocation: DecisionInvocation): Promise<unknown>
  /**
   * projects validated native sidecars into a prepared request (fills `nativeReplay`); adapters without native replay
   * inject nothing. Never throws: a sidecar it cannot use is reported in `skipped`.
   */
  projectReplay(prepared: PreparedRequest, sidecars: readonly NativeSidecarRecord[]): ReplayProjection
  classifyError(error: unknown, context: ErrorContext): ErrorClassification
}
