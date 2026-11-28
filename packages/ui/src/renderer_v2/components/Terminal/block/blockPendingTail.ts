/**
 * The terminal's latest rows that belong to no block, shown read-only in the
 * Block view so a waiting question is never invisible there. Pure and
 * DOM-free: rows are read through a probe, so specs use plain arrays.
 *
 * - No block yet: the visible screen's last rows (a login banner, an SSH
 *   password or host-key question, an rc-file "[Y/n]", or the first prompt).
 * - After a finished block: only when something besides the bare prompt
 *   follows it (a background job printing, a question asked outside shell
 *   integration). That is more logical lines than the prompt takes, unless
 *   they only repeat the prompt (an empty Enter or Ctrl+C at the prompt runs
 *   no command), or the cursor moved below them: a bare prompt keeps the
 *   cursor on its input line, while output printed onto the prompt line ends
 *   with the cursor on a fresh row. The prompt's height is measured on the
 *   prompt before the last block: its input row plus the lines directly
 *   above it, up to a blank row or the block before it (the top of the
 *   buffer before the first block), at most PROMPT_MAX_LINES
 *   (`readPromptInfoLines`), so two-line prompts (Starship, Powerlevel10k)
 *   do not count as output. Those lines count only if the live prompt
 *   repeats them; output that sat right above that prompt (a background
 *   job, a banner) does not. A transient prompt (Starship, Powerlevel10k)
 *   rewrites the prompt before the last block to one line; the live prompt
 *   is then measured on itself too (`measureLivePromptLines`). A
 *   repeated prompt is recognized by its prompt part (`promptOfInputLine`);
 *   a prompt without a delimiter, or one that changes on every line (a
 *   clock), shows its repeats as output.
 * - A running block shows its own live tail down to the end of the buffer,
 *   so there is nothing after it to show.
 */

/** Rows of the tail shown at most (the newest ones). */
export const PENDING_TAIL_MAX_ROWS = 8;

export interface TailRowProbe {
  /** No visible text on the row. */
  blank: boolean;
  /** Soft-wrapped continuation of the row above (same logical line). */
  wrapped: boolean;
  /** The row's text (trailing whitespace may be kept). */
  text: string;
}

export type TailRowReader = (line: number) => TailRowProbe | undefined;

/** Rows `[start, end)` of the normal buffer to show. */
export interface PendingTail {
  start: number;
  end: number;
}

/** A non-blank row that starts a logical line. */
const startsLine = (row: TailRowProbe | undefined): boolean =>
  Boolean(row && !row.blank && !row.wrapped);

/**
 * The prompt part of an input line: up to its first prompt delimiter
 * ($ # % > ❯ ›) followed by whitespace or the end ("host:~ me$ ls" ->
 * "host:~ me$"), as `commandFromPromptLine` reads commands. Undefined when
 * the line has none (output, a question).
 */
