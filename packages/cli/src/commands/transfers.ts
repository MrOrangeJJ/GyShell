import fs from "node:fs/promises";
import path from "node:path";
import type { Answer, Command, Flag } from "../frame/command";
import { GyllError, toGyllError, usageError } from "../frame/errors";
import { EXIT_NOT_FINISHED } from "../frame/exitCodes";
import { formatBytes, formatDuration, shellWord } from "../frame/format";
import type { GatewayClient } from "../frame/gatewayClient";
import { readWaitMs, WAIT_FLAG } from "./exec";
import { requireTab, TAB_FLAG, tabWord, type NamedTab } from "./tabs";
import {
  CHUNK_BYTES,
  type FileStat,
  filePath,
  openFiles,
  where,
  readChunk,
  upload,
  describeMissing,
  readStat,
} from "./fileAccess";
import { openLocalFile } from "./localFile";

interface Transfer {
  id: string;
  status: string;
  bytesDone: number;
  totalBytes: number;
  transferredFiles: number;
  totalFiles: number;
  errorMessage: string | null;
  skippedLinks?: string[];
  targetDirPath: string;
  targetName?: string;
}

const RESUME_FLAG: Flag = {
  name: "from-byte",
  value: "n",
  about: "go on with a transfer that ran out of time",
};

const nameIn = (folder: string, name: string): string =>
  `${folder.replace(/[\\/]+$/, "")}/${name}`;

const baseName = (file: string): string => file.split(/[\\/]/).at(-1)!;

const describeUnfinished = (
  offset: number,
  size: number,
  again: string,
): Answer => ({
  notes: [
    `${formatBytes(offset)} of ${formatBytes(size)} are done. Go on: ${again} --from-byte ${offset}`,
  ],
  json: { finished: false, nextByte: offset, size },
  exitCode: EXIT_NOT_FINISHED,
});

export const put: Command = {
  name: "file put",
  usage: "-t <tab> <local-path> <path>",
  about: "copy a file from this machine to the tab's machine",
  flags: [TAB_FLAG, WAIT_FLAG, RESUME_FLAG],
  details:
    "One file, of any kind. An existing file is replaced. When <path> is a folder, or ends with a slash, the file keeps\nits name. For a folder make a tar file first, or use `file copy` from a local tab.",
  examples: ["gyll file put -t web ./dist.tgz /tmp/dist.tgz"],
  namesInstance: true,
  async run(args, context) {
    const [local, given] = args.positional("local-path", "path");
    const deadline = Date.now() + readWaitMs(args);
    const from =
      args.integer("from-byte", { min: 0, max: Number.MAX_SAFE_INTEGER }) ?? 0;
    const info = await fs.stat(local!).catch(() => undefined);
    if (!info)
      throw new GyllError(
        "NO_SUCH_FILE",
        `${local} does not exist on this machine.`,
      );
    if (!info.isFile()) {
      throw new GyllError(
        "NOT_A_FILE",
        `${local} is not a file.`,
        "Pack a folder first: tar czf /tmp/x.tgz <folder>",
      );
    }
    const files = await openFiles(args, context);
    const remote = filePath(given, context);
    const found = await readStat(files, remote);
    const target =
      found.isDirectory || /[\\/]$/.test(remote)
        ? nameIn(remote, path.basename(local!))
        : remote;
    const replaces = from === 0 && (await readStat(files, target)).exists;
    const handle = await fs.open(local!, "r");
    try {
      const offset = await upload(
        files,
        target,
        async (position) => {
          const buffer = Buffer.alloc(
            Math.min(CHUNK_BYTES, info.size - position),
          );
          const { bytesRead } = await handle.read(
            buffer,
            0,
            buffer.length,
            position,
          );
          return buffer.subarray(0, bytesRead);
        },
        info.size,
        {
          from,
          deadline,
          ...(process.platform === "win32"
            ? {}
            : { sourceMode: info.mode & 0o777 }),
        },
      );
      if (offset < info.size) {
        return describeUnfinished(
          offset,
          info.size,
          `gyll file put -t ${tabWord(files.tab)} ${shellWord(local!)} ${shellWord(target)}`,
        );
      }
    } finally {
      await handle.close();
    }
    const stored = await readStat(files, target);
    if (stored.size !== info.size) {
      throw new GyllError(
        "INCOMPLETE",
        `${where(files.tab, target)} has ${stored.size} bytes instead of ${info.size}.`,
        "Copy it again.",
      );
    }
    return {
      notes: [
        `copied ${formatBytes(info.size)} to ${where(files.tab, stored.path)}${replaces ? ", replacing the file that was there" : ""}`,
      ],
      json: {
        finished: true,
        path: stored.path,
        size: info.size,
        replaced: replaces,
      },
    };
  },
};

