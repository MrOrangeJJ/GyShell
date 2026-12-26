/** Waits and limits of command tracking, in one place so tests can shorten them. */
export interface CommandTimings {
  trackingPollIntervalMs: number
  trackingMaxConsecutiveErrors: number
  trackingIoTimeoutMs: number
  promptSyncPollIntervalMs: number
  promptSyncTimeoutMs: number
  promptFileRequestTimeoutMs: number
  syntheticOutputQuietWindowMs: number
  syntheticOutputMaxWaitMs: number
}

export const createDefaultCommandTimings = (): CommandTimings => ({
  trackingPollIntervalMs: 250,
  trackingMaxConsecutiveErrors: 8,
  trackingIoTimeoutMs: 5000,
  promptSyncPollIntervalMs: 50,
  promptSyncTimeoutMs: 2000,
  promptFileRequestTimeoutMs: 5000,
  syntheticOutputQuietWindowMs: 1000,
  syntheticOutputMaxWaitMs: 2000,
})
