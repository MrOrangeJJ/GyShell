import type {
  TerminalActivitySnapshot,
  TerminalSessionBoundary,
} from '@gyshell/shared'
import type { TerminalConfig } from '../../../types'
import type { RestoreTerminalResult } from '../runtime/terminalRuntimeTypes'
import type { TerminalRegistry } from '../runtime/TerminalRegistry'
import type { TerminalStateOwner } from '../runtime/terminalStateOwner'
import type { PersistedAgentCommandRecord } from '../agentCommandRecord'
import type { PersistedTerminalRecord, TerminalStateStore } from '../TerminalStateStore'
import type { TerminalPersistenceStore } from '../TerminalPersistenceStore'

const TAB_STATE_SAVE_DELAY_MS = 120
const HISTORY_FLUSH_DELAY_MS = 120
const HISTORY_FLUSH_MAX_WAIT_MS = 1000
const HISTORY_FLUSH_MAX_PENDING_UTF8_BYTES = 1024 * 1024

/** What a restore needs from the store; writes go through the coordinator. */
export type RestorableTerminalHistory = Pick<
  TerminalPersistenceStore,
  | 'restoreTerminal'
  | 'listSessionBoundaries'
  | 'getLatestAgentCommand'
  | 'recordSessionBoundary'
>

interface TerminalPersistenceOptions {
  terminalStateStore: TerminalStateStore | null
  terminalPersistenceStore: TerminalPersistenceStore | null
  historyEnabled: boolean
}

/**
 * Decides when tab configurations and terminal history reach disk. The stores
 * own the format; this owns timers, the history switch, and per-terminal holds.
 */
export class TerminalPersistenceCoordinator implements TerminalStateOwner {
  private readonly terminalStateStore: TerminalStateStore | null
  private readonly terminalPersistenceStore: TerminalPersistenceStore | null
  private historyEnabled: boolean
  private persistTimer: ReturnType<typeof setTimeout> | null = null
  private historyFlushTimer: ReturnType<typeof setTimeout> | null = null
  private historyPendingSince: number | null = null
  private closed = false
  /** Keep unread history intact when a transient restore failure starts a new stream. */
  private readonly suspendedTerminalIds = new Set<string>()
  /**
   * A failed close purge must complete before a reused terminal id can restore
   * history; otherwise the replacement could inherit the closed tab's rows.
   * Entries therefore outlive the closed tab.
   */
  private readonly pendingPurgeTerminalIds = new Set<string>()
  /**
   * Persisted configurations whose runtime could not be restored yet. These
   * records stay durable across flushes until a live terminal supersedes them
   * or the user explicitly closes the tab.
   */
  private readonly pendingRestoredRecords = new Map<
    string,
    PersistedTerminalRecord
  >()

  constructor(
    private readonly terminals: TerminalRegistry,
    options: TerminalPersistenceOptions
  ) {
    this.terminalStateStore = options.terminalStateStore
    this.terminalPersistenceStore = options.terminalPersistenceStore
    this.historyEnabled = options.historyEnabled
    if (!this.historyEnabled) {
      this.terminalPersistenceStore?.clearAll()
    }
  }

  /** Disabling history erases it; repeated settings notifications are ignored. */
  setHistoryEnabled(enabled: boolean): void {
    const normalizedEnabled = enabled === true
    if (this.historyEnabled === normalizedEnabled) return
    this.historyEnabled = normalizedEnabled
    if (!normalizedEnabled) {
      this.clearHistoryFlushTimer()
      this.terminalPersistenceStore?.clearAll()
    }
  }

  isHistoryEnabled(): boolean {
    return this.historyEnabled
  }

  async restorePersistedTerminals(
    createTerminal: (config: TerminalConfig) => Promise<unknown>
  ): Promise<RestoreTerminalResult> {
    if (!this.terminalStateStore) {
      return { restored: [], failed: [] }
    }

    const records = this.terminalStateStore.load()
    if (records.length === 0) {
      this.terminalPersistenceStore?.retainTerminals([])
      return { restored: [], failed: [] }
    }

    const restored: string[] = []
    const failed: Array<{ id: string; reason: string }> = []

    // Seed the pending set before any create call can schedule a debounced
    // persistence flush. A failed or not-yet-attempted record must not be
    // dropped while a long restore sequence is still in progress.
    records.forEach((record) => {
      this.pendingRestoredRecords.set(record.id, record)
    })

    for (const record of records) {
      // A close received while restore is awaiting another backend must win;
      // deleting the pending record is the explicit user intent to forget it.
      if (!this.pendingRestoredRecords.has(record.id)) {
        continue
      }
      try {
        await createTerminal(record.config)
        this.forgetPendingRecord(record.id)
        restored.push(record.id)
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error)
        failed.push({ id: record.id, reason })
      }
    }

