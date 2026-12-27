import { createTwoFilesPatch } from 'diff'

const CONTEXT_LINES = 4
/** Beyond this many changed lines the exact comparison would take seconds, during which nothing else runs. */
const MAX_EDIT_LENGTH = 600
const MAX_LINES_PER_SIDE = 60

/**
 * The change of a file as a patch, in a time that does not depend on how much changed: a change too large for an exact
 * comparison is shown as one place, with its beginning.
 */
export const createBoundedPatch = (
  filePath: string,
  before: string,
  after: string
): string => {
  const exact = createTwoFilesPatch(filePath, filePath, before, after, undefined, undefined, {
    maxEditLength: MAX_EDIT_LENGTH,
  })
  return exact ?? createCoarsePatch(filePath, before.split('\n'), after.split('\n'))
}

const createCoarsePatch = (
  filePath: string,
  before: readonly string[],
  after: readonly string[]
): string => {
  const shorter = Math.min(before.length, after.length)
  let start = 0
  while (start < shorter && before[start] === after[start]) start += 1
  let end = 0
  while (
    end < shorter - start &&
    before[before.length - 1 - end] === after[after.length - 1 - end]
  ) {
    end += 1
  }
  const contextStart = Math.max(0, start - CONTEXT_LINES)
  const side = (lines: readonly string[], sign: '-' | '+'): string[] => {
    const changed = lines.slice(start, lines.length - end)
    const shown = changed.slice(0, MAX_LINES_PER_SIDE).map((line) => `${sign}${line}`)
    const left = changed.length - shown.length
    return left > 0 ? [...shown, `${sign}… ${left} more lines`] : shown
  }
  const removed = side(before, '-')
  const added = side(after, '+')
  const context = before.slice(contextStart, start).map((line) => ` ${line}`)
  const following = before
    .slice(before.length - end, before.length - end + CONTEXT_LINES)
    .map((line) => ` ${line}`)
  const range = (changed: number): string =>
    `${contextStart + 1},${context.length + changed + following.length}`
  return [
    '===================================================================',
    `--- ${filePath}`,
    `+++ ${filePath}`,
    `@@ -${range(removed.length)} +${range(added.length)} @@`,
    ...context,
    ...removed,
    ...added,
    ...following,
    '',
  ].join('\n')
}
