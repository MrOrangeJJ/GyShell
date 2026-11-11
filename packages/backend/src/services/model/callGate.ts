import { randomUUID } from 'node:crypto'
import type { ToolDefinition } from '@langchain/core/language_models/base'
import { HumanMessage, type BaseMessage } from '@langchain/core/messages'
import { convertToOpenAITool } from '@langchain/core/utils/function_calling'
import { isInteropZodSchema } from '@langchain/core/utils/types'
import {
  MODEL_ROLE_CHAINS,
  MODEL_ROLES,
  isModelRole,
  isReasoningEffort,
  type ModelApiType,
  type ModelDialectId,
  type ModelRole,
  type ReasoningEffort
} from '@gyshell/shared'
import { createBuiltinProviderRegistry } from './adapters'
import { CallPolicyError, resolveCallPolicy } from './callPolicy'
import {
  isDecisionPolicy,
  isTerminalEvent,
  type AdapterStreamRequest,
  type DecisionInvocation,
  type CallSite,
  type CancelReason,
  type ErrorClassification,
  type ErrorKind,
  type FailureStage,
  type ModelTransport,
  type NativeReplayEntry,
  type NormalizedEvent,
  type NormalizedUsage,
  type PartialTurn,
  type PreparedRequest,
  type ProjectionReport,
  type ProviderRegistrationV1,
  type ResolvedCallPolicy,
  type RunIdentity,
  type StreamDecoder,
  type TargetIdentity
} from './contracts'
import { ModelCallCancelledError, ModelCallError, ModelGateError, cancelReasonOf, classifyModelError } from './errors'
import { SAFE_TOKEN_RE } from './guards'
import type { NativeSidecarRecord } from './nativeSidecar'
import { prepareForTarget, withNativeReplay, type ProjectableTool } from './prepareForTarget'
import type { ProviderRegistry } from './registry'
import { isWireSafeIdentifier } from './toolIdentityMap'
import { TurnAssembler, type AssemblerMetrics } from './turnAssembler'

/**
 * ModelCallGate (call sites receive a gate, never a raw client). One gate serves one model
 * binding (a profile's four roles). Every call runs the same pipeline:
 *
 *   role -> target -> resolveCallPolicy (role effort) -> prepareForTarget -> registration.validateCapabilities -> transport
 *        -> registration.buildRequest / decodeStream / assembleResponse   (stream)
 *        -> registration.invokeDecision                                  (invokeDecision: one plain decision tool)
 *
 * Call sites keep what is theirs: UI events, the loop guard (it aborts through the signal), retries
 * (invokeWithRetryAndSanitizedInput) and fallback text. The gate never retries.
 */

/** One role's endpoint inside a gate. */
export interface ModelRoleBinding {
  readonly target: TargetIdentity
  /** role whose model definition backs `target`; defaults to the role itself */
  readonly backingRole?: ModelRole
  /**
   * Builds the binding's client (production: the target adapter's createTransport(definition)). The gate builds it on
   * the binding's first call and reuses it for every later call; a factory that returns nothing is asked again.
   */
  readonly transportFactory: () => ModelTransport
}

/** Effort each calling role asks for; a role without one runs at its model's default level. */
export type RoleEfforts = Readonly<Partial<Record<ModelRole, ReasoningEffort>>>

export interface ModelCallGateOptions {
  readonly roles: Readonly<Partial<Record<ModelRole, ModelRoleBinding>>>
  /**
   * requested effort per calling role (a role that inherits another role's model still uses its own effort); the
   * policy clamps it to the levels the serving model offers. Ignored for targets without a reasoning section.
   */
  readonly efforts?: RoleEfforts
  /** adapter registrations; defaults to the built-in adapters */
  readonly registry?: ProviderRegistry<ProviderRegistrationV1>
  /** receives one redacted span per call; it must not throw (a throwing sink is ignored) */
  readonly onSpan?: (span: ModelCallSpan) => void
  readonly now?: () => number
  readonly createCallId?: () => string
}

