import type { TerminalConfig, TerminalTab } from '../../../types'
import {
  normalizeTerminalConfigForRuntime,
  resolveUniqueTerminalTitle,
  type TerminalResizeTarget,
} from './terminalConfigNormalization'
import {
  TerminalRuntimeChangedError,
  type TerminalRuntimeGuard,
} from './terminalRuntimeTypes'
import type { TerminalStateOwner } from './terminalStateOwner'

interface TerminalRecord {
  readonly tab: TerminalTab
  config: TerminalConfig
  /**
   * Identity of the bound runtime. Advances when a runtime is bound and again
   * when it exits, so work captured for either side cannot pass as the other.
   */
  runtimeGeneration?: number
  /** Set only while the backend process of that generation is alive. */
  activeRuntimeGeneration?: number
}

/** Only tabs whose shell accepts input may be written to. */
export const isTerminalWritable = (terminal: TerminalTab): boolean =>
  terminal.runtimeState === 'ready'

/** Open tabs, their configuration, and the identity of their current runtime. */
export class TerminalRegistry implements TerminalStateOwner {
  private readonly records = new Map<string, TerminalRecord>()
  /** Titles claimed by a creation that has no tab yet; released by it. */
  private readonly reservedTitles = new Map<string, string>()
  /**
   * Geometry requested before the tab exists or while its runtime spawns.
   * Consumed by the next binding, discarded by an exit or a close request.
   */
  private readonly pendingResizes = new Map<string, TerminalResizeTarget>()
  private primaryLocalTerminalId: string | null = null
  private lastRuntimeGeneration = 0

  add(tab: TerminalTab, config: TerminalConfig): void {
    this.records.set(tab.id, { tab, config })
  }

  has(terminalId: string): boolean {
    return this.records.has(terminalId)
  }

  get(terminalId: string): TerminalTab | undefined {
    return this.records.get(terminalId)?.tab
  }

  list(): TerminalTab[] {
    return Array.from(this.records.values(), (record) => record.tab)
  }

  getOrThrow(terminalId: string, guard?: TerminalRuntimeGuard): TerminalTab {
    if (guard) {
      if (guard.terminalId !== terminalId) {
        throw new Error(
          `Terminal runtime guard ${JSON.stringify(guard.terminalId)} cannot authorize terminal ${JSON.stringify(terminalId)}.`
        )
      }
      return this.assertRuntimeGuard(guard)
    }
    const terminal = this.get(terminalId)
    if (!terminal) {
      throw new Error(`Terminal ${terminalId} not found`)
    }
    return terminal
  }

  getConfig(terminalId: string): TerminalConfig | undefined {
    return this.records.get(terminalId)?.config
  }

  setConfig(terminalId: string, config: TerminalConfig): void {
    const record = this.records.get(terminalId)
    if (record) record.config = config
  }

  /** Configurations to save, with the title and geometry the user sees now. */
  listPersistableConfigs(): TerminalConfig[] {
    return Array.from(this.records.values(), ({ tab, config }) =>
      normalizeTerminalConfigForRuntime({
        ...config,
        id: tab.id,
        title: tab.title,
        cols: tab.cols,
        rows: tab.rows
      } as TerminalConfig)
    )
  }

  resolveUniqueTitle(title: string, terminalId: string): string {
    return resolveUniqueTerminalTitle(
      title,
      [
        ...this.list()
          .filter((terminal) => terminal.id !== terminalId)
          .map((terminal) => terminal.title),
        ...Array.from(this.reservedTitles.entries())
          .filter(([pendingTerminalId]) => pendingTerminalId !== terminalId)
          .map(([, pendingTitle]) => pendingTitle)
      ]
    )
  }

  reserveUniqueTitle(title: string, terminalId: string): string {
    const uniqueTitle = this.resolveUniqueTitle(title, terminalId)
    this.reservedTitles.set(terminalId, uniqueTitle)
    return uniqueTitle
  }

  releaseReservedTitle(terminalId: string, title: string): void {
    if (this.reservedTitles.get(terminalId) !== title) {
      return
    }
    this.reservedTitles.delete(terminalId)
  }

  deferResize(terminalId: string, size: TerminalResizeTarget): void {
    this.pendingResizes.set(terminalId, size)
  }

  takePendingResize(terminalId: string): TerminalResizeTarget | undefined {
    const size = this.pendingResizes.get(terminalId)
    this.pendingResizes.delete(terminalId)
    return size
  }

