const INPUT_PROMPT_PATTERNS = [
  // "Password:", "Overwrite file?", "mysql>", ">>>"
  /[?:>❯»]$/,
  // "[Y/n]", "(yes/no)", "package name: (demo)"
  /[[(](?:y|n|yes|no|default)\b[^\])]*[\])]$/i,
  /:\s*\([^)]*\)$/,
  // "user@host:~$", "root@host /# ", "host % "
  /(?:[$#]|\s%)$/,
  // less and more
  /^\(END\)$|--More--/,
]

/**
 * Whether the line the cursor stands on looks like a question to the user. Only a guess, and only meaningful once the
 * program has been silent for a while: progress output ends in the same characters.
 */
export const looksLikeInputPrompt = (cursorLineText: string): boolean => {
  const line = cursorLineText.trim()
  return line.length > 0 && INPUT_PROMPT_PATTERNS.some((pattern) => pattern.test(line))
}
