import type { ConnectionType } from '../../../types'
import type { TerminalBackendRegistry } from './TerminalBackendRegistry'
import type { TerminalRegistry } from './TerminalRegistry'

interface PendingUnboundRuntimeCleanup {
  terminalType: ConnectionType
  ptyId: string
}

interface TerminalLifecycleRecord {
  /** Advanced by a close; async create, reconnect, and restore steps compare it. */
  epoch: number
  /** Settles when the last queued operation of this id is done. */
  tail?: Promise<void>
  spawnToken?: symbol
  /** A spawned process that never became a tab and could not be stopped yet. */
  unboundRuntime?: PendingUnboundRuntimeCleanup
}

/**
 * Serializes create, reconnect, and restart per public terminal id, and fences
 * the ones a close has overtaken.
 *
 * A record deliberately outlives its tab: late async work of a closed terminal
 * still has to see the newer epoch. It is released as soon as no tab, queued
 * operation, spawn, or pending cleanup refers to the id.
 */
export class TerminalLifecycleCoordinator {
  private readonly records = new Map<string, TerminalLifecycleRecord>()

  constructor(
    private readonly terminals: TerminalRegistry,
    private readonly backends: TerminalBackendRegistry
  ) {}

  isCurrent(terminalId: string, expectedEpoch: number): boolean {
    return this.getEpoch(terminalId) === expectedEpoch
  }

  /** Fence every queued or in-flight operation of this id. */
  invalidate(terminalId: string): void {
    this.getOrCreateRecord(terminalId).epoch += 1
  }

  tryRelease(terminalId: string): void {
    const record = this.records.get(terminalId)
    if (
      this.terminals.has(terminalId) ||
      record?.tail ||
      record?.spawnToken ||
      record?.unboundRuntime
    ) {
      return
    }
    this.records.delete(terminalId)
  }

  runOperation<T>(
    terminalId: string,
    operation: (expectedEpoch: number) => Promise<T>
  ): Promise<T> {
    const record = this.getOrCreateRecord(terminalId)
    const expectedEpoch = record.epoch
    const predecessor = record.tail ?? Promise.resolve()
    const result = predecessor
      .catch(() => {})
      .then(() => {
        this.ensurePendingUnboundRuntimeStopped(terminalId)
        return operation(expectedEpoch)
      })
    const settledTail = result.then(
      () => undefined,
      () => undefined
    )
    record.tail = settledTail
    void settledTail.finally(() => {
      if (record.tail === settledTail) {
        record.tail = undefined
        this.tryRelease(terminalId)
      }
    })
    return result
  }

  beginSpawn(terminalId: string): symbol {
    const record = this.getOrCreateRecord(terminalId)
    if (record.spawnToken) {
      throw new Error(
        `Terminal ${JSON.stringify(terminalId)} already has a backend spawn in progress.`
      )
    }
    record.spawnToken = Symbol(terminalId)
    return record.spawnToken
  }

  finishSpawn(terminalId: string, token: symbol): void {
    const record = this.records.get(terminalId)
    if (record?.spawnToken === token) {
      record.spawnToken = undefined
      this.tryRelease(terminalId)
    }
  }

  /** Stop a spawned process that will not become a tab; a failure is retried later. */
  stopUnboundRuntime(
    terminalId: string,
    terminalType: ConnectionType,
    ptyId: string
  ): void {
    const record = this.getOrCreateRecord(terminalId)
    const pending: PendingUnboundRuntimeCleanup = { terminalType, ptyId }
    record.unboundRuntime = pending
    try {
      this.backends.get(terminalType).kill(ptyId)
      if (record.unboundRuntime === pending) {
        record.unboundRuntime = undefined
      }
    } catch (error) {
      console.warn(
        `[TerminalService] Failed to stop unbound terminal runtime ${ptyId}.`,
        error
      )
    }
  }

  /** The process was stopped by another path, so no retry is owed for it. */
  forgetUnboundRuntime(
    terminalId: string,
    terminalType: ConnectionType,
    ptyId: string
  ): void {
    const record = this.records.get(terminalId)
    if (
      record?.unboundRuntime?.terminalType === terminalType &&
      record.unboundRuntime.ptyId === ptyId
    ) {
      record.unboundRuntime = undefined
    }
  }

  private ensurePendingUnboundRuntimeStopped(terminalId: string): void {
    const record = this.records.get(terminalId)
    const pending = record?.unboundRuntime
    if (!record || !pending) return
    try {
      this.backends.get(pending.terminalType).kill(pending.ptyId)
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error)
      throw new Error(
        `Terminal ${JSON.stringify(terminalId)} cannot start another backend runtime because cleanup of the previous unbound runtime failed: ${detail}`
      )
    }
    if (record.unboundRuntime === pending) {
      record.unboundRuntime = undefined
    }
  }

  private getEpoch(terminalId: string): number {
    return this.records.get(terminalId)?.epoch ?? 0
  }

  private getOrCreateRecord(terminalId: string): TerminalLifecycleRecord {
    let record = this.records.get(terminalId)
    if (!record) {
      record = { epoch: 0 }
      this.records.set(terminalId, record)
    }
    return record
  }
}
