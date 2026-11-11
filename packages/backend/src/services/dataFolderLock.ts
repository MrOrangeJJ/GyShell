import fs from "node:fs";
import path from "node:path";
import {
  openBetterSqlite3Database,
  type DatabaseHandle,
} from "./history/betterSqlite3Runtime";

/**
 * One GyShell process per data folder. The desktop app and the headless backend take this lock on every folder they
 * keep their data in (settings, conversation history, terminal state, memory) before anything reads or writes it,
 * and hold it until they exit; a second process on the same folder stops at startup, having changed nothing. Nothing
 * else in GyShell guards against another process writing the same files.
 *
 * The lock is an exclusive transaction on a small SQLite file in the folder (`gyshell.lock`, plus its `-journal`
 * while held; it holds no data and stays in place: deleting it while another process waits on it would let two
 * holders in). The operating system releases it when its process exits, however it exits, so a crash never leaves a
 * stale lock. On macOS and Linux the lock belongs to the process: closing any other handle of that file in the
 * holding process (a read of it through the file panel or the agent, say) releases it too.
 */
export const DATA_FOLDER_LOCK_FILE_NAME = "gyshell.lock";

/**
 * How long a starting process waits for one that is still exiting (a quit just before a relaunch). A second desktop
 * app with the same userData stops at Electron's single-instance check before this lock, without waiting: the wait
 * covers the headless backend, and a desktop app meeting a headless backend or a copy with another userData.
 */
export const DATA_FOLDER_LOCK_WAIT_MS = 3_000;

export class DataFolderInUseError extends Error {
  constructor(readonly folder: string) {
    super(
      `Another GyShell process is using the data folder ${folder}. Close it, then start GyShell again.`,
    );
    this.name = "DataFolderInUseError";
  }
}

export interface DataFolderLock {
  readonly folder: string;
  /** Ends the hold; exiting does the same. */
  release(): void;
}

/** The connections holding a lock in this process: garbage collection would close one, which releases it. */
const heldConnections = new Set<DatabaseHandle>();

const isBusyError = (error: unknown): boolean => {
  const code = (error as { code?: unknown } | null)?.code;
  return code === "SQLITE_BUSY" || code === "SQLITE_LOCKED";
};

/** A failed lock: in use by another process, or failed for another reason (named with its folder, `cause` kept). */
const lockFailure = (folder: string, error: unknown): Error => {
  if (isBusyError(error)) return new DataFolderInUseError(folder);
  const failure: Error & { cause?: unknown } = new Error(
    `GyShell cannot lock its data folder ${folder}: ${error instanceof Error ? error.message : String(error)}`,
  );
  failure.cause = error;
  return failure;
};

/** The identity of an existing folder, or null when nothing is at the path. */
const folderIdentity = (folder: string): fs.BigIntStats | null => {
  try {
    return fs.statSync(folder, { bigint: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException | null)?.code === "ENOENT") return null;
    throw error;
  }
};

/**
 * Whether two paths name one folder, however they are spelled (letter case on a case-insensitive disk, links, `..`):
 * the lock is one per folder, so a process that locks the same folder twice finds it in use. A path with nothing at
 * it names no folder yet, so it is the same as none (locking it creates it).
 */
export function isSameFolder(first: string, second: string): boolean {
  const a = folderIdentity(first);
  const b = folderIdentity(second);
  return a !== null && b !== null && a.dev === b.dev && a.ino === b.ino;
}

/**
 * Takes the lock of `folder` (created when missing), waiting up to `waitMs` for a holder to exit; throws
 * DataFolderInUseError when another process still holds it. The lock lasts until release() or the process exits.
 */
export function acquireDataFolderLock(
  folder: string,
  waitMs: number = DATA_FOLDER_LOCK_WAIT_MS,
): DataFolderLock {
  const resolved = path.resolve(folder);
  let db: DatabaseHandle;
  try {
    fs.mkdirSync(resolved, { recursive: true });
    db = openBetterSqlite3Database(
      path.join(resolved, DATA_FOLDER_LOCK_FILE_NAME),
      { timeout: waitMs },
    );
  } catch (error) {
    throw lockFailure(resolved, error);
  }
  try {
    db.exec("BEGIN EXCLUSIVE");
  } catch (error) {
    db.close();
    throw lockFailure(resolved, error);
  }
  heldConnections.add(db);
  return {
    folder: resolved,
    release: () => {
      if (!heldConnections.delete(db)) return;
      try {
        if (db.inTransaction) db.exec("ROLLBACK");
      } finally {
        db.close();
      }
    },
  };
}
