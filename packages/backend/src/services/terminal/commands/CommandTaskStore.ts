import { v4 as uuidv4 } from 'uuid'
import type { CommandResult, CommandTask } from '../../../types'
import {
  AGENT_COMMAND_CAPTURE_RETENTION_BUDGET_BYTES,
  AGENT_COMMAND_CAPTURE_RETENTION_MAX_RECORDS,
  AGENT_COMMAND_TOMBSTONE_MAX_RECORDS,
  toCommandTask,
  toPersistedAgentCommandRecord,
  type PersistedAgentCommandRecord,
} from '../agentCommandRecord'
import { CommandTranscriptCapture } from '../CommandTranscriptCapture'
import type { TerminalPersistenceCoordinator } from '../persistence/TerminalPersistenceCoordinator'
import type {
  CommandOutputSnapshot,
  TerminalRuntimeGuard,
} from '../runtime/terminalRuntimeTypes'
import type { TerminalStateOwner } from '../runtime/terminalStateOwner'
import { createTerminalAbortError } from '../runtime/terminalAbort'
import { truncateUtf8 } from '../utf8Text'
import { findRecordedGap } from './outputGap'

const TASK_ID_ALLOCATION_MAX_ATTEMPTS = 32
const UUID_V4_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const COMMAND_PREVIEW_TRUNCATION_SUFFIX = '… [command preview truncated]'
const FINISHED_COMMAND_PREVIEW_MAX_UTF8_BYTES = 4096
const EXPIRED_COMMAND_PREVIEW_MAX_UTF8_BYTES = 1024

type TaskRecords = Record<string, CommandTask>

/**
 * Everything that exists only while a command runs. It is one object so that
 * `endActiveRun` drops all of it, whichever way the command settles.
 */
export interface CommandRun {
  readonly task: CommandTask
  /** The runtime this command was dispatched to. */
  readonly runtimeGuard: TerminalRuntimeGuard
  onFinished?: (result: CommandResult) => void
  /**
   * Bytes observed after dispatch but before a trustworthy capture boundary.
   * Unix discards this echo-prefixed staging capture once preexec is verified;
   * Windows promotes it as best-effort output when no sidecar capture exists.
   */
  unverifiedCapture?: CommandTranscriptCapture
  trackingWatcher?: { cancelled: boolean }
  /** Input held back until this command has settled. */
  deferredWrites: readonly string[]
  /** Callers waiting for the end; each removes itself when it stops waiting. */
  readonly endListeners: Set<() => void>
  /** The command ended, but the screen has not parsed its last output yet. */
  pendingFinish?: {
    runtimeGeneration: number | undefined
    requiredWriteSeq: number
    exitCode?: number
  }
}

/**
 * Agent commands: the running one of each terminal, and the readable records of
 * finished ones, bounded by the shared retention policy.
 */
export class CommandTaskStore implements TerminalStateOwner {
  /** Run lifetime. */
  private readonly activeRuns = new Map<string, CommandRun>()
  /** Tab lifetime: the execution namespace of the open tab. */
  private readonly liveTasks = new Map<string, TaskRecords>()
  /**
   * Command history outlives the visual tab for the rest of this process, but
   * it must not become the execution namespace of a later tab that reuses the
   * same public id, so closed tabs move here. Bounded by `enforceRetention`,
   * which turns old bytes into explicit record_expired tombstones.
   */
  private readonly detachedTasks = new Map<string, TaskRecords>()
  /** Lives as long as the record of its task keeps readable output. */
  private readonly captures = new Map<string, CommandTranscriptCapture>()
  /**
   * Never reuse an issued ID during this process, even after bounded
   * transcript retention evicts its record. Otherwise an old external
   * reference could silently bind to an unrelated future command.
   */
  private readonly issuedTaskIds = new Set<string>()
  private captureRetentionBudgetBytes = AGENT_COMMAND_CAPTURE_RETENTION_BUDGET_BYTES
  private captureRetentionMaxRecords = AGENT_COMMAND_CAPTURE_RETENTION_MAX_RECORDS
  private tombstoneMaxRecords = AGENT_COMMAND_TOMBSTONE_MAX_RECORDS