/** Run identity a call site provides; the gate adds callId, callSite and targetFingerprint. */
export interface CallRunContext {
  readonly sessionId: string
  readonly turnId: string
  readonly physicalRunId: string
  readonly attemptId: string
}

export interface GateStreamInput {
  readonly role: ModelRole
  readonly callSite: CallSite
  /** the request view of the transcript (after the call site's own sanitization) */
  readonly messages: readonly BaseMessage[]
  /**
   * rebuilds the request view for a recovery request inside the call (non-stream fallback): input sanitization
   * runs again after the stream, so state that changed meanwhile is sent fresh. Defaults to `messages`.
   */
  readonly refreshMessages?: () => readonly BaseMessage[]
  readonly tools?: readonly ProjectableTool[]
  /**
   * stored native records of assistant messages in `messages` (validated by the store); the target's registration
   * decides which of them may be replayed (projectReplay: same replay key, request prefix and content)
   */
  readonly nativeSidecars?: readonly NativeSidecarRecord[]
  readonly run: CallRunContext
  readonly signal?: AbortSignal
}

/** The inputs of a stream call that decide its native replay (see ModelCallGate.replayPreview). */
export type GateReplayPreviewInput = Pick<
  GateStreamInput,
  'role' | 'callSite' | 'messages' | 'tools' | 'nativeSidecars'
>

/** Decision tool wiring: every decision is one plain tool call the model is told to make (no tool_choice is sent). */
export interface PlainToolDecisionOptions {
  /** wire-safe tool name; defaults to defaultPlainToolName(decisionName) */
  readonly name?: string
  readonly description?: string
  /** user message appended to the request; defaults to defaultPlainToolInstruction(name) */
  readonly instruction?: string
}

export interface DecisionSchema<T> {
  parse(value: unknown): T
}

export interface GateDecisionInput<T> {
  readonly role: ModelRole
  readonly callSite: CallSite
  /** decision identifier (diagnostics, default plain-tool name); both compaction calls share `history_compaction` */
  readonly decisionName: string
  /** zod schema of the decision */
  readonly schema: DecisionSchema<T>
  readonly messages: readonly BaseMessage[]
  readonly run: CallRunContext
  readonly signal?: AbortSignal
  readonly plainTool?: PlainToolDecisionOptions
}

export type ModelCallOutcome = 'completed' | 'failed' | 'cancelled' | 'abandoned'

/**
 * Redacted record of one call. It never carries message content, tool
 * arguments, error messages, credentials or base URLs: only identities, digests, enums, short provider codes and counts.
 */
export interface ModelCallSpan {
  readonly v: 1
  readonly operation: 'stream' | 'decision'
  readonly sessionId: string
  readonly turnId: string
  readonly physicalRunId: string
  readonly attemptId: string
  readonly callId: string
  readonly callSite: CallSite
  readonly role: ModelRole
  readonly backingRole?: ModelRole
  readonly apiType?: ModelApiType
  readonly provider?: string
  readonly model?: string
  readonly dialect?: ModelDialectId
  readonly targetFingerprint?: string
  readonly requestFingerprint?: string
  readonly decisionName?: string
  /** `abandoned` = the consumer stopped reading the stream before its terminal event */
  readonly outcome: ModelCallOutcome
  readonly errorKind?: ErrorKind
  readonly retryable?: boolean
  readonly stage?: FailureStage
  readonly status?: number
  readonly code?: string
  readonly cancelReason?: CancelReason
  readonly durationMs: number
  readonly firstDeltaLatencyMs?: number
  readonly providerChunks?: number
  readonly events?: Readonly<AssemblerMetrics>
  readonly projection?: ProjectionReport
  readonly fallback?: boolean
  readonly stopReason?: string
  readonly usage?: NormalizedUsage
  /** native replay of the request: sidecars injected, and skipped ones counted by reason */
  readonly replay?: ModelCallReplaySpan
}

