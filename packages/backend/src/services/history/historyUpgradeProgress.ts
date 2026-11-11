import type { MigrationProgressPhase } from "./migrationJournal";
import type { ReadFileImageSupplementRepairResult } from "./readFileImageRepair";

/**
 * Progress of bringing an existing history database up to date at startup: the journaled history-v2 upgrade
 * (backup, backup check, steps, verify; rollback when a step fails), then the one-time read_file supplement repair.
 * Stages that have nothing to do report nothing. This module only describes progress (no database code), so the
 * startup step and the Electron main process can use it without loading SQLite.
 */
export type HistoryUpgradeStage = MigrationProgressPhase | "repair";

export interface HistoryUpgradeProgress {
  readonly stage: HistoryUpgradeStage;
  /** the upgrade step being applied (stage "step" only) */
  readonly stepId?: string;
  /** work done within the stage, in units the stage chooses; total 0 while unknown */
  readonly done: number;
  readonly total: number;
  /**
   * The work runs in a worker thread (set by the worker runner), so the thread that shows the progress stays free and
   * the user can quit meanwhile. Unset when the work runs in that thread itself: it cannot respond until the end.
   */
  readonly offThread?: boolean;
}

export interface HistoryUpgradeOutcome {
  readonly repair: ReadFileImageSupplementRepairResult;
}

/** Upgrades and repairs the database at `filePath`, reporting progress; rejects when that fails. */
export type HistoryUpgradeRunner = (
  filePath: string,
  onProgress: (progress: HistoryUpgradeProgress) => void,
) => Promise<HistoryUpgradeOutcome>;

/**
 * Expected share of the whole work per stage, in the order the stages run (step ids are HISTORY_V2_PLAN's, pinned by
 * spec). Taken from the desktop app's first start on a copy of a real 2.2 GB history (45.8 s in all): backup 3.0 s,
 * its check 1.1 s, steps 0 / 19.7 / 8.8 s (each with its commit), verify 6.6 s, read_file repair 6.6 s (10-13 s
 * when it starts on a cold disk cache: a little more than its share there).
 */
export const HISTORY_UPGRADE_STAGE_WEIGHTS: ReadonlyArray<readonly [key: string, weight: number]> = [
  ["backup", 7],
  ["backup-check", 3],
  ["step:add-session-revision-and-native-tables", 1],
  ["step:single-system-row-dense-positions", 40],
  ["step:mark-legacy-native-material", 18],
  ["verify", 14],
  ["repair", 17],
];

const stageKey = (progress: HistoryUpgradeProgress): string =>
  progress.stage === "step" ? `step:${progress.stepId ?? ""}` : progress.stage;

const STEP_KEYS = HISTORY_UPGRADE_STAGE_WEIGHTS.map(([key]) => key).filter((key) => key.startsWith("step:"));

/**
 * Shown from the moment the backup is recorded (a quit then resumes, it does not start over), and only while the work
 * runs off the thread that shows it: an upgrade in that thread keeps a quit from being handled until it ends.
 */
const QUIT_HINT = "If you quit GyShell now, the upgrade continues the next time GyShell starts.";

const describeStage = (progress: HistoryUpgradeProgress): string => {
  const hint = progress.offThread === true ? ` ${QUIT_HINT}` : "";
  switch (progress.stage) {
    case "backup":
      return "Backing up your conversation history before upgrading it.";
    case "backup-check":
      return "Checking the backup.";
    case "step": {
      const index = STEP_KEYS.indexOf(stageKey(progress));
      const position = index >= 0 ? ` (step ${index + 1} of ${STEP_KEYS.length})` : "";
      return `Upgrading conversation history${position}.${hint}`;
    }
    case "verify":
      return `Checking the upgraded conversation history.${hint}`;
    case "repair":
      return `Cleaning up duplicated images in stored conversations.${hint}`;
    case "rollback":
      return "The upgrade could not finish. Restoring your conversation history from the backup.";
  }
};

export interface HistoryUpgradeView {
  /** 0-99 while the work runs (finishing it is what reaches 100) */
  readonly percent: number;
  readonly message: string;
}

/**
 * Turns stage reports into one bar that never moves back. A stage counts as finished once a later stage reports; a
 * stage that never reports (nothing to do: no backup when resuming, steps finished before a restart, no upgrade or
 * no repair needed) is left out of the whole, so the bar fills over the work that actually runs. Rollback and
 * unknown stages change only the message.
 */
export class HistoryUpgradeProgressTracker {
  private current = -1;
  private fraction = 0;
  private readonly skipped = new Set<number>();
  private message = "Checking stored conversations.";
  private percent = 0;

  update(progress: HistoryUpgradeProgress): HistoryUpgradeView {
    this.message = describeStage(progress);
    const index = HISTORY_UPGRADE_STAGE_WEIGHTS.findIndex(([key]) => key === stageKey(progress));
    if (index >= 0 && index >= this.current) {
      if (index > this.current) {
        for (let skipped = this.current + 1; skipped < index; skipped += 1) this.skipped.add(skipped);
        this.current = index;
        this.fraction = 0;
      }
      const fraction = progress.total > 0 ? Math.min(1, Math.max(0, progress.done / progress.total)) : 0;
      this.fraction = Math.max(this.fraction, fraction);
      this.percent = Math.max(this.percent, this.computePercent());
    }
    return this.view();
  }

  view(): HistoryUpgradeView {
    return { percent: this.percent, message: this.message };
  }

  private computePercent(): number {
    let whole = 0;
    let done = 0;
    HISTORY_UPGRADE_STAGE_WEIGHTS.forEach(([, weight], index) => {
      if (this.skipped.has(index)) return;
      whole += weight;
      if (index < this.current) done += weight;
      else if (index === this.current) done += weight * this.fraction;
    });
    // (the small allowance keeps a share that is exactly whole, like 58 of 100, from flooring to one less)
    return whole > 0 ? Math.min(99, Math.floor((done * 100) / whole + 1e-9)) : 0;
  }
}
