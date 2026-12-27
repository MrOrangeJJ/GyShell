import type { TerminalOutputPipeline } from '../output/TerminalOutputPipeline'
import type { TerminalScreenStore } from '../output/TerminalScreenStore'
import { describeTypedText, judgePrompt } from './promptDecision'
import type { TerminalInputState } from './TerminalInputState'

/** Text typed while a program ran is drawn after the prompt, a moment later. */
const TYPED_AHEAD_SETTLE_MS = 300
/** A key that shows nothing after that long has changed nothing on the line. */
const ECHO_MAX_DELAY_MS = 2_000

export interface PromptInput {
  /** `drawing`: the shell has not finished its prompt; ask again in a moment. */
  state: 'empty' | 'typed' | 'drawing'
  /** What stands there, when the screen tells. */
  text?: string
}

/** What stands at a tab's prompt without having been sent, by the keys and by the screen: see `judgePrompt`. */
export class PromptInputInspector {
  constructor(
    private readonly screens: TerminalScreenStore,
    private readonly inputState: TerminalInputState,
    private readonly output: TerminalOutputPipeline
  ) {}

  read(terminalId: string): PromptInput {
    const { inputState } = this
    const draft = inputState.getDraft(terminalId)
    const typedAhead = inputState.wasTypedAhead(terminalId)
    if (!this.output.isScreenCaughtUp(terminalId)) {
      return { state: draft.keys === 'text' ? 'typed' : 'drawing' }
    }
    const screen = this.screens.readPromptText(terminalId)
    if (screen.state === 'drawing') return { state: 'drawing' }
    const before = inputState.getPromptBefore(terminalId)
    const typed = judgePrompt({
      draft,
      typedAhead,
      restLength: inputState.getRestLength(terminalId),
      before,
      screen,
    })
    if (typed === 'yes') {
      const text = screen.state === 'known' ? describeTypedText(screen) : ''
      return { state: 'typed', ...(text ? { text } : {}) }
    }
    if (typed === 'echo' && this.isEchoOnItsWay(terminalId)) return { state: 'typed' }
    if (
      typedAhead &&
      screen.state === 'known' &&
      Date.now() - screen.since < TYPED_AHEAD_SETTLE_MS
    ) {
      return { state: 'drawing' }
    }
    return { state: 'empty' }
  }

  /** Nothing has come back since the last key, as over a slow connection. */
  private isEchoOnItsWay(terminalId: string): boolean {
    const lastInput = this.inputState.getLastInput(terminalId)
    return (
      lastInput !== undefined &&
      lastInput.visibleOffset === this.screens.getCurrentOffset(terminalId) &&
      Date.now() - lastInput.at < ECHO_MAX_DELAY_MS
    )
  }
}
