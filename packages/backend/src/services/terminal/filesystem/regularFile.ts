import type { FileStatInfo } from '../../../types'

/**
 * Opening a pipe waits until somebody opens its other end, and a device may never end. That blocks a thread of ours, or
 * the whole SFTP connection, and with it every other file operation.
 */
export const assertRegularFile = (
  { isSpecial }: Pick<FileStatInfo, 'isSpecial'>,
  filePath: string
): void => {
  if (isSpecial) {
    throw new Error(`Not a regular file (a pipe, a socket or a device): ${filePath}`)
  }
}
