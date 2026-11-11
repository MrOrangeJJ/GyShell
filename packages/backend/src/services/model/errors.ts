import { getRetryable } from '@langchain/core/errors'
import type { ModelRole } from '@gyshell/shared'
import { isAbortError, isContextWindowExceededError } from '../llmCore/error_predicates'
import { CallPolicyError } from './callPolicy'
import { rememberErrorClassification } from './classifiedErrors'
import type { CallSite, CancelReason, ErrorClassification, ErrorContext, ErrorKind, FailureStage } from './contracts'
import { SAFE_TOKEN_RE } from './guards'
import { TargetProjectionError } from './prepareForTarget'
import { ModelTargetError } from './registry'
import { ToolIdentityCollisionError } from './toolIdentityMap'
import { StreamIntegrityError, classifyStreamIntegrityError } from './turnAssembler'

/**
 * Error vocabulary of the model layer. Every failure that leaves the ModelCallGate carries an
 * ErrorClassification so call sites decide retries from one place instead of re-deriving it from provider shapes.
 *
 * Provider errors are recognised structurally (status, code, name, constructor name) rather than with instanceof:
 * @langchain/openai, the openai SDK and @langchain/core can be present in more than one copy, and LangChain re-wraps
 * some SDK errors (timeout -> Error 'TimeoutError', user abort -> Error 'AbortError', overflow -> ContextOverflowError).
 */

export const MODEL_GATE_ERROR_CODES = [
  /** the gate has no target for the requested role */
  'role_not_configured',
  /** no provider registration speaks the target's apiType */
  'unregistered_api',
  /** the registration cannot serve the resolved policy on this target */
  'capability_violation',
  /** the role's transportFactory returned a client the adapter cannot drive */
  'invalid_transport',
  /** the response does not satisfy the requested output contract */
  'invalid_output',
  /** the provider ended the call without any usable output */
  'empty_response'
] as const
export type ModelGateErrorCode = (typeof MODEL_GATE_ERROR_CODES)[number]

/** A failure detected by the gate or an adapter itself (not raised by the provider or the transport). */
export class ModelGateError extends Error {
  constructor(
    readonly code: ModelGateErrorCode,
    message: string,
    readonly details: Readonly<Record<string, unknown>> = {}
  ) {
    super(message)
    this.name = 'ModelGateError'
  }
}

export interface ModelCallErrorOrigin {
  readonly role: ModelRole
  readonly callSite: CallSite
  readonly callId: string
}

/**
 * Thrown by gate.invokeDecision for every failure except cancellation. `cause` is the original error (provider
 * error bodies, status and stack stay reachable for diagnostics); `classification` decides retries.
 */
export class ModelCallError extends Error {
  readonly cause: unknown

  constructor(
    cause: unknown,
    readonly classification: ErrorClassification,
    readonly origin: ModelCallErrorOrigin
  ) {
    super(errorMessageOf(cause))
    this.name = 'ModelCallError'
    this.cause = cause
  }
}

/**
 * Thrown by gate.invokeDecision when the call was cancelled. Named 'AbortError' so abort handling (isAbortError)
 * treats it as a user stop.
 */
export class ModelCallCancelledError extends Error {
  readonly cause: unknown

  constructor(
    readonly reason: CancelReason,
    readonly stage: FailureStage,
    readonly origin: ModelCallErrorOrigin,
    cause?: unknown
  ) {
    super('AbortError')
    this.name = 'AbortError'
    this.cause = cause
  }
}

/**
 * The error a call site rethrows for a gate failure: ModelCallError's original error (the provider or transport error,
 * with the message, status and body it was raised with), its classification remembered for retry decisions. A primitive
 * original cannot carry a classification, so the ModelCallError itself is returned. Every other value is returned
 * unchanged (ModelCallCancelledError stays: it is the abort the call site must see).
 */
export function unwrapModelCallError(error: unknown): unknown {
  if (!(error instanceof ModelCallError)) return error
  const original = error.cause
  if ((typeof original === 'object' && original !== null) || typeof original === 'function') {
    rememberErrorClassification(original, error.classification)
    return original
  }
  rememberErrorClassification(error, error.classification)
  return error
}

/** Message of any thrown value; never throws (provider objects can have throwing accessors). */
export function errorMessageOf(error: unknown): string {
  try {
    if (typeof error === 'string') return error
    if (error instanceof Error) return String(error.message)
    const json = JSON.stringify(error)
    if (json !== undefined) return json
  } catch {
    // fall back to String()
  }
  try {
    return String(error)
  } catch {
    return '[unprintable error]'
  }
}

