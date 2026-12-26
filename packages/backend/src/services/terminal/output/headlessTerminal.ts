import pkg from '@xterm/headless'
import type { Terminal as HeadlessTerminal } from '@xterm/headless'
const { Terminal } = pkg

const SCROLLBACK_SIZE = 5000 // Keep up to 5000 lines in virtual terminal
const REPLAY_CHUNK_SIZE = 64 * 1024

export type { HeadlessTerminal }

export const createHeadlessTerminal = (
  cols: number,
  rows: number,
  scrollback = SCROLLBACK_SIZE
): HeadlessTerminal =>
  new Terminal({
    cols,
    rows,
    scrollback,
    allowProposedApi: true
  })

/** Parse retained display text in bounded chunks, never splitting a surrogate pair. */
export const replayIntoHeadlessTerminal = async (
  terminal: HeadlessTerminal,
  content: string
): Promise<void> => {
  let offset = 0
  while (offset < content.length) {
    let end = Math.min(
      content.length,
      offset + REPLAY_CHUNK_SIZE
    )
    if (
      end < content.length &&
      end > offset &&
      content.charCodeAt(end - 1) >= 0xd800 &&
      content.charCodeAt(end - 1) <= 0xdbff &&
      content.charCodeAt(end) >= 0xdc00 &&
      content.charCodeAt(end) <= 0xdfff
    ) {
      end -= 1
    }
    const chunk = content.slice(offset, end)
    await new Promise<void>((resolve, reject) => {
      try {
        terminal.write(chunk, resolve)
      } catch (error) {
        reject(error)
      }
    })
    offset = end
  }
}
