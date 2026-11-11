import assert from "node:assert/strict";
import { digestOf } from "../model/canonical";
import {
  MigrationIntegrityError,
  MigrationRolledBackError,
  createMigrationCrash,
  isMigrationCrash,
  runJournaledMigration,
  type MigrationBackupRef,
  type MigrationJournalState,
  type MigrationOutcome,
  type MigrationPlan,
  type MigrationProgress,
  type MigrationProgressReporter,
  type MigrationTarget,
} from "./migrationJournal";

/**
 * Crash-injection harness: a crash is injected before every durable operation of a migration run (and of a second
 * run after the first crash), then the store is "restarted" and the migration is run to the end. The in-memory target
 * models the SQLite contract: a transaction is discarded unless its commit is reached; backups/restores are atomic
 * file-level operations outside transactions. Two layouts are covered: journal stored inside the backed-up data
 * (history_meta in the same database) and journal stored outside it.
 */

const runCase = (name: string, fn: () => void): void => {
  fn();
  console.log(`PASS ${name}`);
};

type Row = Record<string, any>;
interface Store {
  version: number;
  rows: Record<string, Row>;
  applied: string[];
  journal: MigrationJournalState | null;
}
interface Ctx {
  rowIds(): string[];
  read(id: string): Row;
  write(id: string, row: Row): void;
  markApplied(stepId: string): void;
}

const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;
const dataDigest = (store: Store) => digestOf({ version: store.version, rows: store.rows, applied: store.applied });

class MemoryMigrationTarget implements MigrationTarget<Ctx> {
  store: Store;
  readonly backups = new Map<string, Store>();
  ops: string[] = [];
  crashAt: number | null = null;
  restoreFault = false;
  /** thrown by checksum(): the check of a restore cannot read the data just then */
  checkFault: Error | null = null;
  /** thrown by backupChecksum() once `backupCheckFaultSkip` calls have passed: the backup cannot be read just then */
  backupCheckFault: Error | null = null;
  backupCheckFaultSkip = 0;
  /** thrown by restore() before it replaces anything: the restore cannot finish (a full disk) */
  restoreError: Error | null = null;
  /** an error for writeJournal() to throw for this state, if any: the journal cannot be written just then */
  writeJournalFault: ((state: MigrationJournalState) => Error | null) | null = null;
  private working: Store | null = null;
  private backupCounter = 0;
  private clock = 0;

  constructor(
    initial: Store,
    readonly journalInBackup: boolean,
  ) {
    this.store = clone(initial);
  }

  /** a new process: op counter reset, optional crash point */
  restart(crashAt: number | null = null): this {
    assert.equal(this.working, null, "no transaction may survive a restart");
    this.ops = [];
    this.crashAt = crashAt;
    return this;
  }

  private tick(op: string): void {
    this.ops.push(op);
    if (this.crashAt !== null && this.ops.length === this.crashAt) {
      throw createMigrationCrash(`crash before #${this.ops.length} ${op}`);
    }
  }

  private get current(): Store {
    return this.working ?? this.store;
  }

  readVersion(): number {
    return this.current.version;
  }
  writeVersion(version: number): void {
    if (!this.working) throw new Error("writeVersion outside a transaction");
    this.tick("writeVersion");
    this.working.version = version;
  }
  readJournal(): MigrationJournalState | null {
    return this.current.journal ? clone(this.current.journal) : null;
  }
  writeJournal(state: MigrationJournalState): void {
    this.tick(`journal:${state.status}`);
    const fault = this.writeJournalFault?.(state);
    if (fault) throw fault;
    this.current.journal = clone(state);
  }
  /** the `like` argument of every checksum() call */
  readonly checksumLike: Array<MigrationBackupRef | undefined> = [];
  checksum(like?: MigrationBackupRef, report?: MigrationProgressReporter): string {
    this.checksumLike.push(like);
    if (this.checkFault) throw this.checkFault;
    report?.(1, 1);
    return dataDigest(this.current);
  }
  backup(report?: MigrationProgressReporter): MigrationBackupRef {
    if (this.working) throw new Error("backup inside a transaction (VACUUM INTO cannot run there)");
    this.tick("backup");
    report?.(1, 1);
    this.backupCounter += 1;
    const ref = `bak-${this.backupCounter}`;
    this.backups.set(ref, clone(this.store));
    return { ref, checksum: dataDigest(this.store) };
  }
  backupChecksum(ref: MigrationBackupRef, report?: MigrationProgressReporter): string | null {
    if (this.backupCheckFault) {
      if (this.backupCheckFaultSkip > 0) this.backupCheckFaultSkip -= 1;
      else throw this.backupCheckFault;
    }
    report?.(1, 1);
    const stored = this.backups.get(ref.ref);
    return stored ? dataDigest(stored) : null;
  }
  restore(ref: MigrationBackupRef, report?: MigrationProgressReporter): void {
    if (this.working) throw new Error("restore inside a transaction");
    this.tick("restore");
    if (this.restoreError) throw this.restoreError;
    report?.(1, 1);
    const stored = this.backups.get(ref.ref);
    if (!stored) throw new Error(`backup ${ref.ref} missing`);
    const restored = clone(stored);
    if (!this.journalInBackup) restored.journal = this.store.journal;
    if (this.restoreFault) restored.rows.__fault = { broken: true };
    this.store = restored;
  }
  transaction<T>(fn: () => T): T {
    if (this.working) throw new Error("nested transaction");
    this.working = clone(this.store);
    try {
      const result = fn();
      this.tick("commit");
      this.store = this.working;
      return result;
    } finally {
      this.working = null;
    }
  }
  context(): Ctx {
    const guard = () => {
      if (!this.working) throw new Error("step write outside a transaction");
      return this.working;
    };
    return {
      rowIds: () => Object.keys(this.current.rows).sort(),
      read: (id) => this.current.rows[id],
      write: (id, row) => {
        const working = guard();
        this.tick("data");
        working.rows[id] = row;
      },
      markApplied: (stepId) => {
        const working = guard();
        this.tick("data");
        working.applied.push(stepId);
      },
    };
  }
  now(): number {
    this.clock += 1;
    return this.clock;
  }
}

