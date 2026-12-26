import type { TerminalStateOwner } from '../runtime/terminalStateOwner'

interface BracketedPaste {
  active: boolean
  /** An incomplete paste delimiter at the end of the previous write. */
  prefix: string
}

interface InputRuntime {
  paste?: BracketedPaste
  /** Counts submissions, so a later prompt can be matched to the right one. */
  submissionRevision: number
  /** Sequences that were accepted and are not finished yet. */
  reservations: Set<symbol>
  /** Settles when the last queued sequence has released its turn. */
  sequenceTail?: Promise<void>
}

export interface InspectedInput {
  submitted: boolean
  paste: BracketedPaste | undefined
}

/** Input that was sent, or is queued, for the current runtime of a terminal. */
export class TerminalInputState implements TerminalStateOwner {
  private readonly runtimes = new Map<string, InputRuntime>()

  /** Find submissions in raw input. Line breaks inside a bracketed paste are not. */
  inspect(terminalId: string, data: string): InspectedInput {
    const previous = this.runtimes.get(terminalId)?.paste
    const input = previous?.prefix ? previous.prefix + data : data
    let active = previous?.active ?? false
    let submitted = false
    for (let index = 0; index < input.length; index += 1) {
      const code = input.charCodeAt(index)
      if (code === 27) {
        const delimiter = active ? '\x1b[201~' : '\x1b[200~'
        if (input.startsWith(delimiter, index)) {
          active = !active
          index += delimiter.length - 1
        } else if (input.length - index < delimiter.length && delimiter.startsWith(input.slice(index))) {
          // Carry at most the five bytes of an incomplete delimiter across writes.
          return { submitted, paste: { active, prefix: input.slice(index) } }
        }
      } else if (!active && (code === 13 || code === 10 || code === 3)) {
        submitted = true
      }
    }
    return { submitted, paste: active ? { active, prefix: '' } : undefined }
  }

  setPaste(terminalId: string, paste: BracketedPaste | undefined): void {
    this.getOrCreate(terminalId).paste = paste
  }

  isPasting(terminalId: string): boolean {
    return this.runtimes.get(terminalId)?.paste?.active === true
  }

  getSubmissionRevision(terminalId: string): number {
    return this.runtimes.get(terminalId)?.submissionRevision ?? 0
  }

  advanceSubmissionRevision(terminalId: string): void {
    this.getOrCreate(terminalId).submissionRevision += 1
  }

  hasPendingSequence(terminalId: string): boolean {
    return (this.runtimes.get(terminalId)?.reservations.size ?? 0) > 0
  }

  hasReservation(terminalId: string, reservation: symbol): boolean {
    return this.runtimes.get(terminalId)?.reservations.has(reservation) === true
  }

  /**
   * Hold the terminal for one sequence. The release only affects the runtime
   * that accepted it: a stale sequence cannot free a replacement runtime.
   */
  reserveSequence(terminalId: string, reservation: symbol): () => void {
    const { reservations } = this.getOrCreate(terminalId)
    reservations.add(reservation)
    return () => {
      reservations.delete(reservation)
    }
  }

  /** Queue behind the sequences accepted earlier. */
  enqueueSequence(terminalId: string): {
    predecessor: Promise<void>
    releaseTurn: () => void
  } {
    const runtime = this.getOrCreate(terminalId)
    const predecessor = runtime.sequenceTail ?? Promise.resolve()
    let resolveTurn: () => void = () => {}
    const turn = new Promise<void>((resolve) => {
      resolveTurn = resolve
    })
    const queuedTail = predecessor.then(() => turn)
    runtime.sequenceTail = queuedTail
    return {
      predecessor,
      releaseTurn: () => {
        resolveTurn()
        void queuedTail.then(() => {
          const current = this.runtimes.get(terminalId)
          if (current?.sequenceTail === queuedTail) {
            current.sequenceTail = undefined
          }
        })
      },
    }
  }

  /**
   * A runtime was bound: input sent before that says nothing about its shell.
   * A sequence queued meanwhile keeps its place until it releases its turn.
   */
  resetSubmissionTracking(terminalId: string): void {
    const runtime = this.runtimes.get(terminalId)
    if (!runtime) return
    runtime.paste = undefined
    runtime.submissionRevision = 0
    runtime.reservations = new Set()
  }

  retireRuntime(terminalId: string): void {
    this.runtimes.delete(terminalId)
  }

  disposeTerminal(terminalId: string): void {
    this.runtimes.delete(terminalId)
  }

  private getOrCreate(terminalId: string): InputRuntime {
    let runtime = this.runtimes.get(terminalId)
    if (!runtime) {
      runtime = { submissionRevision: 0, reservations: new Set() }
      this.runtimes.set(terminalId, runtime)
    }
    return runtime
  }
}
