import type { TerminalTab } from '../../../types'
import type { TerminalOutputPipeline } from '../output/TerminalOutputPipeline'
import type { TerminalScreenStore } from '../output/TerminalScreenStore'
import type { TerminalBackendRegistry } from '../runtime/TerminalBackendRegistry'
import type { TerminalRuntimeMetadata } from '../runtime/TerminalRuntimeMetadata'
import type { WindowsPromptContext } from './commandOutputText'

/**
 * Text GyShell draws itself while the real PowerShell dispatch line stays
 * hidden, so the terminal still reads like "prompt, command, output, prompt".
 */
export class SyntheticCommandDisplay {
  constructor(
    private readonly backends: TerminalBackendRegistry,
    private readonly screens: TerminalScreenStore,
    private readonly metadata: TerminalRuntimeMetadata,
    private readonly output: TerminalOutputPipeline
  ) {}

  getPromptContext(terminalId: string): WindowsPromptContext {
    return {
      visiblePromptLine: () =>
        this.screens.getVisibleWindowsPromptLine(terminalId),
      cwd: () => this.metadata.getCwd(terminalId),
    }
  }

  showCommand(terminal: TerminalTab, command: string): void {
    const promptPrefix = this.resolvePromptPrefix(terminal)
    const clearCurrentPrompt = Boolean(
      this.screens.getVisibleWindowsPromptLine(terminal.id)
    )
    this.output.appendSyntheticDisplayData(
      terminal.id,
      `${clearCurrentPrompt ? '\x1b[2K\r' : ''}${promptPrefix}${command}\r\n`
    )
  }

  buildCompletion(terminal: TerminalTab, output: string): string {
    const normalizedOutput = output.replace(/\r\n/g, '\n').replace(/\r/g, '\n').replace(/\n+$/g, '')
    const promptPrefix = this.resolvePromptPrefix(terminal)
    if (!normalizedOutput) {
      return promptPrefix
    }
    return `${normalizedOutput.replace(/\n/g, '\r\n')}\r\n${promptPrefix}`
  }

  private resolvePromptPrefix(terminal: TerminalTab): string {
    const prompt = this.getPromptContext(terminal.id)
    const visiblePromptLine = prompt.visiblePromptLine()
    if (visiblePromptLine) {
      return visiblePromptLine.replace(/[ \t]+$/g, '') + ' '
    }
    const cwd = prompt.cwd()
    if (cwd) {
      const promptCwd =
        terminal.remoteOs === 'windows' ? cwd.replace(/\//g, '\\') : cwd
      return `PS ${promptCwd}> `
    }

    return this.backends.usesPowerShellCommandLifecycle(terminal) ? 'PS> ' : ''
  }
}