const INITIAL: Store = {
  version: 1,
  rows: {
    r1: { text: "hello 1" },
    r2: { text: "hello 2", extra: [1, 2] },
    r3: { text: "工具 3" },
    r4: { text: "" },
  },
  applied: [],
  journal: null,
};

interface PlanOptions {
  id?: string;
  failS3?: "always" | "once" | "never";
  failVerify?: boolean;
  stepPrefix?: string;
}

const makePlan = (options: PlanOptions = {}): MigrationPlan<Ctx> => {
  const prefix = options.stepPrefix ?? "s";
  let s3Failures = 0;
  return {
    migrationId: options.id ?? "history-v2",
    fromVersion: 1,
    toVersion: 2,
    steps: [
      {
        id: `${prefix}1`,
        description: "add meta object",
        apply: (ctx) => {
          for (const id of ctx.rowIds()) ctx.write(id, { ...ctx.read(id), meta: {} });
          ctx.markApplied(`${prefix}1`);
        },
      },
      {
        id: `${prefix}2`,
        description: "rename text -> content (not re-runnable: detects double application)",
        apply: (ctx) => {
          for (const id of ctx.rowIds()) {
            const row = ctx.read(id);
            if (!("text" in row)) throw new Error(`${prefix}2 applied twice to ${id}`);
            const { text, ...rest } = row;
            ctx.write(id, { ...rest, content: text });
          }
          ctx.markApplied(`${prefix}2`);
        },
      },
      {
        id: `${prefix}3`,
        description: "backfill meta.v",
        apply: (ctx) => {
          const ids = ctx.rowIds();
          ctx.write(ids[0], { ...ctx.read(ids[0]), meta: { ...ctx.read(ids[0]).meta, v: 2 } });
          const fail = options.failS3 === "always" || (options.failS3 === "once" && s3Failures === 0);
          if (fail) {
            s3Failures += 1;
            throw new Error(`${prefix}3 boom`);
          }
          for (const id of ids.slice(1)) ctx.write(id, { ...ctx.read(id), meta: { ...ctx.read(id).meta, v: 2 } });
          ctx.markApplied(`${prefix}3`);
        },
      },
    ],
    verify: (ctx) => {
      if (options.failVerify) throw new Error("verify rejected");
      for (const id of ctx.rowIds()) {
        const row = ctx.read(id);
        if (typeof row.content !== "string" || "text" in row || row.meta?.v !== 2)
          throw new Error(`row ${id} not migrated`);
      }
    },
  };
};

const cleanFinal = (journalInBackup: boolean, options: PlanOptions = {}) => {
  const target = new MemoryMigrationTarget(INITIAL, journalInBackup).restart();
  const outcome = runJournaledMigration(target, makePlan(options));
  assert.equal(outcome.status, "migrated");
  return { target, opCount: target.ops.length, data: dataDigest(target.store) };
};

/** Invariants that must hold for the durable state at any crash point. */
const checkDurableInvariants = (store: Store, plan: MigrationPlan<Ctx>, context: string): void => {
  const journal = store.journal;
  if (store.version === plan.toVersion) {
    assert.equal(journal?.status, "verified", `${context}: version advanced before the journal was verified`);
    assert.deepEqual(
      store.applied,
      plan.steps.map((step) => step.id),
      `${context}: version advanced before all steps`,
    );
  }
  if (
    journal &&
    journal.migrationId === plan.migrationId &&
    (journal.status === "backed_up" || journal.status === "applying")
  ) {
    assert.deepEqual(store.applied, journal.completedSteps, `${context}: step data and journal diverged`);
  }
  if (!journal || journal.status === "rolled_back") {
    if (store.version === plan.fromVersion)
      assert.deepEqual(store.applied, [], `${context}: partial data without a pending journal`);
  }
};

const expectCrash = (fn: () => unknown, context: string): void => {
  try {
    fn();
  } catch (error) {
    assert.ok(isMigrationCrash(error), `${context}: expected a simulated crash, got ${String(error)}`);
    return;
  }
  assert.fail(`${context}: crash point was not reached`);
};

