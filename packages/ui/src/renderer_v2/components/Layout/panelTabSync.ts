/**
 * What a file or monitor panel can jump to so that it shows the server a terminal panel of its window shows. The panels
 * are independent on purpose (one server everywhere, or two side by side, are both common): this only offers the jump.
 */

export interface PanelTabs {
  tabIds: readonly string[];
  shownTabId: string | null;
}

export interface PanelTabSyncInput {
  panel: PanelTabs;
  /** The other panels of the same kind in the window. */
  siblings: readonly PanelTabs[];
  /** The tab each terminal panel shows, the panel used last first. */
  terminalTabIds: readonly string[];
  /** Tabs with the same key are on one server, with one account; null for a tab that is gone. */
  serverKeyOf: (tabId: string) => string | null;
}

export interface PanelTabSyncTarget {
  /** The tab to show, which a sibling may hold behind the one it shows. */
  tabId: string;
  /** The terminal it is about: its title names the target. */
  terminalTabId: string;
}

/**
 * The targets, best first; empty when the panel shows the server of the terminal used last. A server that a sibling
 * shows is left out: panels that are paired side by side stay as they are.
 */
export const resolvePanelTabSyncTargets = ({
  panel,
  siblings,
  terminalTabIds,
  serverKeyOf,
}: PanelTabSyncInput): PanelTabSyncTarget[] => {
  const shownKey = panel.shownTabId && serverKeyOf(panel.shownTabId);
  if (!shownKey) return [];
  const terminals = terminalTabIds
    .map((terminalTabId) => ({ terminalTabId, key: serverKeyOf(terminalTabId) }))
    .filter((terminal) => terminal.key !== null);
  if (terminals.length === 0 || terminals[0].key === shownKey) return [];

  const seen = new Set([shownKey]);
  const targets: PanelTabSyncTarget[] = [];
  for (const { terminalTabId, key } of terminals) {
    if (key === null || seen.has(key)) continue;
    seen.add(key);
    const isShownBySibling = siblings.some(
      ({ shownTabId }) => shownTabId !== null && serverKeyOf(shownTabId) === key,
    );
    if (isShownBySibling) continue;
    /** The terminal's own tab, or another one of its server. */
    const pick = (tabIds: readonly string[]): string | undefined =>
      tabIds.includes(terminalTabId)
        ? terminalTabId
        : tabIds.find((tabId) => serverKeyOf(tabId) === key);
    const tabId =
      pick(panel.tabIds) ?? pick(siblings.flatMap((sibling) => sibling.tabIds));
    if (tabId !== undefined) targets.push({ tabId, terminalTabId });
  }
  return targets;
};
