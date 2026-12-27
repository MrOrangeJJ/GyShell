import type { TerminalSessionBoundary } from '@gyshell/shared'
import type { TerminalPersistenceCoordinator } from '../persistence/TerminalPersistenceCoordinator'
import { buildRenderMetadata } from '../runtime/terminalIdentity'
import type { TerminalEventPublisher } from '../runtime/TerminalEventPublisher'
import type { TerminalRegistry } from '../runtime/TerminalRegistry'
import type { TerminalStateOwner } from '../runtime/terminalStateOwner'
import { SSH_INITIALIZATION_CLEAR_SEQUENCE } from '../TerminalInitializationProtocol'
import { TerminalOutputFlowController } from '../TerminalOutputFlowController'
import {
  createHeadlessTerminal,
  replayIntoHeadlessTerminal,
  type HeadlessTerminal,
} from './headlessTerminal'
import { FOREIGN_ROWS_END } from './PromptTracker'
import type { TerminalScreenStore } from './TerminalScreenStore'

const TERMINAL_OUTPUT_RETIRE_TIMEOUT_MS = 10_000
const OUTPUT_FAILURE_MESSAGE =
  '\r\n\x1b[31m✘ Terminal output parser failed and this runtime was stopped to prevent data loss. Reconnect the terminal to continue.\x1b[0m\r\n'

interface TerminalOutputPipelineDependencies {
  terminals: TerminalRegistry
  events: TerminalEventPublisher
  persistence: TerminalPersistenceCoordinator
  screens: TerminalScreenStore
  /** Called before rows are appended that the backend process never produced. */
  onDisplayOnlyAppend: (terminalId: string) => void
}

/** How far the headless mirror of the current runtime has been written and parsed. */
interface ScreenWriteProgress {
  written: number
  flushed: number
}

export interface TerminalOutputFrame {
  /** Text for the visible stream; empty when nothing may be shown. */
  visibleData: string
  /** Text for the headless mirror; empty when it must not change. */
  screenData: string
  /** Sequence reserved for `screenData`, or 0. */
  writeSequence: number
  /** Source bytes this frame accounts for in flow control. */
  sourceCost: number
  isCurrentRuntime: () => boolean
  onScreenFlushed?: () => void
}

export interface TerminalOutputSnapshot {
  runtimeGeneration?: number
  data: string
  offset: number
  remoteOs?: 'unix' | 'windows'
  windowsRelease?: string
  sessionBoundaries?: TerminalSessionBoundary[]
}

/**
 * Carries output from the backend process to the visible stream, the headless
 * mirror, durable history, and every attached renderer, with flow control.
 */
export class TerminalOutputPipeline implements TerminalStateOwner {
  /**
   * Belongs to one runtime, but an exit keeps it until the final output has
   * drained (see `drainExitedRuntime`).
   */
  private readonly flowControllers = new Map<string, TerminalOutputFlowController>()
  /** Settles when an exited runtime's output is drained; removes itself. */
  private readonly retiringDrains = new Map<string, Promise<void>>()
  /** Runtime lifetime. */
  private readonly writeProgress = new Map<string, ScreenWriteProgress>()
  /** Tab lifetime: the replacement runtime must learn that a parser failed. */
  private readonly failureGenerations = new Map<string, number>()
  /**
   * Tab lifetime: restored rows are waiting for the SSH bootstrap clear, which
   * must be dropped. `heldPrefix` is the part of it that has arrived so far.
   */
  private readonly restoredClears = new Map<string, { heldPrefix: string }>()
  /**
   * Visible consumers belong to the retained renderer runtime, not to one
   * backend process. Renderer detach/webContents teardown removes them;
   * keeping the registry across a close lets a quickly reused terminal id
   * attach its replacement controller to the same visible xterm.
   */
  private readonly rendererConsumers = new Map<string, Set<string>>()

  constructor(private readonly deps: TerminalOutputPipelineDependencies) {}

