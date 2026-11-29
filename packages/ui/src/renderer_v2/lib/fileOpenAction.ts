import type { FileOpenAction } from './ipcTypes'
import {
  hasCommonSystemApp,
  resolveFilePreviewSupport,
  type PreviewSupportDecision,
} from './filePreviewSupport'
import { isLinux, isWindows } from '../platform/platform'

/** Translation key of the "show in the OS file manager" action on this OS. */
export const revealInFileManagerLabelKey = ():
  | 'revealInFinder'
  | 'revealInExplorer'
  | 'revealInFileManager' =>
  isWindows() ? 'revealInExplorer' : isLinux() ? 'revealInFileManager' : 'revealInFinder'

/** Where one file opens: GyShell's editor panel, or the OS default app. */
export type FileOpenMode = 'internal' | 'system'

export const fileNameOfPath = (filePath: string): string =>
  filePath.split(/[\\/]/).filter(Boolean).pop() || filePath

/** The folder containing a POSIX or Windows path (`/` and `C:\` are their own parents' roots). */
export const parentDirectoryOfPath = (filePath: string): string => {
  const trimmed = filePath.replace(/(?<=.)[\\/]+$/, '')
  const separatorIndex = Math.max(trimmed.lastIndexOf('/'), trimmed.lastIndexOf('\\'))
  if (separatorIndex < 0) return '.'
  if (separatorIndex === 0) return trimmed[0]
  const parent = trimmed.slice(0, separatorIndex)
  return /^[a-z]:$/i.test(parent) ? `${parent}${trimmed[separatorIndex]}` : parent
}

/** What opening a file or folder does; see planFileOpen. */
export type FileOpenPlan =
  | { kind: 'filesPanel' }
  | { kind: 'system' }
  | { kind: 'editor' }
  | { kind: 'unsupported'; preview: PreviewSupportDecision }

/**
 * How to open a terminal's file or folder. Folders are listed in the Files
 * panel, or handed to the OS file manager (`system`). Files follow the user's
 * setting unless `mode` names the way explicitly; `invert` (Cmd/Ctrl held)
 * picks the other way. A file GyShell's editor cannot show is `unsupported`
 * when the editor is asked for explicitly or by the "GyShell only" setting.
 */
export const planFileOpen = (input: {
  path: string
  isDirectory?: boolean
  size?: number
  action: FileOpenAction
  invert?: boolean
  mode?: FileOpenMode
  /** False for folders on remote machines: the OS file manager cannot show them. */
  canOpenFolderWithSystem?: boolean
}): FileOpenPlan => {
  if (input.isDirectory) {
    const mode = input.mode ?? (input.invert ? 'system' : 'internal')
    return mode === 'system' && input.canOpenFolderWithSystem !== false
      ? { kind: 'system' }
      : { kind: 'filesPanel' }
  }
  const resolved = resolveFileOpenMode(input)
  const mode = input.mode ?? resolved.mode
  if (mode === 'system') return { kind: 'system' }
  return resolved.preview.supported
    ? { kind: 'editor' }
    : { kind: 'unsupported', preview: resolved.preview }
}

/**
 * The mode a plain open uses for a file under the user's setting. `invert`
 * (Cmd/Ctrl held) picks the other mode. `preview` tells whether GyShell's
 * editor can show the file at all.
 *
 * Under "GyShell, or the default app", a file the editor cannot show goes to
 * the OS only when a common app opens its kind (a `.docx`, a large `.pdf`).
 * Others (`syslog.1`, `libfoo.so`) stay in GyShell, which says why: the OS
 * has no app for them, and a remote one would be downloaded for nothing.
 */
export const resolveFileOpenMode = (input: {
  path: string
  size?: number
  action: FileOpenAction
  invert?: boolean
}): { mode: FileOpenMode; preview: PreviewSupportDecision } => {
  const name = fileNameOfPath(input.path)
  const preview = resolveFilePreviewSupport({
    name,
    path: input.path,
    isDirectory: false,
    isSymbolicLink: false,
    size: Number.isFinite(input.size) ? Number(input.size) : 0,
  })
  const preferred: FileOpenMode =
    input.action === 'system'
      ? 'system'
      : input.action === 'internal' || preview.supported || !hasCommonSystemApp(name)
        ? 'internal'
        : 'system'
  const mode: FileOpenMode = input.invert
    ? preferred === 'internal'
      ? 'system'
      : 'internal'
    : preferred
  return { mode, preview }
}
