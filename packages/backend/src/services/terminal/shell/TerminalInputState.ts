import type { TerminalStateOwner } from '../runtime/terminalStateOwner'
import type { PromptBefore } from './promptDecision'
import { measurePromptDraft, NO_DRAFT, type PromptDraft } from './promptDraft'

interface BracketedPaste {
  active: boolean
  /** An incomplete paste delimiter at the end of the previous write. */
  prefix: string
}

interface InputRuntime {
  paste?: BracketedPaste
  /** What the keys sent to the prompt have put there. */
  draft: PromptDraft
  /** What the screen showed there before the first of them. */
  promptBefore?: PromptBefore
  /** When input was last sent at the prompt, and the offset of the visible stream then. */
  lastInput: { at: number; visibleOffset: number }
  /** Input was sent while the shell was busy: the program or the next prompt gets it. */
  typedAhead: boolean
  /** Characters that came together with a line, behind it, and stand at the next prompt unless a program has read them. */
  restLength: number
  /** Lines that were submitted and that the shell has not taken yet, as far as is known: a program may have read them. */
  pendingLines: number
  /** Counts submissions, so a later prompt can be matched to the right one. */
  submissionRevision: number
  /** Sequences that were accepted and are not finished yet. */
  reservations: Set<symbol>
  /** Settles when the last queued sequence has released its turn. */
  sequenceTail?: Promise<void>
}

export interface InspectedInput {
  submitted: boolean
  /** How many times it submits. */
  lines: number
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
    let lines = 0
    for (let index = 0; index < input.length; index += 1) {
      const code = input.charCodeAt(index)
      if (code === 27) {
        const delimiter = active ? '\x1b[201~' : '\x1b[200~'
        if (input.startsWith(delimiter, index)) {
          active = !active
          index += delimiter.length - 1
        } else if (input.length - index < delimiter.length && delimiter.startsWith(input.slice(index))) {
          // Carry at most the five bytes of an incomplete delimiter across writes.
          return { submitted: lines > 0, lines, paste: { active, prefix: input.slice(index) } }
        }
      } else if (!active && (code === 13 || code === 10 || code === 3)) {
        lines += 1
      }
    }
    return { submitted: lines > 0, lines, paste: active ? { active, prefix: '' } : undefined }
  }

  setPaste(terminalId: string, paste: BracketedPaste | undefined): void {
    this.getOrCreate(terminalId).paste = paste
  }

  isPasting(terminalId: string): boolean {
    return this.runtimes.get(terminalId)?.paste?.active === true
  }

  /** Input that reached the shell at its prompt. What a running program was sent is no draft. */
  noteInputAtPrompt(
    terminalId: string,
    data: string,
    visibleOffset: number,
    readPrompt: () => PromptBefore | undefined
  ): void {
    const runtime = this.getOrCreate(terminalId)
    if (runtime.draft.keys === 'none') runtime.promptBefore = readPrompt()
    runtime.draft = measurePromptDraft(runtime.draft, data, runtime.paste?.active)
    runtime.lastInput = { at: Date.now(), visibleOffset }
  }

  /** Input for a program that runs, or a line that the shell has answered without starting a command. */
  noteInputWhileBusy(terminalId: string): void {
    this.getOrCreate(terminalId).typedAhead = true
  }

  addPendingLines(terminalId: string, lines: number): void {
    const runtime = this.getOrCreate(terminalId)
    runtime.pendingLines += lines
    runtime.restLength = 0
  }

  hasPendingLines(terminalId: string): boolean {
    return (this.runtimes.get(terminalId)?.pendingLines ?? 0) > 0
  }

  /** The shell has started a line, or answered an empty one with a new prompt. */
  noteLineTaken(terminalId: string): void {
    const runtime = this.runtimes.get(terminalId)
    if (!runtime) return
    if (runtime.pendingLines > 0) runtime.pendingLines -= 1
    if (runtime.draft.keys === 'none') return
    // Sent together with the line, but behind it.
    runtime.restLength = runtime.draft.length
    runtime.draft = NO_DRAFT
    runtime.typedAhead = true
  }

  getLastInput(terminalId: string): Readonly<InputRuntime['lastInput']> | undefined {
    return this.runtimes.get(terminalId)?.lastInput
  }

  getRestLength(terminalId: string): number {
    return this.runtimes.get(terminalId)?.restLength ?? 0
  }

  wasTypedAhead(terminalId: string): boolean {
    return this.runtimes.get(terminalId)?.typedAhead === true
  }

  /** The prompt has come back and what was typed ahead is not there: the program has read it. */
  clearTypedAhead(terminalId: string): void {
    const runtime = this.runtimes.get(terminalId)
    if (!runtime) return
    runtime.typedAhead = false
    runtime.restLength = 0
  }

  /** The shell waits: it has taken all the lines it got. */
  clearPendingLines(terminalId: string): void {
    const runtime = this.runtimes.get(terminalId)
    if (runtime) runtime.pendingLines = 0
  }

  clearDraft(terminalId: string): void {
    const runtime = this.runtimes.get(terminalId)
    if (!runtime) return
    runtime.draft = NO_DRAFT
    runtime.typedAhead = false
    runtime.restLength = 0
    runtime.pendingLines = 0
  }

  getDraft(terminalId: string): PromptDraft {
    return this.runtimes.get(terminalId)?.draft ?? NO_DRAFT
  }

  getPromptBefore(terminalId: string): PromptBefore | undefined {
    return this.runtimes.get(terminalId)?.promptBefore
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
    runtime.draft = NO_DRAFT
    runtime.typedAhead = false
    runtime.pendingLines = 0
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
      runtime = { draft: NO_DRAFT, lastInput: { at: 0, visibleOffset: 0 }, typedAhead: false, restLength: 0, pendingLines: 0, submissionRevision: 0, reservations: new Set() }
      this.runtimes.set(terminalId, runtime)
    }
    return runtime
  }
}