  bindRuntime(
    terminalId: string,
    runtimeGeneration: number,
    source: {
      pause: () => void
      resume: () => void
      onFailure: (error: Error) => void
    }
  ): void {
    this.flowControllers.get(terminalId)?.dispose()
    const headless = this.deps.screens.getHeadless(terminalId)
    const controller = new TerminalOutputFlowController({
      runtimeGeneration,
      writeHeadless: headless
        ? (data, callback) => headless.write(data, callback)
        : undefined,
      pauseSource: source.pause,
      resumeSource: source.resume,
      onHeadlessFailure: source.onFailure
    })
    for (const consumerId of this.rendererConsumers.get(terminalId) || []) {
      controller.attachRendererConsumer(consumerId)
    }
    this.flowControllers.set(terminalId, controller)
    const failedGeneration = this.failureGenerations.get(terminalId)
    if (
      Number.isSafeInteger(failedGeneration) &&
      failedGeneration !== runtimeGeneration
    ) {
      // A replacement runtime can be silent until its first prompt. Publish a
      // zero-byte generation boundary so a failed visible parser can rebuild
      // immediately from the retained buffer without waiting for new output.
      this.deps.events.send('terminal:data', {
        terminalId,
        data: '',
        offset: this.deps.screens.getCurrentOffset(terminalId),
        runtimeGeneration,
        ...this.getRenderMetadata(terminalId)
      })
    }
  }

  /** Reserve the order of the next write to the headless mirror. */
  reserveScreenWrite(terminalId: string): number {
    const progress = this.getOrCreateProgress(terminalId)
    progress.written += 1
    return progress.written
  }

  getFlushedSequence(terminalId: string): number {
    return this.writeProgress.get(terminalId)?.flushed ?? 0
  }

  isScreenCaughtUp(terminalId: string): boolean {
    const progress = this.writeProgress.get(terminalId)
    return (progress?.written ?? 0) === (progress?.flushed ?? 0)
  }

  waitForDrain(terminalId: string, timeoutMs: number): Promise<boolean> {
    return (
      this.flowControllers.get(terminalId)?.waitForDrain(timeoutMs) ??
      Promise.resolve(true)
    )
  }

  /** Record, persist, and deliver one piece of terminal output. */
  deliver(terminalId: string, frame: TerminalOutputFrame): void {
    const { visibleData, writeSequence, isCurrentRuntime } = frame
    const endOffset = visibleData
      ? this.appendVisible(
          terminalId,
          visibleData,
          this.deps.terminals.getRuntimeGeneration(terminalId)
        )
      : 0
    if (!frame.screenData && !visibleData) return

    const runtimeGeneration =
      this.deps.terminals.getRuntimeGeneration(terminalId)
    this.flowControllers.get(terminalId)?.enqueue({
      sourceCost: frame.sourceCost,
      headlessData: frame.screenData,
      hasVisibleData: Boolean(visibleData),
      onHeadlessDrained: writeSequence > 0
        ? () => {
            if (!isCurrentRuntime()) return
            const progress = this.getOrCreateProgress(terminalId)
            progress.flushed = Math.max(progress.flushed, writeSequence)
            frame.onScreenFlushed?.()
          }
        : undefined,
      publishVisible: visibleData
        ? (outputSequence, controllerGeneration) => {
            if (
              controllerGeneration !== runtimeGeneration ||
              !isCurrentRuntime()
            ) {
              return
            }
            const published = this.deps.events.send('terminal:data', {
              terminalId,
              data: visibleData,
              offset: endOffset,
              outputSequence,
              runtimeGeneration: controllerGeneration,
              ...this.getRenderMetadata(terminalId)
            })
            if (!published) {
              throw new Error('visible terminal output publisher unavailable')
            }
          }
        : undefined
    })
  }

  /** Show rows that GyShell draws itself; they never enter a command capture. */
  appendSyntheticDisplayData(terminalId: string, data: string): void {
    if (!data) {
      return
    }
    this.deps.onDisplayOnlyAppend(terminalId)

    const { terminals, screens } = this.deps
    const writeSequence = screens.getHeadless(terminalId)
      ? this.reserveScreenWrite(terminalId)
      : 0
    const terminalAtWrite = terminals.get(terminalId)
    const runtimeGeneration = terminals.getRuntimeGeneration(terminalId)
    this.deliver(terminalId, {
      visibleData: data,
      screenData:
        writeSequence > 0 ? `${data}${FOREIGN_ROWS_END}` : '',
      writeSequence,
      sourceCost: data.length,
      isCurrentRuntime: () =>
        terminals.get(terminalId) === terminalAtWrite &&
        terminals.getRuntimeGeneration(terminalId) === runtimeGeneration,
    })
  }

  /** Restored rows end where the next SSH bootstrap clears the screen. */
  expectRestoredClear(terminalId: string): void {
    if (!this.restoredClears.has(terminalId)) {
      this.restoredClears.set(terminalId, { heldPrefix: '' })
    }
  }

  forgetRestoredClear(terminalId: string): void {
    this.restoredClears.delete(terminalId)
  }