const LAYOUTS = [true, false] as const;
const summary: string[] = [];

for (const journalInBackup of LAYOUTS) {
  const layout = journalInBackup ? "journal-in-backup" : "journal-outside-backup";

  runCase(`[${layout}] clean run: migrates, then is up to date with zero writes`, () => {
    const { target, opCount } = cleanFinal(journalInBackup);
    assert.equal(target.store.version, 2);
    assert.equal(target.store.journal?.status, "verified");
    assert.deepEqual(target.store.applied, ["s1", "s2", "s3"]);
    assert.deepEqual(target.store.rows.r2, { extra: [1, 2], meta: { v: 2 }, content: "hello 2" });
    assert.ok(opCount > 10);
    target.restart();
    assert.deepEqual(runJournaledMigration(target, makePlan()), { status: "up_to_date", version: 2 });
    assert.deepEqual(target.ops, []);
  });

  runCase(`[${layout}] crash before every durable op, restart, finish: identical result, steps applied once`, () => {
    const clean = cleanFinal(journalInBackup);
    let resumedRuns = 0;
    for (let k = 1; k <= clean.opCount; k += 1) {
      const plan = makePlan();
      const target = new MemoryMigrationTarget(INITIAL, journalInBackup);
      expectCrash(() => runJournaledMigration(target.restart(k), plan), `k=${k}`);
      checkDurableInvariants(target.store, plan, `k=${k}`);
      const outcome = runJournaledMigration(target.restart(), plan) as Extract<
        MigrationOutcome,
        { status: "migrated" }
      >;
      assert.equal(outcome.status, "migrated", `k=${k}`);
      if (outcome.resumed) resumedRuns += 1;
      assert.equal(dataDigest(target.store), clean.data, `k=${k}: final data differs from a clean run`);
      assert.deepEqual(target.store.applied, ["s1", "s2", "s3"], `k=${k}`);
      assert.equal(target.store.journal?.status, "verified");
      assert.deepEqual(runJournaledMigration(target.restart(), plan), { status: "up_to_date", version: 2 });
    }
    assert.ok(resumedRuns > 0, "some crash points must exercise resume");
    summary.push(`${layout}: single-crash points=${clean.opCount} resumed=${resumedRuns}`);
  });

  runCase(`[${layout}] two consecutive crashes at every pair of points, then finish`, () => {
    const clean = cleanFinal(journalInBackup);
    let pairs = 0;
    for (let k1 = 1; k1 <= clean.opCount; k1 += 1) {
      for (let k2 = 1; k2 <= clean.opCount; k2 += 1) {
        const plan = makePlan();
        const target = new MemoryMigrationTarget(INITIAL, journalInBackup);
        expectCrash(() => runJournaledMigration(target.restart(k1), plan), `k1=${k1}`);
        let crashedTwice = true;
        try {
          runJournaledMigration(target.restart(k2), plan);
          crashedTwice = false;
        } catch (error) {
          assert.ok(isMigrationCrash(error), `k1=${k1} k2=${k2}: ${String(error)}`);
        }
        checkDurableInvariants(target.store, plan, `k1=${k1} k2=${k2}`);
        if (crashedTwice) {
          const outcome = runJournaledMigration(target.restart(), plan);
          assert.equal(outcome.status, "migrated", `k1=${k1} k2=${k2}`);
          pairs += 1;
        }
        assert.equal(dataDigest(target.store), clean.data, `k1=${k1} k2=${k2}`);
        assert.deepEqual(target.store.applied, ["s1", "s2", "s3"]);
      }
    }
    assert.ok(pairs > 0);
    summary.push(`${layout}: double-crash pairs=${pairs}`);
  });

  for (const failure of ["step", "verify"] as const) {
    const failOptions: PlanOptions = failure === "step" ? { failS3: "always" } : { failVerify: true };

    runCase(`[${layout}] deterministic ${failure} failure rolls back to the exact original data`, () => {
      const target = new MemoryMigrationTarget(INITIAL, journalInBackup).restart();
      assert.throws(
        () => runJournaledMigration(target, makePlan(failOptions)),
        (error: unknown) => error instanceof MigrationRolledBackError && error.journal.status === "rolled_back",
      );
      assert.equal(dataDigest(target.store), dataDigest(INITIAL));
      assert.equal(target.store.journal?.status, "rolled_back");
      assert.deepEqual(target.store.journal?.completedSteps, []);
      assert.match(target.store.journal?.error ?? "", failure === "step" ? /s3 boom/ : /verify rejected/);
    });

    runCase(
      `[${layout}] crash at every point of a failing ${failure} run, restart: rolled back again, data original`,
      () => {
        const probe = new MemoryMigrationTarget(INITIAL, journalInBackup).restart();
        assert.throws(() => runJournaledMigration(probe, makePlan(failOptions)), MigrationRolledBackError);
        const opCount = probe.ops.length;
        for (let k = 1; k <= opCount; k += 1) {
          const plan = makePlan(failOptions);
          const target = new MemoryMigrationTarget(INITIAL, journalInBackup);
          expectCrash(() => runJournaledMigration(target.restart(k), plan), `k=${k}`);
          checkDurableInvariants(target.store, plan, `k=${k}`);
          assert.throws(() => runJournaledMigration(target.restart(), plan), MigrationRolledBackError, `k=${k}`);
          assert.equal(dataDigest(target.store), dataDigest(INITIAL), `k=${k}: data not restored`);
          assert.equal(target.store.journal?.status, "rolled_back");
        }
        summary.push(`${layout}: failing-${failure} crash points=${opCount}`);
      },
    );
  }

  runCase(`[${layout}] transient failure + crash anywhere in that run: later starts migrate cleanly`, () => {
    const clean = cleanFinal(journalInBackup);
    const probe = new MemoryMigrationTarget(INITIAL, journalInBackup).restart();
    assert.throws(() => runJournaledMigration(probe, makePlan({ failS3: "always" })), MigrationRolledBackError);
    for (let k = 1; k <= probe.ops.length; k += 1) {
      const plan = makePlan({ failS3: "once" });
      const target = new MemoryMigrationTarget(INITIAL, journalInBackup);
      expectCrash(() => runJournaledMigration(target.restart(k), plan), `k=${k}`);
      checkDurableInvariants(target.store, plan, `k=${k}`);
      // the transient failure fires on the first s3 call, which may be in this run or a later one
      let rollbacks = 0;
      let outcome: MigrationOutcome | null = null;
      for (let start = 0; start < 3 && !outcome; start += 1) {
        try {
          outcome = runJournaledMigration(target.restart(), plan);
        } catch (error) {
          assert.ok(error instanceof MigrationRolledBackError, `k=${k}: ${String(error)}`);
          assert.equal(dataDigest(target.store), dataDigest(INITIAL), `k=${k}: rollback incomplete`);
          rollbacks += 1;
        }
      }
      assert.equal(outcome?.status, "migrated", `k=${k}`);
      assert.ok(rollbacks <= 1, `k=${k}: ${rollbacks} rollbacks`);
      assert.equal(dataDigest(target.store), clean.data, `k=${k}`);
    }
  });

  runCase(`[${layout}] unfinished migration of another id is rolled back before a new migration runs`, () => {
    const clean = cleanFinal(journalInBackup, { id: "history-v2b", stepPrefix: "b" });
    const target = new MemoryMigrationTarget(INITIAL, journalInBackup);
    // crash plan A after its second step committed
    const crashPoint = (() => {
      const probe = new MemoryMigrationTarget(INITIAL, journalInBackup).restart();
      runJournaledMigration(probe, makePlan());
      const commits = probe.ops.map((op, index) => (op === "commit" ? index + 1 : -1)).filter((index) => index > 0);
      return commits[1] + 1;
    })();
    expectCrash(() => runJournaledMigration(target.restart(crashPoint), makePlan()), "plan A");
    assert.deepEqual(target.store.applied, ["s1", "s2"]);
    const outcome = runJournaledMigration(target.restart(), makePlan({ id: "history-v2b", stepPrefix: "b" }));
    assert.equal(outcome.status, "migrated");
    assert.equal(dataDigest(target.store), clean.data);
    assert.deepEqual(target.store.applied, ["b1", "b2", "b3"]);
  });

  runCase(`[${layout}] resume refuses a missing or corrupted backup and writes nothing (fail closed)`, () => {
    for (const damage of ["missing", "corrupted"] as const) {
      const target = new MemoryMigrationTarget(INITIAL, journalInBackup);
      expectCrash(() => runJournaledMigration(target.restart(8), makePlan()), damage);
      const ref = target.store.journal?.backup?.ref as string;
      assert.ok(ref);
      if (damage === "missing") target.backups.delete(ref);
      else (target.backups.get(ref) as Store).rows.r1 = { text: "tampered" };
      const before = clone(target.store);
      target.restart();
      assert.throws(() => runJournaledMigration(target, makePlan()), MigrationIntegrityError);
      assert.deepEqual(target.ops, []);
      assert.deepEqual(target.store, before);
    }
  });

  runCase(
    `[${layout}] a restore that does not reproduce the backup is an integrity error; a later run completes it`,
    () => {
      const target = new MemoryMigrationTarget(INITIAL, journalInBackup).restart();
      target.restoreFault = true;
      // it says what could not be confirmed, that the next start restores again, and why the upgrade was rolled back
      const ref = () => target.store.journal?.backup?.ref ?? "(none)";
      assert.throws(
        () => runJournaledMigration(target, makePlan({ failS3: "always" })),
        (error: unknown) =>
          error instanceof MigrationIntegrityError &&
          error.message.includes(`could not be confirmed to match backup ${ref()} (`) &&
          error.message.endsWith("the restore is retried on the next start. It was rolled back because: s3 boom"),
      );
      // both layouts keep a durable rolling_back marker (journal-in-backup: re-asserted after restore reverted it)
      assert.equal(target.store.journal?.status, "rolling_back");
      assert.equal(target.store.journal?.error, "s3 boom", "the marker keeps the reason it rolled back");
      // a next start that cannot confirm the restore either says the same: the reason does not grow with each retry
      assert.throws(
        () => runJournaledMigration(target.restart(), makePlan({ failS3: "always" })),
        (error: unknown) =>
          error instanceof MigrationIntegrityError &&
          error.message.endsWith("It was rolled back because: s3 boom") &&
          error.cause === undefined,
      );
      assert.equal(target.store.journal?.error, "s3 boom", "still only the reason");
      target.restoreFault = false;
      assert.throws(
        () => runJournaledMigration(target.restart(), makePlan({ failS3: "always" })),
        MigrationRolledBackError,
      );
      assert.equal(dataDigest(target.store), dataDigest(INITIAL));
    },
  );

  runCase(`[${layout}] a restore whose check cannot run stays marked; a later run completes it`, () => {
    const target = new MemoryMigrationTarget(INITIAL, journalInBackup).restart();
    const readError = Object.assign(new Error("EIO: i/o error, read"), { code: "EIO" });
    target.checkFault = readError;
    const ref = () => target.store.journal?.backup?.ref ?? "(none)";
    assert.throws(
      () => runJournaledMigration(target, makePlan({ failS3: "always" })),
      (error: unknown) =>
        error instanceof MigrationIntegrityError &&
        error.cause === readError &&
        error.message.includes(`match backup ${ref()} (the check failed: EIO: i/o error, read)`) &&
        error.message.endsWith("the restore is retried on the next start. It was rolled back because: s3 boom"),
    );
    // journal-in-backup: the restore had put the journal back to its value before the backup; the marker is written
    // again, so the next start restores again instead of taking the data as it is (and dropping the backup)
    assert.equal(target.store.journal?.status, "rolling_back");
    assert.equal(target.store.journal?.error, "s3 boom");
    assert.ok(target.backups.has(ref()), "the backup is still recorded");
    assert.equal(dataDigest(target.store), dataDigest(INITIAL), "the restore itself happened");
    target.checkFault = null;
    assert.throws(
      () => runJournaledMigration(target.restart(), makePlan({ failS3: "always" })),
      MigrationRolledBackError,
    );
    assert.equal(dataDigest(target.store), dataDigest(INITIAL));
    assert.equal(target.store.journal?.status, "rolled_back");
  });

  runCase(`[${layout}] a backup unreadable when the rollback starts: it says why; a later run completes it`, () => {
    const target = new MemoryMigrationTarget(INITIAL, journalInBackup).restart();
    const readError = Object.assign(new Error("EIO: i/o error, read"), { code: "EIO" });
    // the new backup's own check reads it; the rollback's check of it cannot
    target.backupCheckFault = readError;
    target.backupCheckFaultSkip = 1;
    const ref = () => target.store.journal?.backup?.ref ?? "(none)";
    const cannotRollBackNow = (error: unknown) =>
      error instanceof MigrationIntegrityError &&
      error.cause === readError &&
      error.message.includes(`cannot roll back now, backup ${ref()} could not be checked (EIO: i/o error, read)`) &&
      error.message.endsWith("the rollback is retried on the next start. It is being rolled back because: s3 boom");
    assert.throws(() => runJournaledMigration(target, makePlan({ failS3: "always" })), cannotRollBackNow);
    // nothing was restored: the steps' changes stay, under the marker written before the rollback, with its backup
    assert.ok(!target.ops.includes("restore"), "nothing restored");
    assert.notEqual(dataDigest(target.store), dataDigest(INITIAL), "still half-upgraded");
    assert.equal(target.store.journal?.status, "rolling_back");
    assert.equal(target.store.journal?.error, "s3 boom");
    assert.ok(target.backups.has(ref()), "the backup is still recorded");
    // a next start that still cannot read it says the same, and changes nothing
    const marked = clone(target.store);
    assert.throws(() => runJournaledMigration(target.restart(), makePlan({ failS3: "always" })), cannotRollBackNow);
    assert.deepEqual(target.ops, []);
    assert.deepEqual(target.store, marked);
    target.backupCheckFault = null;
    assert.throws(
      () => runJournaledMigration(target.restart(), makePlan({ failS3: "always" })),
      MigrationRolledBackError,
    );
    assert.equal(dataDigest(target.store), dataDigest(INITIAL));
    assert.equal(target.store.journal?.status, "rolled_back");
  });

  runCase(`[${layout}] a restore that cannot finish says why, the data stays marked; a later run completes it`, () => {
    const target = new MemoryMigrationTarget(INITIAL, journalInBackup).restart();
    const noSpace = Object.assign(new Error("ENOSPC: no space left on device, write"), { code: "ENOSPC" });
    target.restoreError = noSpace;
    const ref = () => target.store.journal?.backup?.ref ?? "(none)";
    const restoreDidNotFinish = (error: unknown) =>
      error instanceof MigrationIntegrityError &&
      error.cause === noSpace &&
      error.message.includes(`restoring backup ${ref()} did not finish (ENOSPC: no space left on device, write)`) &&
      error.message.endsWith("the rollback is retried on the next start. It is being rolled back because: s3 boom");
    assert.throws(() => runJournaledMigration(target, makePlan({ failS3: "always" })), restoreDidNotFinish);
    assert.notEqual(dataDigest(target.store), dataDigest(INITIAL), "still half-upgraded");
    assert.equal(target.store.journal?.status, "rolling_back");
    assert.equal(target.store.journal?.error, "s3 boom");
    assert.ok(target.backups.has(ref()), "the backup is still recorded");
    // a next start that cannot restore either says the same, and changes nothing
    const marked = clone(target.store);
    assert.throws(() => runJournaledMigration(target.restart(), makePlan({ failS3: "always" })), restoreDidNotFinish);
    assert.deepEqual(target.store, marked);
    target.restoreError = null;
    assert.throws(
      () => runJournaledMigration(target.restart(), makePlan({ failS3: "always" })),
      MigrationRolledBackError,
    );
    assert.equal(dataDigest(target.store), dataDigest(INITIAL));
    assert.equal(target.store.journal?.status, "rolled_back");
  });

  runCase(`[${layout}] an unconfirmed restore whose mark cannot be written: it says so, with the cause`, () => {
    for (const checkFails of [true, false]) {
      const label = checkFails ? "the check cannot run" : "the check finds other data";
      const target = new MemoryMigrationTarget(INITIAL, journalInBackup).restart();
      const readError = Object.assign(new Error("EIO: i/o error, read"), { code: "EIO" });
      const closed = new TypeError("The database connection is not open");
      if (checkFails) target.checkFault = readError;
      else target.restoreFault = true;
      // the mark written again after the restore fails (a target left with no connection to write with)
      target.writeJournalFault = (state) =>
        state.status === "rolling_back" && target.ops.includes("restore") ? closed : null;
      let thrown: unknown = null;
      try {
        runJournaledMigration(target, makePlan({ failS3: "always" }));
      } catch (error) {
        thrown = error;
      }
      const ref = [...target.backups.keys()][0];
      assert.ok(thrown instanceof MigrationIntegrityError, `${label}: an integrity error: ${thrown}`);
      assert.equal(thrown.cause, checkFails ? readError : closed, `${label}: the check's failure, else the write's`);
      assert.ok(
        thrown.message.includes(`could not be confirmed to match backup ${ref} (`),
        `${label}: ${thrown.message}`,
      );
      if (checkFails)
        assert.ok(thrown.message.includes("(the check failed: EIO: i/o error, read), and the mark"), label);
      assert.ok(
        thrown.message.endsWith(
          ", and the mark to restore it again could not be written (The database connection is not open). " +
            "It was rolled back because: s3 boom",
        ),
        `${label}: ${thrown.message}`,
      );
      // a later run: with the journal outside the data, the mark written before the restore still holds and the
      // restore is retried; with the journal inside it, the mark went back with the data (the accepted loss), so
      // the data is taken as it was restored
      target.checkFault = null;
      target.restoreFault = false;
      target.writeJournalFault = null;
      assert.throws(
        () => runJournaledMigration(target.restart(), makePlan({ failS3: "always" })),
        MigrationRolledBackError,
      );
      if (checkFails || !journalInBackup) assert.equal(dataDigest(target.store), dataDigest(INITIAL), label);
    }
  });

  runCase(`[${layout}] a crash in the rollback's checks or its mark stays a crash; a later run completes it`, () => {
    for (const point of ["backup check", "restored check", "mark"] as const) {
      const target = new MemoryMigrationTarget(INITIAL, journalInBackup).restart();
      const crash = createMigrationCrash(`crash in the ${point}`);
      if (point === "backup check") {
        // the new backup's own check passes; the rollback's check of it is where the process dies
        target.backupCheckFault = crash;
        target.backupCheckFaultSkip = 1;
      } else if (point === "restored check") {
        target.checkFault = crash;
      } else {
        // the restored data is not the backup's, and the process dies writing the mark to restore it again
        target.restoreFault = true;
        target.writeJournalFault = (state) =>
          state.status === "rolling_back" && target.ops.includes("restore") ? crash : null;
      }
      let thrown: unknown = null;
      try {
        runJournaledMigration(target, makePlan({ failS3: "always" }));
      } catch (error) {
        thrown = error;
      }
      // the crash itself, not an error made of it: the state is left as a dead process leaves it
      assert.equal(thrown, crash, `${point}: ${String(thrown)}`);
      assert.equal(target.ops.includes("restore"), point !== "backup check", `${point}: where it died`);
      checkDurableInvariants(target.store, makePlan({ failS3: "always" }), point);
      target.backupCheckFault = null;
      target.checkFault = null;
      target.restoreFault = false;
      target.writeJournalFault = null;
      assert.throws(
        () => runJournaledMigration(target.restart(), makePlan({ failS3: "always" })),
        MigrationRolledBackError,
        point,
      );
      // (a crash before the mark with the journal inside the data: the mark went back with it, the accepted loss)
      if (point !== "mark" || !journalInBackup) assert.equal(dataDigest(target.store), dataDigest(INITIAL), point);
    }
  });
}

