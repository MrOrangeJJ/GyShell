import type { TextEdit, TextEditReport } from "@gyshell/shared";
import { cutBeginning, MAX_ANSWER_BYTES } from "../frame/boundedText";
import type { Command, Flag } from "../frame/command";
import { GyllError, usageError } from "../frame/errors";
import { formatBytes, shellWord } from "../frame/format";
import { readStdin, readStdinBytes } from "../frame/stdin";
import { TAB_FLAG, tabWord } from "./tabs";
import {
  CHUNK_BYTES,
  PATHS_NOTE,
  filePath,
  type FileCall,
  openFiles,
  where,
  readChunk,
  readStat,
  upload,
} from "./fileAccess";

const FULL_FILE_FLAG: Flag = {
  name: "full",
  about: "print all of it, for a pipe (default: 16 KB)",
};

/** Lines from `fromLine` on, reading no more of the file than needed. */
async function readLines(
  files: FileCall,
  file: string,
  request: {
    fromLine: number;
    fromByte: number;
    lines?: number;
    full: boolean;
  },
): Promise<{ bytes: Buffer; more: boolean; totalSize: number }> {
  const lastLine = request.lines
    ? request.fromLine + request.lines
    : Number.POSITIVE_INFINITY;
  const wanted: Buffer[] = [];
  let wantedBytes = 0;
  let line = 1;
  let offset = request.fromByte;
  for (;;) {
    const chunk = await readChunk(files, file, offset);
    if (
      offset === request.fromByte &&
      chunk.bytes.subarray(0, 8000).includes(0)
    ) {
      throw new GyllError(
        "BINARY_FILE",
        `${where(files.tab, file)} is a binary file (${formatBytes(chunk.totalSize)}).`,
        `Fetch it: gyll file get -t ${tabWord(files.tab)} ${shellWord(file)} <local-path>`,
      );
    }
    let start = 0;
    while (line < request.fromLine && start < chunk.bytes.length) {
      const lineEnd = chunk.bytes.indexOf(0x0a, start);
      if (lineEnd === -1) start = chunk.bytes.length;
      else {
        start = lineEnd + 1;
        line += 1;
      }
    }
    let end = start;
    while (
      line >= request.fromLine &&
      line < lastLine &&
      end < chunk.bytes.length
    ) {
      const lineEnd = chunk.bytes.indexOf(0x0a, end);
      if (lineEnd === -1) end = chunk.bytes.length;
      else {
        end = lineEnd + 1;
        line += 1;
      }
    }
    wanted.push(chunk.bytes.subarray(start, end));
    wantedBytes += end - start;
    offset = chunk.nextOffset;
    const done = chunk.eof || line >= lastLine;
    if (done || (!request.full && wantedBytes > MAX_ANSWER_BYTES)) {
      return {
        bytes: Buffer.concat(wanted),
        more: !(chunk.eof && end === chunk.bytes.length),
        totalSize: chunk.totalSize,
      };
    }
  }
}

/** Where a line begins, counted without keeping what stands before it. */
async function startOfLine(
  files: FileCall,
  file: string,
  line: number,
): Promise<number> {
  let current = 1;
  let offset = 0;
  while (current < line) {
    const chunk = await readChunk(files, file, offset);
    for (
      let at = chunk.bytes.indexOf(0x0a);
      at !== -1;
      at = chunk.bytes.indexOf(0x0a, at + 1)
    ) {
      current += 1;
      if (current === line) return offset + at + 1;
    }
    if (chunk.eof) break;
    offset = chunk.nextOffset;
  }
  return offset;
}