export const promptOfInputLine = (text: string): string | undefined =>
  text.trimEnd().match(/^(.*?[$#>%\u276f\u203a])(?:\s|$)/)?.[1];

/**
 * Whether `text`, the logical line `index` places above the bare prompt
 * (`prompt`, newest line first), repeats that prompt: its input line with
 * the same prompt part (anything typed after it, such as an abandoned
 * command or `^C`, is ignored), or one of its other lines exactly.
 */
const repeatsPrompt = (
  text: string,
  prompt: readonly string[],
  index: number,
): boolean => {
  if (prompt.length === 0) return false;
  const expected = prompt[index % prompt.length];
  if (index % prompt.length !== 0) return text.trimEnd() === expected.trimEnd();
  const part = promptOfInputLine(expected);
  return part !== undefined && promptOfInputLine(text) === part;
};

/** Logical lines a prompt takes at most: taller prompts are rare. */
export const PROMPT_MAX_LINES = 3;

/**
 * The lines a prompt prints above its input row (the start of its input
 * line, which it shares with the command), oldest first: the non-blank run
 * directly above it, up to the nearest blank row (prompts that add a line
 * break start with one) or `floor` (the end of the block before it, or the
 * top of the buffer). Undefined when the run with its input line is taller
 * than PROMPT_MAX_LINES: that is output (a background job, a banner), not a
 * prompt. Reads at most PROMPT_MAX_LINES rows of text.
 */
export const readPromptInfoLines = (
  readRow: TailRowReader,
  floor: number,
  inputRow: number,
): string[] | undefined => {
  const info: string[] = [];
  for (let line = inputRow - 1; line >= Math.max(0, floor); line -= 1) {
    const row = readRow(line);
    if (!row || row.blank) break;
    if (row.wrapped) continue;
    info.unshift(row.text);
    if (info.length + 1 > PROMPT_MAX_LINES) return undefined;
  }
  return info;
};

/**
 * Logical lines of the prompt before the last block (`readPromptInfoLines`
 * plus its input line), bounded by the end of the block before it; 1 when
 * the run above is too tall to be a prompt.
 */
export const measurePromptLines = (
  readRow: TailRowReader,
  from: number,
  inputRow: number,
): number => (readPromptInfoLines(readRow, from, inputRow)?.length ?? 0) + 1;

/** The same before the first block, bounded by the top of the buffer. */
export const measureFirstPromptLines = (
  readRow: TailRowReader,
  inputRow: number,
): number => measurePromptLines(readRow, 0, inputRow);

/** The newest `count` logical lines of `[regionStart, end)`, newest first,
 *  as `resolvePendingTail` counts them. */
const readNewestLines = (
  readRow: TailRowReader,
  regionStart: number,
  end: number,
  count: number,
): string[] => {
  const lines: string[] = [];
  for (let line = end - 1; line >= regionStart && lines.length < count; line -= 1) {
    const row = readRow(line);
    if (row && (startsLine(row) || (line === regionStart && !row.blank))) {
      lines.push(row.text);
    }
  }
  return lines;
};

/**
 * Logical lines of the live prompt after the last block, measured on itself:
 * its input line (the newest, ending at `inputRow`, which must look like one:
 * `promptOfInputLine`) plus the lines directly above it, when that run starts
 * right after a blank row inside the region (two-line prompts such as
 * Starship's or Powerlevel10k's print one) and takes at most
 * PROMPT_MAX_LINES. Otherwise 0: the newest line is output or a
 * question, or the run reaches the block or is taller, so it could be output
 * above a one-line prompt. Output printed after a blank row right above a
 * fresh prompt can still count as prompt; nothing waits for the user then.
 *
 * It matters for transient prompts, which rewrite the prompt before the last
 * block to one line (`❯ cmd`) while the live one keeps two.
 */
export const measureLivePromptLines = (
  readRow: TailRowReader,
  inputRow: number,
  regionStart: number,
): number => {
  let line = inputRow;
  while (line > regionStart && readRow(line)?.wrapped) line -= 1;
  const input = readRow(line);
  if (!input || promptOfInputLine(input.text) === undefined) return 0;
  let lines = 1;
  for (line -= 1; line >= regionStart; line -= 1) {
    const row = readRow(line);
    if (!row) return 0;
    if (row.blank) return lines;
    if (row.wrapped) continue;
    lines += 1;
    if (lines > PROMPT_MAX_LINES) return 0;
  }
  return 0;
};

export const resolvePendingTail = (input: {
  readRow: TailRowReader;
  /** Rows in use (trailing unused screen rows excluded). */
  lineCount: number;
  /** First row of the visible screen (buffer.baseY). */
  viewportTop: number;
  /** The cursor's row (buffer.baseY + buffer.cursorY). */
  cursorLine: number;
  /** The newest block, if any. */
  last?: {
    /** Its input row (prompt and command). */
    startLine: number;
    /** End (exclusive) of its rows, trailing blank rows excluded. */
    end: number;
    running: boolean;
    /** Its last output row also holds the next prompt. */
    endSharesNextRow: boolean;
  };
  /** End of the block before the newest one, if any. */
  previousEnd?: number;
  maxRows?: number;
}): PendingTail | undefined => {
  const { readRow, last } = input;
  if (last?.running) return undefined;
  const lineCount = Math.max(0, input.lineCount);
  const regionStart = Math.min(
    lineCount,
    Math.max(0, last ? last.end : input.viewportTop),
  );
  let end = lineCount;
  while (end > regionStart && readRow(end - 1)?.blank !== false) end -= 1;
  if (end <= regionStart) return undefined;

  // Logical lines of the bare prompt that follows the last block: as tall as
  // the prompt before it (rows of it that share the block's last row are
  // inside the block already), or as the live prompt measured on itself
  // (a transient prompt left the one before it a single line).
  let promptLines = 0;
  if (last) {
    const info = readPromptInfoLines(
      readRow,
      input.previousEnd ?? 0,
      last.startLine,
    );
    let previousHeight = (info?.length ?? 0) + 1;
    // Lines above the prompt before the last block are only its own if the
    // live prompt repeats them (they are the same prompt); otherwise they
    // are output that happened to sit right above it (a background job, a
    // banner), and the prompt is one line.
    if (info && info.length > 0) {
      // newest[k] (k ≥ 1) is the line k above the live input line, matched
      // with info[info.length - k]; lines the region does not have yet are
      // not compared.
      const newest = readNewestLines(readRow, regionStart, end, previousHeight);
      const repeated = newest.every(
        (text, k) =>
          k === 0 || text.trimEnd() === info[info.length - k].trimEnd(),
      );
      if (!repeated) previousHeight = 1;
    }
    promptLines = Math.max(
      0,
      previousHeight - (last.endSharesNextRow ? 1 : 0),
      measureLivePromptLines(readRow, end - 1, regionStart),
    );
  }

  // Output printed onto the prompt line leaves the cursor on a fresh row
  // below it; a bare prompt keeps the cursor on its input line.
  let pending = input.cursorLine >= end;
  // Otherwise: logical lines below the block, newest first. The newest
  // `promptLines` are the bare prompt; any line above them is pending output
  // unless it repeats that prompt (an empty Enter, or Ctrl+C at the prompt,
  // creates no command). The region's first row starts a line even when it
  // continues one that began inside the block.
  const prompt: string[] = [];
  let lines = 0;
  for (let line = end - 1; !pending && line >= regionStart; line -= 1) {
    const row = readRow(line);
    const counts =
      startsLine(row) || (line === regionStart && row?.blank === false);
    if (!row || !counts) continue;
    if (lines < promptLines) prompt.push(row.text);
    else pending = !repeatsPrompt(row.text, prompt, lines);
    lines += 1;
  }
  if (!pending) return undefined;

  let start = Math.max(regionStart, end - (input.maxRows ?? PENDING_TAIL_MAX_ROWS));
  while (start < end && readRow(start)?.blank !== false) start += 1;
  return { start, end };
};
