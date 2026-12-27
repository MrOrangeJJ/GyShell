import type * as ssh2 from "ssh2";
import { joinRemotePath, normalizeRemotePath } from "./remotePath";

export const MAX_SFTP_READ_REQUEST_BYTES = 64 * 1024;
const MAX_SFTP_READ_CONCURRENCY = 16;

/** SFTP status 2 (SSH_FX_NO_SUCH_FILE), or its Node equivalent. */
export function isSftpNotFoundError(error: unknown): boolean {
  const code = (error as { code?: unknown } | null | undefined)?.code;
  return code === 2 || code === "ENOENT";
}

export async function sftpOpen(
  sftp: ssh2.SFTPWrapper,
  normalizedPath: string,
  flags: ssh2.OpenMode,
): Promise<Buffer> {
  return await new Promise<Buffer>((resolve, reject) => {
    sftp.open(normalizedPath, flags, (err, handle) => {
      if (err || !handle) {
        reject(err || new Error(`Failed to open path: ${normalizedPath}`));
        return;
      }
      resolve(handle);
    });
  });
}

export async function sftpClose(
  sftp: ssh2.SFTPWrapper,
  handle: Buffer,
): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    sftp.close(handle, (err) => {
      if (err) {
        reject(err);
        return;
      }
      resolve();
    });
  });
}

export async function sftpWrite(
  sftp: ssh2.SFTPWrapper,
  handle: Buffer,
  buffer: Buffer,
  offset: number,
  length: number,
  position: number,
): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    sftp.write(handle, buffer, offset, length, position, (err) => {
      if (err) {
        reject(err);
        return;
      }
      resolve();
    });
  });
}

/**
 * Low-level: read bytes from an already-open SFTP handle at a given position.
 * Returns the number of bytes actually read (may be less than requested at EOF).
 */
export async function sftpReadDirect(
  sftp: ssh2.SFTPWrapper,
  handle: Buffer,
  buffer: Buffer,
  offset: number,
  length: number,
  position: number,
): Promise<number> {
  return await new Promise<number>((resolve, reject) => {
    sftp.read(handle, buffer, offset, length, position, (err, bytesRead) => {
      if (err) {
        reject(err);
        return;
      }
      resolve(bytesRead);
    });
  });
}

/**
 * Reads one bounded file prefix through a small pipeline of disjoint SFTP
 * requests. A sequential 16 MiB read can otherwise cost hundreds of SSH
 * round trips and outlive exec_command's wait window even on a healthy
 * host. The returned length is always the contiguous prefix actually read;
 * later ranges are never exposed across an unexpected short read.
 */
export async function sftpReadRangeConcurrent(
  sftp: ssh2.SFTPWrapper,
  handle: Buffer,
  buffer: Buffer,
  bufferOffset: number,
  length: number,
  position: number,
): Promise<number> {
  const safeBufferOffset = Math.max(
    0,
    Math.min(buffer.length, Math.floor(bufferOffset)),
  );
  const safePosition = Math.max(0, Math.floor(position));
  const safeLength = Math.max(
    0,
    Math.min(Math.floor(length), buffer.length - safeBufferOffset),
  );
  if (safeLength <= 0) {
    return 0;
  }

  const requestBytes = MAX_SFTP_READ_REQUEST_BYTES;
  const rangeCount = Math.ceil(safeLength / requestBytes);
  const rangeLengths = Array.from({ length: rangeCount }, (_, index) =>
    Math.min(requestBytes, safeLength - index * requestBytes),
  );
  const actualLengths = new Array<number>(rangeCount).fill(0);
  let nextRangeIndex = 0;
  let stopRequested = false;

  const worker = async (): Promise<void> => {
    while (!stopRequested) {
      const rangeIndex = nextRangeIndex;
      nextRangeIndex += 1;
      if (rangeIndex >= rangeCount) {
        return;
      }

      const relativeOffset = rangeIndex * requestBytes;
      const rangeLength = rangeLengths[rangeIndex];
      let rangeRead = 0;
      try {
        while (rangeRead < rangeLength) {
          const partRead = await sftpReadDirect(
            sftp,
            handle,
            buffer,
            safeBufferOffset + relativeOffset + rangeRead,
            rangeLength - rangeRead,
            safePosition + relativeOffset + rangeRead,
          );
          if (partRead <= 0) {
            break;
          }
          rangeRead += partRead;
        }
      } catch (error) {
        stopRequested = true;
        throw error;
      }
      actualLengths[rangeIndex] = rangeRead;
      if (rangeRead < rangeLength) {
        stopRequested = true;
        return;
      }
    }
  };

  const concurrency = Math.min(rangeCount, MAX_SFTP_READ_CONCURRENCY);
  const settlements = await Promise.allSettled(
    Array.from({ length: concurrency }, () => worker()),
  );
  const rejection = settlements.find(
    (settlement): settlement is PromiseRejectedResult =>
      settlement.status === "rejected",
  );
  if (rejection) {
    throw rejection.reason;
  }

  let contiguousBytes = 0;
  for (let index = 0; index < rangeCount; index += 1) {
    contiguousBytes += actualLengths[index];
    if (actualLengths[index] < rangeLengths[index]) {
      break;
    }
  }
  return contiguousBytes;
}