export const read: Command = {
  name: "file read",
  usage: "-t <tab> <path> [--from-line <n>] [--lines <n>] [--full]",
  about: "print a text file",
  flags: [
    TAB_FLAG,
    { name: "from-line", value: "n", about: "start at this line" },
    {
      name: "from-byte",
      value: "n",
      about: "start at this byte (for files with very long lines)",
    },
    { name: "lines", value: "n", about: "at most this many lines" },
    FULL_FILE_FLAG,
  ],
  details: PATHS_NOTE,
  examples: [
    "gyll file read -t web /etc/hosts",
    "gyll file read -t web src/app.ts --from-line 200 --lines 60",
  ],
  async run(args, context) {
    const [given] = args.positional("path");
    const file = filePath(given, context);
    const max = Number.MAX_SAFE_INTEGER;
    const fromLine = args.integer("from-line", { min: 1, max }) ?? 1;
    const lines = args.integer("lines", { min: 1, max });
    const fromByte = args.integer("from-byte", { min: 0, max });
    if (fromByte !== undefined && args.has("from-line")) {
      throw usageError("Give only one of --from-line and --from-byte.");
    }
    const full = args.has("full");
    const files = await openFiles(args, context);
    const found = await readLines(files, file, {
      fromLine,
      fromByte: fromByte ?? 0,
      lines,
      full,
    });
    const shown = full
      ? found.bytes
      : cutBeginning(found.bytes, MAX_ANSWER_BYTES);
    const cut = shown.length < found.bytes.length;
    const text = shown.toString("utf8");
    const nextLine = fromLine + (text.match(/\n/g)?.length ?? 0);
    const again = `gyll file read -t ${tabWord(files.tab)} ${shellWord(file)}`;
    // Within a line, or counted in bytes from the start, only a byte says where to go on.
    const nextByte = await (async () => {
      if (fromByte !== undefined) {
        return cut || found.more ? fromByte + shown.length : undefined;
      }
      return cut && !text.endsWith("\n")
        ? (await startOfLine(files, file, fromLine)) + shown.length
        : undefined;
    })();
    const isUtf8 = Buffer.from(text, "utf8").equals(shown);
    return {
      text: shown,
      notes: [
        ...(cut
          ? [
              nextByte !== undefined
                ? `shown to byte ${nextByte} of ${found.totalSize}. Go on: ${again} --from-byte ${nextByte}`
                : `shown to line ${nextLine - 1}; the file is ${formatBytes(found.totalSize)}. Go on: ${again} --from-line ${nextLine}`,
            ]
          : []),
        ...(isUtf8
          ? []
          : [
              "the file is not UTF-8 text: some characters do not show, and `file edit` refuses it",
            ]),
        ...(found.bytes.length === 0
          ? [
              found.totalSize === 0
                ? "the file is empty"
                : fromByte !== undefined
                  ? `the file has only ${found.totalSize} bytes`
                  : `the file has fewer than ${fromLine} lines`,
            ]
          : []),
      ],
      json: {
        path: file,
        content: text,
        ...(fromByte !== undefined ? { fromByte } : { fromLine }),
        ...(nextByte !== undefined
          ? { nextByte }
          : cut || found.more
            ? { nextLine }
            : {}),
        ...(isUtf8 ? {} : { encoding: "not UTF-8" }),
        size: found.totalSize,
        truncated: cut,
      },
    };
  },
};

export const write: Command = {
  name: "file write",
  usage: "-t <tab> <path> <<'EOF' ... EOF",
  about: "write a file from stdin, byte for byte, replacing what is there",
  flags: [
    TAB_FLAG,
    { name: "empty", about: "write an empty file (stdin is not read)" },
  ],
  details: `${PATHS_NOTE}\nTo change a part of a file use \`file edit\`; for a file of your own machine \`file put\`.\nA new file is not executable (usually mode 644), an existing one keeps its mode. Executable:\ngyll exec -t <tab> -- 'chmod +x <path>'`,
  examples: ["gyll file write -t web app.env <<'EOF'\nPORT=8080\nEOF"],
  namesInstance: true,
  async run(args, context) {
    const [given] = args.positional("path");
    const file = filePath(given, context);
    const bytes = args.has("empty")
      ? Buffer.alloc(0)
      : await readStdinBytes(context.stdin, {
          message: "No content came on stdin, so nothing was written.",
          hint: `gyll file write -t <tab> ${shellWord(file)} <<'EOF' ... An empty file: --empty`,
        });
    if (bytes.length === 0 && !args.has("empty")) {
      throw usageError(
        "The content on stdin is empty, so nothing was written.",
        "If the file is to be empty: --empty",
      );
    }
    const files = await openFiles(args, context);
    const { exists: replaces } = await readStat(files, file);
    await upload(
      files,
      file,
      async (offset) => bytes.subarray(offset, offset + CHUNK_BYTES),
      bytes.length,
    );
    return {
      notes: [
        `wrote ${formatBytes(bytes.length)} to ${where(files.tab, file)}${replaces ? ", replacing the file that was there" : ""}`,
      ],
      json: { path: file, size: bytes.length, replaced: replaces },
    };
  },
};

const BLOCK_START = /^(<{5,})\s*(?:SEARCH|OLD|ORIGINAL)?\s*$/;
const END_LABEL = /^\s*(?:REPLACE|NEW|UPDATED)?\s*$/;

/** A line that begins with exactly this many of the character: a marker of the block, or text that looks like one. */
const isMarker = (line: string, character: string, length: number): boolean =>
  line.startsWith(character.repeat(length)) && line[length] !== character;

/**
 * Edits as models write them: old lines, a separator, new lines. The separator and the end are as long as the opening
 * marker. Text that holds such a line itself leaves open where the block is divided: that is refused and never guessed,
 * because a wrong guess damages the file.
 */