export const get: Command = {
  name: "file get",
  usage: "-t <tab> <path> <local-path>",
  about: "copy a file from the tab's machine to this machine",
  flags: [TAB_FLAG, WAIT_FLAG, RESUME_FLAG],
  details:
    "One file, of any kind. An existing file is replaced when all of the new one is there. When <local-path> is a folder,\nor ends with a slash, the file keeps its name.",
  examples: ["gyll file get -t web /var/log/app.log ./app.log"],
  async run(args, context) {
    const [given, local] = args.positional("path", "local-path");
    const deadline = Date.now() + readWaitMs(args);
    const from =
      args.integer("from-byte", { min: 0, max: Number.MAX_SAFE_INTEGER }) ?? 0;
    const files = await openFiles(args, context);
    const remote = filePath(given, context);
    const isFolder = await fs.stat(local!).then(
      (info) => info.isDirectory(),
      () => /[\\/]$/.test(local!),
    );
    const target = isFolder ? path.join(local!, baseName(remote)) : local!;
    const { mode: sourceMode } = await readStat(files, remote);
    const first = await readChunk(files, remote, from);
    const file = await openLocalFile(target, { from, sourceMode });
    let offset = from;
    try {
      for (
        let chunk = first;
        ;
        chunk = await readChunk(files, remote, offset)
      ) {
        await file.write(chunk.bytes, offset);
        offset += chunk.bytes.length;
        if (chunk.eof) {
          await file.finish(offset);
          const replaces = from === 0 && file.replaces;
          return {
            notes: [
              `copied ${formatBytes(offset)} from ${where(files.tab, remote)} to ${target}${replaces ? ", replacing the file that was there" : ""}`,
            ],
            json: {
              finished: true,
              path: target,
              size: offset,
              replaced: replaces,
            },
          };
        }
        if (Date.now() >= deadline) {
          await file.pause();
          const answer = describeUnfinished(
            offset,
            chunk.totalSize,
            `gyll file get -t ${tabWord(files.tab)} ${shellWord(remote)} ${shellWord(target)}`,
          );
          if (!file.isInPlace) {
            answer.notes!.push(
              `until then they are in ${file.writtenTo}, and ${target} is not touched`,
            );
          }
          return answer;
        }
      }
    } catch (error) {
      await file.abandon();
      if (!file.isInPlace) throw error;
      const { code, message } = toGyllError(error);
      throw new GyllError(
        code,
        message,
        `${target} is incomplete now. The same call again writes ${from > 0 ? "the rest" : "all of it"}.`,
      );
    }
  },
};

const TRANSFER_POLL_MS = 300;

async function followTransfer(
  gateway: GatewayClient,
  id: string,
  waitMs: number,
): Promise<Answer> {
  const deadline = Date.now() + waitMs;
  for (;;) {
    const transfer = await gateway.request<Transfer | null>(
      "filesystem:getTransfer",
      { transferId: id },
    );
    if (!transfer) {
      throw new GyllError(
        "NO_SUCH_TRANSFER",
        `No transfer has the id ${id}.`,
        "GyShell forgets a transfer 15 minutes after its end.",
      );
    }
    const progress = `${transfer.transferredFiles} of ${transfer.totalFiles} files, ${formatBytes(transfer.bytesDone)} of ${formatBytes(transfer.totalBytes)}`;
    const json = {
      transferId: id,
      status: transfer.status,
      bytesDone: transfer.bytesDone,
      totalBytes: transfer.totalBytes,
      transferredFiles: transfer.transferredFiles,
      totalFiles: transfer.totalFiles,
    };
    if (transfer.status === "success") {
      const skippedLinks = transfer.skippedLinks ?? [];
      return {
        notes: [
          `copied ${transfer.totalFiles} ${transfer.totalFiles === 1 ? "file" : "files"}, ${formatBytes(transfer.totalBytes)}, to ${transfer.targetName ? nameIn(transfer.targetDirPath, transfer.targetName) : transfer.targetDirPath}`,
          ...(skippedLinks.length > 0
            ? [
                `skipped, because they lead nowhere or in a circle: ${skippedLinks.map(shellWord).join(" ")}`,
              ]
            : []),
        ],
        json: { ...json, skippedLinks },
      };
    }
    if (transfer.status === "error" || transfer.status === "cancelled") {
      const exists = /already exists/i.test(transfer.errorMessage ?? "");
      throw new GyllError(
        "TRANSFER_FAILED",
        `The copy ${transfer.status === "error" ? "failed" : "was cancelled"} after ${progress}. ${transfer.errorMessage ?? ""}`.trim(),
        exists ? "To replace what is there: --overwrite" : undefined,
      );
    }
    if (Date.now() >= deadline) {
      return {
        notes: [
          `still copying after ${formatDuration(waitMs)}: ${progress}. Go on waiting: gyll file wait ${id}`,
        ],
        json,
        exitCode: EXIT_NOT_FINISHED,
      };
    }
    await new Promise((resolve) => setTimeout(resolve, TRANSFER_POLL_MS));
  }
}

