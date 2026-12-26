import {
  isTerminalFileSystemBackend,
  type TerminalTab,
} from '../../../types'
import type { TerminalBackendRegistry } from '../runtime/TerminalBackendRegistry'
import type { TerminalRegistry } from '../runtime/TerminalRegistry'
import {
  TerminalRuntimeChangedError,
  type TerminalFilesystemRuntime,
  type TerminalRuntimeGuard,
} from '../runtime/terminalRuntimeTypes'

/**
 * Leases a terminal's filesystem to one operation, and proves before and after
 * every backend call that the lease still names the live runtime.
 */
export class TerminalFilesystemAccess {
  constructor(
    private readonly terminals: TerminalRegistry,
    private readonly backends: TerminalBackendRegistry
  ) {}

  canUse(terminal: TerminalTab): boolean {
    if (terminal.capabilities?.supportsFilesystem !== true) {
      return false
    }
    const backend = this.backends.find(terminal.type)
    if (!backend || !isTerminalFileSystemBackend(backend)) {
      return false
    }
    const runtimeGeneration = this.terminals.getRuntimeGeneration(terminal.id)
    if (
      typeof runtimeGeneration !== 'number' ||
      !Number.isSafeInteger(runtimeGeneration) ||
      runtimeGeneration < 1 ||
      !this.terminals.isRuntimeActive(terminal.id, runtimeGeneration)
    ) {
      return false
    }
    if (terminal.type === 'local') {
      return terminal.runtimeState !== 'exited'
    }
    return terminal.runtimeState === 'ready'
  }

  assertRuntimeGuard(
    guard: TerminalRuntimeGuard,
    operation: string,
    options?: {
      mutation?: boolean
      operationWasDispatched?: boolean
    }
  ): TerminalTab {
    const operationWasDispatched = options?.operationWasDispatched === true
    const terminal = this.terminals.assertRuntimeGuard(guard, operation, {
      outcomeUnknown:
        options?.mutation === true && operationWasDispatched,
      operationWasDispatched
    })
    if (terminal.capabilities?.supportsFilesystem !== true) {
      throw new Error(
        `Connection type ${terminal.type} does not support filesystem operations.`
      )
    }
    if (!this.canUse(terminal)) {
      throw new TerminalRuntimeChangedError(
        guard.terminalId,
        options?.mutation === true && operationWasDispatched,
        operation,
        { operationWasDispatched }
      )
    }
    return terminal
  }

  /**
   * Acquire an ownership-layer lease for a filesystem operation. The backend
   * lookup deliberately happens only after terminal identity, capability, and
   * active-generation admission have succeeded; callers must still pass the
   * returned lease to every asynchronous path-resolution and dispatch step.
   */
  acquire(
    terminalId: string,
    guard?: TerminalRuntimeGuard,
    operation = 'filesystem operation'
  ): TerminalFilesystemRuntime {
    const runtimeGuard = guard ?? this.terminals.createRuntimeGuard(terminalId)
    const terminal = this.terminals.getOrThrow(terminalId, runtimeGuard)
    this.assertRuntimeGuard(runtimeGuard, operation)
    const backend = this.backends.getFileSystemBackend(terminal)
    return Object.freeze({ terminal, backend, runtimeGuard })
  }

  /** Read cached backend metadata under the lease. */
  readMetadata<T>(
    runtime: TerminalFilesystemRuntime,
    operation: string,
    read: () => T
  ): T {
    this.assertRuntimeGuard(runtime.runtimeGuard, operation)
    try {
      const result = read()
      this.assertRuntimeGuard(
        runtime.runtimeGuard,
        operation,
        { operationWasDispatched: true }
      )
      return result
    } catch (error) {
      // A lost lease explains the failure better than the backend's own error.
      this.assertRuntimeGuard(
        runtime.runtimeGuard,
        operation,
        { operationWasDispatched: true }
      )
      throw error
    }
  }

  /** Run one backend call under the lease; a lost lease wins over its result. */
  async dispatch<T>(params: {
    guard: TerminalRuntimeGuard
    operation: string
    mutation: boolean
    dispatch: () => Promise<T>
  }): Promise<T> {
    const assertStillLeased = (): void => {
      this.assertRuntimeGuard(
        params.guard,
        params.operation,
        {
          mutation: params.mutation,
          operationWasDispatched: true
        }
      )
    }
    this.assertRuntimeGuard(params.guard, params.operation)
    try {
      const result = await params.dispatch()
      assertStillLeased()
      return result
    } catch (error) {
      assertStillLeased()
      throw error
    }
  }
}
