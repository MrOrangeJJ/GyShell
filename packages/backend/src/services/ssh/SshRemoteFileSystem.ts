import type * as ssh2 from "ssh2";
import type { FileStatInfo, FileSystemEntry } from "../../types";
import {
  isAbsoluteRemotePath,
  joinRemotePath,
  normalizeRemotePath,
} from "./remotePath";
import type { SftpChunkWrites } from "./SftpChunkWrites";
import {
  isSftpNotFoundError,
  MAX_SFTP_READ_REQUEST_BYTES,
  removePathRecursive,
  sftpClose,
  sftpLstat,
  sftpMkdir,
  sftpOpen,
  sftpReaddir,
  sftpReadDirect,
  sftpRealpath,
  sftpRename,
  sftpRmdir,
  sftpStat,
  sftpUnlink,
  sftpWriteFile,
} from "./sftpOperations";
import type { SshSftpAccess } from "./SshSftpChannel";

function formatSftpError(error: unknown): string {
  if (
    error instanceof Error &&
    typeof error.message === "string" &&
    error.message.trim().length > 0
  ) {
    const code = (error as any)?.code;
    return code !== undefined
      ? `${error.message} (code: ${String(code)})`
      : error.message;
  }
  if (typeof error === "string" && error.trim().length > 0) {
    return error;
  }
  return "Unknown SFTP error";
}

/** File operations on the host of a terminal's live SSH session. */
export class SshRemoteFileSystem {
  constructor(
    private readonly sftp: SshSftpAccess,
    private readonly chunkWrites: SftpChunkWrites,
  ) {}

  async statFile(ptyId: string, filePath: string): Promise<FileStatInfo> {
    const sftp = await this.sftp.shared(ptyId);
    const normalizedPath = normalizeRemotePath(filePath);
    try {
      const stat = await sftpStat(sftp, normalizedPath);
      const isDirectory = stat.isDirectory();
      return {
        exists: true,
        isDirectory,
        size: isDirectory ? undefined : stat.size,
        // SFTP reports whole seconds
        ...(typeof stat.mtime === "number"
          ? { modifiedAt: stat.mtime * 1000 }
          : {}),
      };
    } catch (err) {
      if (isSftpNotFoundError(err)) {
        return { exists: false, isDirectory: false };
      }
      throw err;
    }
  }

  async listDirectory(
    ptyId: string,
    dirPath: string,
  ): Promise<FileSystemEntry[]> {
    const sftp = await this.sftp.shared(ptyId);
    const normalizedPath = normalizeRemotePath(dirPath);
    const resolvedPath = isAbsoluteRemotePath(normalizedPath)
      ? normalizedPath
      : await sftpRealpath(sftp, normalizedPath);
    let list: ssh2.FileEntry[];
    try {
      list = await sftpReaddir(sftp, resolvedPath);
    } catch (error) {
      throw new Error(
        `Failed to list remote directory "${resolvedPath}": ${formatSftpError(error)}`,
      );
    }
    const mapped = list
      .filter((item) => item.filename !== "." && item.filename !== "..")
      .map((item) => {
        const attrs = item.attrs;
        const modeValue = typeof attrs?.mode === "number" ? attrs.mode : 0;
        const typeBits = modeValue & 0o170000;
        const isDirectory =
          typeBits === 0o040000 || item.longname?.startsWith("d") === true;
        const isSymbolicLink =
          typeBits === 0o120000 || item.longname?.startsWith("l") === true;
        const mode =
          typeof attrs?.mode === "number"
            ? `0${(attrs.mode & 0o777).toString(8)}`
            : undefined;
        const modifiedAt =
          typeof attrs?.mtime === "number"
            ? new Date(attrs.mtime * 1000).toISOString()
            : undefined;
        return {
          name: item.filename,
          path: joinRemotePath(resolvedPath, item.filename),
          isDirectory,
          isSymbolicLink,
          size: typeof attrs?.size === "number" ? attrs.size : 0,
          mode,
          modifiedAt,
        } satisfies FileSystemEntry;
      });

    return mapped.sort((a, b) => {
      if (a.isDirectory !== b.isDirectory) return a.isDirectory ? -1 : 1;
      return a.name.localeCompare(b.name, undefined, {
        numeric: true,
        sensitivity: "base",
      });
    });
  }

  async createDirectory(ptyId: string, dirPath: string): Promise<void> {
    const sftp = await this.sftp.shared(ptyId);
    const normalizedPath = normalizeRemotePath(dirPath);
    await sftpMkdir(sftp, normalizedPath);
  }

  async createFile(ptyId: string, filePath: string): Promise<void> {
    const sftp = await this.sftp.shared(ptyId);
    const normalizedPath = normalizeRemotePath(filePath);
    await this.chunkWrites.closeForPath(ptyId, normalizedPath);
    try {
      await sftpLstat(sftp, normalizedPath);
      throw new Error(`Path already exists: ${normalizedPath}`);
    } catch (error) {
      if (!isSftpNotFoundError(error)) {
        throw error;
      }
    }
    await sftpWriteFile(sftp, normalizedPath, Buffer.alloc(0));
  }

