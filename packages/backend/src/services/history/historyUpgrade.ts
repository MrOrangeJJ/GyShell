import { HistorySqliteStore } from "./HistorySqliteStore";
import type { HistoryUpgradeOutcome, HistoryUpgradeProgress } from "./historyUpgradeProgress";

/**
 * Brings the existing history database at `filePath` up to date, synchronously: opening it runs the journaled
 * history-v2 upgrade when needed, then the one-time read_file supplement repair runs. This is the slow part of
 * startup on a large history (about 40 s for 2.2 GB), so Electron runs it in a worker thread (historyUpgradeWorker)
 * to keep its windows responsive.
 *
 * Progress is advisory: a listener that throws is ignored, it never stops (or rolls back) the work.
 */
export function upgradeHistoryDatabase(
  filePath: string,
  onProgress?: (progress: HistoryUpgradeProgress) => void,
): HistoryUpgradeOutcome {
  const report = (progress: HistoryUpgradeProgress): void => {
    if (!onProgress) return;
    try {
      onProgress(progress);
    } catch {
      // advisory only
    }
  };
  const store = new HistorySqliteStore({
    filePath,
    onUpgradeProgress: ({ phase, stepId, done, total }) =>
      report(stepId === undefined ? { stage: phase, done, total } : { stage: phase, stepId, done, total }),
  });
  try {
    const repair = store.repairReadFileImageSupplementDuplicates({
      onProgress: (done, total) => report({ stage: "repair", done, total }),
    });
    return { repair };
  } finally {
    store.close();
  }
}