  stripRestoredClear(terminalId: string, data: string): string {
    const pending = this.restoredClears.get(terminalId)
    if (!data || !pending) {
      return data
    }
    // The clear may be split across transport chunks. Hold a strict prefix
    // until it is either completed (and dropped) or disproved (and released),
    // otherwise a split clear would erase the restored rows under the divider.
    const combined = pending.heldPrefix + data
    if (combined.startsWith(SSH_INITIALIZATION_CLEAR_SEQUENCE)) {
      this.restoredClears.delete(terminalId)
      return combined.slice(SSH_INITIALIZATION_CLEAR_SEQUENCE.length)
    }
    if (SSH_INITIALIZATION_CLEAR_SEQUENCE.startsWith(combined)) {
      pending.heldPrefix = combined
      return ''
    }
    this.restoredClears.delete(terminalId)
    return combined
  }

  /**
   * Tell the user that the output of this generation can no longer be shown
   * consistently. Returns false when it is not current or already reported.
   */
  recordFailure(
    terminalId: string,
    runtimeGeneration: number,
    error: Error
  ): boolean {
    if (
      this.deps.terminals.getRuntimeGeneration(terminalId) !==
      runtimeGeneration
    ) {
      return false
    }
    if (this.failureGenerations.get(terminalId) === runtimeGeneration) {
      return false
    }
    this.failureGenerations.set(terminalId, runtimeGeneration)
    console.error(
      `[TerminalService] Terminal output flow failed for ${terminalId}; stopping runtime to preserve headless/visible consistency.`,
      error
    )
    const offset = this.appendVisible(
      terminalId,
      OUTPUT_FAILURE_MESSAGE,
      runtimeGeneration
    )
    this.deps.events.send('terminal:data', {
      terminalId,
      data: OUTPUT_FAILURE_MESSAGE,
      offset,
      ...this.getRenderMetadata(terminalId)
    })
    return true
  }

  /**
   * Let the final output of an exited runtime reach the mirror, then drop its
   * controller and rebuild the mirror if its parser had failed. A replacement
   * runtime waits for this, so it always settles and never rejects.
   */
  drainExitedRuntime(terminalId: string): Promise<void> {
    const controller = this.flowControllers.get(terminalId)
    const retiringGeneration =
      controller?.runtimeGeneration ??
      this.deps.terminals.getRuntimeGeneration(terminalId)
    const retiringHeadless = this.deps.screens.getHeadless(terminalId)
    const controllerDrain = controller
      ? controller
          .waitForDrain(TERMINAL_OUTPUT_RETIRE_TIMEOUT_MS)
          .then((drained) => {
            if (!drained) {
              console.warn(
                `[TerminalService] Final terminal output did not drain cleanly for ${terminalId}; continuing with bounded recovery.`
              )
            }
            if (this.flowControllers.get(terminalId) === controller) {
              controller.dispose()
              this.flowControllers.delete(terminalId)
            }
          })
      : Promise.resolve()
    const outputDrain = controllerDrain
      .then(() =>
        this.rebuildHeadlessAfterFailure(
          terminalId,
          retiringGeneration,
          retiringHeadless
        )
      )
      .catch((error) => {
        // Runtime replacement must never be stranded by recovery diagnostics.
        console.error(
          `[TerminalService] Failed while retiring terminal output for ${terminalId}.`,
          error
        )
      })
    this.retiringDrains.set(terminalId, outputDrain)
    void outputDrain.finally(() => {
      if (this.retiringDrains.get(terminalId) === outputDrain) {
        this.retiringDrains.delete(terminalId)
      }
    })
    return outputDrain
  }

  getRetiringDrain(terminalId: string): Promise<void> | undefined {
    return this.retiringDrains.get(terminalId)
  }

  /** Close path: no drain, no further output from this runtime. */
  stopFlow(terminalId: string): void {
    this.flowControllers.get(terminalId)?.dispose()
    this.flowControllers.delete(terminalId)
  }

  attachConsumer(terminalId: string, consumerId: string): TerminalOutputSnapshot {
    if (!terminalId || !consumerId) {
      return { data: '', offset: 0 }
    }
    let consumers = this.rendererConsumers.get(terminalId)
    if (!consumers) {
      consumers = new Set<string>()
      this.rendererConsumers.set(terminalId, consumers)
    }
    consumers.add(consumerId)
    const controller = this.flowControllers.get(terminalId)
    controller?.attachRendererConsumer(consumerId)
    // Registration and snapshot capture are one synchronous main-process
    // operation. Output emitted after this point is retained as live consumer
    // credit, so the renderer can merge it with this exact buffer baseline.
    const buffer = this.deps.screens.getBuffer(terminalId)
    return {
      runtimeGeneration:
        controller?.runtimeGeneration ??
        this.deps.terminals.getRuntimeGeneration(terminalId),
      data: buffer?.content || '',
      offset: buffer?.offset || 0,
      ...this.getRenderMetadata(terminalId),
      sessionBoundaries: this.deps.persistence.listSessionBoundaries(terminalId),
    }
  }