runCase("journal that does not match the plan (changed steps/versions) refuses to resume", () => {
  const target = new MemoryMigrationTarget(INITIAL, false);
  expectCrash(() => runJournaledMigration(target.restart(12), makePlan()), "setup");
  assert.ok((target.store.journal?.completedSteps.length ?? 0) > 0);
  const renamed = makePlan({ stepPrefix: "x" });
  assert.throws(() => runJournaledMigration(target.restart(), renamed), /journal does not match the plan/);
  const otherVersions = { ...makePlan(), toVersion: 3 };
  assert.throws(() => runJournaledMigration(target.restart(), otherVersions), /journal does not match the plan/);
});

runCase("version guards: newer version is up to date, unexpected version is refused, both write nothing", () => {
  const newer = new MemoryMigrationTarget({ ...INITIAL, version: 5 }, false).restart();
  assert.deepEqual(runJournaledMigration(newer, makePlan()), { status: "up_to_date", version: 5 });
  assert.deepEqual(newer.ops, []);
  const older = new MemoryMigrationTarget({ ...INITIAL, version: 0 }, false).restart();
  assert.throws(() => runJournaledMigration(older, makePlan()), /expects version 1, found 0/);
  assert.deepEqual(older.ops, []);
});

runCase("invalid plans are rejected before any write", () => {
  const target = new MemoryMigrationTarget(INITIAL, false).restart();
  const plan = makePlan();
  assert.throws(() => runJournaledMigration(target, { ...plan, toVersion: 1 }), /must advance/);
  assert.throws(() => runJournaledMigration(target, { ...plan, steps: [plan.steps[0], plan.steps[0]] }), /unique/);
  assert.throws(() => runJournaledMigration(target, { ...plan, steps: [{ ...plan.steps[0], id: "" }] }), /unique/);
  assert.deepEqual(target.ops, []);
});