  /** Put back geometry that could not be applied, unless a newer one arrived. */
  restorePendingResize(terminalId: string, size: TerminalResizeTarget): void {
    if (!this.pendingResizes.has(terminalId)) {
      this.pendingResizes.set(terminalId, size)
    }
  }

  discardPendingResize(terminalId: string): void {
    this.pendingResizes.delete(terminalId)
  }

  /** The first local tab shows the banner; the role passes on when it closes. */
  claimPrimaryLocal(terminalId: string): boolean {
    this.primaryLocalTerminalId ??= terminalId
    return this.primaryLocalTerminalId === terminalId
  }

  getRuntimeGeneration(terminalId: string): number | undefined {
    return this.records.get(terminalId)?.runtimeGeneration
  }

  isRuntimeActive(terminalId: string, runtimeGeneration: number): boolean {
    return (
      this.records.get(terminalId)?.activeRuntimeGeneration ===
      runtimeGeneration
    )
  }

  /** Start a new generation for a backend process that was just bound. */
  activateRuntime(terminalId: string): number {
    const runtimeGeneration = this.advanceRuntimeGeneration(terminalId)
    const record = this.records.get(terminalId)
    if (record) record.activeRuntimeGeneration = runtimeGeneration
    return runtimeGeneration
  }

  /**
   * Retire the live generation. Leases captured for the exited process fail
   * from here on, while a newly captured lease can still authorize close or
   * reconnect on the retained disconnected tab.
   */
  fenceExitedRuntime(terminalId: string): void {
    const record = this.records.get(terminalId)
    if (record) record.activeRuntimeGeneration = undefined
    this.advanceRuntimeGeneration(terminalId)
  }

  createRuntimeGuard(
    terminalId: string,
    expectedRuntimeGeneration?: number
  ): TerminalRuntimeGuard {
    const terminal = this.get(terminalId)
    const runtimeGeneration = this.getRuntimeGeneration(terminalId)
    if (
      !terminal ||
      !Number.isSafeInteger(runtimeGeneration) ||
      runtimeGeneration! < 1 ||
      (expectedRuntimeGeneration !== undefined &&
        runtimeGeneration !== expectedRuntimeGeneration)
    ) {
      throw new TerminalRuntimeChangedError(
        terminalId,
        false,
        'terminal runtime lease creation'
      )
    }
    return Object.freeze({
      terminalId,
      expectedTerminal: terminal,
      expectedPtyId: terminal.ptyId,
      expectedRuntimeGeneration: runtimeGeneration!
    })
  }

  assertRuntimeGuard(
    guard: TerminalRuntimeGuard,
    operation = 'terminal operation',
    options?: {
      outcomeUnknown?: boolean
      operationWasDispatched?: boolean
    }
  ): TerminalTab {
    const terminal = this.get(guard.terminalId)
    if (
      !terminal ||
      terminal !== guard.expectedTerminal ||
      terminal.ptyId !== guard.expectedPtyId ||
      this.getRuntimeGeneration(guard.terminalId) !==
        guard.expectedRuntimeGeneration
    ) {
      throw new TerminalRuntimeChangedError(
        guard.terminalId,
        options?.outcomeUnknown === true,
        operation,
        {
          operationWasDispatched:
            options?.operationWasDispatched === true
        }
      )
    }
    return terminal
  }

  /** The same backend process is still bound and its shell accepts input. */
  isCurrentReadyRuntime(
    terminalId: string,
    ptyId: string,
    runtimeGeneration: number | undefined
  ): boolean {
    const terminal = this.get(terminalId)
    return (
      terminal?.ptyId === ptyId &&
      terminal.runtimeState === 'ready' &&
      this.getRuntimeGeneration(terminalId) === runtimeGeneration
    )
  }

  retireRuntime(terminalId: string): void {
    const record = this.records.get(terminalId)
    if (record) record.activeRuntimeGeneration = undefined
    this.pendingResizes.delete(terminalId)
  }

  disposeTerminal(terminalId: string): void {
    this.records.delete(terminalId)
    if (this.primaryLocalTerminalId === terminalId) {
      const nextLocal = this.list().find((item) => item.type === 'local')
      this.primaryLocalTerminalId = nextLocal?.id || null
    }
  }

  private advanceRuntimeGeneration(terminalId: string): number {
    this.lastRuntimeGeneration += 1
    const record = this.records.get(terminalId)
    if (record) record.runtimeGeneration = this.lastRuntimeGeneration
    return this.lastRuntimeGeneration
  }
}
