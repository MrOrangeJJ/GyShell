import { randomUUID } from 'node:crypto'

/** What a replacement needs of the machine a path is on. */
export interface PathAccess {
  exists(path: string): Promise<boolean>
  /** Within one folder. */
  rename(from: string, to: string): Promise<void>
  /** A folder with everything in it; of a link only the link. */
  remove(path: string): Promise<void>
  /** An empty file that only its owner can read. */
  createPrivateFile(path: string): Promise<void>
  /** Mode, owner and group, never with more rights than the first one has. */
  takeOverAttributes(from: string, to: string): Promise<void>
}

const messageOf = (error: unknown): string =>
  error instanceof Error ? error.message : String(error)

/** A new name in the folder of a path: what stands there under it can take the path's place by a rename. */
const createSibling = (path: string, purpose: string): string =>
  path
    .replace(/[\\/]+$/, '')
    .replace(/[^\\/]*$/, `.gyshell-${randomUUID().slice(0, 8)}.${purpose}`)

/** Files are left that the reader has to know of, also after a cancel: one of them can be the only old copy. */
export class LeftBehindError extends Error {
  constructor(
    problem: string,
    readonly leftBehind: string
  ) {
    super(`${problem} ${leftBehind}`)
  }
}

/** How long a cancel waits for the undoing, which takes minutes over a connection that is gone. */
const CANCEL_GRACE_MS = 1_500

/** After that time the work goes on alone, and the answer names what it may leave. */
const answerSoonAfterCancel = async <Result>(
  work: Promise<Result>,
  signal: AbortSignal | undefined,
  leftBehind: string
): Promise<Result> => {
  if (!signal) return await work
  let timer: NodeJS.Timeout | undefined
  let onAbort = (): void => {}
  const tooLate = new Promise<never>((_, reject) => {
    onAbort = () => {
      timer = setTimeout(() => reject(new LeftBehindError('Cancelled.', leftBehind)), CANCEL_GRACE_MS)
    }
  })
  if (signal.aborted) onAbort()
  else signal.addEventListener('abort', onAbort, { once: true })
  try {
    return await Promise.race([work, tooLate])
  } finally {
    clearTimeout(timer)
    signal.removeEventListener('abort', onAbort)
  }
}

/** Returns what to say about a path that is left. */
const removeRest = async (access: PathAccess, path: string): Promise<string> => {
  try {
    await access.remove(path)
    return ''
  } catch (error) {
    return `${path} is left there and could not be deleted: ${messageOf(error)}.`
  }
}

/**
 * Replaces what is at a path, and never removes it before its replacement is completely there. Source and target can be
 * one file under two names: through a link, another account, another host name. Nothing about the paths tells that, but
 * once the old target is out of the way, the source is gone as well. Then it is put back.
 */
export const replacePath = async (options: ReplacementOptions): Promise<boolean> => {
  const replacement = createSibling(options.targetPath, 'new')
  const previous = createSibling(options.targetPath, 'old')
  return await answerSoonAfterCancel(
    replace(options, replacement, previous),
    options.signal,
    `It is still being undone. Should that fail, ${replacement} is left, and what was at ${options.targetPath} is there or at ${previous}.`
  )
}

interface ReplacementOptions {
  target: PathAccess
  targetPath: string
  /** A file takes the place of a file: it keeps who may read it, and nobody else can while it is written. */
  keepsAttributes: boolean
  /** Writes the replacement to a path; false when it cannot be done this way. */
  write: (replacementPath: string) => Promise<boolean>
  sourcePath: string
  sourceExists: () => Promise<boolean>
  /** Called right before the first change that others can see. */
  onReplace: () => void
  signal?: AbortSignal
}

const replace = async (
  options: ReplacementOptions,
  replacement: string,
  previous: string
): Promise<boolean> => {
  const { target, targetPath, sourcePath } = options
  /** It may not have been begun. A link among what was set aside can lead nowhere: only here is asked first. */
  const removeReplacement = async (): Promise<string> =>
    (await target.exists(replacement).catch(() => true))
      ? await removeRest(target, replacement)
      : ''
  const giveUp = async (error: unknown): Promise<never> => {
    const rest = await removeReplacement()
    if (!rest) throw error
    throw new LeftBehindError(messageOf(error), rest)
  }
  try {
    if (options.keepsAttributes) await target.createPrivateFile(replacement)
    if (!(await options.write(replacement))) {
      await removeReplacement()
      return false
    }
    if (options.keepsAttributes) await target.takeOverAttributes(targetPath, replacement)
    options.onReplace()
  } catch (error) {
    return await giveUp(error)
  }
  try {
    await target.rename(targetPath, previous)
    if (!(await options.sourceExists())) {
      throw new Error(
        `Source and target are the same, or one holds the other: ${sourcePath} and ${targetPath}. Nothing was changed.`
      )
    }
    await target.rename(replacement, targetPath)
  } catch (error) {
    try {
      await target.rename(previous, targetPath)
    } catch (restoreError) {
      // The answer to a rename can be lost with the connection: what is there decides.
      const wasSetAside =
        (await target.exists(previous).catch(() => true)) ||
        !(await target.exists(targetPath).catch(() => false))
      if (wasSetAside) {
        const rest = await removeReplacement()
        throw new LeftBehindError(
          messageOf(error),
          `What was at ${targetPath} is at ${previous}, or still in its place: ${messageOf(restoreError)}. ${rest}`.trim()
        )
      }
    }
    return await giveUp(error)
  }
  const rest = await removeRest(target, previous)
  if (rest) throw new LeftBehindError(`${targetPath} was replaced, but the old one is not deleted.`, rest)
  return true
}

/**
 * Removes the source of a move whose copy is complete. The copy can lie inside the source without a trace in the
 * paths: once the source is out of the way, the copy is gone as well. Then the source is put back.
 */
export const removeMovedSource = async (options: MovedSourceOptions): Promise<void> => {
  const aside = createSibling(options.sourcePath, 'moved')
  await answerSoonAfterCancel(
    removeSource(options, aside),
    options.signal,
    `The source is still being deleted. Should that fail, ${options.sourcePath} is there or at ${aside}.`
  )
}

interface MovedSourceOptions {
  source: PathAccess
  sourcePath: string
  targetPath: string
  targetExists: () => Promise<boolean>
  signal?: AbortSignal
}

const removeSource = async (options: MovedSourceOptions, aside: string): Promise<void> => {
  const { source, sourcePath, targetPath } = options
  try {
    await source.rename(sourcePath, aside)
    if (!(await options.targetExists())) {
      throw new Error(
        `The target lies inside the source: ${targetPath} in ${sourcePath}. The source was kept, with the copy in it.`
      )
    }
  } catch (error) {
    try {
      await source.rename(aside, sourcePath)
    } catch (restoreError) {
      const wasSetAside =
        (await source.exists(aside).catch(() => true)) ||
        !(await source.exists(sourcePath).catch(() => false))
      if (wasSetAside) {
        throw new LeftBehindError(
          messageOf(error),
          `The source ${sourcePath} is at ${aside}, or still in its place: ${messageOf(restoreError)}.`
        )
      }
    }
    throw error
  }
  const rest = await removeRest(source, aside)
  if (rest) throw new LeftBehindError(`Moved to ${targetPath}, but the source is not deleted.`, rest)
}
