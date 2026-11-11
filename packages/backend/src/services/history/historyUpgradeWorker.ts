/**
 * Worker thread entry: runs upgradeHistoryDatabase for workerData.filePath and reports to the thread that created
 * it (historyUpgradeWorkerProtocol has the messages). The SQLite work is synchronous; running it here keeps the
 * creating thread's event loop free.
 */
import { parentPort, workerData } from "node:worker_threads";
import { openBetterSqlite3Database } from "./betterSqlite3Runtime";
import { upgradeHistoryDatabase } from "./historyUpgrade";
import {
  describeWorkerError,
  type HistoryUpgradeWorkerData,
  type HistoryUpgradeWorkerMessage,
} from "./historyUpgradeWorkerProtocol";

const port = parentPort;
if (!port) throw new Error("historyUpgradeWorker runs only as a worker thread");
const post = (message: HistoryUpgradeWorkerMessage): void => port.postMessage(message);

// The code loaded; the native SQLite runtime must load in this thread too (an error thrown here, before "started",
// makes the creating thread do the upgrade itself). From "started" on, failures are the upgrade's own.
openBetterSqlite3Database(":memory:").close();
post({ type: "started" });
try {
  const { filePath } = workerData as HistoryUpgradeWorkerData;
  const outcome = upgradeHistoryDatabase(filePath, (progress) => post({ type: "progress", progress }));
  post({ type: "done", outcome });
} catch (error) {
  post({ type: "failed", error: describeWorkerError(error) });
}
