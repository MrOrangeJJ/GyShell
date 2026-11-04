import assert from 'node:assert/strict'
import { HumanMessage } from '@langchain/core/messages'
import { z } from 'zod'
import type { ModelDefinition } from '../../types'
import { invokeWithRetry, isAbortError, isRetryableError } from '../AgentHelper/utils/runtime'
import { OPENAI_CHAT_REGISTRATION } from './adapters/openaiChat'
import { rememberedErrorClassification, rememberErrorClassification } from './classifiedErrors'
import type { ErrorClassification, ProviderRegistrationV1 } from './contracts'
import { ModelCallCancelledError, ModelCallError, unwrapModelCallError } from './errors'
import { createSingleModelGate } from './profileGate'
import { createProviderRegistrationRegistry } from './registry'

const runCase = async (name: string, fn: () => Promise<void> | void): Promise<void> => {
  await fn()
  console.log(`PASS ${name}`)
}

// Seeded PRNG (mulberry32) so property failures are reproducible from the printed seed.
const prng = (seed: number) => () => {
  seed = (seed + 0x6d2b79f5) | 0
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296
}

const classification = (retryable: boolean, kind: ErrorClassification['kind'] = retryable ? 'server' : 'auth'): ErrorClassification => ({
  kind,
  retryable,
  safety: 'safe',
  stage: 'pre-header'
})

const ORIGIN = { role: 'thinking' as const, callSite: 'guard_task_completion' as const, callId: 'call-1' }

// invokeWithRetry logs every attempt; keep the spec output to PASS lines
const quietly = async <T>(fn: () => Promise<T>): Promise<T> => {
  const warn = console.warn
  console.warn = () => {}
  try {
    return await fn()
  } finally {
    console.warn = warn
  }
}

await runCase('a classification rides on the error object itself, never on primitives or look-alikes', () => {
  const error = new Error('boom')
  const fn = () => {}
  const auth = classification(false)
  rememberErrorClassification(error, auth)
  rememberErrorClassification(fn, classification(true))
  assert.equal(rememberedErrorClassification(error), auth)
  assert.equal(rememberedErrorClassification(fn)?.retryable, true)
  // a structurally identical error is a different object
  assert.equal(rememberedErrorClassification(Object.assign(new Error('boom'), {})), undefined)
  assert.equal(rememberedErrorClassification({ ...error }), undefined)
  for (const primitive of ['boom', 401, undefined, null, true, Symbol('s'), 10n]) {
    rememberErrorClassification(primitive, auth)
    assert.equal(rememberedErrorClassification(primitive), undefined, String(primitive))
  }
  // the latest classification wins
  const server = classification(true)
  rememberErrorClassification(error, server)
  assert.equal(rememberedErrorClassification(error), server)
})

await runCase('unwrapModelCallError returns the provider error, classification attached; everything else unchanged', () => {
  const provider = Object.assign(new Error('401 Incorrect API key provided'), { status: 401, error: { code: 'invalid_api_key' } })
  const auth = classification(false)
  const unwrapped = unwrapModelCallError(new ModelCallError(provider, auth, ORIGIN))
  assert.equal(unwrapped, provider, 'the provider error itself (message, status, body as before the gate)')
  assert.equal(rememberedErrorClassification(provider), auth)

  // a primitive cause cannot carry a classification: the ModelCallError is returned and carries it
  const primitive = new ModelCallError('socket hang up', classification(true, 'network'), ORIGIN)
  assert.equal(unwrapModelCallError(primitive), primitive)
  assert.equal(rememberedErrorClassification(primitive)?.kind, 'network')
  assert.equal(primitive.message, 'socket hang up')

  // cancellation stays the abort the call site must see; other values pass through untouched
  const cancelled = new ModelCallCancelledError('caller_abort', 'streaming', ORIGIN, new Error('AbortError'))
  assert.equal(unwrapModelCallError(cancelled), cancelled)
  assert.ok(isAbortError(cancelled))
  assert.equal(rememberedErrorClassification(cancelled), undefined)
  const plain = new Error('plain')
  for (const value of [plain, 'text', undefined, null, 42]) assert.equal(unwrapModelCallError(value), value)
  assert.equal(rememberedErrorClassification(plain), undefined)
})

await runCase('invokeWithRetry stops at a non-retryable classification without waiting; unclassified errors keep the legacy retry', async () => {
  const LONG = [10000, 10000, 10000, 10000]
  const attempts = async (error: unknown, delays: number[]) => {
    let calls = 0
    const started = Date.now()
    const thrown = await quietly(() =>
      invokeWithRetry(async () => {
        calls += 1
        throw error
      }, 4, delays).then(
        () => assert.fail('must reject'),
        (reason: unknown) => reason
      )
    )
    return { calls, thrown, elapsedMs: Date.now() - started }
  }

  const auth = Object.assign(new Error('401'), { status: 401 })
  rememberErrorClassification(auth, classification(false))
  const stopped = await attempts(auth, LONG)
  assert.equal(stopped.calls, 1)
  assert.equal(stopped.thrown, auth)
  assert.ok(stopped.elapsedMs < 2000, `no backoff before the rethrow (${stopped.elapsedMs}ms)`)

  const server = Object.assign(new Error('500'), { status: 500 })
  rememberErrorClassification(server, classification(true))
  assert.deepEqual((({ calls, thrown }) => ({ calls, thrown }))(await attempts(server, [0, 0, 0, 0])), { calls: 4, thrown: server })

  // no classification (errors the gate never saw): retried as before the gate, whatever their status says
  const unclassified = Object.assign(new Error('401 from elsewhere'), { status: 401 })
  assert.equal((await attempts(unclassified, [0, 0, 0, 0])).calls, 4)
  // legacy stops are untouched
  assert.equal((await attempts(new Error('AbortError'), LONG)).calls, 1)
  const overflow = Object.assign(new Error('maximum context length exceeded'), { status: 400, error: { code: 'context_length_exceeded' } })
  assert.equal((await attempts(overflow, LONG)).calls, 1)
})