  detachConsumer(terminalId: string, consumerId: string): void {
    const consumers = this.rendererConsumers.get(terminalId)
    consumers?.delete(consumerId)
    if (consumers?.size === 0) {
      this.rendererConsumers.delete(terminalId)
    }
    this.flowControllers.get(terminalId)?.detachRendererConsumer(consumerId)
  }

  acknowledge(
    terminalId: string,
    consumerId: string,
    runtimeGeneration: number,
    outputSequence: number
  ): void {
    this.findController(terminalId, runtimeGeneration)
      ?.acknowledgeRenderer(consumerId, outputSequence)
  }

  /** Release a failed renderer's credit. Returns false for a stale report. */
  dropFailedConsumer(
    terminalId: string,
    consumerId: string,
    runtimeGeneration: number
  ): boolean {
    const controller = this.findController(terminalId, runtimeGeneration)
    if (!controller) return false
    controller.detachRendererConsumer(consumerId)
    return true
  }

  retireRuntime(terminalId: string): void {
    this.writeProgress.delete(terminalId)
  }

  disposeTerminal(terminalId: string): void {
    this.stopFlow(terminalId)
    this.writeProgress.delete(terminalId)
    this.failureGenerations.delete(terminalId)
    this.restoredClears.delete(terminalId)
  }

  private findController(
    terminalId: string,
    runtimeGeneration: number
  ): TerminalOutputFlowController | undefined {
    const controller = this.flowControllers.get(terminalId)
    return controller?.runtimeGeneration === runtimeGeneration
      ? controller
      : undefined
  }

  private getOrCreateProgress(terminalId: string): ScreenWriteProgress {
    let progress = this.writeProgress.get(terminalId)
    if (!progress) {
      progress = { written: 0, flushed: 0 }
      this.writeProgress.set(terminalId, progress)
    }
    return progress
  }

  private getRenderMetadata(terminalId: string) {
    return buildRenderMetadata(this.deps.terminals.get(terminalId))
  }

  private appendVisible(
    terminalId: string,
    data: string,
    runtimeGeneration: number | undefined
  ): number {
    const range = this.deps.screens.append(terminalId, data)
    if (!range) return 0
    this.deps.persistence.appendVisibleStream(
      terminalId,
      range.startOffset,
      data,
      runtimeGeneration,
    )
    return range.endOffset
  }

  private async rebuildHeadlessAfterFailure(
    terminalId: string,
    failedGeneration: number | undefined,
    retiringHeadless: HeadlessTerminal | undefined
  ): Promise<void> {
    if (
      !Number.isSafeInteger(failedGeneration) ||
      this.failureGenerations.get(terminalId) !== failedGeneration
    ) {
      return
    }

    const { terminals, screens } = this.deps
    const expectedTab = terminals.get(terminalId)
    if (!expectedTab || screens.getHeadless(terminalId) !== retiringHeadless) {
      return
    }

    const createFreshHeadless = (): HeadlessTerminal =>
      createHeadlessTerminal(expectedTab.cols, expectedTab.rows)
    let replacement = createFreshHeadless()
    try {
      const retainedDisplay = screens.getBuffer(terminalId)?.content || ''
      await replayIntoHeadlessTerminal(replacement, retainedDisplay)
    } catch (error) {
      console.error(
        `[TerminalService] Failed to replay retained output while rebuilding headless terminal ${terminalId}; installing an empty parser instead.`,
        error
      )
      replacement.dispose()
      replacement = createFreshHeadless()
      try {
        await replayIntoHeadlessTerminal(
          replacement,
          '\r\nTerminal display recovery could not replay the retained buffer; future output will continue in a fresh parser.\r\n'
        )
      } catch {
        replacement.dispose()
        replacement = createFreshHeadless()
      }
    }

    if (
      terminals.get(terminalId) !== expectedTab ||
      screens.getHeadless(terminalId) !== retiringHeadless ||
      this.failureGenerations.get(terminalId) !== failedGeneration
    ) {
      replacement.dispose()
      return
    }

    replacement.resize(expectedTab.cols, expectedTab.rows)
    screens.replaceHeadless(terminalId, replacement)
    retiringHeadless?.dispose()
  }
}
