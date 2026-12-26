import type { TerminalTab } from '../../../types'
import type { TerminalBackendRegistry } from '../runtime/TerminalBackendRegistry'
import type { ShellSessionState } from '../shell/ShellSessionState'
import type { TerminalInputState } from '../shell/TerminalInputState'
import type { CommandStartGate, CommandStartReservation } from './CommandStartGate'
import type { CommandTaskStore } from './CommandTaskStore'

/** Decides whether a terminal can take an agent command right now. */
export class CommandAdmission {
  constructor(
    private readonly backends: TerminalBackendRegistry,
    private readonly shell: ShellSessionState,
    private readonly inputState: TerminalInputState,
    private readonly commandTasks: CommandTaskStore,
    private readonly commandStarts: CommandStartGate
  ) {}

  /** Another command or a queued input sequence is using the terminal. */
  isOccupied(terminalId: string): boolean {
    return (
      this.commandTasks.hasActiveRun(terminalId) ||
      this.commandStarts.has(terminalId) ||
      this.inputState.hasPendingSequence(terminalId)
    )
  }

  shellAcceptsCommand(
    terminalId: string,
    commandProtocolAvailable: boolean | undefined
  ): boolean {
    if (
      commandProtocolAvailable === false ||
      this.inputState.isPasting(terminalId)
    ) {
      return false
    }
    const trackedShellInputState = this.shell.getInputState(terminalId)
    if (trackedShellInputState !== undefined) {
      return trackedShellInputState === 'idle'
    }
    if (commandProtocolAvailable === true) {
      // A backend claiming a reliable protocol must prove its first prompt.
      // Unix and the Windows fallback do so in-band; Windows sidecars set
      // the tracked state to idle only after their marker file is verified.
      return false
    }
    // Keep legacy or unknown runtimes compatible before any shell boundary
    // is observed if no input state has been set. A submission sets a tracked
    // state; an unsubmitted draft does not.
    return this.shell.getLastSequence(terminalId) === undefined
  }

  /** Reserve the start of one command, or explain why it cannot start. */
  admit(terminal: TerminalTab, command: string): CommandStartReservation {
    const terminalId = terminal.id
    const name = terminal.title || terminalId
    if (terminal.runtimeState !== 'ready') {
      throw new Error(`Terminal ${name} is not ready (state=${terminal.runtimeState || 'unknown'}).`)
    }
    const commandProtocolAvailable = this.backends
      .get(terminal.type)
      .getCommandProtocolAvailability?.(terminal.ptyId)
    if (commandProtocolAvailable === false) {
      throw new Error(
        `Terminal ${name} shell does not expose a reliable exec_command boundary protocol.`
      )
    }
    if (!this.shellAcceptsCommand(terminalId, commandProtocolAvailable)) {
      throw new Error(
        `Terminal ${name} shell is not at an idle prompt.`
      )
    }
    if (this.inputState.hasPendingSequence(terminalId)) {
      throw new Error(
        `Terminal ${name} has a pending input sequence.`
      )
    }
    const occupyingCommand =
      this.commandTasks.getActiveTask(terminalId) ??
      this.commandStarts.get(terminalId)
    if (occupyingCommand) {
      throw new Error(
        `There is a running exec_command in the terminal tab: "${occupyingCommand.command}". If you need to end the previous command, use write_stdin to end it, otherwise wait until it finishes.`
      )
    }
    return this.commandStarts.reserve(terminalId, command)
  }
}
