import { digestOf } from './canonical'
import type {
  CancelReason,
  ErrorClassification,
  FailureStage,
  NormalizedEvent,
  NormalizedEventBody,
  PartialTurn,
  RunIdentity,
  StreamDeltaBody,
  TurnResult
} from './contracts'
import { isNonNegativeInteger } from './guards'

/**
 * Stream state machine for one model call.
 *
 *   idle ──first input──▶ streaming ──▶ completed | failed | cancelled
 *
 * - every emitted event carries the call's run identity and a monotonic `seq` (0 = started)
 * - duplicate provider events (same providerEventId/providerSeq and identical body) are dropped
 * - a provider event that conflicts with an earlier one (same id, different body, or a sequence regression)
 *   fails the attempt: the assembled content could no longer be trusted
 * - malformed delta bodies fail the attempt (fail closed; adapters drop tolerable provider noise themselves)
 * - after the terminal event every input is ignored and counted as late
 * - exactly one terminal event is ever emitted
 */
export type AssemblerState = 'idle' | 'streaming' | 'completed' | 'failed' | 'cancelled'

export interface ProviderEventMeta {
  /** provider event id (e.g. SSE id / Responses item+event id) */
  readonly providerEventId?: string
  /** provider sequence number (e.g. Responses `sequence_number`) */
  readonly providerSeq?: number
}

export interface FailOptions {
  /** the provider stream had ended normally before the failure (assembly / in-call recovery request) */
  readonly afterStream?: boolean
}

export interface CancelOptions {
  /** the abort error the transport raised */
  readonly error?: unknown
  readonly stage?: FailureStage
  readonly afterStream?: boolean
}

export interface AssemblerMetrics {
  accepted: number
  emptyDropped: number
  duplicates: number
  late: number
  conflicts: number
  malformed: number
  gaps: number
  extraTerminals: number
}

export class StreamIntegrityError extends Error {
  constructor(
    message: string,
    readonly reason: 'conflict' | 'malformed'
  ) {
    super(message)
    this.name = 'StreamIntegrityError'
  }
}

/**
 * The one classification of a stream-integrity failure, used by the assembler and by classifyModelError: the provider
 * stream itself was broken, so a fresh attempt may succeed. `code` says which check failed.
 */
export function classifyStreamIntegrityError(
  error: StreamIntegrityError,
  stage: ErrorClassification['stage'] = 'streaming'
): ErrorClassification {
  return { kind: 'malformed_stream', retryable: true, safety: 'safe', stage, code: error.reason }
}

const isOptionalString = (value: unknown): boolean => value === undefined || typeof value === 'string'

const USAGE_KEYS = ['inputTokens', 'outputTokens', 'totalTokens', 'reasoningTokens', 'cachedInputTokens'] as const

const isOptionalCount = (value: unknown): boolean =>
  value === undefined || (typeof value === 'number' && Number.isFinite(value) && value >= 0)

/** Returns a reason string when the body is structurally invalid. */
export function validateDeltaBody(body: StreamDeltaBody): string | null {
  const candidate = body as any
  if (!candidate || typeof candidate !== 'object') return 'body is not an object'
  switch (candidate.type) {
    case 'text_delta':
    case 'reasoning_delta':
      if (typeof candidate.blockId !== 'string' || !candidate.blockId) return `${candidate.type}: blockId missing`
      if (typeof candidate.delta !== 'string') return `${candidate.type}: delta is not a string`
      return null
    case 'tool_call_delta': {
      if (typeof candidate.blockId !== 'string' || !candidate.blockId) return 'tool_call_delta: blockId missing'
      if (!Array.isArray(candidate.toolCalls)) return 'tool_call_delta: toolCalls is not an array'
      for (const call of candidate.toolCalls) {
        if (!call || typeof call !== 'object') return 'tool_call_delta: call is not an object'
        if (call.index !== undefined && !isNonNegativeInteger(call.index)) {
          return 'tool_call_delta: index is not a non-negative integer'
        }
        if (!isOptionalString(call.wireCallId) || !isOptionalString(call.wireToolName) || !isOptionalString(call.argsDelta)) {
          return 'tool_call_delta: id/name/args must be strings'
        }
      }
      return null
    }
    case 'usage': {
      const usage = candidate.usage
      if (!usage || typeof usage !== 'object') return 'usage: missing usage object'
      for (const key of USAGE_KEYS) {
        if (!isOptionalCount(usage[key])) return `usage: ${key} is not a non-negative finite number`
      }
      return null
    }
    default:
      return `unknown delta type ${String(candidate.type)}`
  }
}

