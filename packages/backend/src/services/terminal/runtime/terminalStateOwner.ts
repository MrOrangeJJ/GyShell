/**
 * Contract of every module that keeps state per terminal id.
 *
 * Each piece of state has one owner and one declared lifetime:
 * - runtime: belongs to one backend process. Dropped by `retireRuntime`.
 * - tab: belongs to the open tab and survives a runtime exit. Dropped, with any
 *   remaining runtime state, by `disposeTerminal`.
 *
 * State that outlives both on purpose (visible output consumers, detached
 * command records, lifecycle fences) documents the reason where it is owned.
 *
 * Keep one record per terminal and lifetime instead of one map per field, so a
 * field added later inherits the cleanup. The runtime retirement module drives
 * all owners through one list; `terminalStateLifetime.extreme.spec.ts` fails
 * when any module still holds an id after exit or close.
 */
export interface TerminalStateOwner {
  /** The backend process is gone and the tab stays. Must be idempotent. */
  retireRuntime(terminalId: string): void
  /** The tab is closed. Must be idempotent. */
  disposeTerminal(terminalId: string): void
}
