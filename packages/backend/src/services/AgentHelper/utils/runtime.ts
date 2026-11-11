import { isAbortError, isContextWindowExceededError } from '../../llmCore/error_predicates'
import { rememberedErrorClassification } from '../../model/classifiedErrors'

/** Wait `delayMs`, rejecting with an AbortError as soon as `signal` aborts. */
export function delayUnlessAborted(delayMs: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer)
      reject(new Error('AbortError'))
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, delayMs)
    if (signal?.aborted) {
      onAbort()
      return
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

export async function invokeWithRetry<T>(
  fn: (attempt: number) => Promise<T>,
  maxRetries: number = 4,
  delays: number[] = [1000, 2000, 4000, 6000],
  signal?: AbortSignal
): Promise<T> {
  let lastError: any
  for (let attempt = 0; attempt < maxRetries; attempt++) {
    if (signal?.aborted) {
      throw new Error('AbortError')
    }
    try {
      return await fn(attempt)
    } catch (error: any) {
      lastError = error
      if (isAbortError(error) || isContextWindowExceededError(error)) {
        throw error
      }
      // the model call classified it (auth, permission, not found, bad request, quota, capability): an identical
      // request fails the same way, so retrying only delays the error
      const classification = rememberedErrorClassification(error)
      if (classification?.retryable === false) {
        console.warn(`[AgentService] Model invocation failed with a non-retryable ${classification.kind} error (Attempt ${attempt + 1}/${maxRetries}). Error: ${error?.message}. Not retrying.`)
        throw error
      }

      if (attempt < maxRetries - 1) {
        const delay = delays[attempt]
        console.warn(`[AgentService] Model invocation failed (Attempt ${attempt + 1}/${maxRetries}). Error: ${error.message}. Retrying in ${delay}ms...`)
        await delayUnlessAborted(delay, signal)
        continue
      }
    }
  }
  throw lastError
}

export function isRetryableError(error: unknown): boolean {
  return (
    !isAbortError(error) &&
    !isContextWindowExceededError(error) &&
    rememberedErrorClassification(error)?.retryable !== false
  )
}

export function extractErrorDetails(error: any): string {
  let details = ''

  if (error.error?.metadata?.raw) {
    try {
      const raw =
        typeof error.error.metadata.raw === 'string'
          ? JSON.parse(error.error.metadata.raw)
          : error.error.metadata.raw
      details += `Provider Error:\n${JSON.stringify(raw, null, 2)}\n\n`
    } catch {
      details += `Provider Error (Raw):\n${error.error.metadata.raw}\n\n`
    }
  } else if (error.error?.message) {
    details += `Provider Message: ${error.error.message}\n\n`
  }

  if (error.status) details += `Status: ${error.status}\n`
  details += `Stack Trace:\n${error.stack || error.toString()}`
  return details
}