/**
 * Copy of a validated delta body restricted to its contract fields. Stray adapter/provider keys can then neither
 * influence duplicate detection nor overwrite envelope fields, and the emitted body does not alias provider objects.
 */
export function projectDeltaBody(body: StreamDeltaBody): StreamDeltaBody {
  switch (body.type) {
    case 'text_delta':
    case 'reasoning_delta':
      return { type: body.type, blockId: body.blockId, delta: body.delta }
    case 'tool_call_delta':
      return {
        type: 'tool_call_delta',
        blockId: body.blockId,
        toolCalls: body.toolCalls.map((call) => ({
          ...(call.index !== undefined ? { index: call.index } : {}),
          ...(call.wireCallId !== undefined ? { wireCallId: call.wireCallId } : {}),
          ...(call.wireToolName !== undefined ? { wireToolName: call.wireToolName } : {}),
          ...(call.argsDelta !== undefined ? { argsDelta: call.argsDelta } : {})
        }))
      }
    case 'usage': {
      const usage: Record<string, number> = {}
      for (const key of USAGE_KEYS) {
        const value = (body.usage as Record<string, unknown>)[key]
        if (typeof value === 'number') usage[key] = value
      }
      return { type: 'usage', usage }
    }
  }
}

const isEmptyDelta = (body: StreamDeltaBody): boolean => {
  if (body.type === 'text_delta' || body.type === 'reasoning_delta') return body.delta.length === 0
  if (body.type === 'tool_call_delta') return body.toolCalls.length === 0
  return false
}

export class TurnAssembler {
  private currentState: AssemblerState = 'idle'
  private nextSeq = 0
  private terminal: NormalizedEvent | null = null
  private lastProviderSeq: number | null = null
  private readonly digestByProviderId = new Map<string, string>()
  private readonly digestByProviderSeq = new Map<number, string>()
  private firstDeltaAt: number | null = null
  private readonly startedAt: number
  readonly metrics: AssemblerMetrics = {
    accepted: 0,
    emptyDropped: 0,
    duplicates: 0,
    late: 0,
    conflicts: 0,
    malformed: 0,
    gaps: 0,
    extraTerminals: 0
  }

  constructor(
    readonly run: RunIdentity,
    private readonly now: () => number = Date.now
  ) {
    this.startedAt = now()
  }

  get state(): AssemblerState {
    return this.currentState
  }

  get terminalEvent(): NormalizedEvent | null {
    return this.terminal
  }

  get isTerminal(): boolean {
    return this.terminal !== null
  }

  /** ms from assembler creation to the first non-empty delta (first-token latency), null if none yet. */
  get firstDeltaLatencyMs(): number | null {
    return this.firstDeltaAt === null ? null : this.firstDeltaAt - this.startedAt
  }

  /** Emit `started` once (the provider stream produced its first chunk). */
  start(): NormalizedEvent[] {
    if (this.terminal) {
      this.metrics.late += 1
      return []
    }
    if (this.currentState !== 'idle') return []
    this.currentState = 'streaming'
    return [this.emit({ type: 'started' })]
  }

