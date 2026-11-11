import type { Worker, WorkerOptions } from "node:worker_threads";
import type { HistoryUpgradeOutcome, HistoryUpgradeRunner } from "./historyUpgradeProgress";
import {
  rebuildWorkerError,
  type HistoryUpgradeWorkerData,
  type HistoryUpgradeWorkerMessage,
} from "./historyUpgradeWorkerProtocol";

/** Creates the historyUpgradeWorker thread (Electron: the electron-vite `?nodeWorker` import of it). */
export type HistoryUpgradeWorkerFactory = (options: WorkerOptions) => Worker;

/**
 * A HistoryUpgradeRunner that runs the upgrade in a worker thread, so that the calling thread (Electron's main
 * process: windows, IPC, the progress overlay) stays responsive meanwhile. The upgrade's own failure (rolled back,
 * refused) rejects with its name, message, stack and causes. A worker that fails before it starts the
 * upgrade (it cannot be created, or cannot load its code) is replaced by `fallback` (the upgrade in this thread, as
 * before); a worker that stops after it started rejects: the journal makes the next start resume where it stopped.
 */
export function createWorkerHistoryUpgradeRunner(
  createWorker: HistoryUpgradeWorkerFactory,
  fallback: HistoryUpgradeRunner,
): HistoryUpgradeRunner {
  return (filePath, onProgress) =>
    new Promise<HistoryUpgradeOutcome>((resolve, reject) => {
      let started = false;
      let settled = false;
      const settle = (finish: () => void): void => {
        if (settled) return;
        settled = true;
        finish();
      };
      const runFallback = (reason: unknown): void =>
        settle(() => {
          console.warn(
            "[HistoryUpgrade] The upgrade worker could not start; upgrading in the main thread instead:",
            reason,
          );
          // a fallback that throws instead of rejecting rejects too (never from inside a worker event handler)
          Promise.resolve()
            .then(() => fallback(filePath, onProgress))
            .then(resolve, reject);
        });
      const workerData: HistoryUpgradeWorkerData = { filePath };
      let worker: Worker;
      try {
        worker = createWorker({ workerData });
      } catch (error) {
        runFallback(error);
        return;
      }
      worker.on("message", (message: HistoryUpgradeWorkerMessage) => {
        if (settled) return;
        switch (message.type) {
          case "started":
            started = true;
            return;
          case "progress":
            try {
              // this thread stays free while the worker works (the fallback's progress has no such mark)
              onProgress({ ...message.progress, offThread: true });
            } catch {
              // advisory only
            }
            return;
          case "done":
            settle(() => resolve(message.outcome));
            return;
          case "failed":
            settle(() => reject(rebuildWorkerError(message.error)));
            return;
        }
      });
      worker.on("error", (error) => {
        if (!started) runFallback(error);
        else settle(() => reject(error));
      });
      worker.on("exit", (code) => {
        if (settled) return;
        if (!started) runFallback(new Error(`worker exited with code ${code} before it started`));
        else {
          settle(() =>
            reject(new Error(`The conversation history upgrade stopped unexpectedly (worker exit code ${code}).`)),
          );
        }
      });
    });
}
