import assert from 'node:assert/strict'
import { isAbortError, isContextWindowExceededError } from '../AgentHelper/utils/runtime'
import { CallPolicyError } from './callPolicy'
import type { ErrorClassification, ErrorContext, ErrorKind } from './contracts'
import {
  ModelCallCancelledError,
  ModelCallError,
  ModelGateError,
  cancelReasonOf,
  classifyModelError,
  httpStatusOf,
  providerCodeOf
} from './errors'
import { TargetProjectionError } from './prepareForTarget'
import { ModelTargetError } from './registry'
import { StreamIntegrityError, TurnAssembler } from './turnAssembler'

const runCase = (name: string, fn: () => void): void => {
  fn()
  console.log(`PASS ${name}`)
}

const prng = (seed: number) => () => {
  seed = (seed + 0x6d2b79f5) | 0
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296
}

const CTX: ErrorContext = { stage: 'pre-header', aborted: false }
const classify = (error: unknown, context: Partial<ErrorContext> = {}): ErrorClassification =>
  classifyModelError(error, { ...CTX, ...context })

const ERROR_KINDS: readonly ErrorKind[] = [
  'abort',
  'context_window',
  'auth',
  'permission',
  'not_found',
  'invalid_request',
  'rate_limit',
  'server',
  'timeout',
  'network',
  'malformed_stream',
  'empty_response',
  'invalid_output',
  'capability',
  'unknown'
]

/** structural mirror of the openai SDK APIError (status, error body, code/type copied from the body, headers) */
class APIError extends Error {
  readonly code: unknown
  readonly type: unknown
  constructor(
    readonly status: number | undefined,
    readonly error: any,
    message: string,
    readonly headers?: { get(name: string): string | null }
  ) {
    super(message)
    this.code = error?.code
    this.type = error?.type
  }
}
class APIUserAbortError extends APIError {}
class APIConnectionError extends APIError {}
class APIConnectionTimeoutError extends APIError {}

const headers = (values: Record<string, string>) => ({ get: (name: string) => values[name] ?? null })
const apiError = (status: number | undefined, body: any = {}, extraHeaders?: Record<string, string>) =>
  new APIError(status, body, `${status} ${body?.message ?? 'error'}`, extraHeaders ? headers(extraHeaders) : undefined)

const named = (name: string, message = name) => Object.assign(new Error(message), { name })

runCase('an aborted caller signal wins over every error shape', () => {
  for (const error of [apiError(500), apiError(400, { code: 'context_length_exceeded' }), new Error('boom'), null, 'x']) {
    const result = classify(error, { aborted: true, stage: 'streaming' })
    assert.deepEqual(result, { kind: 'abort', retryable: false, safety: 'safe', stage: 'streaming' })
  }
})

runCase('abort shapes are recognized without the signal flag', () => {
  const shapes: unknown[] = [
    new Error('AbortError'),
    named('AbortError', 'The operation was aborted'),
    new DOMException('This operation was aborted', 'AbortError'),
    named('ModelAbortError', 'Model invocation was aborted.'),
    new APIUserAbortError(undefined, undefined, 'Request was aborted.')
  ]
  for (const error of shapes) assert.equal(classify(error).kind, 'abort', String(error))
})

runCase('context-window overflow is classified before the generic 400', () => {
  const overflow = apiError(400, { code: 'context_length_exceeded', message: "This model's maximum context length is 8192 tokens" })
  assert.deepEqual(classify(overflow), {
    kind: 'context_window',
    retryable: false,
    safety: 'safe',
    stage: 'pre-header',
    status: 400,
    code: 'context_length_exceeded'
  })
  const wrapped = Object.assign(named('ContextOverflowError', 'exceeds the context window'), { cause: overflow })
  assert.equal(classify(wrapped).kind, 'context_window')
  assert.equal(classify(wrapped).status, 400)
  // a plain invalid_request_error 400 is not an overflow (compaction cannot repair it)
  const bad = apiError(400, { type: 'invalid_request_error', message: 'Invalid schema for function' })
  assert.deepEqual(classify(bad), {
    kind: 'invalid_request',
    retryable: false,
    safety: 'safe',
    stage: 'pre-header',
    status: 400,
    code: 'invalid_request_error'
  })
})

