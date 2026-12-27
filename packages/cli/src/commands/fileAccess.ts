import type { TerminalTabDescription } from "@gyshell/shared";
import type { ParsedArguments } from "../frame/arguments";
import type { CommandContext } from "../frame/command";
import { GyllError, usageError } from "../frame/errors";
import { shellWord } from "../frame/format";
import type { GatewayClient } from "../frame/gatewayClient";
import { explainTabError, requireTab, tabWord, type NamedTab } from "./tabs";

/** What all `gyll file` commands share: the tab they work in, its paths, and files read and written part by part. */

export const CHUNK_BYTES = 1024 * 1024;

export const PATHS_NOTE =
  "Paths are those of the tab's machine; relative ones start in the tab's directory, ~ is its home.";

export interface FileStat {
  path: string;
  exists: boolean;
  isDirectory: boolean;
  /** A pipe, a socket or a device. */
  isSpecial?: boolean;
  /** The path itself is a link; it can exist while what it leads to does not. */
  isSymbolicLink?: boolean;
  size?: number;
  modifiedAt?: number;
  /** Who may read, write and execute it (0o777); not on Windows. */
  mode?: number;
}

interface FileChunk {
  contentBase64: string;
  nextOffset: number;
  totalSize: number;
  eof: boolean;
}

/**
 * Git Bash and MSYS2 rewrite an argument like /srv/app into a Windows path before gyll sees it. Acting on that path
 * would touch another file than the one that was named.
 */
export function refuseRewrittenPath(
  value: string,
  platform: NodeJS.Platform,
  environment: Record<string, string | undefined>,
): void {
  if (platform !== "win32" || !environment.MSYSTEM) return;
  const roots = [
    environment.EXEPATH,
    environment.MSYS2_ROOT,
    "C:/Program Files/Git",
  ]
    .filter((root): root is string => !!root)
    .map((root) =>
      root
        .replace(/\\/g, "/")
        .replace(/\/(?:usr\/)?bin$/i, "")
        .toLowerCase(),
    );
  const given = value.replace(/\\/g, "/").toLowerCase();
  if (roots.some((root) => given.startsWith(`${root}/`))) {
    throw usageError(
      `Your shell (${environment.MSYSTEM}) turned the path into ${value}.`,
      "Run the command again with MSYS_NO_PATHCONV=1 in front of it.",
    );
  }
}

export const filePath = (
  value: string | undefined,
  context: CommandContext,
): string => {
  refuseRewrittenPath(value!, process.platform, context.environment);
  return value!;
};

export interface FileCall {
  tab: NamedTab;
  request<T>(
    method: string,
    params: Record<string, unknown>,
    waitMs?: number,
  ): Promise<T>;
  gateway: GatewayClient;
}

/** The tab a file command works in, with its refusals explained. */
export async function openFiles(
  args: ParsedArguments,
  context: CommandContext,
): Promise<FileCall> {
  const tab = await requireTab(args, context);
  const gateway = await context.gateway();
  if (tab.state === "disconnected" || tab.state === "initializing") {
    throw new GyllError(
      tab.state === "disconnected" ? "TAB_DISCONNECTED" : "TAB_STARTING",
      `${JSON.stringify(tab.title)} is ${tab.state === "disconnected" ? "disconnected" : "still starting"}, so its files cannot be reached.${tab.connectionNote ? ` ${tab.connectionNote}` : ""}`,
      tab.reconnectable ? `gyll reconnect -t ${tabWord(tab)}` : undefined,
    );
  }
  return {
    tab,
    gateway,
    request: async <T>(
      method: string,
      params: Record<string, unknown>,
      waitMs = 30_000,
    ): Promise<T> =>
      await gateway
        .request<T>(method, { terminalId: tab.id, ...params }, waitMs)
        .catch((error) => explainTabError(error, tab)),
  };
}

export const where = (tab: TerminalTabDescription, file: string): string =>
  `${file} on ${JSON.stringify(tab.title)}`;

export const readChunk = async (
  files: FileCall,
  file: string,
  offset: number,
  length = CHUNK_BYTES,
): Promise<FileChunk & { bytes: Buffer }> => {
  const chunk = await files.request<FileChunk>("filesystem:readFileChunk", {
    filePath: file,
    offset,
    length,
  });
  return { ...chunk, bytes: Buffer.from(chunk.contentBase64, "base64") };
};

const writeChunk = async (
  files: FileCall,
  file: string,
  offset: number,
  bytes: Buffer,
  last: boolean,
  sourceMode: number | undefined,
): Promise<void> => {
  await files.request("filesystem:writeFileChunk", {
    filePath: file,
    offset,
    contentBase64: bytes.toString("base64"),
    last,
    ...(offset === 0 && sourceMode !== undefined ? { sourceMode } : {}),
  });
};

/** Writes a file part by part; stops at the deadline and says how far it came. */
export async function upload(
  files: FileCall,
  file: string,
  read: (offset: number) => Promise<Buffer>,
  size: number,
  {
    from = 0,
    deadline = Number.POSITIVE_INFINITY,
    sourceMode,
  }: {
    from?: number;
    deadline?: number;
    /** Rights of the local file: a new file on the tab's machine gets these. */
    sourceMode?: number;
  } = {},
): Promise<number> {
  let offset = from;
  do {
    const part = await read(offset);
    const last = offset + part.length >= size;
    await writeChunk(files, file, offset, part, last, sourceMode).catch(
      (error: Error) => {
        if (!/no such file|ENOENT|not found/i.test(error.message)) throw error;
        const folder = file.replace(/[\\/][^\\/]*$/, "");
        throw new GyllError(
          "NO_SUCH_FOLDER",
          `The folder of ${where(files.tab, file)} does not exist.`,
          `gyll file mkdir -t ${tabWord(files.tab)} ${shellWord(folder)}`,
        );
      },
    );
    offset += part.length;
  } while (offset < size && Date.now() < deadline);
  return offset;
}

/** Why a path cannot be used, for one that does not exist. */
export const describeMissing = (
  tab: TerminalTabDescription,
  { path, isSymbolicLink }: FileStat,
): string =>
  `${where(tab, path)} ${isSymbolicLink ? "is a link that leads nowhere" : "does not exist"}.`;

export const readStat = async (
  files: FileCall,
  file: string,
): Promise<FileStat> =>
  await files.request<FileStat>("filesystem:stat", { filePath: file });
