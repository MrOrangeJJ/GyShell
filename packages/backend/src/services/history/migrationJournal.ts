/**
 * Journaled, resumable, idempotent, rollback-safe schema migration runner (a crash at any point
 * leaves either the old data or the finished migration, and the next start resumes it).
 *
 * Protocol (synchronous; designed for better-sqlite3 transactions):
 *   1. version >= toVersion and journal not pending           -> up_to_date (no writes)
 *   2. no pending journal: take a backup, record its checksum  -> journal `backed_up`
 *      pending journal: verify the recorded backup checksum   -> resume
 *   3. each step runs in its own transaction together with the journal update that marks it complete, so a crash
 *      leaves either "step applied + recorded" or "nothing"; completed steps are never re-run
 *   4. verify() and the version write run in one final transaction -> version is advanced last
 *   5. any thrown error (not a crash) journals `rolling_back`, restores the backup, checks the restored checksum,
 *      journals `rolled_back` and rethrows MigrationRolledBackError
 *   6. a run that finds `rolling_back` (crash during restore), or an unfinished journal of a different migration,
 *      first completes that restore from the journal's own backup, then starts over
 *
 * Target contract: the journal and the version live in the same transactional store as the migrated data
 * (`transaction` must make step writes + writeJournal, and verify + writeVersion + writeJournal, atomic), while the
 * backup lives outside it. Pending journals refuse to resume against a missing/corrupted backup (fail closed).
 *
 * Progress: `onProgress` hears each phase as it starts (done 0 of total 0), then whatever the phase's work reports
 * through the reporter it is given; the rollback's three parts (checking the backup, restoring it, checking the
 * result) report as thirds of one whole. Progress is advisory: a sink that throws is ignored, it never fails a
 * migration.
 */

/** Work done so far within the current phase, in units the phase chooses (bytes, rows, sessions...). */
export type MigrationProgressReporter = (done: number, total: number) => void;

export type MigrationProgressPhase = "backup" | "backup-check" | "step" | "verify" | "rollback";

export interface MigrationProgress {
  readonly phase: MigrationProgressPhase;
  /** the step being applied (phase 'step' only) */
  readonly stepId?: string;
  readonly done: number;
  readonly total: number;
}

export interface MigrationRunOptions {
  onProgress?(progress: MigrationProgress): void;
}

export interface MigrationStep<Ctx> {
  /** stable unique id; recorded in the journal */
  readonly id: string;
  readonly description: string;
  apply(ctx: Ctx, report: MigrationProgressReporter): void;
}

export interface MigrationPlan<Ctx> {
  readonly migrationId: string;
  readonly fromVersion: number;
  readonly toVersion: number;
  readonly steps: ReadonlyArray<MigrationStep<Ctx>>;
  /** throws when the migrated data violates an invariant (runs inside the final transaction) */
  verify?(ctx: Ctx, report: MigrationProgressReporter): void;
}

export interface MigrationBackupRef {
  readonly ref: string;
  readonly checksum: string;
}

export type MigrationJournalStatus = "backed_up" | "applying" | "rolling_back" | "rolled_back" | "verified";

export interface MigrationJournalState {
  readonly v: 1;
  readonly migrationId: string;
  readonly fromVersion: number;
  readonly toVersion: number;
  readonly status: MigrationJournalStatus;
  readonly backup?: MigrationBackupRef;
  readonly completedSteps: readonly string[];
  readonly startedAt: number;
  readonly updatedAt: number;
  readonly error?: string;
}

export interface MigrationTarget<Ctx> {
  /** current schema version; callers map "missing" to the initial version */
  readVersion(): number;
  writeVersion(version: number): void;
  readJournal(): MigrationJournalState | null;
  writeJournal(state: MigrationJournalState): void;
  /**
   * checksum of the data the migration may touch, computed the way `like` was (a target may take its backups in
   * more than one way, each with its own kind of checksum); compared with `like.checksum` after a restore. One that
   * throws confirms nothing either: the restore is marked again, and the next start restores again. A check that
   * could not open the data may leave no connection to write that mark with; the rollback's error then says so
   */
  checksum(like?: MigrationBackupRef, report?: MigrationProgressReporter): string;
  backup(report?: MigrationProgressReporter): MigrationBackupRef;
  /**
   * checksum of the backup content (to detect a missing/corrupted backup before resuming or rolling back); null when
   * it is missing or unusable. A backup that cannot be read just then may throw that error instead: it may be intact
   */
  backupChecksum(ref: MigrationBackupRef, report?: MigrationProgressReporter): string | null;
  /**
   * replaces the data with the backup's. It throws only while the data is still as it was (nothing restored, the
   * mark still in place); once the data is replaced, a failure after that (opening it again) is left to checksum(),
   * which then opens it or throws why it cannot
   */
  restore(ref: MigrationBackupRef, report?: MigrationProgressReporter): void;
  /** atomic unit: if fn throws, every change inside it is discarded */
  transaction<T>(fn: () => T): T;
  /** read again for every step: a target may replace what it holds (its connection) in backup, checksum or restore */
  context(): Ctx;
  now?(): number;
}

