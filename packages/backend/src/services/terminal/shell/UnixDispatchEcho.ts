import { stripPromptControlSequences } from '../commands/commandOutputText'
import { MAX_VISIBLE_BUFFER_SIZE } from '../output/TerminalScreenStore'
import type { TerminalStateOwner } from '../runtime/terminalStateOwner'

const PRIVATE_ECHO_SCAN_SIZE = 4096
/** Of a script; all of it would push the output before it off the screen. */
const ECHOED_SCRIPT_MAX_LINES = 20
const INTERACTIVE_SUBMISSION_BOUNDARY = '\x1b[?2004l'

/**
 * A word as a line editor echoes it, also where the screen's edge falls into it: Zsh moves on by drawing the next
 * character twice, with a carriage return in between.
 */
const matchWrapped = (word: string): RegExp =>
  new RegExp(
    Array.from(word, (character, index) =>
      index === 0
        ? character
        : `(?:\\s|\\x1b\\[[0-9;?]*[@-~]|${character}\\r)*${character}`
    ).join(''),
    'g'
  )

export interface PendingUnixDispatch {
  readonly taskId: string
  readonly command: string
  readonly expectedSequence: number
  readonly expectedNonce: string
  readonly privateDispatcherName: string
  readonly privateEchoEndAnchor: RegExp
  suppressedTextTail: string
  privateEchoObserved: boolean
  submissionBoundaryObserved: boolean
  postSubmitDisplay: string
  postSubmitDisplayOverflowed: boolean
}

/**
 * Hides the private dispatcher line that the shell echoes for an Agent command.
 *
 * Zsh can redraw one submitted line through hundreds of cursor-control
 * fragments, and preexec hooks can themselves print that private line. Raw text
 * is therefore held back until the shell confirms the command, and the readable
 * command is shown in its place.
 *
 * Runtime lifetime: it outlives an aborted command on purpose, because the
 * echo of its dispatcher can still arrive afterwards.
 */
export class UnixDispatchEcho implements TerminalStateOwner {
  private readonly pendingDispatches = new Map<string, PendingUnixDispatch>()

  begin(
    terminalId: string,
    dispatch: {
      taskId: string
      command: string
      wireCommand: string
      expectedSequence: number
    }
  ): void {
    const { taskId, command, wireCommand, expectedSequence } = dispatch
    const privateDispatcherName = wireCommand.split(' ', 1)[0] || wireCommand
    const runtimeTokenSuffix = privateDispatcherName
      .replace(/^__gyshell_/, '')
      .replace(/_dispatch$/, '')
      .slice(-8)
    this.pendingDispatches.set(terminalId, {
      taskId,
      command,
      expectedSequence,
      expectedNonce: taskId.replace(/-/g, ''),
      privateDispatcherName,
      privateEchoEndAnchor: matchWrapped(`${runtimeTokenSuffix}_command_exit`),
      suppressedTextTail: '',
      privateEchoObserved: false,
      submissionBoundaryObserved: false,
      postSubmitDisplay: '',
      postSubmitDisplayOverflowed: false,
    })
  }

  get(terminalId: string): PendingUnixDispatch | undefined {
    return this.pendingDispatches.get(terminalId)
  }

  isSuppressing(terminalId: string): boolean {
    return this.pendingDispatches.has(terminalId)
  }

  release(terminalId: string): void {
    this.pendingDispatches.delete(terminalId)
  }

  releaseTask(terminalId: string, taskId: string): void {
    if (this.pendingDispatches.get(terminalId)?.taskId === taskId) {
      this.pendingDispatches.delete(terminalId)
    }
  }

  /** Take text that must not be shown. Returns false when nothing is pending. */
  suppress(terminalId: string, text: string): boolean {
    const pending = this.pendingDispatches.get(terminalId)
    if (!pending) return false
    pending.suppressedTextTail =
      (pending.suppressedTextTail + text).slice(-PRIVATE_ECHO_SCAN_SIZE)
    pending.privateEchoObserved ||=
      containsPrivateDisplay(pending.suppressedTextTail, pending) ||
      pending.suppressedTextTail.includes(INTERACTIVE_SUBMISSION_BOUNDARY)
    stagePostSubmitDisplay(pending, text)
    return true
  }