runCase('HTTP status table', () => {
  const table: Array<[number, ErrorKind, boolean]> = [
    [400, 'invalid_request', false],
    [401, 'auth', false],
    [402, 'permission', false],
    [403, 'permission', false],
    [404, 'not_found', false],
    [408, 'timeout', true],
    [409, 'server', true],
    [413, 'invalid_request', false],
    [418, 'invalid_request', false],
    [422, 'invalid_request', false],
    [429, 'rate_limit', true],
    [500, 'server', true],
    [502, 'server', true],
    [503, 'server', true],
    [529, 'server', true]
  ]
  for (const [status, kind, retryable] of table) {
    const result = classify(apiError(status, { message: 'x' }))
    assert.equal(result.kind, kind, `status ${status}`)
    assert.equal(result.retryable, retryable, `status ${status}`)
    assert.equal(result.status, status)
  }
  const quota = classify(apiError(429, { code: 'insufficient_quota', message: 'You exceeded your current quota' }))
  assert.deepEqual([quota.kind, quota.retryable, quota.code], ['rate_limit', false, 'insufficient_quota'])
})

runCase('x-should-retry overrides the status default in both directions', () => {
  assert.equal(classify(apiError(500, {}, { 'x-should-retry': 'false' })).retryable, false)
  assert.equal(classify(apiError(400, {}, { 'x-should-retry': 'true' })).retryable, true)
  assert.equal(classify(apiError(500, {}, { 'x-should-retry': 'maybe' })).retryable, true)
  const throwingHeaders = new APIError(503, {}, 'x', { get: () => { throw new Error('nope') } })
  assert.equal(classify(throwingHeaders).retryable, true)
})

runCase('OpenRouter error payload codes (HTTP or SSE error event) act as the status', () => {
  // SSE `error` events surface as APIError(status undefined, data.error)
  const midStream = apiError(undefined, { code: 502, message: 'Provider returned error', metadata: { raw: 'upstream' } })
  assert.equal(httpStatusOf(midStream), 502)
  assert.deepEqual([classify(midStream).kind, classify(midStream).retryable], ['server', true])
  const credits = apiError(undefined, { code: 402, message: 'Insufficient credits' })
  assert.deepEqual([classify(credits).kind, classify(credits).retryable], ['permission', false])
  // a raw error body attached to a non-SDK error (custom fetch transports) carries the code one level down
  const body = Object.assign(new Error('Provider returned error'), { error: { code: 503, message: 'overloaded' } })
  assert.equal(httpStatusOf(body), 503)
  assert.deepEqual([classify(body).kind, classify(body).retryable], ['server', true])
  // non-HTTP numbers are not statuses (JSON-RPC codes, vendor business codes such as GLM 1113 / 1301)
  assert.equal(httpStatusOf({ code: -32600 }), undefined)
  assert.equal(httpStatusOf({ code: 99 }), undefined)
  assert.equal(httpStatusOf({ code: 600 }), undefined)
  assert.equal(httpStatusOf({ error: { code: 1113 } }), undefined)
  assert.equal(httpStatusOf({ status: 200.5 }), undefined)
  const vendor = Object.assign(new Error('Insufficient balance'), { code: 1113 })
  assert.equal(classify(vendor).kind, 'unknown', 'a vendor code is not mistaken for a 5xx')
})

runCase('timeouts and network failures are retryable transport errors', () => {
  const timeouts: unknown[] = [
    named('TimeoutError', 'Request timed out.'),
    new APIConnectionTimeoutError(undefined, undefined, 'Request timed out.'),
    Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error('connect'), { code: 'UND_ERR_CONNECT_TIMEOUT' }) }),
    Object.assign(new Error('read'), { code: 'ETIMEDOUT' })
  ]
  for (const error of timeouts) assert.deepEqual([classify(error).kind, classify(error).retryable], ['timeout', true], String(error))
  const network: unknown[] = [
    new APIConnectionError(undefined, undefined, 'Connection error.'),
    Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }) }),
    new TypeError('terminated'),
    new Error('socket hang up'),
    Object.assign(new Error('x'), { code: 'ECONNRESET' })
  ]
  for (const error of network) assert.deepEqual([classify(error).kind, classify(error).retryable], ['network', true], String(error))
  assert.equal(classify(network[1]).code, 'ECONNREFUSED')
})