  push(input: StreamDeltaBody, meta: ProviderEventMeta = {}): NormalizedEvent[] {
    if (this.terminal) {
      this.metrics.late += 1
      return []
    }
    const out = this.start()

    const malformedReason = validateDeltaBody(input)
    if (malformedReason) {
      this.metrics.malformed += 1
      return [...out, ...this.failIntegrity(new StreamIntegrityError(`Malformed stream event: ${malformedReason}`, 'malformed'))]
    }
    const body = projectDeltaBody(input)

    const identity = this.checkProviderIdentity(body, meta)
    if (identity === 'duplicate') {
      this.metrics.duplicates += 1
      return out
    }
    if (identity === 'conflict') {
      this.metrics.conflicts += 1
      return [
        ...out,
        ...this.failIntegrity(
          new StreamIntegrityError('Conflicting provider stream sequence (reordered or rewritten event).', 'conflict')
        )
      ]
    }

    if (isEmptyDelta(body)) {
      this.metrics.emptyDropped += 1
      return out
    }
    if (this.firstDeltaAt === null && body.type !== 'usage') this.firstDeltaAt = this.now()
    this.metrics.accepted += 1
    out.push(this.emit(body, meta.providerEventId))
    return out
  }

  complete(result: TurnResult): NormalizedEvent[] {
    if (!result || !result.message) {
      throw new Error('TurnAssembler.complete requires a result with a message')
    }
    return this.terminate({ type: 'completed', result })
  }

  fail(
    error: unknown,
    classification: ErrorClassification,
    partial?: PartialTurn,
    options: FailOptions = {}
  ): NormalizedEvent[] {
    return this.terminate({
      type: 'failed',
      error,
      classification,
      partial,
      ...(options.afterStream ? { afterStream: true } : {})
    })
  }

  cancel(reason: CancelReason, partial?: PartialTurn, options: CancelOptions = {}): NormalizedEvent[] {
    return this.terminate({
      type: 'cancelled',
      reason,
      partial,
      ...(options.error !== undefined ? { error: options.error } : {}),
      ...(options.stage !== undefined ? { stage: options.stage } : {}),
      ...(options.afterStream ? { afterStream: true } : {})
    })
  }

  private failIntegrity(error: StreamIntegrityError): NormalizedEvent[] {
    return this.fail(error, classifyStreamIntegrityError(error))
  }

  private terminate(body: Extract<NormalizedEventBody, { type: 'completed' | 'failed' | 'cancelled' }>): NormalizedEvent[] {
    if (this.terminal) {
      this.metrics.extraTerminals += 1
      return []
    }
    const out = this.currentState === 'idle' ? this.start() : []
    const event = this.emit(body)
    this.terminal = event
    this.currentState = body.type
    out.push(event)
    return out
  }

  private checkProviderIdentity(body: StreamDeltaBody, meta: ProviderEventMeta): 'new' | 'duplicate' | 'conflict' {
    const hasId = typeof meta.providerEventId === 'string' && meta.providerEventId.length > 0
    const hasSeq = typeof meta.providerSeq === 'number' && Number.isFinite(meta.providerSeq)
    if (!hasId && !hasSeq) return 'new'
    const digest = digestOf(body)

    if (hasId) {
      const previous = this.digestByProviderId.get(meta.providerEventId as string)
      if (previous !== undefined) return previous === digest ? 'duplicate' : 'conflict'
    }
    if (hasSeq) {
      const seq = meta.providerSeq as number
      const previous = this.digestByProviderSeq.get(seq)
      if (previous !== undefined) return previous === digest ? 'duplicate' : 'conflict'
      if (this.lastProviderSeq !== null && seq < this.lastProviderSeq) return 'conflict'
      if (this.lastProviderSeq !== null && seq > this.lastProviderSeq + 1) this.metrics.gaps += 1
      this.lastProviderSeq = seq
      this.digestByProviderSeq.set(seq, digest)
    }
    if (hasId) this.digestByProviderId.set(meta.providerEventId as string, digest)
    return 'new'
  }

  private emit(body: NormalizedEventBody, providerEventId?: string): NormalizedEvent {
    // body first: envelope fields always win
    const event = {
      ...body,
      sessionId: this.run.sessionId,
      turnId: this.run.turnId,
      physicalRunId: this.run.physicalRunId,
      attemptId: this.run.attemptId,
      callId: this.run.callId,
      seq: this.nextSeq,
      ...(providerEventId ? { providerEventId } : {}),
      at: this.now()
    } as NormalizedEvent
    this.nextSeq += 1
    return event
  }
}
