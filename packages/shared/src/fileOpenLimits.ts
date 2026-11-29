/** Largest remote file downloaded to open it with an app on GyShell's own computer. */
export const REMOTE_OPEN_MAX_BYTES = 512 * 1024 * 1024

/** `code` of the error a download larger than its `maxBytes` fails with. */
export const FILE_DOWNLOAD_TOO_LARGE_CODE = 'GYSHELL_FS_DOWNLOAD_TOO_LARGE'

/** Why opening a terminal file with the OS failed; the UI words each one. */
export type DesktopFileOpenErrorCode =
  | 'notFound'
  | 'remoteFolder'
  | 'tooLarge'
  | 'timeout'
  | 'notLocal'

/** Why loading a web image for a chat reply failed; the UI words each one. */
export type RemoteImageErrorCode =
  | 'invalidUrl'
  | 'httpStatus'
  | 'notImage'
  | 'tooLarge'
  | 'network'