export type MigrationOutcome =
  | { readonly status: "up_to_date"; readonly version: number }
  | {
      readonly status: "migrated";
      readonly version: number;
      readonly resumed: boolean;
      readonly appliedSteps: readonly string[];
      readonly backup: MigrationBackupRef;
    };

export class MigrationRolledBackError extends Error {
  constructor(
    message: string,
    readonly cause: unknown,
    readonly journal: MigrationJournalState,
  ) {
    super(message);
    this.name = "MigrationRolledBackError";
  }
}

export class MigrationIntegrityError extends Error {
  /**
   * the failure behind it, when one was thrown: what kept the backup or the restored data from being checked, the
   * restore from finishing, or its mark from being written
   */
  readonly cause?: unknown;

  constructor(message: string, cause?: unknown) {
    super(message);
    this.name = "MigrationIntegrityError";
    if (cause !== undefined) this.cause = cause;
  }
}

function assertPlan<Ctx>(plan: MigrationPlan<Ctx>): void {
  if (!(plan.toVersion > plan.fromVersion)) throw new Error("Migration plan must advance the version");
  const ids = new Set<string>();
  for (const step of plan.steps) {
    if (!step.id || ids.has(step.id)) throw new Error(`Migration step id must be unique and non-empty: ${step.id}`);
    ids.add(step.id);
  }
}

const describeError = (error: unknown): string => (error instanceof Error ? error.message : String(error));

const isPendingStatus = (status: MigrationJournalStatus): boolean => status === "backed_up" || status === "applying";

/** Starts a phase: announces it (0 of 0) and returns the reporter its work reports through. */
type PhaseStarter = (phase: MigrationProgressPhase, stepId?: string) => MigrationProgressReporter;

const createPhaseStarter = (options: MigrationRunOptions | undefined): PhaseStarter => {
  const sink = options?.onProgress;
  const send = (progress: MigrationProgress): void => {
    if (!sink) return;
    try {
      sink(progress);
    } catch {
      // progress is advisory: a failing listener must never fail (and roll back) the migration
    }
  };
  return (phase, stepId) => {
    const base = stepId === undefined ? { phase } : { phase, stepId };
    send({ ...base, done: 0, total: 0 });
    return (done, total) => send({ ...base, done, total });
  };
};

/** Units of each part of a phase that reports in parts (see partReporters). */
const PART_UNITS = 1000;

/**
 * Reporters for work done in `count` consecutive parts that each report in their own units (bytes, rows...): part
 * i's done of total fills the i-th of `count` equal shares of one whole, so the phase's report never moves back.
 */
const partReporters = (report: MigrationProgressReporter, count: number): MigrationProgressReporter[] =>
  Array.from({ length: count }, (_, part) => (done: number, total: number) => {
    const share = total > 0 ? Math.floor((Math.min(Math.max(done, 0), total) * PART_UNITS) / total) : 0;
    report(part * PART_UNITS + share, count * PART_UNITS);
  });

