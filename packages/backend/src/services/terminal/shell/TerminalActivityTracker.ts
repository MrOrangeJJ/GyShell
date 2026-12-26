import { v4 as uuidv4 } from 'uuid'
import type {
  TerminalActivitySnapshot,
  TerminalActivityStatus,
} from '@gyshell/shared'
import type { CommandTask } from '../../../types'
import type { TerminalScreenStore } from '../output/TerminalScreenStore'
import type { TerminalPersistenceCoordinator } from '../persistence/TerminalPersistenceCoordinator'
import type { TerminalEventPublisher } from '../runtime/TerminalEventPublisher'
import type { TerminalRegistry } from '../runtime/TerminalRegistry'
import type { TerminalStateOwner } from '../runtime/terminalStateOwner'
import { TerminalActivityStore } from '../TerminalActivityStore'

interface ManualCommandState {
  /** Where the user began typing; becomes the start of the next manual command. */
  pendingStart?: { offset: number; startedAt: number }
  activeActivityId?: string
}

/** Records Agent commands and commands typed by the user as terminal Activities. */
export class TerminalActivityTracker implements TerminalStateOwner {
  /** Tab lifetime. */
  private readonly store: TerminalActivityStore
  /** Runtime lifetime. */
  private readonly manualCommands = new Map<string, ManualCommandState>()

  constructor(
    private readonly terminals: TerminalRegistry,
    private readonly screens: TerminalScreenStore,
    private readonly persistence: TerminalPersistenceCoordinator,
    events: TerminalEventPublisher
  ) {
    this.store = new TerminalActivityStore((activity) => {
      events.send('terminal:activity', { activity })
      this.persistence.saveActivity(activity)
    })
  }

  /** Live Activities, or the durable ones of a tab that has none in memory. */
  list(terminalId: string): TerminalActivitySnapshot[] {
    const activities = this.store.list(terminalId)
    return activities.length > 0
      ? activities
      : this.persistence.readActivities(terminalId)
  }

  restore(
    terminalId: string,
    activities: readonly TerminalActivitySnapshot[]
  ): void {
    this.store.clearTerminal(terminalId)
    this.store.hydrate(activities)
  }

  clear(terminalId: string): void {
    this.store.clearTerminal(terminalId)
  }

  startAgentCommand(terminalId: string, task: CommandTask): void {
    const context = task.activityContext
    this.store.start({
      id: task.id,
      terminalId,
      actor: context?.actor ?? 'agent',
      origin: 'agent-exec-command',
      command: task.command,
      startedAt: task.startTime,
      startOffset: task.startOffset,
      runtimeGeneration: this.terminals.getRuntimeGeneration(terminalId),
      ...(context?.intent ? { intent: context.intent } : {}),
      ...(context?.sessionId ? { sessionId: context.sessionId } : {}),
      ...(context?.messageId ? { messageId: context.messageId } : {})
    })
  }

  finishAgentCommand(terminalId: string, task: CommandTask): void {
    const status: Exclude<TerminalActivityStatus, 'running'> =
      task.runtimeBoundary || task.outcomeUnknown
        ? 'outcome-unknown'
        : task.status === 'aborted'
          ? 'aborted'
          : task.exitCode === 0
            ? 'succeeded'
            : 'failed'
    this.store.finish({
      terminalId,
      activityId: task.id,
      status,
      endedAt: task.endTime ?? Date.now(),
      endOffset:
        task.activityEndOffset ?? this.screens.getCurrentOffset(terminalId),
      ...(task.exitCode !== undefined ? { exitCode: task.exitCode } : {})
    })
  }

  /** Returns true when this input is the first of a possible manual command. */
  markManualInputStart(terminalId: string): boolean {
    const manual = this.manualCommands.get(terminalId)
    if (manual?.activeActivityId || manual?.pendingStart) return false
    this.manualCommands.set(terminalId, {
      pendingStart: {
        offset: this.screens.getCurrentOffset(terminalId),
        startedAt: Date.now(),
      },
    })
    return true
  }

  discardManualInputStart(terminalId: string): void {
    const manual = this.manualCommands.get(terminalId)
    if (manual) manual.pendingStart = undefined
  }

  getActiveManualCommand(
    terminalId: string
  ): TerminalActivitySnapshot | undefined {
    const activityId = this.manualCommands.get(terminalId)?.activeActivityId
    return activityId ? this.store.get(activityId) : undefined
  }

  startManualCommand(
    terminalId: string,
    boundary: { sequence?: number }
  ): void {
    const manual = this.manualCommands.get(terminalId)
    if (!manual?.pendingStart || manual.activeActivityId) return
    const { offset, startedAt } = manual.pendingStart
    const activityId = uuidv4()
    manual.pendingStart = undefined
    manual.activeActivityId = activityId
    this.store.start({
      id: activityId,
      terminalId,
      actor: 'user',
      origin: 'interactive-shell',
      startedAt,
      startOffset: offset,
      runtimeGeneration: this.terminals.getRuntimeGeneration(terminalId),
      ...(boundary.sequence !== undefined
        ? { shellSequence: boundary.sequence }
        : {})
    })
  }

  finishManualCommand(
    terminalId: string,
    exitCode: number | undefined,
    options?: { outcomeUnknown?: boolean; endOffset?: number }
  ): void {
    const manual = this.manualCommands.get(terminalId)
    const activityId = manual?.activeActivityId
    if (!manual || !activityId) return
    manual.activeActivityId = undefined
    const status: Exclude<TerminalActivityStatus, 'running'> =
      options?.outcomeUnknown || exitCode === undefined
        ? 'outcome-unknown'
        : exitCode === 0
          ? 'succeeded'
          : 'failed'
    this.store.finish({
      terminalId,
      activityId,
      status,
      endedAt: Date.now(),
      endOffset:
        options?.endOffset ?? this.screens.getCurrentOffset(terminalId),
      ...(exitCode !== undefined ? { exitCode } : {})
    })
  }

  retireRuntime(terminalId: string): void {
    this.manualCommands.delete(terminalId)
  }

  disposeTerminal(terminalId: string): void {
    this.manualCommands.delete(terminalId)
    this.store.clearTerminal(terminalId)
  }
}