/** Cancel reason of an aborted signal: AbortSignal.timeout() and explicit TimeoutError reasons are timeouts. */
export function cancelReasonOf(signal: AbortSignal | undefined): CancelReason {
  const reason = (signal as { reason?: unknown } | undefined)?.reason
  return nameOf(reason) === 'TimeoutError' ? 'timeout' : 'caller_abort'
}

const MAX_CAUSE_DEPTH = 4

/** error itself followed by its `cause` chain (bounded, cycle safe) */
function causeChain(error: unknown): unknown[] {
  const chain: unknown[] = []
  const seen = new Set<unknown>()
  let current: unknown = error
  while (current !== undefined && current !== null && chain.length <= MAX_CAUSE_DEPTH && !seen.has(current)) {
    seen.add(current)
    chain.push(current)
    current = readKey(current, 'cause')
  }
  return chain
}

function readKey(value: unknown, key: string): unknown {
  if (!value || (typeof value !== 'object' && typeof value !== 'function')) return undefined
  try {
    return (value as Record<string, unknown>)[key]
  } catch {
    return undefined
  }
}

function nameOf(value: unknown): string | undefined {
  const name = readKey(value, 'name')
  return typeof name === 'string' ? name : undefined
}

function constructorNameOf(value: unknown): string | undefined {
  const ctor = readKey(value, 'constructor') as { name?: unknown } | undefined
  return typeof ctor?.name === 'string' ? ctor.name : undefined
}

const isHttpStatus = (value: unknown): value is number =>
  typeof value === 'number' && Number.isInteger(value) && value >= 100 && value <= 599

/**
 * HTTP status of a provider error: SDK `status`, fetch-style `statusCode` / `response.status`, or the numeric `code`
 * OpenRouter puts in error payloads (including SSE `error` events that arrive with HTTP 200).
 */
export function httpStatusOf(error: unknown): number | undefined {
  for (const link of causeChain(error)) {
    const candidates = [
      readKey(link, 'status'),
      readKey(link, 'statusCode'),
      readKey(readKey(link, 'response'), 'status'),
      readKey(link, 'code'),
      readKey(readKey(link, 'error'), 'code')
    ]
    const status = candidates.find(isHttpStatus)
    if (status !== undefined) return status
  }
  return undefined
}

/** Short provider/transport error code, safe to put in spans (never free text). */
export function providerCodeOf(error: unknown): string | undefined {
  for (const link of causeChain(error)) {
    const candidates = [
      readKey(link, 'code'),
      readKey(readKey(link, 'error'), 'code'),
      readKey(link, 'type'),
      readKey(readKey(link, 'error'), 'type'),
      readKey(link, 'lc_error_code')
    ]
    for (const candidate of candidates) {
      if (typeof candidate === 'string' && SAFE_TOKEN_RE.test(candidate)) return candidate
    }
  }
  return undefined
}

const TIMEOUT_CODES = new Set([
  'ETIMEDOUT',
  'ESOCKETTIMEDOUT',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT'
])
const NETWORK_CODES = new Set([
  'ECONNRESET',
  'ECONNREFUSED',
  'ECONNABORTED',
  'ENOTFOUND',
  'EAI_AGAIN',
  'EPIPE',
  'ENETUNREACH',
  'EHOSTUNREACH',
  'UND_ERR_SOCKET',
  'UND_ERR_CLOSED'
])
/** undici: request failed before a response / body stream torn down mid-flight; node: socket closed */
const NETWORK_MESSAGES = new Set(['fetch failed', 'terminated', 'socket hang up'])
const EMPTY_RESPONSE_MESSAGE = 'Received empty response from chat model call.'

function isAbortLike(error: unknown): boolean {
  if (isAbortError(error)) return true
  const name = nameOf(error)
  if (name === 'AbortError' || name === 'ModelAbortError') return true
  return constructorNameOf(error) === 'APIUserAbortError'
}

function isTimeoutLike(error: unknown): boolean {
  return causeChain(error).some((link) => {
    if (nameOf(link) === 'TimeoutError' || constructorNameOf(link) === 'APIConnectionTimeoutError') return true
    const code = readKey(link, 'code')
    return typeof code === 'string' && TIMEOUT_CODES.has(code)
  })
}

function isNetworkLike(error: unknown): boolean {
  return causeChain(error).some((link) => {
    if (constructorNameOf(link) === 'APIConnectionError') return true
    const code = readKey(link, 'code')
    if (typeof code === 'string' && NETWORK_CODES.has(code)) return true
    const message = readKey(link, 'message')
    return typeof message === 'string' && NETWORK_MESSAGES.has(message)
  })
}

/**
 * The provider answered, but the decision tool's arguments do not satisfy the decision schema (zod validation).
 * Adapters wrap a missing or unparsable decision call in ModelGateError('invalid_output'). The model may answer
 * validly next time.
 */
