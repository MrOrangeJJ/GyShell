import type { AppStore, FileOpenTarget } from '../stores/AppStore'
import type { FileOpenMode } from './fileOpenAction'

/**
 * Opens a terminal file the way AppStore.openFileTarget does and tells the
 * user when it failed. For surfaces without a status line of their own (chat
 * links, the lightbox). A file opened in the editor leaves the user's active
 * terminal as it is; a folder shown in the Files panel makes its tab, and so
 * its terminal, active.
 */
export async function openFileTargetWithFeedback(
  store: AppStore,
  target: FileOpenTarget,
  options?: { invert?: boolean; mode?: FileOpenMode },
): Promise<void> {
  const outcome = await store.openFileTarget(target, { ...options, activateTerminal: false })
  if (!outcome.ok) window.alert(outcome.message)
}
