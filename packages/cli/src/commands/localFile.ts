import { constants, promises as fs, type Stats } from "node:fs";
import path from "node:path";
import { GyllError } from "../frame/errors";

/** A file of this machine that gets new content. What was there stays until the content is complete, where possible. */
export interface LocalFile {
  replaces: boolean;
  /** Where the content is meanwhile; the target itself when it cannot be written beside it. */
  writtenTo: string;
  isInPlace: boolean;
  write(bytes: Buffer, position: number): Promise<void>;
  /** All of the content is there. */
  finish(size: number): Promise<void>;
  /** It goes on in a later call. */
  pause(): Promise<void>;
  /** Something failed. A later call begins again, or goes on where this one did. */
  abandon(): Promise<void>;
}

const PERMISSIONS = 0o777;
const OWNER_WRITE = 0o200;

const statOf = (file: string): Promise<Stats | undefined> =>
  fs.stat(file).catch(() => undefined);

/** Opens the file beside the target; undefined when it cannot be there, or could not get the rights of the old one. */
const openPart = async (
  part: string,
  isResumed: boolean,
  existing: Stats | undefined,
  sourceMode: number | undefined,
): Promise<fs.FileHandle | undefined> => {
  if (isResumed && (await statOf(part))) return await fs.open(part, "r+");
  await fs.rm(part, { force: true }).catch(() => {});
  const mode = existing
    ? 0o600
    : sourceMode === undefined
      ? undefined
      : sourceMode | OWNER_WRITE;
  const handle = await fs.open(part, "wx", mode).catch(() => undefined);
  if (!handle) return undefined;
  const own = await handle.stat();
  const isAlike =
    !existing ||
    (own.uid === existing.uid && own.gid === existing.gid) ||
    (await handle.chown(existing.uid, existing.gid).then(
      () => true,
      () => false,
    ));
  if (isAlike && !isResumed) return handle;
  await handle.close();
  await fs.rm(part, { force: true });
  if (!isAlike) return undefined;
  throw new GyllError(
    "NO_SUCH_FILE",
    `The part that was copied before is not there any more: ${part}.`,
    "Copy all of it: the same call without --from-byte",
  );
};

export const openLocalFile = async (
  given: string,
  {
    from,
    sourceMode,
  }: {
    from: number;
    /** Rights of the source, for a new file. */
    sourceMode: number | undefined;
  },
): Promise<LocalFile> => {
  const existing = await statOf(given);
  // /dev/stdout can be a file, but what matters is the open file, not a name: only writing into it reaches it.
  const isPlain =
    !/^\/(?:dev|proc)\//.test(path.resolve(given)) &&
    (!existing || existing.isFile());
  // Through a link the file it leads to is replaced, not the link.
  const target = isPlain ? await fs.realpath(given).catch(() => given) : given;
  const part = `${target}.gyll-part`;
  const partHandle = isPlain
    ? await openPart(part, from > 0, existing, sourceMode)
    : undefined;
  const flags = constants.O_WRONLY | (from > 0 ? 0 : constants.O_TRUNC);
  const handle =
    partHandle ??
    (await fs
      .open(target, flags | (isPlain ? constants.O_CREAT : 0))
      .catch((error: Error) => {
        throw new GyllError(
          "CANNOT_WRITE",
          `${given} cannot be written on this machine: ${error.message}`,
        );
      }));
  const isInPlace = partHandle === undefined;
  return {
    replaces: existing !== undefined,
    writtenTo: isInPlace ? given : part,
    isInPlace,
    write: async (bytes, position) => {
      await handle.write(bytes, 0, bytes.length, isPlain ? position : null);
    },
    finish: async (size) => {
      if (isPlain) await handle.truncate(size);
      if (!isInPlace) {
        const { mode } = await handle.stat();
        if (existing) await handle.chmod(existing.mode & 0o7777);
        else if (sourceMode !== undefined) {
          await handle.chmod(mode & sourceMode & PERMISSIONS);
        }
      }
      await handle.close();
      if (!isInPlace) await fs.rename(part, target);
    },
    pause: () => handle.close(),
    abandon: async () => {
      await handle.close().catch(() => {});
      if (!isInPlace && from === 0) await fs.rm(part, { force: true });
    },
  };
};