runCase("crash marker is only recognised on marked errors", () => {
  assert.equal(isMigrationCrash(createMigrationCrash()), true);
  assert.equal(isMigrationCrash(new Error("crash")), false);
  assert.equal(isMigrationCrash(null), false);
  assert.equal(isMigrationCrash("crash"), false);
});

// --- progress ---------------------------------------------------------------------------------------------------

/** makePlan with every step and verify reporting through the reporter it is given: (0 of 2) before, (2 of 2) after */
const reportingPlan = (options: PlanOptions = {}): MigrationPlan<Ctx> => {
  const plan = makePlan(options);
  return {
    ...plan,
    steps: plan.steps.map((step) => ({
      ...step,
      apply: (ctx, report) => {
        report(0, 2);
        step.apply(ctx, report);
        report(2, 2);
      },
    })),
    verify: (ctx, report) => {
      report(4, 4);
      plan.verify?.(ctx, report);
    },
  };
};

const show = (progress: MigrationProgress): string =>
  `${progress.phase}${progress.stepId ? `:${progress.stepId}` : ""} ${progress.done}/${progress.total}`;

const recordProgress = () => {
  const events: string[] = [];
  return { events, onProgress: (progress: MigrationProgress) => events.push(show(progress)) };
};

const STEP_EVENTS = (id: string) => [`step:${id} 0/0`, `step:${id} 0/2`, `step:${id} 2/2`];