    this.terminalPersistenceStore?.retainTerminals(
      records.map((record) => record.id),
    )
    this.saveTabStateNow()

    return { restored, failed }
  }

  forgetPendingRecord(terminalId: string): void {
    this.pendingRestoredRecords.delete(terminalId)
  }

  scheduleTabStateSave(): void {
    if (!this.terminalStateStore || this.closed) return
    if (this.persistTimer) clearTimeout(this.persistTimer)
    this.persistTimer = setTimeout(() => {
      this.persistTimer = null
      try {
        this.saveTabStateNow()
      } catch (error) {
        console.error('[TerminalService] Failed to save terminal tab state:', error)
      }
    }, TAB_STATE_SAVE_DELAY_MS)
  }

  flush(): void {
    if (this.closed) return
    if (this.persistTimer) {
      clearTimeout(this.persistTimer)
      this.persistTimer = null
    }
    try {
      this.saveTabStateNow()
    } finally {
      this.flushHistoryNow()
    }
  }

  close(): void {
    if (this.closed) return
    try {
      this.flush()
    } catch (error) {
      console.error('[TerminalService] Failed to flush terminal persistence on close:', error)
    } finally {
      this.closed = true
      try {
        this.terminalPersistenceStore?.close()
      } catch (error) {
        console.error('[TerminalService] Failed to close terminal persistence:', error)
      }
    }
  }

  appendVisibleStream(
    terminalId: string,
    startOffset: number,
    data: string,
    runtimeGeneration?: number,
  ): void {
    const store = this.getWritableHistory(terminalId)
    if (!store) return
    store.appendVisibleStream(
      terminalId,
      startOffset,
      data,
      runtimeGeneration,
    )
    this.scheduleHistoryFlush()
  }

  saveActivity(activity: TerminalActivitySnapshot): void {
    const store = this.getWritableHistory(activity.terminalId)
    if (!store) return
    store.saveActivity(activity)
    this.scheduleHistoryFlush()
  }

  readActivities(terminalId: string): TerminalActivitySnapshot[] {
    return this.historyStore?.readActivities(terminalId) ?? []
  }

  /** The record is built only when it will be written: it copies the transcript. */
  saveAgentCommand(buildRecord: () => PersistedAgentCommandRecord): void {
    const store = this.historyStore
    if (!store) return
    store.saveAgentCommand(buildRecord())
    this.scheduleHistoryFlush()
  }

  deleteAgentCommand(terminalId: string, commandId: string): void {
    this.terminalPersistenceStore?.deleteAgentCommand(terminalId, commandId)
    this.scheduleHistoryFlush()
  }

  getAgentCommand(
    terminalId: string,
    commandId: string
  ): PersistedAgentCommandRecord | undefined {
    return this.historyStore?.getAgentCommand(terminalId, commandId)
  }

  findAgentCommandTerminal(commandId: string): string | undefined {
    return this.historyStore?.findAgentCommandTerminal(commandId)
  }

  listAgentCommands(terminalId: string): PersistedAgentCommandRecord[] {
    return this.historyStore?.listAgentCommands(terminalId) ?? []
  }

  listSessionBoundaries(terminalId: string): TerminalSessionBoundary[] {
    return this.terminalPersistenceStore?.listSessionBoundaries(terminalId) || []
  }

  /**
   * Open durable history for a new stream of this id, or return null when it
   * must start fresh. A purge owed by the previous tab of the id runs first; if
   * it fails again, the new stream stays out of the durable history.
   */
  openHistoryForRestore(terminalId: string): RestorableTerminalHistory | null {
    const store = this.historyStore
    if (!store) return null
    if (this.pendingPurgeTerminalIds.has(terminalId)) {
      try {
        store.deleteTerminalVisibleHistory(terminalId)
        this.pendingPurgeTerminalIds.delete(terminalId)
      } catch (error) {
        this.suspendedTerminalIds.add(terminalId)
        console.warn(
          `[TerminalService] Failed to finish deleting durable visual history for reused terminal ${terminalId}.`,
          error,
        )
        return null
      }
    }
    return store
  }

  /** History that can never be read back is dropped; the tab starts fresh. */
  discardCorruptHistory(terminalId: string): void {
    try {
      this.terminalPersistenceStore?.deleteTerminalVisibleHistory(terminalId)
    } catch (deleteError) {
      this.suspendedTerminalIds.add(terminalId)
      console.warn(
        `[TerminalService] Failed to discard corrupt terminal history for ${terminalId}.`,
        deleteError,
      )
    }
  }

  /**
   * Busy or read-only storage and replay failures must not erase durable
   * history. Keep the new offset-zero stream out of it until the tab closes.
   */
  suspendHistory(terminalId: string): void {
    this.suspendedTerminalIds.add(terminalId)
  }

  /** Closing a tab deletes its visible history; a failure is retried on id reuse. */
  purgeClosedTerminal(terminalId: string): void {
    if (!this.terminalPersistenceStore) return
    try {
      this.terminalPersistenceStore.deleteTerminalVisibleHistory(terminalId)
      this.pendingPurgeTerminalIds.delete(terminalId)
    } catch (error) {
      this.pendingPurgeTerminalIds.add(terminalId)
      console.warn(
        `[TerminalService] Failed to delete durable visual history for ${terminalId}.`,
        error,
      )
    }
  }

  retireRuntime(_terminalId: string): void {
    // History belongs to the tab, not to one backend process.
  }

  disposeTerminal(terminalId: string): void {
    this.suspendedTerminalIds.delete(terminalId)
  }

  /** The history store, or null while history is off. */
  private get historyStore(): TerminalPersistenceStore | null {
    return this.historyEnabled ? this.terminalPersistenceStore : null
  }

  private getWritableHistory(terminalId: string): TerminalPersistenceStore | null {
    return this.suspendedTerminalIds.has(terminalId) ? null : this.historyStore
  }

  private getPersistableRecords(): PersistedTerminalRecord[] {
    const records: PersistedTerminalRecord[] = []
    const liveTerminalIds = new Set<string>()
    this.terminals.listPersistableConfigs().forEach((config) => {
      liveTerminalIds.add(config.id)
      records.push({ id: config.id, config })
    })
    this.pendingRestoredRecords.forEach((record, id) => {
      if (!liveTerminalIds.has(id)) {
        records.push(record)
      }
    })
    return records
  }

  private saveTabStateNow(): void {
    if (this.terminalStateStore) {
      this.terminalStateStore.save(this.getPersistableRecords())
    }
  }

  private flushHistoryNow(): void {
    this.clearHistoryFlushTimer()
    this.terminalPersistenceStore?.flush()
  }

  private scheduleHistoryFlush(): void {
    const store = this.terminalPersistenceStore
    if (!store || this.closed) return
    const now = Date.now()
    this.historyPendingSince ??= now
    const remainingWait =
      this.historyPendingSince + HISTORY_FLUSH_MAX_WAIT_MS - now
    if (
      store.getPendingUtf8Bytes() >= HISTORY_FLUSH_MAX_PENDING_UTF8_BYTES ||
      remainingWait <= 0
    ) {
      this.flushHistorySafely()
      return
    }
    if (this.historyFlushTimer) clearTimeout(this.historyFlushTimer)
    this.historyFlushTimer = setTimeout(
      () => this.flushHistorySafely(),
      Math.min(HISTORY_FLUSH_DELAY_MS, remainingWait),
    )
  }

  private flushHistorySafely(): void {
    try {
      this.flushHistoryNow()
    } catch (error) {
      console.error('[TerminalService] Failed to flush terminal history:', error)
      const store = this.terminalPersistenceStore
      if (
        store &&
        !this.closed &&
        store.hasPendingWrites()
      ) {
        this.historyPendingSince = Date.now()
        if (this.historyFlushTimer) clearTimeout(this.historyFlushTimer)
        this.historyFlushTimer = setTimeout(
          () => this.flushHistorySafely(),
          HISTORY_FLUSH_MAX_WAIT_MS,
        )
      }
    }
  }

  private clearHistoryFlushTimer(): void {
    if (this.historyFlushTimer) {
      clearTimeout(this.historyFlushTimer)
      this.historyFlushTimer = null
    }
    this.historyPendingSince = null
  }
}