  constructor(private readonly persistence: TerminalPersistenceCoordinator) {}

  issueTaskId(): string {
    for (
      let attempt = 0;
      attempt < TASK_ID_ALLOCATION_MAX_ATTEMPTS;
      attempt += 1
    ) {
      const candidate = uuidv4()
      if (!UUID_V4_PATTERN.test(candidate) || this.issuedTaskIds.has(candidate)) {
        continue
      }
      this.issuedTaskIds.add(candidate)
      return candidate
    }
    throw new Error(
      `Unable to allocate a globally unique command task ID after ${TASK_ID_ALLOCATION_MAX_ATTEMPTS} attempts.`
    )
  }

  /** Register a command that is about to be dispatched as the active one. */
  startRun(
    terminalId: string,
    task: CommandTask,
    capture: CommandTranscriptCapture,
    runtimeGuard: TerminalRuntimeGuard,
    onFinished: ((result: CommandResult) => void) | undefined
  ): CommandRun {
    let tasks = this.liveTasks.get(terminalId)
    if (!tasks) {
      tasks = {}
      this.liveTasks.set(terminalId, tasks)
    }
    tasks[task.id] = task
    this.captures.set(task.id, capture)
    const run: CommandRun = {
      task,
      runtimeGuard,
      onFinished,
      unverifiedCapture: new CommandTranscriptCapture(),
      deferredWrites: [],
      endListeners: new Set(),
    }
    this.activeRuns.set(terminalId, run)
    return run
  }

  /** The command never reached the shell: leave no record of it. */
  discardRun(terminalId: string, run: CommandRun): void {
    const taskId = run.task.id
    const tasks = this.liveTasks.get(terminalId)
    if (tasks) delete tasks[taskId]
    this.captures.delete(taskId)
    if (this.activeRuns.get(terminalId) === run) {
      this.endActiveRun(terminalId)
    }
    this.persistence.deleteAgentCommand(terminalId, taskId)
  }

  getActiveRun(terminalId: string): CommandRun | undefined {
    return this.activeRuns.get(terminalId)
  }

  getActiveTask(terminalId: string): CommandTask | undefined {
    return this.activeRuns.get(terminalId)?.task
  }

  getActiveTaskId(terminalId: string): string | undefined {
    return this.activeRuns.get(terminalId)?.task.id
  }

  hasActiveRun(terminalId: string): boolean {
    return this.activeRuns.has(terminalId)
  }

  /** The run of this exact command, while it is the active one. */
  getRun(terminalId: string, taskId: string): CommandRun | undefined {
    const run = this.activeRuns.get(terminalId)
    return run?.task.id === taskId ? run : undefined
  }

  /** Release everything the active run holds. The caller settles its callback. */
  endActiveRun(terminalId: string): CommandRun | undefined {
    const run = this.activeRuns.get(terminalId)
    if (!run) return undefined
    this.activeRuns.delete(terminalId)
    if (run.trackingWatcher) run.trackingWatcher.cancelled = true
    // Waiters resume in a later microtask, after the caller has settled the task.
    for (const listener of [...run.endListeners]) listener()
    return run
  }

  /**
   * Resolves when this command is no longer running, or after `timeoutMs`. An
   * aborted wait rejects; it never touches the command.
   */
  waitForRunEnd(
    terminalId: string,
    taskId: string,
    timeoutMs: number,
    signal?: AbortSignal
  ): Promise<void> {
    if (signal?.aborted) return Promise.reject(createTerminalAbortError())
    const run = this.getRun(terminalId, taskId)
    if (!run) return Promise.resolve()
    return new Promise((resolve, reject) => {
      const stopWaiting = (): void => {
        clearTimeout(timer)
        run.endListeners.delete(onEnd)
        signal?.removeEventListener('abort', onAbort)
      }
      const onEnd = (): void => {
        stopWaiting()
        resolve()
      }
      const onAbort = (): void => {
        stopWaiting()
        reject(createTerminalAbortError())
      }
      const timer = setTimeout(onEnd, timeoutMs)
      run.endListeners.add(onEnd)
      signal?.addEventListener('abort', onAbort, { once: true })
    })
  }

