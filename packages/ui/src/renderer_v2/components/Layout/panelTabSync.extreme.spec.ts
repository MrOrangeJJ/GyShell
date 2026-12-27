import assert from "node:assert/strict";
import { resolvePanelTabSyncTargets, type PanelTabs } from "./panelTabSync";

const runCase = (name: string, fn: () => void): void => {
  fn();
  console.log(`PASS ${name}`);
};

/** Tab ids are "<server>" or "<server>-<n>"; "gone" is a tab that no longer exists. */
const serverKeyOf = (tabId: string): string | null =>
  tabId === "gone" ? null : tabId.split("-")[0];
const panel = (shownTabId: string | null, ...tabIds: string[]): PanelTabs => ({
  shownTabId,
  tabIds,
});
const targets = (
  own: PanelTabs,
  terminalTabIds: string[],
  ...siblings: PanelTabs[]
): string[] =>
  resolvePanelTabSyncTargets({ panel: own, siblings, terminalTabIds, serverKeyOf }).map(
    ({ tabId, terminalTabId }) => (tabId === terminalTabId ? tabId : `${tabId} for ${terminalTabId}`),
  );

runCase("nothing is offered while the panel shows the server of the terminal", () => {
  assert.deepEqual(targets(panel("web", "web", "db"), ["web"]), []);
  assert.deepEqual(targets(panel("web-2", "web-1", "web-2"), ["web-1"]), [], "another tab of the server");
  assert.deepEqual(targets(panel("web", "web", "db"), []), [], "a window without terminals");
  assert.deepEqual(targets(panel(null), ["web"]), [], "a panel without tabs");
  assert.deepEqual(targets(panel("web", "web"), ["gone"]), []);
});

runCase("otherwise the terminal's own tab is, or another one of its server", () => {
  assert.deepEqual(targets(panel("web", "web", "db-1", "db-2"), ["db-2"]), ["db-2"]);
  assert.deepEqual(targets(panel("web", "web", "db-1"), ["db-9"]), ["db-1 for db-9"]);
  assert.deepEqual(targets(panel("web", "web"), ["db"]), [], "no tab of the server here");
});

runCase("of several terminal panels the one used last decides, the others follow", () => {
  const own = panel("web", "web", "db", "api");
  assert.deepEqual(targets(own, ["db", "api", "web"]), ["db", "api"]);
  assert.deepEqual(targets(own, ["api", "db", "db-2"]), ["api", "db"], "each server once");
  assert.deepEqual(targets(own, ["web", "db"]), [], "in step with the one in use");
  assert.deepEqual(targets(own, ["gone", "db"]), ["db"]);
});

runCase("a tab that a panel of the kind holds behind another one can be fetched, one it shows stays", () => {
  assert.deepEqual(targets(panel("web", "web"), ["db"], panel("api", "api", "db")), ["db"]);
  assert.deepEqual(targets(panel("web", "web"), ["db"], panel("db", "api", "db")), [], "paired side by side");
  assert.deepEqual(
    targets(panel("web", "web", "db-1"), ["db-2", "api"], panel("db-2", "db-2", "api")),
    ["api"],
    "the server is in sight already",
  );
});
