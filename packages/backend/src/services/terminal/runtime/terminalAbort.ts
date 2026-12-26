/** Abortable waits shared by terminal input, command start, and prompt-file polling. */
export const createTerminalAbortError = (): Error => {
  const error = new Error('AbortError')
  error.name = 'AbortError'
  return error
}

export const throwIfTerminalOperationAborted = (signal?: AbortSignal): void => {
  if (signal?.aborted) throw createTerminalAbortError()
}

export const waitForPromiseOrAbort = <T>(
  promise: Promise<T>,
  signal?: AbortSignal
): Promise<T> => {
  if (!signal) return promise
  throwIfTerminalOperationAborted(signal)
  return new Promise((resolve, reject) => {
    let settled = false
    const finish = (callback: () => void): void => {
      if (settled) return
      settled = true
      signal.removeEventListener('abort', onAbort)
      callback()
    }
    const onAbort = (): void => finish(() => reject(createTerminalAbortError()))
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(
      (value) => finish(() => resolve(value)),
      (error) => finish(() => reject(error))
    )
  })
}

export const waitForTerminalDelay = (
  ms: number,
  signal?: AbortSignal
): Promise<void> => {
  throwIfTerminalOperationAborted(signal)
  return new Promise((resolve, reject) => {
    const cleanup = (): void => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
    }
    const timer = setTimeout(() => {
      cleanup()
      resolve()
    }, ms)
    const onAbort = (): void => {
      cleanup()
      reject(createTerminalAbortError())
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}