export const copy: Command = {
  name: "file copy",
  usage: "-t <tab> <path>... --to <tab> <folder or new name>",
  about: "copy files or folders from one tab's machine to another's",
  flags: [
    TAB_FLAG,
    {
      name: "to",
      value: "tab",
      about: "the tab to copy to; the last word is the place there",
    },
    {
      name: "overwrite",
      about: "replace what is there (without it such a copy is refused)",
    },
    WAIT_FLAG,
  ],
  details: [
    "GyShell does the copy: it goes on when gyll ends. With a local tab it copies between GyShell's own machine and",
    "an SSH host. The last word is a folder when it exists as one or ends with a slash; then the copies keep their",
    "names. Otherwise it is the new name of the one source, in a folder that exists.",
    "A file that is there already is not replaced: the copy is refused, unless you give --overwrite.",
  ].join("\n"),
  examples: [
    "gyll file copy -t web /srv/app/dist --to db /srv/incoming/",
    "gyll file copy -t web /srv/app/app.conf --to db /srv/app/app.conf.web",
  ],
  namesInstance: true,
  async run(args, context) {
    const paths = args.words.map((word) => filePath(word, context));
    if (paths.length < 2) {
      throw usageError(
        "A copy needs at least one path and the place to copy to.",
        `Usage: gyll ${copy.name} ${copy.usage}`,
      );
    }
    const waitMs = readWaitMs(args);
    const files = await openFiles(args, context);
    const target = await requireTab(args, context, "to");
    const sources = await Promise.all(
      paths.slice(0, -1).map((source) => readStat(files, source)),
    );
    const missing = sources.find((source) => !source.exists);
    if (missing)
      throw new GyllError("NO_SUCH_FILE", describeMissing(files.tab, missing));
    const special = sources.find((source) => source.isSpecial);
    if (special)
      throw new GyllError(
        "NOT_A_FILE",
        `${where(files.tab, special.path)} is a pipe, a socket or a device, not a file.`,
      );
    const place = await resolvePlace(
      async (path) =>
        await files.gateway.request<FileStat>("filesystem:stat", {
          terminalId: target.id,
          filePath: path,
        }),
      paths.at(-1)!,
      sources.length,
      target,
    );
    const { id } = await files.gateway.request<Transfer>(
      "filesystem:startTransfer",
      {
        sourceTerminalId: files.tab.id,
        sourcePaths: sources.map((source) => source.path),
        targetTerminalId: target.id,
        targetDirPath: place.folder,
        ...(place.name !== undefined ? { targetName: place.name } : {}),
        conflictStrategy: args.has("overwrite") ? "overwrite" : "error",
      },
    );
    return await followTransfer(files.gateway, id, waitMs);
  },
};

/** The folder to copy into, and the new name when the last word gives one. */
async function resolvePlace(
  stat: (path: string) => Promise<FileStat>,
  given: string,
  sourceCount: number,
  target: NamedTab,
): Promise<{ folder: string; name?: string }> {
  const found = await stat(given);
  if (found.isDirectory) return { folder: found.path };
  const folderNeeded = (folder: string, why: string): GyllError =>
    new GyllError(
      "NO_SUCH_FOLDER",
      `${where(target, folder)} is no folder${why}.`,
      `gyll file mkdir -t ${tabWord(target)} ${shellWord(folder)}`,
    );
  if (/[\\/]$/.test(given)) throw folderNeeded(found.path, "");
  if (sourceCount > 1) {
    throw folderNeeded(found.path, ", and several sources need one");
  }
  const at = Math.max(
    found.path.lastIndexOf("/"),
    found.path.lastIndexOf("\\"),
  );
  // "/name" and "C:\\name" lie in a root, which keeps its slash.
  const isRoot = at === 0 || /^[A-Za-z]:$/.test(found.path.slice(0, at));
  const parent = await stat(found.path.slice(0, isRoot ? at + 1 : at));
  if (!parent.isDirectory) throw folderNeeded(parent.path, "");
  return { folder: parent.path, name: found.path.slice(at + 1) };
}

export const waitForCopy: Command = {
  name: "file wait",
  usage: "<transfer-id> [--wait <s>]",
  about: "go on waiting for a `file copy`",
  flags: [WAIT_FLAG],
  examples: ["gyll file wait fs-transfer:5e0c6a1e-55c9-4d0b-8f0e-4d0c9a530f6f"],
  async run(args, context) {
    const [id] = args.positional("transfer-id");
    return await followTransfer(await context.gateway(), id!, readWaitMs(args));
  },
};
