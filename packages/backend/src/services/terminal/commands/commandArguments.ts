import type { TerminalCommandShellFamily } from '../../../types'

const POSIX_PLAIN_WORD = /^[A-Za-z0-9_@%+=:,./-]+$/
const POWERSHELL_PLAIN_WORD = /^[A-Za-z0-9_+=:./\\-]+$/
const POSIX_ASSIGNMENT = /^([A-Za-z_][A-Za-z0-9_]*)=([\s\S]*)$/

const quotePosixWord = (word: string): string =>
  POSIX_PLAIN_WORD.test(word) ? word : `'${word.replace(/'/g, `'\\''`)}'`

const quotePowerShellWord = (word: string): string =>
  POWERSHELL_PLAIN_WORD.test(word) ? word : `'${word.replace(/'/g, "''")}'`

/**
 * One command line from words that a client's own shell has already split, so that the tab's shell hands the program
 * the same words. A single word is shell code and stays as it is.
 */
export const joinCommandArguments = (
  words: readonly string[],
  shell: TerminalCommandShellFamily | undefined
): string => {
  if (words.length === 1) return words[0]
  if (shell === 'powershell') {
    const line = words.map(quotePowerShellWord).join(' ')
    // A quoted first word would be a string and not a command.
    return POWERSHELL_PLAIN_WORD.test(words[0]) ? line : `& ${line}`
  }
  let atStart = true
  return words
    .map((word) => {
      const assignment = atStart ? POSIX_ASSIGNMENT.exec(word) : null
      if (assignment) return `${assignment[1]}=${quotePosixWord(assignment[2] || '')}`.replace(/=''$/, '=')
      atStart = false
      return quotePosixWord(word)
    })
    .join(' ')
}