export function parseEditBlocks(text: string): TextEdit[] {
  const lines = text.split(/\r?\n/);
  const edits: TextEdit[] = [];
  let index = 0;
  while (index < lines.length) {
    const start = BLOCK_START.exec(lines[index]);
    if (!start) {
      if (lines[index].trim()) {
        throw usageError(
          `Line ${index + 1} of the edit is outside of any block.`,
          "A block is: <<<<<<< SEARCH, the old lines, =======, the new lines, >>>>>>> REPLACE",
        );
      }
      index += 1;
      continue;
    }
    const { length } = start[1];
    const first = index + 1;
    const end = lines.findIndex(
      (line, at) =>
        at >= first &&
        isMarker(line, ">", length) &&
        END_LABEL.test(line.slice(length)),
    );
    if (end === -1) {
      throw usageError(
        `The block that begins in line ${first} of the edit has no end: ${">".repeat(length)} REPLACE is missing.`,
        `Its markers must be as long as the first one, ${length} characters.`,
      );
    }
    const body = lines.slice(first, end);
    const separators = body.flatMap((line, at) =>
      isMarker(line, "=", length) && !line.slice(length).trim() ? [at] : [],
    );
    const lookalike = body.findIndex(
      (line) => isMarker(line, "<", length) || isMarker(line, ">", length),
    );
    if (separators.length !== 1 || lookalike !== -1) {
      const longer = length + 3;
      throw usageError(
        separators.length === 0
          ? `The block that begins in line ${first} of the edit has no separator: a line of exactly ${length} "=" is missing.`
          : `The block that begins in line ${first} of the edit is ambiguous: ${
              separators.length > 1
                ? `lines ${separators.map((at) => at + first + 1).join(" and ")} can both be its separator`
                : `line ${lookalike + first + 1} looks like one of its markers`
            }. Nothing was changed.`,
        `Text with such lines needs longer markers, all of the same length: ${"<".repeat(longer)} SEARCH, ${"=".repeat(longer)}, ${">".repeat(longer)} REPLACE. For a short text: --old and --new.`,
      );
    }
    const [separator] = separators;
    if (separator === 0) {
      throw usageError(
        `The block that begins in line ${first} of the edit has no old lines.`,
        "To insert lines, repeat the line next to them in both parts. To write a whole file: gyll file write",
      );
    }
    const newLines = body.slice(separator + 1);
    edits.push({
      oldText: `${body.slice(0, separator).join("\n")}\n`,
      newText: newLines.length ? `${newLines.join("\n")}\n` : "",
      wholeLines: true,
    });
    index = end + 1;
  }
  return edits;
}

const MAX_DIFF_BYTES = 6 * 1024;

export const edit: Command = {
  name: "file edit",
  usage:
    "-t <tab> <path> (--old <text> --new <text> [--all] | <<'EOF' blocks EOF)",
  about: "replace exact text in a file; prints the diff",
  flags: [
    TAB_FLAG,
    {
      name: "old",
      value: "text",
      about: "the text to replace, exactly as in the file",
    },
    { name: "new", value: "text", about: "what replaces it (may be empty)" },
    {
      name: "all",
      about: "replace every occurrence; without it there must be exactly one",
    },
  ],
  details: [
    "For whole lines, or several places at once, give blocks on stdin. All of them are applied, or none:",
    "",
    "  gyll file edit -t web /srv/app/app.conf <<'EOF'",
    "  <<<<<<< SEARCH",
    "  port = 80",
    "  =======",
    "  port = 8080",
    "  >>>>>>> REPLACE",
    "  EOF",
    "",
    "The separator and the end are exactly as long as the first marker. Text that holds such a line itself needs longer",
    "ones, for example ten characters each.",
    "",
    PATHS_NOTE,
  ].join("\n"),
  examples: [
    "gyll file edit -t web app.conf --old 'debug = true' --new 'debug = false'",
  ],
  namesInstance: true,
  async run(args, context) {
    const [given] = args.positional("path");
    const file = filePath(given, context);
    const oldText = args.get("old");
    const newText = args.get("new");
    if ((oldText === undefined) !== (newText === undefined)) {
      throw usageError(
        `--${oldText === undefined ? "old" : "new"} is missing: --old and --new belong together.`,
      );
    }
    if (oldText === "")
      throw usageError(
        "--old is empty.",
        "To write a whole file: gyll file write",
      );
    const edits =
      oldText !== undefined
        ? [
            {
              oldText,
              newText: newText!,
              ...(args.has("all") ? { replaceAll: true } : {}),
            },
          ]
        : parseEditBlocks(
            await readStdin(context.stdin, {
              message: "There is no edit.",
              hint: "Give --old and --new, or blocks on stdin: gyll file edit --help",
            }),
          ).map((block) => ({
            ...block,
            ...(args.has("all") ? { replaceAll: true } : {}),
          }));
    if (edits.length === 0)
      throw usageError(
        "There is no edit block on stdin.",
        "See gyll file edit --help",
      );
    const files = await openFiles(args, context);
    const report = await files.request<TextEditReport>(
      "filesystem:editTextFile",
      {
        filePath: file,
        edits,
      },
    );
    // What stands before the first place names the file, which the reader knows.
    const diff = report.diff.slice(Math.max(0, report.diff.search(/^@@/m)));
    const isLong = Buffer.byteLength(diff) > MAX_DIFF_BYTES;
    return {
      text: isLong
        ? cutBeginning(Buffer.from(diff), MAX_DIFF_BYTES).toString("utf8")
        : `${diff.trimEnd()}\n`,
      notes: [
        `replaced ${report.replacements} ${report.replacements === 1 ? "place" : "places"} in ${where(files.tab, file)}${isLong ? "; the diff is cut" : ""}`,
      ],
      json: { path: file, replacements: report.replacements, diff },
    };
  },
};
