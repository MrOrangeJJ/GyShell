/**
 * Characters that draw nothing or pass for a plain space: ignorable ones (joiners, variation selectors, tags), control,
 * format, private and unassigned ones, every separator but the space, and two blank symbols. Tab and line feed lay the
 * text out and stay.
 */
const HIDDEN_CHARACTERS =
  /(?![ \t\n])[\p{Default_Ignorable_Code_Point}\p{C}\p{Z}\u2800\u{1d159}]/gu

/**
 * The text with its hidden characters written out: what a user is asked to allow must be readable as it will run. An
 * emoji joined of several shows its parts.
 */
export const revealHiddenCharacters = (text: string): string =>
  text.replace(HIDDEN_CHARACTERS, (character) => {
    const code = character.codePointAt(0)!.toString(16)
    return code.length > 4 ? `\\u{${code}}` : `\\u${code.padStart(4, '0')}`
  })
