/**
 * The messages between historyUpgradeWorker and the thread that created it (createWorkerHistoryUpgradeRunner). Both
 * sides import this module; it imports only types, so the worker bundle loads nothing but the upgrade itself.
 */
import type { HistoryUpgradeOutcome, HistoryUpgradeProgress } from "./historyUpgradeProgress";

export interface HistoryUpgradeWorkerData {
  readonly filePath: string;
}

export interface HistoryUpgradeWorkerError {
  readonly name: string;
  readonly message: string;
  readonly stack?: string;
  /** The error's cause (a rolled-back upgrade's: the step's own error), described the same way. */
  readonly cause?: HistoryUpgradeWorkerError;
}

/** How many causes deep an error is described (a cause chain may loop back on itself). */
const MAX_CAUSE_DEPTH = 4;

/** An error as a worker message carries it, with its causes: the creating thread rebuilds it from this. */
export const describeWorkerError = (error: unknown, depth = 0): HistoryUpgradeWorkerError => {
  if (!(error instanceof Error)) return { name: "Error", message: String(error) };
  const described = { name: error.name, message: error.message, stack: error.stack };
  const { cause } = error as Error & { cause?: unknown };
  if (cause === undefined || depth >= MAX_CAUSE_DEPTH) return described;
  return { ...described, cause: describeWorkerError(cause, depth + 1) };
};

/** The error a described one stands for: its name, message, stack and causes. */
export const rebuildWorkerError = (described: HistoryUpgradeWorkerError): Error => {
  const error: Error & { cause?: unknown } = new Error(described.message);
  error.name = described.name;
  if (described.stack) error.stack = described.stack;
  if (described.cause) error.cause = rebuildWorkerError(described.cause);
  return error;
};

/** Messages from historyUpgradeWorker, in order: started, any progress, then done or failed. */
export type HistoryUpgradeWorkerMessage =
  | { readonly type: "started" }
  | { readonly type: "progress"; readonly progress: HistoryUpgradeProgress }
  | { readonly type: "done"; readonly outcome: HistoryUpgradeOutcome }
  | { readonly type: "failed"; readonly error: HistoryUpgradeWorkerError };
