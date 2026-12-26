import type { CommandTask } from '../../../types'
import type { CommandTranscriptCapture } from '../CommandTranscriptCapture'
import {
  normalizeUnixTaskOutput,
  normalizeWindowsTaskOutput,
  type WindowsPromptContext,
} from './commandOutputText'
import type { CommandRun } from './CommandTaskStore'

type StagedOutput = Pick<CommandRun, 'unverifiedCapture'>

export interface CaptureOutcome {
  /** The runtime ended before the command reported its own end. */
  runtimeBoundary: boolean
  captureUnknownReason?: 'tracking_lost'
}

/**
 * Turn what was observed of a settled command into its final transcript, and
 * state honestly how complete it is.
 */
export const finalizeCommandCapture = (params: {
  task: CommandTask
  capture: CommandTranscriptCapture
  /** Absent when the run has already ended. */
  staged: StagedOutput | undefined
  usesPowerShell: boolean
  prompt: WindowsPromptContext
  outcome: CaptureOutcome
}): void => {
  const { task, capture, staged, usesPowerShell, prompt, outcome } = params
  if (!usesPowerShell) {
    promoteUnverifiedUnixCapture(task, capture, staged)
  } else if (staged?.unverifiedCapture) {
    const pendingCapture = staged.unverifiedCapture
    staged.unverifiedCapture = undefined
    mergePowerShellOutput(task, capture, pendingCapture, prompt, outcome)
  }

  if (outcome.captureUnknownReason) {
    capture.markUnknown(outcome.captureUnknownReason)
  } else if (outcome.runtimeBoundary) {
    capture.markUnknown('runtime_boundary')
  } else if (
    !usesPowerShell &&
    task.captureBoundaryState !== 'sealed' &&
    capture.getMetadata().state === 'in_progress'
  ) {
    capture.markUnknown('tracking_lost')
  } else {
    capture.seal()
  }
}

/** Accept the staged output of a Unix command whose start was never verified. */
export const promoteUnverifiedUnixCapture = (
  task: CommandTask,
  capture: CommandTranscriptCapture,
  staged: StagedOutput | undefined
): void => {
  const pendingCapture = staged?.unverifiedCapture
  if (!staged || !pendingCapture) {
    return
  }
  staged.unverifiedCapture = undefined
  pendingCapture.seal()
  const pendingMetadata = pendingCapture.getMetadata()

  capture.append(normalizeUnixTaskOutput(pendingCapture.getText(), task))
  if (pendingMetadata.state === 'incomplete') {
    capture.markIncomplete(
      pendingMetadata.reason || 'retention_limit',
      pendingMetadata.observedUtf8Bytes
    )
  }
  if (pendingMetadata.terminalControlsObserved) {
    capture.markTerminalControlsObserved()
  }
}

/**
 * Merge the sidecar output file of a PowerShell command with what the terminal
 * itself showed between the command's request-bound markers.
 */
const mergePowerShellOutput = (
  task: CommandTask,
  capture: CommandTranscriptCapture,
  pendingCapture: CommandTranscriptCapture,
  prompt: WindowsPromptContext,
  outcome: CaptureOutcome
): void => {
  const hasSidecarOutput = task.capturedOutput !== undefined
  const hasRequestBoundSidecar =
    hasSidecarOutput && task.displayMode === 'synthetic-transcript'
  const rawBoundaryVerified =
    hasRequestBoundSidecar && task.captureBoundaryState === 'sealed'
  if (hasRequestBoundSidecar && !rawBoundaryVerified) {
    pendingCapture.seal()
  }
  const pendingMetadata = pendingCapture.getMetadata()
  const pendingText = pendingCapture.getText()

  if (hasRequestBoundSidecar) {
    // Sidecar output is the authoritative command transcript. Feed it
    // unchanged into CommandTranscriptCapture so whitespace, blank lines,
    // carriage returns, and control-sequence metadata share one projector.
    capture.append(task.capturedOutput || '')
    task.syntheticSidecarDisplayOutput = capture.getText()
    // The request-bound OSC pair excludes dispatcher echo and prompt
    // rendering without content heuristics. Raw bytes inside it can come
    // from Console/Host/TUI paths that bypass PowerShell streams. Preserve
    // their projected text, but never claim process attribution or an
    // ordering relative to the sidecar stream.
    if (rawBoundaryVerified || task.captureBoundaryState === 'capturing') {
      capture.append(pendingText)
    }
  } else {
    capture.append(normalizeWindowsTaskOutput(pendingText, task, prompt))
  }

  const sidecarLoss = measureSidecarLoss(task)
  // The merged capture has already counted every retained projected byte.
  // Add each source's discarded delta; taking max(sourceObserved) loses
  // information whenever sidecar and request-bound raw capture both hit
  // their independent retention limits.
  const combinedObservedUtf8Bytes =
    capture.getMetadata().observedUtf8Bytes +
    sidecarLoss.lostBytes +
    Math.max(
      0,
      pendingMetadata.observedUtf8Bytes - pendingMetadata.retainedUtf8Bytes
    )
  const markOutputLoss = (
    reason: NonNullable<typeof pendingMetadata.reason>
  ): void => {
    if (capture.getMetadata().state === 'unknown') {
      capture.markUnknown(
        capture.getMetadata().reason || 'tracking_lost',
        combinedObservedUtf8Bytes
      )
    } else {
      capture.markIncomplete(reason, combinedObservedUtf8Bytes)
    }
  }
  if (
    !task.capturedOutputCaptureFailed &&
    (task.capturedOutputTruncated || sidecarLoss.observed)
  ) {
    markOutputLoss('retention_limit')
  }
  if (task.capturedOutputCaptureFailed) {
    capture.markUnknown('tracking_lost', combinedObservedUtf8Bytes)
  }
  if (pendingMetadata.state === 'incomplete') {
    markOutputLoss(pendingMetadata.reason || 'retention_limit')
  }
  if (pendingMetadata.terminalControlsObserved) {
    capture.markTerminalControlsObserved()
  }

  const isStillOpen = (): boolean => {
    const { state } = capture.getMetadata()
    return state !== 'complete' && state !== 'unknown'
  }
  if (
    rawBoundaryVerified &&
    (pendingText.length > 0 || pendingMetadata.terminalControlsObserved) &&
    isStillOpen()
  ) {
    capture.markUnknown('projection_ambiguous')
  }
  if (hasRequestBoundSidecar && !rawBoundaryVerified && isStillOpen()) {
    capture.markUnknown('tracking_lost')
  }
  if (
    !hasSidecarOutput &&
    !outcome.captureUnknownReason &&
    !outcome.runtimeBoundary &&
    capture.getMetadata().state === 'in_progress'
  ) {
    // The modern PowerShell prompt hook provides an end marker but no
    // task-bound start marker. Its best-effort transcript is useful, but
    // claiming completeness would overstate what the protocol proves.
    capture.markUnknown('tracking_unavailable')
  }
}

/** Bytes the sidecar saw but did not keep, as far as it reported both. */
const measureSidecarLoss = (
  task: CommandTask
): { observed: boolean; lostBytes: number } => {
  const retainedBytes =
    task.capturedOutputRetainedUtf8Bytes ??
    (task.capturedOutput !== undefined
      ? Buffer.byteLength(task.capturedOutput, 'utf8')
      : undefined)
  const observedBytes = task.capturedOutputObservedUtf8Bytes
  if (retainedBytes === undefined || observedBytes === undefined) {
    return { observed: false, lostBytes: 0 }
  }
  return {
    observed: retainedBytes < observedBytes,
    lostBytes: Math.max(0, observedBytes - retainedBytes),
  }
}
