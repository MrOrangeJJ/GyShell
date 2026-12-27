import type { TerminalStateOwner } from '../runtime/terminalStateOwner'

export interface CommandStartReservation {
  readonly command: string
  readonly waitForRelease: Promise<void>
  readonly releaseWaiters: () => void
  /** Raw input that arrived while the command was being prepared. */
  readonly deferredWrites: string[]
  /** Set while this start holds the runtime's prompt files. */
  releasePromptFileIo?: () => void
  /** Set while a script waits in a file on the host for this start. */
  discardStagedScript?: () => Promise<void>
  /** Set when the gate is released, for sequences that waited on it. */
  startedTaskId?: string
}

/**
 * Admits one command start per terminal, from admission until the command is
 * running or has failed. A reservation belongs to that start, which releases it
 * in its own `finally`; an exit or a close cancels it first.
 */
export class CommandStartGate implements TerminalStateOwner {
  private readonly reservations = new Map<string, CommandStartReservation>()

  get(terminalId: string): CommandStartReservation | undefined {
    return this.reservations.get(terminalId)
  }

  has(terminalId: string): boolean {
    return this.reservations.has(terminalId)
  }

  reserve(terminalId: string, command: string): CommandStartReservation {
    let releaseWaiters: () => void = () => {}
    const waitForRelease = new Promise<void>((resolve) => {
      releaseWaiters = resolve
    })
    const reservation: CommandStartReservation = {
      command,
      waitForRelease,
      releaseWaiters,
      deferredWrites: [],
    }
    this.reservations.set(terminalId, reservation)
    return reservation
  }

  /** Reopen the gate. Returns false when the reservation was already cancelled. */
  release(terminalId: string, reservation: CommandStartReservation): boolean {
    if (this.reservations.get(terminalId) !== reservation) return false
    this.reservations.delete(terminalId)
    return true
  }

  /**
   * A command still preparing against this runtime must not block a
   * replacement runtime that reuses the same terminal id. Its generation
   * check will prevent any late dispatch.
   */
  cancel(terminalId: string): void {
    const reservation = this.reservations.get(terminalId)
    if (!reservation) return
    this.reservations.delete(terminalId)
    reservation.releasePromptFileIo?.()
    reservation.releaseWaiters()
  }

  retireRuntime(_terminalId: string): void {
    // An exit cancels the start before it settles the running command. A start
    // made by that command's completion callback releases itself.
  }

  disposeTerminal(terminalId: string): void {
    this.cancel(terminalId)
  }
}
