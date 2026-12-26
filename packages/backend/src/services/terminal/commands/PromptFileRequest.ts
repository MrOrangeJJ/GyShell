import type {
  TerminalBackend,
  TerminalFileSystemBackend,
} from '../../../types'
import { waitForTerminalDelay } from '../runtime/terminalAbort'
import type { CommandTimings } from './commandTimings'
import type { CommandTracking } from './CommandTracking'

interface PromptFileRequestOptions {
  terminalId: string
  ptyId: string
  backend: TerminalBackend & TerminalFileSystemBackend
  requestPath: string
  payload: string
  tracking: CommandTracking
  timings: CommandTimings
  /** Returns false when this command's runtime is no longer the current one. */
  quarantineRuntime: () => boolean
}

/**
 * One command handed to PowerShell through its hidden request file. Until the
 * prompt hook has taken it, the file must be emptied before anything else may
 * run in that shell.
 */
export class PromptFileRequest {
  private pending = false

  constructor(private readonly options: PromptFileRequestOptions) {}

  /**
   * The backend file write is not cancellable. Await it while retaining
   * the per-terminal start reservation; otherwise a late write can leave
   * a command that the next PowerShell prompt executes unexpectedly.
   */
  write(): Promise<void> {
    const { backend, ptyId, requestPath, payload, tracking } = this.options
    this.pending = true
    return tracking.awaitTrackingIo(
      backend.writeFile(ptyId, requestPath, payload),
      'Windows prompt-file user request write'
    )
  }

  /**
   * Withdraw a request that was not taken. A failed cleanup quarantines the
   * runtime, so either outcome makes it safe to release the command start.
   */
  async withdraw(): Promise<void> {
    if (!this.pending) return
    const { terminalId, backend, ptyId, requestPath, tracking, quarantineRuntime } =
      this.options
    try {
      await tracking.awaitTrackingIo(
        backend.writeFile(ptyId, requestPath, ''),
        'Windows prompt-file request cleanup'
      )
    } catch (cleanupError) {
      // Every runtime owns a unique sidecar path. Cleanup failure is fatal
      // only while this exact runtime is still current; a late failure
      // from an abandoned runtime cannot make its replacement unsafe.
      const quarantined = quarantineRuntime()
      console.warn(
        quarantined
          ? `[TerminalService] Failed to clear a pending prompt-file command for ${terminalId}; quarantined the current terminal runtime.`
          : `[TerminalService] Failed to clear an abandoned runtime's prompt-file command for ${terminalId}; its runtime-scoped path cannot affect the replacement.`,
        cleanupError
      )
    }
    this.pending = false
  }

  /** The prompt hook empties the request file when it takes the command. */
  async waitForConsumption(runtimeIsCurrent: () => boolean): Promise<void> {
    const { terminalId, backend, ptyId, requestPath, tracking, timings } =
      this.options
    const deadline = Date.now() + timings.promptFileRequestTimeoutMs
    let lastFailure = 'the request file still contains the user command'
    while (runtimeIsCurrent()) {
      try {
        const remainingMs = Math.max(1, deadline - Date.now())
        const requestContents = await tracking.awaitTrackingIo(
          backend.readFile(ptyId, requestPath),
          'Windows prompt-file request consumption read',
          Math.min(timings.trackingIoTimeoutMs, remainingMs)
        )
        if (!runtimeIsCurrent()) {
          break
        }
        if (requestContents.length === 0) {
          this.pending = false
          return
        }
        lastFailure = 'the request file still contains the user command'
      } catch (error) {
        if (!runtimeIsCurrent()) {
          break
        }
        lastFailure = error instanceof Error ? error.message : String(error)
      }
      if (Date.now() >= deadline) {
        throw new Error(
          `The Windows prompt-file hook did not consume the command for terminal ${terminalId}: ${lastFailure}.`
        )
      }
      await waitForTerminalDelay(timings.trackingPollIntervalMs)
    }
    throw new Error(
      `Terminal ${terminalId} changed before its Windows prompt-file command request was consumed.`
    )
  }
}
