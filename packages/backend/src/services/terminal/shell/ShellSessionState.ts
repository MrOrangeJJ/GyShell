import type { TerminalBackend } from '../../../types'
import { CommandStreamProtocol } from '../CommandStreamProtocol'
import type { TerminalShellInputState } from '../runtime/terminalRuntimeTypes'
import type { TerminalStateOwner } from '../runtime/terminalStateOwner'

/** A command the shell reported as started and not yet as finished. */
export interface ActiveShellBoundary {
  sequence?: number
  nonce?: string
  legacy: boolean
  inputRevisionAtStart: number
}

interface ShellRuntime {
  protocol?: CommandStreamProtocol
  protocolToken?: string
  /** Undefined until a prompt, a submission, or a tracking result sets it. */
  inputState?: TerminalShellInputState
  /** Sequence of the last prompt the shell reported. */
  lastSequence?: number
  activeBoundary?: ActiveShellBoundary
}

/** What the shell integration has proven about the current runtime's shell. */
export class ShellSessionState implements TerminalStateOwner {
  private readonly runtimes = new Map<string, ShellRuntime>()

  /**
   * SSH learns the remote OS after registration. Its Unix token becomes
   * visible before the injected hook can emit protocol data, so replacing
   * the empty/legacy parser here keeps Windows on the legacy namespace while
   * binding Unix parsing to the runtime-private namespace.
   */
  synchronizeProtocol(
    terminalId: string,
    backend: TerminalBackend,
    ptyId: string
  ): void {
    const runtimeToken = backend.getCommandProtocolToken?.(ptyId)
    const runtime = this.getOrCreate(terminalId)
    if (runtime.protocol && runtime.protocolToken === runtimeToken) return
    runtime.protocolToken = runtimeToken
    runtime.protocol = new CommandStreamProtocol(runtimeToken)
  }

  getProtocol(terminalId: string): CommandStreamProtocol | undefined {
    return this.runtimes.get(terminalId)?.protocol
  }

  getProtocolToken(terminalId: string): string | undefined {
    return this.runtimes.get(terminalId)?.protocolToken
  }

  getInputState(terminalId: string): TerminalShellInputState | undefined {
    return this.runtimes.get(terminalId)?.inputState
  }

  setInputState(
    terminalId: string,
    inputState: TerminalShellInputState | undefined
  ): void {
    this.getOrCreate(terminalId).inputState = inputState
  }

  getLastSequence(terminalId: string): number | undefined {
    return this.runtimes.get(terminalId)?.lastSequence
  }

  setLastSequence(terminalId: string, sequence: number): void {
    this.getOrCreate(terminalId).lastSequence = sequence
  }

  getActiveBoundary(terminalId: string): ActiveShellBoundary | undefined {
    return this.runtimes.get(terminalId)?.activeBoundary
  }

  setActiveBoundary(
    terminalId: string,
    boundary: ActiveShellBoundary | undefined
  ): void {
    this.getOrCreate(terminalId).activeBoundary = boundary
  }

  retireRuntime(terminalId: string): void {
    this.runtimes.delete(terminalId)
  }

  disposeTerminal(terminalId: string): void {
    this.runtimes.delete(terminalId)
  }

  private getOrCreate(terminalId: string): ShellRuntime {
    let runtime = this.runtimes.get(terminalId)
    if (!runtime) {
      runtime = {}
      this.runtimes.set(terminalId, runtime)
    }
    return runtime
  }
}
