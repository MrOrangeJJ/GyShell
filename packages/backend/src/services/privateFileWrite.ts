import crypto from "node:crypto";
import fsSync from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";

/**
 * Writes a file that holds chat history (the Electron history export, the pass-chat and compaction exports) so that
 * no one but its owner can read it and nothing outside the chosen path changes (exports used to
 * write through whatever sat at the target, such as a link).
 *
 * The content goes to a new temporary file in the target's directory, created exclusively (O_CREAT|O_EXCL, which
 * never opens an existing file or follows a link) with mode 0600, synced, and renamed over the target. A rename
 * replaces the directory entry itself: an existing symlink at the target is replaced by the new file and the file it
 * pointed to is left as it was, an existing file with wider permissions is replaced by the 0600 one, and a reader
 * sees the old content or the new, never part of it. When anything fails the temporary file is removed and the
 * target is unchanged; the error is thrown.
 *
 * Writing needs permission to create files in the target's directory, as any atomic replacement does.
 */

const temporaryPathFor = (filePath: string): string =>
  path.join(
    path.dirname(filePath),
    `.${path.basename(filePath)}.${crypto.randomBytes(8).toString("hex")}.tmp`,
  );

const syncDirectory = (directory: string): void => {
  try {
    const fd = fsSync.openSync(directory, "r");
    try {
      fsSync.fsyncSync(fd);
    } finally {
      fsSync.closeSync(fd);
    }
  } catch {
    // Directory fsync is not available on every platform (Windows); the file itself is synced.
  }
};

export async function writePrivateFileAtomic(
  filePath: string,
  data: string | Uint8Array,
): Promise<void> {
  const temporaryPath = temporaryPathFor(filePath);
  const handle = await fs.open(temporaryPath, "wx", 0o600);
  let closed = false;
  let renamed = false;
  try {
    await handle.writeFile(data);
    await handle.sync();
    await handle.close();
    closed = true;
    await fs.rename(temporaryPath, filePath);
    renamed = true;
  } finally {
    if (!closed) await handle.close().catch(() => undefined);
    if (!renamed) await fs.rm(temporaryPath, { force: true }).catch(() => undefined);
  }
  syncDirectory(path.dirname(filePath));
}

export function writePrivateFileAtomicSync(
  filePath: string,
  data: string | Uint8Array,
): void {
  const temporaryPath = temporaryPathFor(filePath);
  const fd = fsSync.openSync(temporaryPath, "wx", 0o600);
  let closed = false;
  let renamed = false;
  try {
    fsSync.writeFileSync(fd, data);
    fsSync.fsyncSync(fd);
    fsSync.closeSync(fd);
    closed = true;
    fsSync.renameSync(temporaryPath, filePath);
    renamed = true;
  } finally {
    if (!closed) {
      try {
        fsSync.closeSync(fd);
      } catch {
        // already failing; the original error is thrown
      }
    }
    if (!renamed) {
      try {
        fsSync.rmSync(temporaryPath, { force: true });
      } catch {
        // already failing; the original error is thrown
      }
    }
  }
  syncDirectory(path.dirname(filePath));
}