export interface ModelCallReplaySpan {
  readonly injected: number
  readonly skipped: Readonly<Record<string, number>>
}

export interface ModelCallGate {
  /** roles this gate can serve (configured roles plus roles that inherit one) */
  readonly roles: readonly ModelRole[]
  /** target serving `role` (after the inheritance chain) */
  target(role: ModelRole): TargetIdentity
  /** the policy a call would run with; throws for an unknown call site or a role that cannot serve it */
  policy(role: ModelRole, callSite: CallSite): ResolvedCallPolicy
  /** one free-form call: `started`, deltas, then exactly one terminal event. The iterable never throws. */
  stream(input: GateStreamInput): AsyncIterable<NormalizedEvent>
  /**
   * the native material a stream call with these inputs would send back (the same projection and replay rules; no
   * request is made), so a call site can measure a request before it sends it. Throws where that call would fail
   * before its request is built.
   */
  replayPreview(input: GateReplayPreviewInput): readonly NativeReplayEntry[]
  /** one decision (plain tool call, streamed); rejects with ModelCallError or ModelCallCancelledError (name 'AbortError') */
  invokeDecision<T>(input: GateDecisionInput<T>): Promise<T>
}

/** Plain-tool decision name: `decision_` and the name, characters outside A-Z, a-z, 0-9 and _ as '_', cut at 60. */
export function defaultPlainToolName(decisionName: string): string {
  return `decision_${decisionName.replace(/[^a-zA-Z0-9_]/g, '_')}`.slice(0, 60)
}

export function defaultPlainToolDescription(decisionName: string): string {
  return `Return the structured decision payload for ${decisionName}.`
}

export function defaultPlainToolInstruction(toolName: string): string {
  return [`You must return the decision by calling tool "${toolName}".`, 'Do not return plain text. Return only one tool call.'].join(
    '\n'
  )
}

interface ResolvedRole {
  readonly role: ModelRole
  readonly backingRole: ModelRole
  readonly binding: ModelRoleBinding
  readonly target: TargetIdentity
}

function snapshotBindings(roles: ModelCallGateOptions['roles']): ReadonlyMap<ModelRole, ModelRoleBinding> {
  if (!roles || typeof roles !== 'object') {
    throw new ModelGateError('role_not_configured', 'Model call gate needs a role binding table')
  }
  const bindings = new Map<ModelRole, ModelRoleBinding>()
  for (const key of Object.keys(roles)) {
    if (!isModelRole(key)) throw new ModelGateError('role_not_configured', `Unknown model role ${JSON.stringify(key)}`)
    const binding = roles[key]
    if (binding === undefined) continue
    const target = binding?.target
    if (!target || typeof target.targetFingerprint !== 'string' || target.targetFingerprint.length === 0) {
      throw new ModelGateError('role_not_configured', `Role ${key} needs a resolved target`, { role: key })
    }
    if (typeof binding.transportFactory !== 'function') {
      throw new ModelGateError('invalid_transport', `Role ${key} needs a transportFactory`, { role: key })
    }
    if (binding.backingRole !== undefined && !isModelRole(binding.backingRole)) {
      throw new ModelGateError('role_not_configured', `Role ${key} has an unknown backing role`, { role: key })
    }
    bindings.set(key, Object.freeze({ target, backingRole: binding.backingRole, transportFactory: binding.transportFactory }))
  }
  return bindings
}

/** Frozen copy of the effort table; an unknown role or level is a configuration error of the call policy. */
function snapshotEfforts(efforts: RoleEfforts | undefined): RoleEfforts {
  if (efforts === undefined) return Object.freeze({})
  if (!efforts || typeof efforts !== 'object' || Array.isArray(efforts)) {
    throw new CallPolicyError('Model call gate efforts must be a table of roles')
  }
  const copy: Partial<Record<ModelRole, ReasoningEffort>> = {}
  for (const key of Object.keys(efforts)) {
    if (!isModelRole(key)) throw new CallPolicyError(`Unknown model role ${JSON.stringify(key)} in the effort table`)
    const effort = efforts[key]
    if (effort === undefined) continue
    if (!isReasoningEffort(effort)) {
      throw new CallPolicyError(`Unknown reasoning effort ${JSON.stringify(effort)} for role ${key}`)
    }
    copy[key] = effort
  }
  return Object.freeze(copy)
}