  /** A command of the open tab, running or finished. */
  getLiveTask(terminalId: string, taskId: string): CommandTask | undefined {
    return this.liveTasks.get(terminalId)?.[taskId]
  }

  getCapture(taskId: string): CommandTranscriptCapture | undefined {
    return this.captures.get(taskId)
  }

  syncCaptureMetadata(task: CommandTask): void {
    const capture = this.captures.get(task.id)
    if (!capture) {
      return
    }
    task.capture = capture.getMetadata()
  }

  /** The terminal a command ran in: open, closed in this process, or restored. */
  findTerminalId(taskId: string): string | undefined {
    for (const store of [this.liveTasks, this.detachedTasks]) {
      for (const [terminalId, tasks] of store) {
        if (tasks[taskId]) return terminalId
      }
    }
    return this.persistence.findAgentCommandTerminal(taskId)
  }

  getTask(terminalId: string, taskId: string): CommandTask | undefined {
    const task = this.findRecord(terminalId, taskId)
    const persisted = task
      ? undefined
      : this.persistence.getAgentCommand(terminalId, taskId)
    if (!task && !persisted) return undefined
    const resolvedTask = task || toCommandTask(persisted!)
    const snapshot = this.getOutputSnapshot(terminalId, taskId)
    return snapshot
      ? { ...resolvedTask, output: snapshot.output, capture: snapshot.capture }
      : { ...resolvedTask }
  }

  getRecordLocation(
    terminalId: string,
    taskId: string
  ): 'active' | 'detached' | 'persisted' | undefined {
    if (this.liveTasks.get(terminalId)?.[taskId]) {
      return 'active'
    }
    if (this.detachedTasks.get(terminalId)?.[taskId]) {
      return 'detached'
    }
    if (this.persistence.getAgentCommand(terminalId, taskId)) {
      return 'persisted'
    }
    return undefined
  }

  getOutputSnapshot(
    terminalId: string,
    taskId: string
  ): CommandOutputSnapshot | undefined {
    const task = this.findRecord(terminalId, taskId)
    const persisted = this.persistence.getAgentCommand(terminalId, taskId)
    if (!task && !persisted) return undefined
    const resolvedTask = task || toCommandTask(persisted!)
    return this.buildOutputSnapshot(resolvedTask, persisted)
  }

  /** The record with all output that is kept now: of a long output also the end, while the command still runs. */
  getLiveOutputSnapshot(
    terminalId: string,
    taskId: string
  ): CommandOutputSnapshot | undefined {
    const snapshot = this.getOutputSnapshot(terminalId, taskId)
    const capture = this.captures.get(taskId)
    if (!snapshot) return undefined
    const output = capture ? capture.getLiveText() : snapshot.output
    const gap = capture
      ? capture.getGap()
      : findRecordedGap(output, snapshot.capture.observedUtf8Bytes)
    return { ...snapshot, output, ...(gap ? { gap } : {}) }
  }

  /** What a command printed after a position of its whole output, for a reader that follows it. */
  readOutputFrom(
    terminalId: string,
    taskId: string,
    position: number
  ): { text: string; position: number } {
    const capture = this.captures.get(taskId)
    if (capture) return capture.readFrom(position)
    const output = this.getOutputSnapshot(terminalId, taskId)?.output ?? ''
    return { text: output.slice(position), position: output.length }
  }

