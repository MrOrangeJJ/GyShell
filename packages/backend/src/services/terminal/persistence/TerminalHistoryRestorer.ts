import { v4 as uuidv4 } from 'uuid'
import type { ConnectionType } from '../../../types'
import { replayIntoHeadlessTerminal, type HeadlessTerminal } from '../output/headlessTerminal'
import type { TerminalOutputPipeline } from '../output/TerminalOutputPipeline'
import { MAX_VISIBLE_BUFFER_SIZE, type TerminalScreenStore } from '../output/TerminalScreenStore'
import type { TerminalLifecycleCoordinator } from '../runtime/TerminalLifecycleCoordinator'
import { TerminalRuntimeChangedError } from '../runtime/terminalRuntimeTypes'
import { planSessionResume } from '../sessionResumePlan'
import type { TerminalActivityTracker } from '../shell/TerminalActivityTracker'
import { TerminalPersistenceCorruptError } from './errors'
import type { TerminalPersistenceCoordinator } from './TerminalPersistenceCoordinator'

/** Replays the durable history of a tab before its new runtime may write. */
export class TerminalHistoryRestorer {
  constructor(
    private readonly persistence: TerminalPersistenceCoordinator,
    private readonly lifecycle: TerminalLifecycleCoordinator,
    private readonly screens: TerminalScreenStore,
    private readonly output: TerminalOutputPipeline,
    private readonly activities: TerminalActivityTracker
  ) {}

  /** Resolves to true when the tab shows an earlier session. */
  async restore(
    terminalId: string,
    terminalType: ConnectionType,
    headless: HeadlessTerminal,
    expectedEpoch: number,
  ): Promise<boolean> {
    const history = this.persistence.openHistoryForRestore(terminalId)
    if (!history) return false
    const assertCurrent = (): void => {
      if (
        !this.lifecycle.isCurrent(terminalId, expectedEpoch) ||
        this.screens.getHeadless(terminalId) !== headless
      ) {
        throw new TerminalRuntimeChangedError(terminalId, false, 'terminal history restore')
      }
    }
    try {
      const restored = history.restoreTerminal(terminalId, {
        maxVisibleCharacters: MAX_VISIBLE_BUFFER_SIZE,
      })
      this.screens.resetBuffer(
        terminalId,
        restored.visible.data,
        restored.visible.endOffset
      )
      this.activities.restore(
        terminalId,
        restored.activities.map(({ runtimeGeneration: _generation, ...activity }) => activity),
      )
      await replayIntoHeadlessTerminal(headless, restored.visible.data)
      assertCurrent()
      const plan = planSessionResume({
        terminalId,
        visible: restored.visible,
        activities: restored.activities,
        previousBoundary: history.listSessionBoundaries(terminalId).at(-1),
        latestAgentCommand: history.getLatestAgentCommand(terminalId),
        now: Date.now(),
        boundaryId: uuidv4(),
      })
      if (plan.kind === 'fresh') return false
      history.recordSessionBoundary(plan.boundary)
      if (plan.kind === 'new-boundary') {
        this.output.appendSyntheticDisplayData(terminalId, plan.spacing)
        await replayIntoHeadlessTerminal(headless, plan.spacing)
        assertCurrent()
      }
      if (terminalType === 'ssh') {
        this.output.expectRestoredClear(terminalId)
      }
      return true
    } catch (error) {
      // A close during asynchronous replay owns cleanup. Never republish its
      // buffer or write a boundary for the cancelled runtime.
      assertCurrent()
      console.warn(
        `[TerminalService] Failed to restore durable terminal history for ${terminalId}.`,
        error,
      )
      headless.reset()
      this.screens.resetBuffer(terminalId, '', 0)
      this.activities.clear(terminalId)
      this.output.forgetRestoredClear(terminalId)
      if (error instanceof TerminalPersistenceCorruptError) {
        this.persistence.discardCorruptHistory(terminalId)
      } else {
        this.persistence.suspendHistory(terminalId)
      }
      return false
    }
  }
}