runCase("progress: a run announces backup, backup check, each step and verify in order, with their own reports", () => {
  const { events, onProgress } = recordProgress();
  const target = new MemoryMigrationTarget(INITIAL, true).restart();
  const outcome = runJournaledMigration(target, reportingPlan(), { onProgress });
  assert.equal(outcome.status, "migrated");
  assert.deepEqual(events, [
    "backup 0/0",
    "backup 1/1",
    "backup-check 0/0",
    "backup-check 1/1",
    ...STEP_EVENTS("s1"),
    ...STEP_EVENTS("s2"),
    ...STEP_EVENTS("s3"),
    "verify 0/0",
    "verify 4/4",
  ]);
  // the progress listener changes nothing: same data and the same durable operations as a run without one
  const plain = cleanFinal(true);
  assert.equal(dataDigest(target.store), plain.data);
  assert.equal(target.ops.length, plain.opCount);
});

runCase(
  "progress: a resumed run checks the backup and announces only the steps left; up to date reports nothing",
  () => {
    const probe = new MemoryMigrationTarget(INITIAL, true).restart();
    runJournaledMigration(probe, makePlan());
    const firstCommit = probe.ops.indexOf("commit") + 1;
    const target = new MemoryMigrationTarget(INITIAL, true);
    // crash right after the first step committed
    expectCrash(() => runJournaledMigration(target.restart(firstCommit + 1), makePlan()), "setup");
    assert.deepEqual(target.store.journal?.completedSteps, ["s1"]);
    const resumed = recordProgress();
    const outcome = runJournaledMigration(target.restart(), reportingPlan(), { onProgress: resumed.onProgress });
    assert.equal(outcome.status, "migrated");
    assert.equal((outcome as Extract<MigrationOutcome, { status: "migrated" }>).resumed, true);
    assert.deepEqual(resumed.events, [
      "backup-check 0/0",
      "backup-check 1/1",
      ...STEP_EVENTS("s2"),
      ...STEP_EVENTS("s3"),
      "verify 0/0",
      "verify 4/4",
    ]);
    const upToDate = recordProgress();
    const again = runJournaledMigration(target.restart(), reportingPlan(), { onProgress: upToDate.onProgress });
    assert.equal(again.status, "up_to_date");
    // no progress overlay on a normal start
    assert.deepEqual(upToDate.events, [], "an up-to-date database reports nothing");
  },
);