/**
 * The decision tool of one decision and the request messages that name it: one plain tool, and the instruction to call
 * it appended as a user message.
 */
function decisionToolsOf<T>(
  input: GateDecisionInput<T>
): { readonly messages: readonly BaseMessage[]; readonly tools: readonly ToolDefinition[]; readonly toolName: string } {
  if (!isInteropZodSchema(input.schema)) {
    // convertToOpenAITool passes any other object through unchanged, which is not a tool
    throw new CallPolicyError(`Decision schema for ${input.decisionName} must be a zod schema`)
  }
  const name = input.plainTool?.name ?? defaultPlainToolName(input.decisionName)
  if (!isWireSafeIdentifier(name)) {
    // the instruction names the tool, so its wire name must be the name itself
    throw new CallPolicyError(`Plain-tool decision name ${JSON.stringify(name)} is not a wire-safe identifier`)
  }
  const tool = convertToOpenAITool({
    name,
    description: input.plainTool?.description ?? defaultPlainToolDescription(input.decisionName),
    schema: input.schema
  } as Parameters<typeof convertToOpenAITool>[0])
  const instruction = input.plainTool?.instruction ?? defaultPlainToolInstruction(name)
  return { messages: [...input.messages, new HumanMessage(instruction)], tools: [tool], toolName: name }
}

function safeToken(value: unknown): string | undefined {
  return typeof value === 'string' && SAFE_TOKEN_RE.test(value) ? value : undefined
}

/**
 * Native replay of one prepared request. The registration's projection must stay the request it was given (same
 * target, policy, messages and tools) and attach entries only for assistant messages of that request; anything else
 * is an adapter defect and fails the call before a request is made.
 */
function applyReplay(
  registration: ProviderRegistrationV1,
  prepared: PreparedRequest,
  sidecars: readonly NativeSidecarRecord[]
): { readonly prepared: PreparedRequest; readonly span: ModelCallReplaySpan } {
  const projection = registration.projectReplay(prepared, sidecars)
  const projected = projection?.prepared
  if (
    !projected ||
    projected.target !== prepared.target ||
    projected.policy !== prepared.policy ||
    projected.messages !== prepared.messages ||
    projected.tools !== prepared.tools ||
    !Array.isArray(projected.nativeReplay)
  ) {
    throw new ModelGateError('invalid_transport', `${prepared.target.apiType} replay projection changed the prepared request`)
  }
  const entries = projected.nativeReplay
  const seen = new Set<number>()
  for (const entry of entries) {
    const index = entry?.messageIndex
    const message = Number.isInteger(index) ? prepared.messages[index] : undefined
    if (!message || message.getType() !== 'ai' || seen.has(index) || !sidecars.some((record) => record.sidecarId === entry.sidecarId)) {
      throw new ModelGateError('invalid_transport', `${prepared.target.apiType} replay projection attached an invalid entry`)
    }
    seen.add(index)
  }
  const skipped: Record<string, number> = {}
  for (const item of Array.isArray(projection.skipped) ? projection.skipped : []) {
    const reason = safeToken(item?.reason) ?? 'other'
    skipped[reason] = (skipped[reason] ?? 0) + 1
  }
  return {
    prepared: withNativeReplay(prepared, entries),
    span: { injected: entries.length, skipped }
  }
}