runCase('empty responses, LangChain retry stamps and unknown errors', () => {
  assert.deepEqual(
    [classify(new Error('Received empty response from chat model call.')).kind, classify(new Error('Received empty response from chat model call.')).retryable],
    ['empty_response', true]
  )
  const stampedFalse = new Error('weird')
  Object.defineProperty(stampedFalse, Symbol.for('langchain.errors.retryable'), { value: false })
  assert.deepEqual([classify(stampedFalse).kind, classify(stampedFalse).retryable], ['unknown', false])
  // unknown errors stay retryable, as before the gate
  assert.deepEqual([classify(new TypeError('x is not a function')).kind, classify(new TypeError('x')).retryable], ['unknown', true])
})

runCase('decision schema failures and unparsable stream frames', () => {
  const zod = named('ZodError', '[{"code":"invalid_type"}]')
  assert.deepEqual([classify(zod).kind, classify(zod).retryable], ['invalid_output', true])
  // LangChain structured-output parser errors cannot occur any more (no structured output): they are unknown errors,
  // retried like before
  const parser = named('OutputParserException', 'Failed to parse. Text: "nope"')
  assert.deepEqual([classify(parser).kind, classify(parser).retryable], ['unknown', true])
  const stamped = Object.assign(new Error('x'), { lc_error_code: 'OUTPUT_PARSING_FAILURE' })
  assert.deepEqual([classify(stamped).kind, classify(stamped).retryable], ['unknown', true])
  let syntax: unknown
  try {
    JSON.parse('data: {broken')
  } catch (error) {
    syntax = error
  }
  assert.deepEqual([classify(syntax).kind, classify(syntax).retryable], ['malformed_stream', true])
  // an HTTP error whose body failed to parse still classifies by status
  const htmlGateway = Object.assign(new SyntaxError('Unexpected token <'), { status: 502 })
  assert.equal(classify(htmlGateway).kind, 'server')
})

runCase('model-layer errors are deterministic pre-request failures', () => {
  const cases: Array<[unknown, ErrorKind, boolean, string | undefined]> = [
    [new ModelGateError('role_not_configured', 'x'), 'invalid_request', false, 'role_not_configured'],
    [new ModelGateError('unregistered_api', 'x'), 'invalid_request', false, 'unregistered_api'],
    [new ModelGateError('invalid_transport', 'x'), 'invalid_request', false, 'invalid_transport'],
    [new ModelGateError('capability_violation', 'x'), 'capability', false, 'capability_violation'],
    [new ModelGateError('invalid_output', 'x'), 'invalid_output', true, 'invalid_output'],
    [new ModelGateError('empty_response', 'x'), 'empty_response', true, 'empty_response'],
    [new StreamIntegrityError('x', 'conflict'), 'malformed_stream', true, 'conflict'],
    [new StreamIntegrityError('x', 'malformed'), 'malformed_stream', true, 'malformed'],
    [new TargetProjectionError('policy_target_mismatch', 'x'), 'invalid_request', false, 'policy_target_mismatch'],
    [new TargetProjectionError('tool_policy_violation', 'x'), 'capability', false, 'tool_policy_violation'],
    [new TargetProjectionError('unsupported_tool', 'x'), 'capability', false, 'unsupported_tool'],
    [new ModelTargetError('missing_credential', 'x'), 'invalid_request', false, 'missing_credential'],
    [new CallPolicyError('x'), 'invalid_request', false, undefined]
  ]
  for (const [error, kind, retryable, code] of cases) {
    const result = classify(error, { stage: 'pre-request' })
    assert.equal(result.kind, kind, String(error))
    assert.equal(result.retryable, retryable, String(error))
    assert.equal(result.code, code, String(error))
    assert.equal(result.stage, 'pre-request')
  }
})

runCase('re-classifying an assembler stream failure gives the classification it carries', () => {
  const assembler = new TurnAssembler({
    sessionId: 's',
    turnId: 't',
    physicalRunId: 'p',
    attemptId: 'a',
    callId: 'c',
    callSite: 'main_turn',
    targetFingerprint: 'f'
  })
  assembler.push({ type: 'text_delta', blockId: 'b', delta: 'a' }, { providerEventId: 'e1' })
  const events = assembler.push({ type: 'text_delta', blockId: 'b', delta: 'rewritten' }, { providerEventId: 'e1' })
  const terminal = events[events.length - 1] as any
  assert.equal(terminal.type, 'failed')
  assert.deepEqual(classify(terminal.error, { stage: 'streaming' }), terminal.classification)
  assert.equal(terminal.classification.code, 'conflict')
})

