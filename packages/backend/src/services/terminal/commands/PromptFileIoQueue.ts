export interface PromptFileIoLease {
  waitForTurn: Promise<void>
  /** Idempotent. */
  release: () => void
}

/**
 * Serializes access to the request and prompt files of one runtime. Every
 * backend runtime owns unique sidecar paths, so the queue is keyed by runtime
 * generation: a permanently stalled old write cannot freeze or later overwrite
 * a replacement runtime. An entry removes itself when its last lease settles.
 */
export class PromptFileIoQueue {
  private readonly tails = new Map<string, Promise<void>>()

  isBusy(terminalId: string, runtimeGeneration: number | undefined): boolean {
    return this.tails.has(this.getKey(terminalId, runtimeGeneration))
  }

  reserve(
    terminalId: string,
    runtimeGeneration: number | undefined
  ): PromptFileIoLease {
    const key = this.getKey(terminalId, runtimeGeneration)
    const predecessor = this.tails.get(key) ?? Promise.resolve()
    let releaseTurn: () => void = () => {}
    const turn = new Promise<void>((resolve) => {
      releaseTurn = resolve
    })
    const queuedTail = predecessor.then(() => turn)
    this.tails.set(key, queuedTail)

    let released = false
    const release = (): void => {
      if (released) return
      released = true
      releaseTurn()
      void queuedTail.then(() => {
        if (this.tails.get(key) === queuedTail) {
          this.tails.delete(key)
        }
      })
    }
    return { waitForTurn: predecessor, release }
  }

  private getKey(
    terminalId: string,
    runtimeGeneration: number | undefined
  ): string {
    return `${terminalId}:${runtimeGeneration ?? 'unbound'}`
  }
}