export async function sftpStat(
  sftp: ssh2.SFTPWrapper,
  normalizedPath: string,
): Promise<ssh2.Stats> {
  return await new Promise<ssh2.Stats>((resolve, reject) => {
    sftp.stat(normalizedPath, (err, stats) => {
      if (err || !stats) {
        reject(err || new Error(`Failed to stat path: ${normalizedPath}`));
        return;
      }
      resolve(stats);
    });
  });
}

export async function sftpLstat(
  sftp: ssh2.SFTPWrapper,
  normalizedPath: string,
): Promise<ssh2.Stats> {
  return await new Promise<ssh2.Stats>((resolve, reject) => {
    sftp.lstat(normalizedPath, (err, stats) => {
      if (err || !stats) {
        reject(err || new Error(`Failed to lstat path: ${normalizedPath}`));
        return;
      }
      resolve(stats);
    });
  });
}

export async function sftpReaddir(
  sftp: ssh2.SFTPWrapper,
  normalizedPath: string,
): Promise<ssh2.FileEntry[]> {
  return await new Promise<ssh2.FileEntry[]>((resolve, reject) => {
    sftp.readdir(normalizedPath, (err, list) => {
      if (err || !list) {
        reject(err || new Error(`Failed to read directory: ${normalizedPath}`));
        return;
      }
      resolve(list);
    });
  });
}

export async function sftpRealpath(
  sftp: ssh2.SFTPWrapper,
  normalizedPath: string,
): Promise<string> {
  return await new Promise<string>((resolve, reject) => {
    sftp.realpath(normalizedPath, (err, absolutePath) => {
      if (
        err ||
        typeof absolutePath !== "string" ||
        absolutePath.length === 0
      ) {
        reject(
          err || new Error(`Failed to resolve remote path: ${normalizedPath}`),
        );
        return;
      }
      resolve(normalizeRemotePath(absolutePath));
    });
  });
}

export async function sftpMkdir(
  sftp: ssh2.SFTPWrapper,
  normalizedPath: string,
  mode?: number,
): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    sftp.mkdir(normalizedPath, mode === undefined ? {} : { mode }, (err) => {
      if (err) {
        reject(err);
        return;
      }
      resolve();
    });
  });
}

export async function sftpChmod(
  sftp: ssh2.SFTPWrapper,
  normalizedPath: string,
  mode: number,
): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    sftp.chmod(normalizedPath, mode, (err) => {
      if (err) {
        reject(err);
        return;
      }
      resolve();
    });
  });
}

export async function sftpChown(
  sftp: ssh2.SFTPWrapper,
  normalizedPath: string,
  uid: number,
  gid: number,
): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    sftp.chown(normalizedPath, uid, gid, (err) => {
      if (err) reject(err);
      else resolve();
    });
  });
}

/** Creates an empty file; fails when the path is taken. The host limits the mode by its umask. */
export async function sftpCreateFile(
  sftp: ssh2.SFTPWrapper,
  normalizedPath: string,
  mode = 0o666,
): Promise<void> {
  const handle = await new Promise<Buffer>((resolve, reject) => {
    sftp.open(normalizedPath, "wx", { mode }, (err, opened) => {
      if (err) reject(err);
      else resolve(opened);
    });
  });
  await sftpClose(sftp, handle);
}

export async function sftpRmdir(
  sftp: ssh2.SFTPWrapper,
  normalizedPath: string,
): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    sftp.rmdir(normalizedPath, (err) => {
      if (err) {
        reject(err);
        return;
      }
      resolve();
    });
  });
}

export async function sftpUnlink(
  sftp: ssh2.SFTPWrapper,
  normalizedPath: string,
): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    sftp.unlink(normalizedPath, (err) => {
      if (err) {
        reject(err);
        return;
      }
      resolve();
    });
  });
}

export async function sftpRename(
  sftp: ssh2.SFTPWrapper,
  sourcePath: string,
  targetPath: string,
): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    sftp.rename(sourcePath, targetPath, (err) => {
      if (err) {
        reject(err);
        return;
      }
      resolve();
    });
  });
}

export async function sftpWriteFile(
  sftp: ssh2.SFTPWrapper,
  normalizedPath: string,
  content: Buffer,
  options?: ssh2.WriteFileOptions,
): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const callback = (err?: Error | null): void => {
      if (err) {
        reject(err);
        return;
      }
      resolve();
    };
    if (options) {
      sftp.writeFile(normalizedPath, content, options, callback);
    } else {
      sftp.writeFile(normalizedPath, content, callback);
    }
  });
}

export async function removePathRecursive(
  sftp: ssh2.SFTPWrapper,
  normalizedPath: string,
): Promise<void> {
  const stats = await sftpLstat(sftp, normalizedPath);
  if (!stats.isDirectory() || stats.isSymbolicLink()) {
    await sftpUnlink(sftp, normalizedPath);
    return;
  }

  const list = await sftpReaddir(sftp, normalizedPath);
  const children = list.filter(
    (item) => item.filename !== "." && item.filename !== "..",
  );
  for (const child of children) {
    const childPath = joinRemotePath(normalizedPath, child.filename);
    await removePathRecursive(sftp, childPath);
  }
  await sftpRmdir(sftp, normalizedPath);
}
