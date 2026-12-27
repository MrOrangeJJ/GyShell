import { boundText } from "../frame/boundedText";
import type { Command } from "../frame/command";
import { GyllError } from "../frame/errors";
import { formatBytes, formatTime, shellWord, table } from "../frame/format";
import { TAB_FLAG, tabWord } from "./tabs";
import {
  describeMissing,
  filePath,
  openFiles,
  PATHS_NOTE,
  readStat,
  where,
} from "./fileAccess";

export const ls: Command = {
  name: "file ls",
  usage: "-t <tab> [<path>]",
  about: "list a folder",
  flags: [TAB_FLAG],
  details: PATHS_NOTE,
  examples: ["gyll file ls -t web /srv"],
  namesInstance: true,
  async run(args, context) {
    const [given] = args.positional("path?");
    const files = await openFiles(args, context);
    const folder = given && filePath(given, context);
    const listed = await files
      .request<{
        path: string;
        entries: Array<{
          name: string;
          isDirectory: boolean;
          isSymbolicLink: boolean;
          size: number;
          mode?: string;
          modifiedAt?: string;
        }>;
      }>("filesystem:list", folder ? { dirPath: folder } : {})
      .catch(async (error) => {
        // Over SSH a file and a missing folder fail in the same words.
        const found = folder ? await readStat(files, folder) : undefined;
        if (!found || found.isDirectory) throw error;
        throw new GyllError(
          found.exists ? "NOT_A_FOLDER" : "NO_SUCH_FILE",
          `${where(files.tab, found.path)} ${found.exists ? "is a file, not a folder" : "does not exist"}.`,
        );
      });
    const entries = [...listed.entries].sort((left, right) =>
      left.name < right.name ? -1 : left.name > right.name ? 1 : 0,
    );
    const rows = entries.map((entry) => [
      entry.isSymbolicLink ? "link" : entry.isDirectory ? "dir" : "file",
      entry.isDirectory ? "-" : formatBytes(entry.size),
      entry.modifiedAt ? formatTime(new Date(entry.modifiedAt).getTime()) : "-",
      `${entry.name}${entry.isDirectory ? "/" : ""}`,
    ]);
    const bounded = boundText(rows.length ? `${table(rows)}\n` : "");
    return {
      text: bounded.text,
      notes: [
        `${entries.length} ${entries.length === 1 ? "entry" : "entries"} in ${where(files.tab, listed.path)}`,
        ...(bounded.omittedBytes
          ? [
              `the list is cut; narrow it: gyll exec -t ${tabWord(files.tab)} -- 'ls ${shellWord(listed.path)} | grep <text>'`,
            ]
          : []),
      ],
      json: { path: listed.path, entries },
    };
  },
};

export const stat: Command = {
  name: "file stat",
  usage: "-t <tab> <path>",
  about: "whether a path exists, its kind, size and time",
  flags: [TAB_FLAG],
  details: `Exit code 125 when it does not exist. ${PATHS_NOTE}`,
  examples: ["gyll file stat -t web /srv/app/dist"],
  async run(args, context) {
    const [given] = args.positional("path");
    const files = await openFiles(args, context);
    const found = await readStat(files, filePath(given, context));
    if (!found.exists) {
      throw new GyllError("NO_SUCH_FILE", describeMissing(files.tab, found));
    }
    return {
      text: `${table([
        [
          `${found.isSymbolicLink ? "link to " : ""}${found.isDirectory ? "dir" : found.isSpecial ? "special" : "file"}`,
          found.size !== undefined ? `${found.size} bytes` : "-",
          found.modifiedAt ? formatTime(found.modifiedAt) : "-",
          found.path,
        ],
      ])}\n`,
      json: { ...found },
    };
  },
};

const parentOf = (folder: string): string | undefined => {
  const trimmed = folder.replace(/[\\/]+$/, "");
  const at = Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("\\"));
  if (at < 0) return undefined;
  const parent = trimmed.slice(0, at);
  return parent === "" || /^[A-Za-z]:$/.test(parent) ? undefined : parent;
};