  retireRuntime(terminalId: string): void {
    this.pendingDispatches.delete(terminalId)
  }

  disposeTerminal(terminalId: string): void {
    this.pendingDispatches.delete(terminalId)
  }
}

/** Text that followed the submission, unless it could reveal the dispatcher. */
export const getSafePostSubmitDisplay = (
  pending: PendingUnixDispatch
): string => {
  if (pending.postSubmitDisplayOverflowed || !pending.postSubmitDisplay) {
    return ''
  }
  return containsPrivateDisplay(pending.postSubmitDisplay, pending)
    ? ''
    : pending.postSubmitDisplay
}

const containsPrivateDisplay = (
  display: string,
  pending: PendingUnixDispatch
): boolean => {
  const plain = stripPromptControlSequences(display)
  const compact = plain.replace(/\s+/g, '')
  return (
    compact.includes('__gyshell_') ||
    compact.includes(pending.privateDispatcherName) ||
    compact.includes(pending.expectedNonce)
  )
}

const stagePostSubmitDisplay = (
  pending: PendingUnixDispatch,
  text: string
): void => {
  let postSubmitText: string
  if (!pending.submissionBoundaryObserved) {
    const anchor = [
      ...pending.suppressedTextTail.matchAll(pending.privateEchoEndAnchor),
    ].at(-1)
    if (!anchor) {
      return
    }
    const boundaryIndex = pending.suppressedTextTail.lastIndexOf(
      INTERACTIVE_SUBMISSION_BOUNDARY
    )
    if (boundaryIndex < anchor.index + anchor[0].length) {
      return
    }
    const lineEnd = pending.suppressedTextTail.indexOf(
      '\n',
      boundaryIndex + INTERACTIVE_SUBMISSION_BOUNDARY.length
    )
    if (lineEnd < 0) {
      return
    }
    // Require both a runtime-bound suffix from the wire command and the
    // non-rendering Readline/ZLE submission boundary. Text after the next
    // line break can belong to user preexec hooks; without both positive
    // signals the safe behavior is to keep suppressing.
    pending.submissionBoundaryObserved = true
    postSubmitText = pending.suppressedTextTail.slice(lineEnd + 1)
  } else {
    postSubmitText = text
  }
  if (!postSubmitText || pending.postSubmitDisplayOverflowed) {
    return
  }
  if (
    pending.postSubmitDisplay.length + postSubmitText.length >
    MAX_VISIBLE_BUFFER_SIZE
  ) {
    pending.postSubmitDisplay = ''
    pending.postSubmitDisplayOverflowed = true
    return
  }
  pending.postSubmitDisplay += postSubmitText
}

/** What is shown instead of the dispatcher: a script line by line, control characters made visible. */
export const renderReadableCommandEcho = (command: string): string => {
  const lines = command.split(/\r\n?|\n/)
  const shown = lines.slice(0, ECHOED_SCRIPT_MAX_LINES).map(renderTerminalSafeCommand)
  if (lines.length > shown.length) {
    shown.push(`… ${lines.length - shown.length} more lines`)
  }
  return `${shown.join('\r\n> ')}\r\n`
}

const renderTerminalSafeCommand = (command: string): string =>
  Array.from(command, (scalar) => {
    const codePoint = scalar.codePointAt(0)!
    if (codePoint <= 0x1f) {
      return `^${String.fromCharCode(codePoint + 0x40)}`
    }
    if (codePoint === 0x7f) {
      return '^?'
    }
    if (codePoint >= 0x80 && codePoint <= 0x9f) {
      return `\\u{${codePoint.toString(16).padStart(4, '0')}}`
    }
    return scalar
  }).join('')