runCase(
  "progress: a failure announces the rollback; its check, restore and restored checksum (like the backup) report",
  () => {
    for (const journalInBackup of LAYOUTS) {
      const { events, onProgress } = recordProgress();
      const target = new MemoryMigrationTarget(INITIAL, journalInBackup).restart();
      assert.throws(
        () => runJournaledMigration(target, reportingPlan({ failS3: "always" }), { onProgress }),
        MigrationRolledBackError,
      );
      // the three parts (each reports 1 of 1 here) fill a third of the rollback each: its report never moves back
      assert.deepEqual(events.slice(events.indexOf("step:s3 0/0")), [
        "step:s3 0/0",
        "step:s3 0/2",
        "rollback 0/0",
        "rollback 1000/3000",
        "rollback 2000/3000",
        "rollback 3000/3000",
      ]);
      // the restored data is checksummed the way the backup was (the target may take backups in more than one way)
      const backup = target.store.journal?.backup;
      assert.ok(backup);
      assert.deepEqual(target.checksumLike, [backup]);
    }
    // an interrupted rollback found at the next start is announced before anything else
    const target = new MemoryMigrationTarget(INITIAL, false);
    const probe = new MemoryMigrationTarget(INITIAL, false).restart();
    assert.throws(() => runJournaledMigration(probe, makePlan({ failS3: "always" })), MigrationRolledBackError);
    const afterRestore = probe.ops.indexOf("restore") + 1;
    expectCrash(() => runJournaledMigration(target.restart(afterRestore), makePlan({ failS3: "always" })), "setup");
    assert.equal(target.store.journal?.status, "rolling_back");
    const restart = recordProgress();
    runJournaledMigration(target.restart(), reportingPlan(), { onProgress: restart.onProgress });
    assert.deepEqual(restart.events.slice(0, 5), [
      "rollback 0/0",
      "rollback 1000/3000",
      "rollback 2000/3000",
      "rollback 3000/3000",
      "backup 0/0",
    ]);
  },
);