await runCase('property: invokeWithRetry over random outcome sequences matches the reference retry loop', async () => {
  const seed = 0x51e7
  const random = prng(seed)
  type Outcome = 'success' | 'unclassified' | 'retryable' | 'non_retryable'
  const kinds: Outcome[] = ['success', 'unclassified', 'retryable', 'non_retryable']
  for (let iteration = 0; iteration < 300; iteration += 1) {
    const maxRetries = 1 + Math.floor(random() * 5)
    const plan: Outcome[] = Array.from({ length: maxRetries }, () => kinds[Math.floor(random() * kinds.length)])
    const errors = plan.map((outcome, index) => {
      if (outcome === 'success') return null
      const error = new Error(`attempt ${index} ${outcome}`)
      if (outcome !== 'unclassified') rememberErrorClassification(error, classification(outcome === 'retryable'))
      return error
    })
    // reference: run attempts in order; a success returns, a non-retryable error is thrown at once,
    // anything else is retried until the attempts are spent, then the last error is thrown
    let expected: { calls: number; value?: number; error?: Error } = { calls: 0 }
    for (let attempt = 0; attempt < maxRetries; attempt += 1) {
      expected = { calls: attempt + 1 }
      if (plan[attempt] === 'success') {
        expected.value = attempt
        break
      }
      expected.error = errors[attempt] as Error
      if (plan[attempt] === 'non_retryable') break
    }

    let calls = 0
    const actual = await quietly(() =>
      invokeWithRetry(
        async (attempt) => {
          calls += 1
          assert.equal(attempt, calls - 1)
          const error = errors[attempt]
          if (error) throw error
          return attempt
        },
        maxRetries,
        Array.from({ length: maxRetries }, () => 0)
      ).then(
        (value) => ({ value }),
        (error: Error) => ({ error })
      )
    )
    const label = `seed ${seed} iteration ${iteration} plan ${plan.join(',')}`
    assert.equal(calls, expected.calls, label)
    if (expected.value !== undefined) assert.deepEqual(actual, { value: expected.value }, label)
    else assert.equal((actual as { error?: Error }).error, expected.error, label)
  }
})

await runCase('isRetryableError reads the remembered classification after the legacy checks', () => {
  const retryable = new Error('500')
  rememberErrorClassification(retryable, classification(true))
  const nonRetryable = new Error('401')
  rememberErrorClassification(nonRetryable, classification(false))
  const abort = new Error('AbortError')
  rememberErrorClassification(abort, classification(true))
  assert.equal(isRetryableError(new Error('unclassified')), true)
  assert.equal(isRetryableError(retryable), true)
  assert.equal(isRetryableError(nonRetryable), false)
  assert.equal(isRetryableError(abort), false, 'an abort is never retried, whatever it was classified as')
  assert.equal(isRetryableError(Object.assign(new Error('x'), { error: { code: 'context_length_exceeded' } })), false)
})

await runCase('end to end: a gate decision failure is unwrapped to the provider error; 401 makes one request, 500 is retried', async () => {
  const definition: ModelDefinition = {
    id: 'guard',
    name: 'guard',
    model: 'guard-model',
    apiKey: 'key-guard',
    maxTokens: 1000,
    apiType: 'openai-chat',
  }
  for (const [status, expectedRequests, kind] of [
    [401, 1, 'auth'],
    [403, 1, 'permission'],
    [400, 1, 'invalid_request'],
    [500, 4, 'server'],
    [429, 4, 'rate_limit']
  ] as const) {
    const providerError = Object.assign(new Error(`${status} provider error`), { status })
    let requests = 0
    const fail = async () => {
      requests += 1
      throw providerError
    }
    const client = {
      bindTools: () => ({ stream: fail, invoke: fail }),
      stream: fail,
      invoke: fail
    }
    const registry = createProviderRegistrationRegistry([
      { ...OPENAI_CHAT_REGISTRATION, createTransport: () => client } as unknown as ProviderRegistrationV1
    ])
    const { gate } = createSingleModelGate(definition, { registry })
    // the decision call shape of AgentService_v2 (invokeModelDecision): rethrow unwrapModelCallError(error)
    const thrown = await quietly(() =>
      invokeWithRetry(
        async (attempt) => {
          try {
            return await gate.invokeDecision({
              role: 'thinking',
              callSite: 'guard_task_completion',
              decisionName: 'guard',
              schema: z.object({ ok: z.boolean() }),
              messages: [new HumanMessage('q')],
              run: { sessionId: 's', turnId: 't', physicalRunId: '', attemptId: String(attempt + 1) }
            })
          } catch (error) {
            throw unwrapModelCallError(error)
          }
        },
        4,
        [0, 0, 0, 0]
      ).then(
        () => assert.fail('must reject'),
        (reason: unknown) => reason
      )
    )
    assert.equal(thrown, providerError, `status ${status}: the call site sees the provider error itself`)
    assert.equal(requests, expectedRequests, `status ${status}`)
    assert.equal(rememberedErrorClassification(providerError)?.kind, kind, `status ${status}`)
  }
})