runCase('a ModelCallError keeps its own classification', () => {
  const own: ErrorClassification = { kind: 'rate_limit', retryable: true, safety: 'safe', stage: 'pre-header', status: 429 }
  const error = new ModelCallError(apiError(429), own, { role: 'main', callSite: 'guard_task_completion', callId: 'c' })
  assert.equal(classify(error, { stage: 'streaming' }), own)
})

runCase('legacy helpers keep working on gate errors', () => {
  const origin = { role: 'main' as const, callSite: 'compaction' as const, callId: 'c1' }
  const cancelled = new ModelCallCancelledError('caller_abort', 'streaming', origin)
  assert.equal(isAbortError(cancelled), true)
  const overflow = apiError(400, { code: 'context_length_exceeded', message: 'maximum context length is 8192 tokens' })
  const wrapped = new ModelCallError(overflow, classify(overflow), origin)
  assert.equal(isContextWindowExceededError(wrapped), true)
  assert.equal(wrapped.message, overflow.message)
  assert.equal(wrapped.cause, overflow)
  assert.equal(isAbortError(wrapped), false)
})

runCase('provider codes are short identifiers only (no free text reaches spans)', () => {
  assert.equal(providerCodeOf({ code: 'invalid_api_key' }), 'invalid_api_key')
  assert.equal(providerCodeOf({ code: 'Incorrect API key provided: sk-abc***' }), undefined)
  assert.equal(providerCodeOf({ code: 'x'.repeat(65) }), undefined)
  assert.equal(providerCodeOf({ error: { type: 'server_error' } }), 'server_error')
  assert.equal(providerCodeOf({ lc_error_code: 'MODEL_RATE_LIMIT' }), 'MODEL_RATE_LIMIT')
})

runCase('cancel reasons', () => {
  assert.equal(cancelReasonOf(undefined), 'caller_abort')
  const plain = new AbortController()
  plain.abort()
  assert.equal(cancelReasonOf(plain.signal), 'caller_abort')
  const timed = new AbortController()
  timed.abort(new DOMException('signal timed out', 'TimeoutError'))
  assert.equal(cancelReasonOf(timed.signal), 'timeout')
})

runCase('property: hostile inputs never throw and always classify into the vocabulary', () => {
  const rand = prng(1020)
  const cyclic: any = new Error('cyclic')
  cyclic.cause = cyclic
  const throwing = new Proxy({}, { get() { throw new Error('getter') } })
  const throwingError = Object.defineProperty(new Error('x'), 'code', { get() { throw new Error('getter') } })
  const atoms: unknown[] = [
    null,
    undefined,
    0,
    429,
    'AbortError',
    '',
    Symbol('s'),
    () => 1,
    cyclic,
    throwing,
    throwingError,
    { status: 'NaN' },
    { status: 503, headers: 5 },
    { response: { status: 404 } },
    { statusCode: 401 },
    { error: { code: '429' } },
    { cause: { cause: { cause: { cause: { cause: { cause: { code: 'ECONNRESET' } } } } } } }
  ]
  for (let world = 0; world < 600; world += 1) {
    let value = atoms[Math.floor(rand() * atoms.length)]
    const depth = Math.floor(rand() * 3)
    for (let i = 0; i < depth; i += 1) value = { cause: value, error: rand() < 0.5 ? value : undefined }
    const stage = (['pre-request', 'pre-header', 'streaming'] as const)[Math.floor(rand() * 3)]
    const result = classifyModelError(value, { stage, aborted: rand() < 0.1 })
    assert.ok(ERROR_KINDS.includes(result.kind), `world ${world}`)
    assert.equal(typeof result.retryable, 'boolean')
    assert.equal(result.safety, 'safe')
    assert.equal(result.stage, stage)
    if (result.kind === 'abort') assert.equal(result.retryable, false)
    if (result.status !== undefined) assert.ok(result.status >= 100 && result.status <= 599)
  }
})