runCase("progress: the rollback's parts each fill a third in their own units; it never moves back", () => {
  // each part reports its own work from 0 to its total (bytes of a file, say), as a real target does
  class PartReportingTarget extends MemoryMigrationTarget {
    backupChecksum(ref: MigrationBackupRef, report?: MigrationProgressReporter): string | null {
      for (const done of [0, 5, 10]) report?.(done, 10);
      return super.backupChecksum(ref);
    }
    restore(ref: MigrationBackupRef, report?: MigrationProgressReporter): void {
      // a report past the total counts as the whole part
      for (const done of [0, 2, 5]) report?.(done, 4);
      super.restore(ref);
    }
    checksum(like?: MigrationBackupRef, report?: MigrationProgressReporter): string {
      for (const [done, total] of [
        [0, 0],
        [0, 3],
        [3, 3],
      ])
        report?.(done, total);
      return super.checksum(like);
    }
  }
  const { events, onProgress } = recordProgress();
  const target = new PartReportingTarget(INITIAL, true).restart();
  assert.throws(
    () => runJournaledMigration(target, reportingPlan({ failS3: "always" }), { onProgress }),
    MigrationRolledBackError,
  );
  const rollback = events.slice(events.indexOf("rollback 0/0"));
  assert.deepEqual(rollback, [
    "rollback 0/0",
    "rollback 0/3000",
    "rollback 500/3000",
    "rollback 1000/3000",
    "rollback 1000/3000",
    "rollback 1500/3000",
    "rollback 2000/3000",
    "rollback 2000/3000",
    "rollback 2000/3000",
    "rollback 3000/3000",
  ]);
  assert.equal(dataDigest(target.store), dataDigest(INITIAL), "rolled back");
});

runCase(
  "progress: a listener that throws is ignored (same outcome, data and durable operations; failures unchanged)",
  () => {
    let calls = 0;
    const throwing = () => {
      calls += 1;
      throw new Error("listener broke");
    };
    const target = new MemoryMigrationTarget(INITIAL, true).restart();
    const outcome = runJournaledMigration(target, reportingPlan(), { onProgress: throwing });
    assert.equal(outcome.status, "migrated");
    assert.equal(calls, 15, "the listener heard every report (4 backup, 9 step, 2 verify)");
    const plain = cleanFinal(true);
    assert.equal(dataDigest(target.store), plain.data);
    assert.equal(target.ops.length, plain.opCount);
    // a failing run still fails with its own error, and is still rolled back
    const failing = new MemoryMigrationTarget(INITIAL, true).restart();
    assert.throws(
      () => runJournaledMigration(failing, reportingPlan({ failS3: "always" }), { onProgress: throwing }),
      (error: unknown) => error instanceof MigrationRolledBackError && /s3 boom/.test(error.message),
    );
    assert.equal(dataDigest(failing.store), dataDigest(INITIAL));
  },
);

console.log(`E5 matrix: ${summary.join("; ")}`);