export function runJournaledMigration<Ctx>(
  target: MigrationTarget<Ctx>,
  plan: MigrationPlan<Ctx>,
  options?: MigrationRunOptions,
): MigrationOutcome {
  assertPlan(plan);
  const now = () => (target.now ? target.now() : Date.now());
  const startPhase = createPhaseStarter(options);
  let existingJournal = target.readJournal();
  // An interrupted rollback, or an unfinished migration with another id (e.g. the app was updated between a crash
  // and the next start), is first restored from its own backup: new steps must never run on half-migrated data.
  if (
    existingJournal &&
    (existingJournal.status === "rolling_back" ||
      (existingJournal.migrationId !== plan.migrationId && isPendingStatus(existingJournal.status)))
  ) {
    const reason =
      existingJournal.status === "rolling_back"
        ? (existingJournal.error ?? "interrupted rollback")
        : `unfinished migration superseded by ${plan.migrationId}`;
    existingJournal = finishRollback(target, existingJournal, reason, now, startPhase("rollback"));
  }
  const pendingJournal =
    existingJournal && existingJournal.migrationId === plan.migrationId && isPendingStatus(existingJournal.status)
      ? existingJournal
      : null;

  const version = target.readVersion();
  if (!pendingJournal && version >= plan.toVersion) return { status: "up_to_date", version };
  if (version !== plan.fromVersion) {
    throw new MigrationIntegrityError(
      `Migration ${plan.migrationId} expects version ${plan.fromVersion}, found ${version}`,
    );
  }

  let journal: MigrationJournalState;
  const resumed = pendingJournal !== null;
  if (pendingJournal) {
    const backup = pendingJournal.backup;
    const actual = backup ? target.backupChecksum(backup, startPhase("backup-check")) : null;
    if (!backup || actual !== backup.checksum) {
      throw new MigrationIntegrityError(
        `Migration ${plan.migrationId} cannot resume: backup ${backup?.ref ?? "(none)"} is missing or corrupted`,
      );
    }
    const knownSteps = new Set(plan.steps.map((step) => step.id));
    if (
      pendingJournal.fromVersion !== plan.fromVersion ||
      pendingJournal.toVersion !== plan.toVersion ||
      pendingJournal.completedSteps.some((id) => !knownSteps.has(id))
    ) {
      throw new MigrationIntegrityError(`Migration ${plan.migrationId} cannot resume: journal does not match the plan`);
    }
    journal = pendingJournal;
  } else {
    const backup = target.backup(startPhase("backup"));
    if (target.backupChecksum(backup, startPhase("backup-check")) !== backup.checksum) {
      throw new MigrationIntegrityError(`Migration ${plan.migrationId}: backup verification failed`);
    }
    const startedAt = now();
    journal = {
      v: 1,
      migrationId: plan.migrationId,
      fromVersion: plan.fromVersion,
      toVersion: plan.toVersion,
      status: "backed_up",
      backup,
      completedSteps: [],
      startedAt,
      updatedAt: startedAt,
    };
    target.writeJournal(journal);
  }

  const backup = journal.backup as MigrationBackupRef;
  const appliedSteps: string[] = [];
  try {
    for (const step of plan.steps) {
      if (journal.completedSteps.includes(step.id)) continue;
      const report = startPhase("step", step.id);
      journal = target.transaction(() => {
        step.apply(target.context(), report);
        const next: MigrationJournalState = {
          ...journal,
          status: "applying",
          completedSteps: [...journal.completedSteps, step.id],
          updatedAt: now(),
        };
        target.writeJournal(next);
        return next;
      });
      appliedSteps.push(step.id);
    }
    const reportVerify = startPhase("verify");
    journal = target.transaction(() => {
      plan.verify?.(target.context(), reportVerify);
      target.writeVersion(plan.toVersion);
      const next: MigrationJournalState = { ...journal, status: "verified", updatedAt: now() };
      target.writeJournal(next);
      return next;
    });
  } catch (error) {
    if (isMigrationCrash(error)) throw error;
    const rollingBack: MigrationJournalState = {
      ...journal,
      status: "rolling_back",
      updatedAt: now(),
      error: describeError(error),
    };
    target.writeJournal(rollingBack);
    const rolledBack = finishRollback(target, rollingBack, describeError(error), now, startPhase("rollback"));
    throw new MigrationRolledBackError(
      `Migration ${plan.migrationId} failed and was rolled back: ${describeError(error)}`,
      error,
      rolledBack,
    );
  }
  return { status: "migrated", version: plan.toVersion, resumed, appliedSteps, backup };
}