  listTasks(terminalId: string): CommandTask[] {
    const byId = new Map<string, CommandTask>()
    for (const task of Object.values(this.liveTasks.get(terminalId) || {})) {
      byId.set(task.id, task)
    }
    for (const task of Object.values(
      this.detachedTasks.get(terminalId) || {},
    )) {
      byId.set(task.id, task)
    }
    for (const record of this.persistence.listAgentCommands(terminalId)) {
      if (!byId.has(record.commandId)) {
        byId.set(record.commandId, toCommandTask(record))
      }
    }
    return Array.from(byId.values()).sort(
      (a, b) => b.startTime - a.startTime
    )
  }

  save(terminalId: string, task: CommandTask): void {
    this.persistence.saveAgentCommand(() =>
      toPersistedAgentCommandRecord(
        terminalId,
        task,
        this.buildOutputSnapshot(task)
      )
    )
  }

  /** Keep the record of a settled command, without its process-local payload. */
  compact(task: CommandTask): void {
    if (task.status === 'running') return
    const terminalId = this.findTerminalId(task.id)
    if (terminalId) {
      this.save(terminalId, task)
    }
    task.command = truncateUtf8(
      task.command,
      FINISHED_COMMAND_PREVIEW_MAX_UTF8_BYTES,
      COMMAND_PREVIEW_TRUNCATION_SUFFIX
    )
    delete task.output
    delete task.wireCommand
    delete task.activityEndOffset
    delete task.completionTracking
    delete task.capturedOutput
    delete task.capturedOutputObservedUtf8Bytes
    delete task.capturedOutputRetainedUtf8Bytes
    delete task.capturedOutputTruncated
    delete task.capturedOutputCaptureFailed
    delete task.syntheticSidecarDisplayOutput
    delete task.syntheticRawDisplayObserved
    delete task.syntheticRawDisplayEndsWithLineBreak
  }

  /**
   * Bounds aggregate in-memory transcripts without turning eviction into
   * silent data loss. Active and newest captures are never evicted; older
   * records remain as explicit tombstones for read_command_output.
   */
  enforceRetention(): void {
    const taskStores: Array<[string, TaskRecords]> = [
      ...this.liveTasks.entries(),
      ...this.detachedTasks.entries(),
    ]
    this.expireOldestCaptures(taskStores)
    this.dropOldestTombstones(taskStores)
  }

  /** Move the records of a closing tab out of its id; returns them. */
  detachTasks(terminalId: string): CommandTask[] {
    const closedTasks = this.liveTasks.get(terminalId) || {}
    if (Object.keys(closedTasks).length > 0) {
      this.detachedTasks.set(terminalId, {
        ...(this.detachedTasks.get(terminalId) || {}),
        ...closedTasks,
      })
    }
    this.liveTasks.delete(terminalId)
    return Object.values(closedTasks)
  }

  retireRuntime(terminalId: string): void {
    this.endActiveRun(terminalId)
  }

  disposeTerminal(terminalId: string): void {
    this.endActiveRun(terminalId)
    this.detachTasks(terminalId)
  }

  private findRecord(terminalId: string, taskId: string): CommandTask | undefined {
    return (
      this.liveTasks.get(terminalId)?.[taskId] ||
      this.detachedTasks.get(terminalId)?.[taskId]
    )
  }

  private buildOutputSnapshot(
    task: CommandTask,
    persisted?: PersistedAgentCommandRecord,
  ): CommandOutputSnapshot {
    const capture = this.captures.get(task.id)
    const output =
      capture?.getText() ??
        task.output ??
        (persisted && persisted.commandId === task.id ? persisted.output : '')
    const captureMetadata =
      capture?.getMetadata() ??
        task.capture ??
        (persisted && persisted.commandId === task.id
          ? persisted.capture
          : {
              state: 'unknown' as const,
              reason: 'tracking_unavailable' as const,
              observedUtf8Bytes: Buffer.byteLength(output, 'utf8'),
              retainedUtf8Bytes: Buffer.byteLength(output, 'utf8'),
              availableLineCount: output
                ? output.split('\n').length - (output.endsWith('\n') ? 1 : 0)
                : 0,
              revision: 0,
              terminalControlsObserved: false,
            })
    const executionState: CommandOutputSnapshot['executionState'] =
      task.runtimeBoundary || task.outcomeUnknown
        ? 'outcome_unknown'
        : task.status === 'finished'
          ? 'finished'
          : task.status === 'aborted'
            ? 'aborted'
            : 'running'
    return {
      taskId: task.id,
      command: task.command,
      status: task.status,
      executionState,
      ...(task.exitCode !== undefined ? { exitCode: task.exitCode } : {}),
      runtimeBoundary: task.runtimeBoundary === true,
      output,
      capture: { ...captureMetadata },
      overwrittenLines: capture?.getOverwrittenLines() ?? [],
      lastLineIsOpen: capture?.isLastLineOpen() ?? false,
    }
  }