function isOutputParsingFailure(error: unknown): boolean {
  return nameOf(error) === 'ZodError'
}

/** server-declared retry decision (OpenAI SDK honours the same header) */
function shouldRetryHeaderOf(error: unknown): boolean | undefined {
  const headers = readKey(error, 'headers') as { get?: unknown } | undefined
  if (!headers || typeof headers.get !== 'function') return undefined
  try {
    const value = (headers.get as (name: string) => unknown).call(headers, 'x-should-retry')
    if (value === 'true') return true
    if (value === 'false') return false
  } catch {
    // ignore exotic header containers
  }
  return undefined
}

function classifyStatus(status: number, code: string | undefined): { kind: ErrorKind; retryable: boolean } {
  if (status === 401) return { kind: 'auth', retryable: false }
  if (status === 402 || status === 403) return { kind: 'permission', retryable: false }
  if (status === 404) return { kind: 'not_found', retryable: false }
  if (status === 408) return { kind: 'timeout', retryable: true }
  // lock timeout / concurrent modification; the OpenAI SDK retries it
  if (status === 409) return { kind: 'server', retryable: true }
  // quota exhaustion is reported as 429 but never clears by retrying
  if (status === 429) return { kind: 'rate_limit', retryable: code !== 'insufficient_quota' }
  if (status >= 500) return { kind: 'server', retryable: true }
  if (status >= 400) return { kind: 'invalid_request', retryable: false }
  return { kind: 'unknown', retryable: true }
}

function classifyGateError(error: ModelGateError): { kind: ErrorKind; retryable: boolean } {
  switch (error.code) {
    case 'capability_violation':
      return { kind: 'capability', retryable: false }
    case 'invalid_output':
      return { kind: 'invalid_output', retryable: true }
    case 'empty_response':
      return { kind: 'empty_response', retryable: true }
    default:
      return { kind: 'invalid_request', retryable: false }
  }
}

/**
 * Classifies any error raised while serving one model call.
 *
 * Precedence: an aborted caller signal wins (whatever the transport threw); then gate/model-layer errors; then
 * context-window overflow (it arrives as HTTP 400 and must not look like a generic bad request); then HTTP status;
 * then transport timeouts / network failures; then LangChain's retryability stamp. Unknown errors are retryable:
 * model requests are side-effect free, so retry safety is always `safe`.
 */
export function classifyModelError(error: unknown, context: ErrorContext): ErrorClassification {
  const { stage } = context
  const make = (kind: ErrorKind, retryable: boolean, extra: { status?: number; code?: string } = {}): ErrorClassification => ({
    kind,
    retryable,
    safety: 'safe',
    stage,
    ...(extra.status !== undefined ? { status: extra.status } : {}),
    ...(extra.code !== undefined ? { code: extra.code } : {})
  })

  if (error instanceof ModelCallError) return error.classification
  if (context.aborted || isAbortLike(error)) return make('abort', false)

  if (error instanceof ModelGateError) {
    const mapped = classifyGateError(error)
    return make(mapped.kind, mapped.retryable, { code: error.code })
  }
  if (error instanceof StreamIntegrityError) return classifyStreamIntegrityError(error, stage)
  if (error instanceof TargetProjectionError) {
    return make(error.code === 'policy_target_mismatch' ? 'invalid_request' : 'capability', false, { code: error.code })
  }
  if (error instanceof ModelTargetError) return make('invalid_request', false, { code: error.code })
  if (error instanceof CallPolicyError || error instanceof ToolIdentityCollisionError) {
    return make('invalid_request', false)
  }
  if (isOutputParsingFailure(error)) return make('invalid_output', true, { code: providerCodeOf(error) })

  const status = httpStatusOf(error)
  const code = providerCodeOf(error)
  if (nameOf(error) === 'ContextOverflowError' || isContextWindowExceededError(error)) {
    return make('context_window', false, { status, code })
  }
  if (status !== undefined) {
    const mapped = classifyStatus(status, code)
    return make(mapped.kind, shouldRetryHeaderOf(error) ?? mapped.retryable, { status, code })
  }
  if (isTimeoutLike(error)) return make('timeout', true, { code })
  if (isNetworkLike(error)) return make('network', true, { code })
  // the openai SDK rethrows JSON.parse failures of SSE data lines (broken proxies, truncated frames)
  if (error instanceof SyntaxError) return make('malformed_stream', true)
  if (errorMessageOf(error) === EMPTY_RESPONSE_MESSAGE) return make('empty_response', true)
  return make('unknown', getRetryable(error) ?? true, { code })
}
