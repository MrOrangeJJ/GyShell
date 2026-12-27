/**
 * Marks around the shell's prompt, as iTerm2, VS Code and others use them (FinalTerm, OSC 133): A where the prompt
 * begins and B where it ends and typed text starts. They stay in the visible stream, where a terminal ignores them. With
 * them the screen tells what stands at the prompt, whatever keys, completion or history put it there.
 */
export const PROMPT_MARK_OSC = 133
const PROMPT_START = '\\033]133;A\\007'
const PROMPT_END = '\\e]133;B\\a'

export interface PromptMarkScripts {
  /**
   * For the last precmd hook, before it reports that the shell is ready: a command that is sent then must find the line
   * editor, not a hook that still works. The start is only announced for a prompt that has the end mark, so that nobody
   * waits for an end that never comes.
   */
  mark: string
  /** For when a command starts. */
  unmark: string
}

/**
 * The end mark is a part of the prompt itself, so that it comes again whenever the shell redraws it, but only while the
 * prompt is up: a command must neither see it nor pass it on to a shell that does not know what `\[` means. A prompt
 * that another hook sets after ours has none; then it is left alone, as is a readonly one. That is tried in a command
 * substitution: a plain subshell would become the terminal's foreground job, and Ctrl+C at the prompt would no longer
 * reach the shell.
 */
const buildScripts = (
  variable: string,
  mark: string,
  isUsable: string
): PromptMarkScripts => {
  const hasMark = `[[ "\${${variable}-}" == *${mark} ]]`
  return {
    mark:
      `if ${isUsable} && ! ${hasMark} && [ -n "$({ ${variable}=x; builtin printf y; } 2>/dev/null)" ]; then ${variable}="$${variable}"${mark}; fi; ` +
      `if ${hasMark}; then builtin printf "${PROMPT_START}"; fi`,
    unmark: `if ${hasMark}; then ${variable}=\${${variable}%${mark}}; fi`,
  }
}

export const ZSH_PROMPT_MARKS = buildScripts(
  'PROMPT',
  `$'%{${PROMPT_END}%}'`,
  '[[ -o prompt_percent && -n "$PROMPT" ]]'
)
export const BASH_PROMPT_MARKS = buildScripts(
  'PS1',
  `'\\[${PROMPT_END}\\]'`,
  '[ -n "${PS1-}" ]'
)