  private expireOldestCaptures(taskStores: Array<[string, TaskRecords]>): void {
    const candidates: Array<{
      task: CommandTask
      capture: CommandTranscriptCapture
      retainedBytes: number
    }> = []
    let retainedBytes = 0

    for (const [terminalId, tasks] of taskStores) {
      const activeTaskId = this.getActiveTaskId(terminalId)
      for (const task of Object.values(tasks)) {
        if (task.id === activeTaskId || task.status === 'running') {
          continue
        }
        const capture = this.captures.get(task.id)
        if (!capture) {
          continue
        }
        const bytes = capture.getMetadata().retainedUtf8Bytes
        retainedBytes += bytes
        candidates.push({ task, capture, retainedBytes: bytes })
      }
    }

    candidates.sort(
      (left, right) =>
        (left.task.endTime || left.task.startTime) -
        (right.task.endTime || right.task.startTime)
    )
    while (
      candidates.length > 1 &&
      (retainedBytes > this.captureRetentionBudgetBytes ||
        candidates.length > this.captureRetentionMaxRecords)
    ) {
      const expired = candidates.shift()
      if (!expired) {
        break
      }
      const metadata = expired.capture.getMetadata()
      retainedBytes -= expired.retainedBytes
      this.captures.delete(expired.task.id)
      this.compact(expired.task)
      expired.task.command = truncateUtf8(
        expired.task.command,
        EXPIRED_COMMAND_PREVIEW_MAX_UTF8_BYTES,
        COMMAND_PREVIEW_TRUNCATION_SUFFIX
      )
      expired.task.capture = {
        state: 'unknown',
        reason: 'record_expired',
        observedUtf8Bytes: metadata.observedUtf8Bytes,
        retainedUtf8Bytes: 0,
        availableLineCount: 0,
        revision: metadata.revision + 1,
        terminalControlsObserved: metadata.terminalControlsObserved,
      }
      const expiredTerminalId = this.findTerminalId(expired.task.id)
      if (expiredTerminalId) {
        this.save(expiredTerminalId, expired.task)
      }
    }
  }

  private dropOldestTombstones(taskStores: Array<[string, TaskRecords]>): void {
    const tombstones: Array<{
      terminalId: string
      task: CommandTask
      tasks: TaskRecords
      detached: boolean
    }> = []
    for (const [terminalId, tasks] of taskStores) {
      const detached = this.detachedTasks.get(terminalId) === tasks
      for (const task of Object.values(tasks)) {
        if (
          task.status !== 'running' &&
          !this.captures.has(task.id)
        ) {
          tombstones.push({ terminalId, task, tasks, detached })
        }
      }
    }
    tombstones.sort(
      (left, right) =>
        (left.task.endTime || left.task.startTime) -
        (right.task.endTime || right.task.startTime)
    )
    while (tombstones.length > this.tombstoneMaxRecords) {
      const expired = tombstones.shift()
      if (!expired) break
      delete expired.tasks[expired.task.id]
      this.persistence.deleteAgentCommand(expired.terminalId, expired.task.id)
      if (
        expired.detached &&
        Object.keys(expired.tasks).length === 0 &&
        this.detachedTasks.get(expired.terminalId) === expired.tasks
      ) {
        this.detachedTasks.delete(expired.terminalId)
      }
    }
  }
}