export const mkdir: Command = {
  name: "file mkdir",
  usage: "-t <tab> <path>",
  about: "create a folder, with the folders above it",
  flags: [TAB_FLAG],
  details: `Nothing happens when it exists. ${PATHS_NOTE}`,
  examples: ["gyll file mkdir -t web /srv/app/logs"],
  namesInstance: true,
  async run(args, context) {
    const [given] = args.positional("path");
    const files = await openFiles(args, context);
    const target = await readStat(files, filePath(given, context));
    const missing: string[] = [];
    for (
      let folder: string | undefined = target.path, found = target;
      folder !== undefined;
      folder = parentOf(folder),
        found = folder ? await readStat(files, folder) : found
    ) {
      if (found.exists && !found.isDirectory) {
        throw new GyllError(
          "NOT_A_FOLDER",
          `${where(files.tab, folder)} is a file.`,
        );
      }
      if (found.exists) break;
      missing.unshift(folder);
    }
    for (const folder of missing) {
      await files.request("filesystem:createDirectory", { dirPath: folder });
    }
    return {
      notes: [
        missing.length
          ? `created ${where(files.tab, target.path)}`
          : `${where(files.tab, target.path)} exists already`,
      ],
      json: { path: target.path, created: missing },
    };
  },
};

export const mv: Command = {
  name: "file mv",
  usage: "-t <tab> <from> <to>",
  about: "move or rename on the same machine",
  flags: [TAB_FLAG],
  details: `Refuses to replace an existing file. A link is moved itself, not what it leads to. ${PATHS_NOTE}`,
  examples: ["gyll file mv -t web app.log app.old.log"],
  namesInstance: true,
  async run(args, context) {
    const [from, to] = args.positional("from", "to");
    const files = await openFiles(args, context);
    const source = await readStat(files, filePath(from, context));
    const target = await readStat(files, filePath(to, context));
    if (!source.exists && !source.isSymbolicLink)
      throw new GyllError("NO_SUCH_FILE", describeMissing(files.tab, source));
    const name = source.path
      .replace(/[\\/]+$/, "")
      .split(/[\\/]/)
      .at(-1)!;
    const final = target.isDirectory
      ? await readStat(files, `${target.path.replace(/[\\/]+$/, "")}/${name}`)
      : target;
    if (final.exists || final.isSymbolicLink) {
      throw new GyllError(
        "FILE_EXISTS",
        `${where(files.tab, final.path)} exists already.`,
        "Remove it first if it is to be replaced.",
      );
    }
    await files.request("filesystem:renamePath", {
      sourcePath: source.path,
      targetPath: final.path,
    });
    return {
      notes: [`moved to ${where(files.tab, final.path)}`],
      json: { from: source.path, to: final.path },
    };
  },
};

export const rm: Command = {
  name: "file rm",
  usage: "-t <tab> <path> [-r]",
  about: "delete a file, or a folder with -r",
  flags: [
    TAB_FLAG,
    {
      name: "recursive",
      short: "r",
      about: "delete a folder with everything in it",
    },
  ],
  details: `There is no way back. Of a link only the link is deleted, never what it leads to. ${PATHS_NOTE}`,
  examples: ["gyll file rm -t web /srv/app/old.log"],
  namesInstance: true,
  async run(args, context) {
    const [given] = args.positional("path");
    const files = await openFiles(args, context);
    const found = await readStat(files, filePath(given, context));
    const isFolder = found.isDirectory && !found.isSymbolicLink;
    if (!found.exists && !found.isSymbolicLink) {
      throw new GyllError("NO_SUCH_FILE", describeMissing(files.tab, found));
    }
    if (isFolder && !args.has("recursive")) {
      throw new GyllError(
        "IS_A_FOLDER",
        `${where(files.tab, found.path)} is a folder.`,
        "With everything in it: -r",
      );
    }
    await files.request("filesystem:deletePath", {
      targetPath: found.path,
      ...(isFolder ? { recursive: true } : {}),
    });
    return {
      notes: [
        `deleted ${found.isSymbolicLink ? "the link " : ""}${where(files.tab, found.path)}`,
      ],
      json: { path: found.path },
    };
  },
};
