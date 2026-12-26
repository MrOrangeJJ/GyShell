import type { AgentEvent } from '../../types'
import { invokeWithRetry } from './utils/runtime'

/**
 * What agent collaborators share that a caller may replace: the event publisher and the transport retry loop
 */

export class AgentHelpers {
  private eventPublisher: ((sessionId: string, event: AgentEvent) => void) | null = null

  setEventPublisher(publisher: (sessionId: string, event: AgentEvent) => void): void {
    this.eventPublisher = publisher
  }

  /**
   * Send an event to the Gateway EventBus.
   * The Gateway will handle UI history recording and frontend distribution.
   */
  sendEvent(sessionId: string, event: AgentEvent): void {
    if (!this.eventPublisher) {
      throw new Error('Agent event publisher is not initialized')
    }
    this.eventPublisher(sessionId, event)
  }

  /**
   * Custom retry logic for model invocation
   */
  async invokeWithRetry<T>(
    fn: (attempt: number) => Promise<T>,
    maxRetries: number = 4,
    delays: number[] = [1000, 2000, 4000, 6000],
    signal?: AbortSignal
  ): Promise<T> {
    return await invokeWithRetry(fn, maxRetries, delays, signal)
  }
}