  async deletePath(
    ptyId: string,
    targetPath: string,
    options?: { recursive?: boolean },
  ): Promise<void> {
    const sftp = await this.sftp.shared(ptyId);
    const normalizedPath = normalizeRemotePath(targetPath);
    await this.chunkWrites.closeForPath(ptyId, normalizedPath);
    const stats = await sftpLstat(sftp, normalizedPath);
    if (stats.isDirectory() && !stats.isSymbolicLink()) {
      if (options?.recursive) {
        await removePathRecursive(sftp, normalizedPath);
        return;
      }
      await sftpRmdir(sftp, normalizedPath);
      return;
    }
    await sftpUnlink(sftp, normalizedPath);
  }

  async renamePath(
    ptyId: string,
    sourcePath: string,
    targetPath: string,
  ): Promise<void> {
    const sftp = await this.sftp.shared(ptyId);
    const normalizedSource = normalizeRemotePath(sourcePath);
    const normalizedTarget = normalizeRemotePath(targetPath);
    await this.chunkWrites.closeForPath(ptyId, normalizedSource);
    await this.chunkWrites.closeForPath(ptyId, normalizedTarget);
    await sftpRename(sftp, normalizedSource, normalizedTarget);
  }

  async readFile(ptyId: string, filePath: string): Promise<Buffer> {
    const sftp = await this.sftp.shared(ptyId);
    const normalizedPath = normalizeRemotePath(filePath);
    const data = await new Promise<Buffer>((resolve, reject) => {
      sftp.readFile(normalizedPath, (err, buf) => {
        if (err || !buf) {
          reject(err || new Error("Failed to read file"));
          return;
        }
        resolve(buf as Buffer);
      });
    });
    return data;
  }

  async readFileChunk(
    ptyId: string,
    filePath: string,
    offset: number,
    chunkSize: number,
    options?: { totalSizeHint?: number },
  ): Promise<{
    chunk: Buffer;
    bytesRead: number;
    totalSize: number;
    nextOffset: number;
    eof: boolean;
  }> {
    const sftp = await this.sftp.shared(ptyId);
    const normalizedPath = normalizeRemotePath(filePath);
    const safeOffset =
      Number.isFinite(offset) && offset > 0 ? Math.floor(offset) : 0;
    const safeChunkSize =
      Number.isFinite(chunkSize) && chunkSize > 0
        ? Math.floor(chunkSize)
        : 256 * 1024;
    const hintedTotalSize =
      Number.isFinite(options?.totalSizeHint) &&
      (options?.totalSizeHint || 0) >= 0
        ? Math.floor(options!.totalSizeHint as number)
        : null;
    const totalSize =
      hintedTotalSize !== null
        ? hintedTotalSize
        : Math.max(0, Number((await sftpStat(sftp, normalizedPath)).size) || 0);
    if (safeOffset >= totalSize) {
      return {
        chunk: Buffer.alloc(0),
        bytesRead: 0,
        totalSize,
        nextOffset: safeOffset,
        eof: true,
      };
    }

    const targetSize = Math.max(
      1,
      Math.min(safeChunkSize, totalSize - safeOffset),
    );

    // Open the file handle once and issue multiple sftp.read calls, avoiding the
    // per-sub-request OPEN+READ+CLOSE round trips that sftp.createReadStream incurs.
    const handle = await sftpOpen(sftp, normalizedPath, "r");
    try {
      const chunks: Buffer[] = [];
      let bytesRead = 0;
      while (bytesRead < targetSize) {
        const requestBytes = Math.min(
          MAX_SFTP_READ_REQUEST_BYTES,
          targetSize - bytesRead,
        );
        const buf = Buffer.allocUnsafe(requestBytes);
        const partRead = await sftpReadDirect(
          sftp,
          handle,
          buf,
          0,
          requestBytes,
          safeOffset + bytesRead,
        );
        if (partRead <= 0) {
          break;
        }
        chunks.push(buf.subarray(0, partRead));
        bytesRead += partRead;
      }

      const chunk =
        chunks.length > 0 ? Buffer.concat(chunks, bytesRead) : Buffer.alloc(0);
      const nextOffset = safeOffset + bytesRead;
      const eof = nextOffset >= totalSize;

      return {
        chunk,
        bytesRead,
        totalSize,
        nextOffset,
        eof,
      };
    } finally {
      await sftpClose(sftp, handle).catch(() => {});
    }
  }

  async writeFile(
    ptyId: string,
    filePath: string,
    content: string,
  ): Promise<void> {
    await this.writeFileBytes(ptyId, filePath, Buffer.from(content, "utf8"));
  }

  async writeFileBytes(
    ptyId: string,
    filePath: string,
    content: Buffer,
  ): Promise<void> {
    const sftp = await this.sftp.shared(ptyId);
    const normalizedPath = normalizeRemotePath(filePath);
    await this.chunkWrites.closeForPath(ptyId, normalizedPath);
    await sftpWriteFile(sftp, normalizedPath, content);
  }
}