export function createModelCallGate(options: ModelCallGateOptions): ModelCallGate {
  const bindings = snapshotBindings(options.roles)
  const efforts = snapshotEfforts(options.efforts)
  const registry = options.registry ?? createBuiltinProviderRegistry()
  const now = options.now ?? Date.now
  const createCallId = options.createCallId ?? randomUUID
  const onSpan = options.onSpan
  const transports = new Map<ModelRoleBinding, ModelTransport>()

  const resolveRole = (role: ModelRole): ResolvedRole => {
    if (!isModelRole(role)) throw new ModelGateError('role_not_configured', `Unknown model role ${JSON.stringify(role)}`)
    // a role without a binding of its own is served by the next role in its chain that has one
    for (const source of MODEL_ROLE_CHAINS[role]) {
      const binding = bindings.get(source)
      if (binding) return { role, backingRole: binding.backingRole ?? source, binding, target: binding.target }
    }
    throw new ModelGateError('role_not_configured', `No model is configured for role ${role}`, { role })
  }

  const registrationFor = (target: TargetIdentity): ProviderRegistrationV1 => {
    const registration = registry.get(target.apiType)
    if (!registration) {
      throw new ModelGateError('unregistered_api', `No adapter is registered for apiType ${target.apiType}`, {
        apiType: target.apiType
      })
    }
    if (registration.adapterVersion !== target.adapterVersion) {
      // the target fingerprint names another wire version: a request built now would not be the request it describes
      throw new ModelGateError('unregistered_api', `No ${target.apiType} adapter with version ${target.adapterVersion} is registered`, {
        apiType: target.apiType
      })
    }
    return registration
  }

  const policyFor = (resolved: ResolvedRole, callSite: CallSite): ResolvedCallPolicy =>
    resolveCallPolicy({
      callSite,
      role: resolved.role,
      backingRole: resolved.backingRole,
      target: resolved.target,
      effort: efforts[resolved.role]
    })

  const assertServiceable = (registration: ProviderRegistrationV1, target: TargetIdentity, policy: ResolvedCallPolicy) => {
    const violations = registration.validateCapabilities(target, policy)
    if (violations.length > 0) {
      throw new ModelGateError(
        'capability_violation',
        `${target.apiType} cannot serve ${policy.callSite} on this target: ${violations.map((item) => item.reason).join('; ')}`,
        { violations: violations.map((item) => ({ capability: item.capability, reason: item.reason })) }
      )
    }
  }

  const transportFor = (binding: ModelRoleBinding): ModelTransport => {
    if (transports.has(binding)) return transports.get(binding)
    const transport = binding.transportFactory()
    if (transport !== undefined && transport !== null) transports.set(binding, transport)
    return transport
  }

  const emitSpan = (span: ModelCallSpan) => {
    if (!onSpan) return
    try {
      onSpan(Object.freeze(span))
    } catch {
      // observability never changes a call's outcome
    }
  }

  const spanBase = (
    operation: ModelCallSpan['operation'],
    input: { run: CallRunContext; role: ModelRole; callSite: CallSite },
    callId: string,
    resolved: ResolvedRole | undefined
  ) => ({
    v: 1 as const,
    operation,
    sessionId: input.run.sessionId,
    turnId: input.run.turnId,
    physicalRunId: input.run.physicalRunId,
    attemptId: input.run.attemptId,
    callId,
    callSite: input.callSite,
    role: input.role,
    ...(resolved
      ? {
          backingRole: resolved.backingRole,
          apiType: resolved.target.apiType,
          provider: resolved.target.provider,
          model: resolved.target.model,
          dialect: resolved.target.dialect,
          targetFingerprint: resolved.target.targetFingerprint
        }
      : {})
  })

  const classificationSpan = (classification: ErrorClassification) => ({
    errorKind: classification.kind,
    retryable: classification.retryable,
    stage: classification.stage,
    ...(classification.status !== undefined ? { status: classification.status } : {}),
    ...(safeToken(classification.code) ? { code: classification.code } : {})
  })

  async function* stream(input: GateStreamInput): AsyncGenerator<NormalizedEvent, void, undefined> {
    const callId = createCallId()
    const startedAt = now()
    const signal = input.signal
    let resolved: ResolvedRole | undefined
    let resolveError: unknown
    try {
      resolved = resolveRole(input.role)
    } catch (error) {
      resolveError = error
    }
    const run: RunIdentity = {
      sessionId: input.run.sessionId,
      turnId: input.run.turnId,
      physicalRunId: input.run.physicalRunId,
      attemptId: input.run.attemptId,
      callId,
      callSite: input.callSite,
      targetFingerprint: resolved ? resolved.target.targetFingerprint : ''
    }
    const assembler = new TurnAssembler(run, now)

    let registration: ProviderRegistrationV1 | undefined
    let prepared: PreparedRequest | undefined
    let replaySpan: ModelCallReplaySpan | undefined
    let decoder: StreamDecoder | undefined
    let iterator: AsyncIterator<unknown> | undefined
    let iteratorOpen = false
    let stage: FailureStage = 'pre-request'
    let providerChunks = 0

    const partialOf = (): PartialTurn | undefined => {
      if (!decoder) return undefined
      try {
        return decoder.partial()
      } catch {
        return undefined
      }
    }

    /** terminal for an error: cancelled when it is an abort (or the caller's signal fired), failed otherwise */
    const terminate = (error: unknown, afterStream: boolean, partial: PartialTurn | undefined = partialOf()) => {
      const context = { stage, aborted: signal?.aborted === true }
      let classification: ErrorClassification
      try {
        classification = registration ? registration.classifyError(error, context) : classifyModelError(error, context)
      } catch {
        classification = classifyModelError(error, context)
      }
      if (classification.kind === 'abort') {
        const reason = signal?.aborted ? cancelReasonOf(signal) : 'caller_abort'
        return assembler.cancel(reason, partial, { error, stage, afterStream })
      }
      return assembler.fail(error, classification, partial, { afterStream })
    }

    try {
      if (signal?.aborted) {
        yield* assembler.cancel(cancelReasonOf(signal), undefined, { stage })
        return
      }

      let request: AdapterStreamRequest
      let transport: ModelTransport
      let policy: ResolvedCallPolicy
      try {
        if (!resolved) throw resolveError
        registration = registrationFor(resolved.target)
        policy = policyFor(resolved, input.callSite)
        if (isDecisionPolicy(policy)) {
          throw new CallPolicyError(`Call site ${input.callSite} is a decision; use invokeDecision`)
        }
        const sidecars = input.nativeSidecars ?? []
        const replayed = applyReplay(
          registration,
          prepareForTarget({ target: resolved.target, policy, messages: input.messages, tools: input.tools }),
          sidecars
        )
        prepared = replayed.prepared
        replaySpan = replayed.span
        assertServiceable(registration, resolved.target, policy)
        transport = transportFor(resolved.binding)
        request = registration.buildRequest({ prepared, transport, signal })
        decoder = registration.decodeStream(prepared)
      } catch (error) {
        yield* terminate(error, false)
        return
      }

      stage = 'pre-header'
      try {
        const iterable = await request.open()
        const open = (iterable as { [Symbol.asyncIterator]?: unknown } | null)?.[Symbol.asyncIterator]
        if (typeof open !== 'function') {
          throw new ModelGateError('invalid_transport', `${resolved.target.apiType} transport stream is not async iterable`)
        }
        iterator = (open as () => AsyncIterator<unknown>).call(iterable)
        iteratorOpen = true
        while (true) {
          let step: IteratorResult<unknown>
          try {
            step = await iterator.next()
          } catch (error) {
            iteratorOpen = false
            throw error
          }
          if (step.done) {
            iteratorOpen = false
            break
          }
          providerChunks += 1
          stage = 'streaming'
          // `started` goes out before the chunk is decoded: a decoder that throws still leaves started + terminal
          yield* assembler.start()
          const out: NormalizedEvent[] = []
          for (const delta of decoder.decode(step.value)) out.push(...assembler.push(delta.body, delta.meta))
          yield* out
          // a malformed or conflicting provider event ended the call; `finally` closes the provider stream
          if (assembler.isTerminal) return
        }
      } catch (error) {
        yield* terminate(error, false)
        return
      }

      // the provider stream ended normally
      if (signal?.aborted) {
        // a cancelled call never produces a result or a recovery request, even if the transport ended quietly
        yield* assembler.cancel(cancelReasonOf(signal), partialOf(), { stage, afterStream: true })
        return
      }
      try {
        const flushed: NormalizedEvent[] = []
        for (const delta of decoder.flush()) flushed.push(...assembler.push(delta.body, delta.meta))
        yield* flushed
        if (assembler.isTerminal) return
        const target = resolved.target
        const tools = input.tools
        const activeRegistration = registration
        // the recovery request gets the same replay rules for its fresh projection
        const reprepare = (): PreparedRequest =>
          applyReplay(
            activeRegistration,
            prepareForTarget({
              target,
              policy,
              messages: input.refreshMessages ? input.refreshMessages() : input.messages,
              tools
            }),
            input.nativeSidecars ?? []
          ).prepared
        const outcome = await registration.assembleResponse({ prepared, transport, signal, request, decoder, reprepare })
        if (outcome.ok) {
          if (signal?.aborted) {
            // cancelled while the result was assembled (a recovery request that finished anyway): still no result
            yield* assembler.cancel(cancelReasonOf(signal), partialOf(), { stage, afterStream: true })
            return
          }
          yield* assembler.complete(outcome.result)
          return
        }
        yield* terminate(outcome.error, true, outcome.partial ?? partialOf())
      } catch (error) {
        yield* terminate(error, true)
      }
    } finally {
      if (iterator && iteratorOpen) {
        iteratorOpen = false
        try {
          await iterator.return?.()
        } catch {
          // the provider stream is being discarded
        }
      }
      const ended = assembler.terminalEvent
      const terminal = ended && isTerminalEvent(ended) ? ended : null
      const firstDeltaLatencyMs = assembler.firstDeltaLatencyMs
      const result = terminal?.type === 'completed' ? terminal.result : undefined
      emitSpan({
        ...spanBase('stream', input, callId, resolved),
        ...(prepared ? { requestFingerprint: prepared.requestFingerprint, projection: prepared.report } : {}),
        ...(replaySpan && (replaySpan.injected > 0 || Object.keys(replaySpan.skipped).length > 0) ? { replay: replaySpan } : {}),
        outcome: terminal ? terminal.type : 'abandoned',
        ...(terminal?.type === 'failed' ? classificationSpan(terminal.classification) : {}),
        ...(terminal?.type === 'cancelled'
          ? { errorKind: 'abort' as const, cancelReason: terminal.reason, ...(terminal.stage ? { stage: terminal.stage } : {}) }
          : {}),
        durationMs: now() - startedAt,
        ...(firstDeltaLatencyMs !== null ? { firstDeltaLatencyMs } : {}),
        providerChunks,
        events: { ...assembler.metrics },
        ...(result ? { fallback: result.fallback !== undefined } : {}),
        ...(result && safeToken(result.stop?.reason) ? { stopReason: result.stop?.reason } : {}),
        ...(result?.usage ? { usage: result.usage } : {})
      })
    }
  }

  async function invokeDecision<T>(input: GateDecisionInput<T>): Promise<T> {
    const callId = createCallId()
    const startedAt = now()
    const signal = input.signal
    const origin = { role: input.role, callSite: input.callSite, callId }
    let resolved: ResolvedRole | undefined
    let registration: ProviderRegistrationV1 | undefined
    let prepared: PreparedRequest | undefined

    const span = (fields: Partial<ModelCallSpan> & Pick<ModelCallSpan, 'outcome'>) =>
      emitSpan({
        ...spanBase('decision', input, callId, resolved),
        decisionName: input.decisionName,
        ...(prepared ? { requestFingerprint: prepared.requestFingerprint, projection: prepared.report } : {}),
        durationMs: now() - startedAt,
        ...fields
      })

    const failure = (error: unknown, stage: FailureStage): Error => {
      if (error instanceof ModelCallError || error instanceof ModelCallCancelledError) return error
      const context = { stage, aborted: signal?.aborted === true }
      let classification: ErrorClassification
      try {
        classification = registration ? registration.classifyError(error, context) : classifyModelError(error, context)
      } catch {
        classification = classifyModelError(error, context)
      }
      if (classification.kind === 'abort') {
        const reason = signal?.aborted ? cancelReasonOf(signal) : 'caller_abort'
        span({ outcome: 'cancelled', errorKind: 'abort', cancelReason: reason, stage })
        return new ModelCallCancelledError(reason, stage, origin, error)
      }
      // an output-contract failure means the provider answered: the request itself got through
      if (stage === 'pre-header' && (classification.kind === 'invalid_output' || classification.kind === 'empty_response')) {
        classification = { ...classification, stage: 'streaming' }
      }
      span({ outcome: 'failed', ...classificationSpan(classification) })
      return new ModelCallError(error, classification, origin)
    }

    if (signal?.aborted) {
      const reason = cancelReasonOf(signal)
      span({ outcome: 'cancelled', errorKind: 'abort', cancelReason: reason, stage: 'pre-request' })
      throw new ModelCallCancelledError(reason, 'pre-request', origin)
    }

    let context: { prepared: PreparedRequest; transport: ModelTransport; signal?: AbortSignal }
    let invocation: DecisionInvocation
    try {
      resolved = resolveRole(input.role)
      registration = registrationFor(resolved.target)
      const policy = policyFor(resolved, input.callSite)
      if (!isDecisionPolicy(policy)) {
        throw new CallPolicyError(`Call site ${input.callSite} is not a decision; use stream`)
      }
      const decision = decisionToolsOf(input)
      prepared = prepareForTarget({ target: resolved.target, policy, messages: decision.messages, tools: decision.tools })
      assertServiceable(registration, resolved.target, policy)
      const transport = transportFor(resolved.binding)
      context = { prepared, transport, ...(signal ? { signal } : {}) }
      invocation = { schema: input.schema, decisionName: input.decisionName, toolName: decision.toolName }
    } catch (error) {
      throw failure(error, 'pre-request')
    }

    let value: T
    try {
      value = (await registration.invokeDecision(context, invocation)) as T
    } catch (error) {
      throw failure(error, 'pre-header')
    }
    if (signal?.aborted) {
      // cancelled while the decision was in flight; a transport that finished anyway still yields no decision
      const reason = cancelReasonOf(signal)
      span({ outcome: 'cancelled', errorKind: 'abort', cancelReason: reason, stage: 'streaming' })
      throw new ModelCallCancelledError(reason, 'streaming', origin)
    }
    span({ outcome: 'completed' })
    return value
  }

  const replayPreview = (input: GateReplayPreviewInput): readonly NativeReplayEntry[] => {
    const resolved = resolveRole(input.role)
    const registration = registrationFor(resolved.target)
    const policy = policyFor(resolved, input.callSite)
    if (isDecisionPolicy(policy)) {
      throw new CallPolicyError(`Call site ${input.callSite} is a decision; decisions send no native material`)
    }
    const prepared = prepareForTarget({ target: resolved.target, policy, messages: input.messages, tools: input.tools })
    return applyReplay(registration, prepared, input.nativeSidecars ?? []).prepared.nativeReplay
  }

  const servedRoles = MODEL_ROLES.filter((role) => MODEL_ROLE_CHAINS[role].some((source) => bindings.has(source)))

  return Object.freeze({
    roles: Object.freeze([...servedRoles]),
    target: (role: ModelRole) => resolveRole(role).target,
    policy: (role: ModelRole, callSite: CallSite) => policyFor(resolveRole(role), callSite),
    stream: (input: GateStreamInput): AsyncIterable<NormalizedEvent> => stream(input),
    replayPreview,
    invokeDecision
  })
}