function finishRollback<Ctx>(
  target: MigrationTarget<Ctx>,
  journal: MigrationJournalState,
  reason: string,
  now: () => number,
  report: MigrationProgressReporter,
): MigrationJournalState {
  const backup = journal.backup;
  // the rollback reports as one phase: checking the backup, restoring it, then checking the result, a third each
  const [reportCheck, reportRestore, reportRestored] = partReporters(report, 3);
  let backupChecksum: string | null = null;
  if (backup) {
    try {
      backupChecksum = target.backupChecksum(backup, reportCheck);
    } catch (error) {
      if (isMigrationCrash(error)) throw error;
      // the backup could not be read just then (a target reports such a failure as itself: the backup may well be
      // intact). Nothing has been restored: the data stays as it is, marked or still pending, and the next start
      // tries the rollback again; the error says so and why it rolls back
      throw new MigrationIntegrityError(
        `Migration ${journal.migrationId}: cannot roll back now, backup ${backup.ref} could not be checked ` +
          `(${describeError(error)}); the rollback is retried on the next start. ` +
          `It is being rolled back because: ${reason}`,
        error,
      );
    }
  }
  if (!backup || backupChecksum !== backup.checksum) {
    throw new MigrationIntegrityError(
      `Migration ${journal.migrationId}: cannot roll back, backup ${backup?.ref ?? "(none)"} is missing or corrupted`,
    );
  }
  try {
    target.restore(backup, reportRestore);
  } catch (error) {
    if (isMigrationCrash(error)) throw error;
    // (a full disk, a read error, another program holding the data). A restore throws only before it replaces the
    // data (see MigrationTarget.restore): the data is as it was, still marked or pending, and the next start tries
    // the rollback again
    throw new MigrationIntegrityError(
      `Migration ${journal.migrationId}: cannot roll back now, restoring backup ${backup.ref} did not finish ` +
        `(${describeError(error)}); the rollback is retried on the next start. ` +
        `It is being rolled back because: ${reason}`,
      error,
    );
  }
  let restoredChecksum: string;
  let checkError: unknown;
  try {
    restoredChecksum = target.checksum(backup, reportRestored);
  } catch (error) {
    if (isMigrationCrash(error)) throw error;
    // a check that could not run (the restored data could not be read just then) is no confirmation either
    checkError = error;
    restoredChecksum = `the check failed: ${describeError(error)}`;
  }
  if (restoredChecksum !== backup.checksum) {
    const unconfirmed =
      `Migration ${journal.migrationId}: the restored data could not be confirmed to match backup ${backup.ref} ` +
      `(${restoredChecksum})`;
    try {
      // Re-assert the marker: when the journal lives inside the backed-up store, restore() has just reverted it to
      // its pre-migration value, and the next start must retry the restore instead of treating this data as a
      // baseline. The error stays the reason it rolled back: a retry that cannot confirm the restore adds nothing.
      target.writeJournal({ ...journal, status: "rolling_back", updatedAt: now(), error: reason });
    } catch (markError) {
      if (isMigrationCrash(markError)) throw markError;
      // (e.g. a check that could not open the restored data again left no connection to write with): the error says
      // so, with the check's own failure as its cause when there was one
      throw new MigrationIntegrityError(
        `${unconfirmed}, and the mark to restore it again could not be written (${describeError(markError)}). ` +
          `It was rolled back because: ${reason}`,
        checkError ?? markError,
      );
    }
    // the check may also have been impossible just then (the target says why in its checksum, or threw); either way
    // the data is not known to be the backup's, and the next start restores it again
    throw new MigrationIntegrityError(
      `${unconfirmed}; the restore is retried on the next start. It was rolled back because: ${reason}`,
      checkError,
    );
  }
  const rolledBack: MigrationJournalState = {
    ...journal,
    status: "rolled_back",
    completedSteps: [],
    updatedAt: now(),
    error: reason,
  };
  target.writeJournal(rolledBack);
  return rolledBack;
}

/**
 * Test hook: an error carrying this marker simulates a process crash. The runner does not roll back (a dead process
 * cannot), leaving the persisted state exactly as a crash would.
 */
export const MIGRATION_CRASH_MARKER = Symbol.for("gyshell.migration.crash");

export function isMigrationCrash(error: unknown): boolean {
  return Boolean(error && typeof error === "object" && (error as any)[MIGRATION_CRASH_MARKER] === true);
}

export function createMigrationCrash(message = "simulated crash"): Error {
  const error = new Error(message);
  (error as any)[MIGRATION_CRASH_MARKER] = true;
  return error;
}
