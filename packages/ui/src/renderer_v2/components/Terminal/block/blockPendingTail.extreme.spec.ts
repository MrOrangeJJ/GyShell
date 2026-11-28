import assert from "node:assert/strict";
import {
  PROMPT_MAX_LINES,
  PENDING_TAIL_MAX_ROWS,
  measureFirstPromptLines,
  measureLivePromptLines,
  measurePromptLines,
  promptOfInputLine,
  readPromptInfoLines,
  resolvePendingTail,
  type TailRowReader,
} from "./blockPendingTail";

/** Rows as text; a leading "↪" marks a soft-wrapped continuation row. */
const reader =
  (rows: readonly string[]): TailRowReader =>
  (line) => {
    const row = rows[line];
    if (row === undefined) return undefined;
    const wrapped = row.startsWith("↪");
    const text = row.replace("↪", "");
    return { blank: !text.trim(), wrapped, text };
  };

/** Last visible row: where a bare prompt keeps the cursor. */
const lastVisibleRow = (rows: readonly string[]): number => {
  let line = rows.length - 1;
  while (line > 0 && !rows[line].replace("↪", "").trim()) line -= 1;
  return Math.max(0, line);
};

const tail = (
  rows: readonly string[],
  options: Partial<Parameters<typeof resolvePendingTail>[0]> = {},
) =>
  resolvePendingTail({
    readRow: reader(rows),
    lineCount: rows.length,
    viewportTop: 0,
    cursorLine: lastVisibleRow(rows),
    ...options,
  });

// ---------------------------------------------------------------------------
// No block yet: the visible screen's last rows, whatever they are.
// ---------------------------------------------------------------------------

// SSH password and host-key questions while connecting.
assert.deepEqual(tail(["user@host's password: "]), { start: 0, end: 1 });
{
  const rows = [
    "The authenticity of host 'example (10.0.0.1)' can't be established.",
    "ED25519 key fingerprint is SHA256:abc.",
    "This key is not known by any other names.",
    "Are you sure you want to continue connecting (yes/no/[fingerprint])? ",
  ];
  assert.deepEqual(tail(rows), { start: 0, end: 4 });
}
// An rc-file question, a banner and the first prompt.
assert.deepEqual(tail(["Last login: Mon", "Update tools now? [Y/n] "]), {
  start: 0,
  end: 2,
});
assert.deepEqual(tail(["", "Welcome", "", "host:~ me$ ", "", ""]), {
  start: 1,
  end: 4,
});
// Nothing printed yet (still connecting): no tail.
assert.equal(tail([]), undefined);
assert.equal(tail(["", "", ""]), undefined);
// Only the visible screen counts; scrollback above it is not the tail.
assert.deepEqual(tail(["old 1", "old 2", "", "Password: "], { viewportTop: 2 }), {
  start: 3,
  end: 4,
});
assert.equal(tail(["old 1", "old 2", "", ""], { viewportTop: 2 }), undefined);
// The newest rows only, without leading blank rows.
{
  const rows = Array.from({ length: 30 }, (_, index) => `line ${index}`);
  assert.deepEqual(tail(rows), { start: 30 - PENDING_TAIL_MAX_ROWS, end: 30 });
  assert.deepEqual(tail(rows, { maxRows: 3 }), { start: 27, end: 30 });
  const gap = ["a", "", "", "b"];
  assert.deepEqual(tail(gap, { maxRows: 3 }), { start: 3, end: 4 });
}

// ---------------------------------------------------------------------------
// After a finished block: only output besides the bare prompt.
// ---------------------------------------------------------------------------

// Rows: 0 "$ ls" | 1 output | 2 "$ pwd" | 3 output | 4 prompt ...
const twoBlocks = (after: string[]) => ["$ ls", "a.txt", "$ pwd", "/home", ...after];
const lastBlock = (overrides = {}) => ({
  startLine: 2,
  end: 4,
  running: false,
  endSharesNextRow: false,
  ...overrides,
});

// The bare prompt (being typed at or not) is no pending output.
for (const after of [["$ "], ["$ git sta"], ["$ a-very-long-command", "↪continued"], ["$ ", "", ""]]) {
  assert.equal(
    tail(twoBlocks(after), { last: lastBlock(), previousEnd: 2 }),
    undefined,
    JSON.stringify(after),
  );
}
// A background job printed onto the prompt line (bash): one logical line,
// but the cursor moved to the fresh row below it. Typing at the prompt never
// does that. Shown, prompt row included.
assert.deepEqual(
  tail(twoBlocks(["$ later-output", ""]), {
    last: lastBlock(),
    previousEnd: 2,
    cursorLine: 5,
  }),
  { start: 4, end: 5 },
);
assert.equal(
  tail(twoBlocks(["$ git status", ""]), { last: lastBlock(), previousEnd: 2, cursorLine: 4 }),
  undefined,
  "the cursor still on the input line: being typed",
);
// The cursor on a blank row before anything follows the block (the prompt is
// not drawn yet): nothing to show.
assert.equal(
  tail(twoBlocks(["", ""]), { last: lastBlock(), previousEnd: 2, cursorLine: 5 }),
  undefined,
);
// Output printed on its own lines, or above a redrawn prompt (zsh): shown,
// prompt included.
assert.deepEqual(
  tail(twoBlocks(["$ ", "[1]+ Done  make"]), { last: lastBlock(), previousEnd: 2 }),
  { start: 4, end: 6 },
);
assert.deepEqual(
  tail(twoBlocks(["build finished", "$ "]), { last: lastBlock(), previousEnd: 2 }),
  { start: 4, end: 6 },
);
// A question asked outside shell integration.
assert.deepEqual(
  tail(twoBlocks(["$ ", "Overwrite config? [y/N] "]), { last: lastBlock(), previousEnd: 2 }),
  { start: 4, end: 6 },
);
// Continuation prompt of an unfinished multi-line input: the shell waits.
assert.deepEqual(
  tail(twoBlocks(["$ for f in *; do", "> "]), { last: lastBlock(), previousEnd: 2 }),
  { start: 4, end: 6 },
);

// An empty Enter, or Ctrl+C at the prompt, runs no command (no Activity, as
// checked live with this app's shell integration): the prompt repeats. Only
// repeated prompts, with or without abandoned text or ^C, are no output.
assert.equal(promptOfInputLine("host:~ me$ abc^C"), "host:~ me$");
assert.equal(promptOfInputLine("host:~ me$"), "host:~ me$");
assert.equal(promptOfInputLine("❯ "), "❯");
assert.equal(promptOfInputLine("me@host ~ % ls"), "me@host ~ %");
assert.equal(promptOfInputLine("Overwrite config? [y/N] "), undefined);
assert.equal(promptOfInputLine("build finished"), undefined);
{
  const reported = ["$ echo a", "a", "$ ls", "file1", "$ ", "$ "];
  assert.equal(
    tail(reported, { last: lastBlock(), previousEnd: 2, cursorLine: 5 }),
    undefined,
    "one empty Enter",
  );
  for (const after of [
    ["$ ", "$ ", "$ ", "$ "],
    ["$ abc^C", "$ "],
    ["$ ^C", "$ "],
    ["$ ", "$ git checkout -b x^C", "$ git sta"],
    ["$ a-very-long-abandoned", "↪-command^C", "$ "],
  ]) {
    assert.equal(
      tail(twoBlocks(after), { last: lastBlock(), previousEnd: 2 }),
      undefined,
      JSON.stringify(after),
    );
  }
  // Real output between repeated prompts is still shown.
  for (const after of [
    ["$ ", "hello", "$ "],
    ["$ ", "$ ", "[1]+ Done  make", "$ "],
    ["$ ", "Password: "],
    ["$ ", "Overwrite config? [y/N] ", "Overwrite config? [y/N] "],
  ]) {
    assert.ok(
      tail(twoBlocks(after), { last: lastBlock(), previousEnd: 2 }),
      JSON.stringify(after),
    );
  }
  // A prompt without a delimiter cannot be recognized: its repeats show.
  assert.ok(
    tail(["λ ls", "a", "λ pwd", "/", "λ", "λ"], { last: lastBlock(), previousEnd: 2 }),
  );
  // The same host but another prompt (a nested shell): shown.
  assert.ok(tail(twoBlocks(["sh-3.2$ ", "$ "]), { last: lastBlock(), previousEnd: 2 }));
}
// Two-line prompts repeat as a whole: info line exactly, input line by its
// prompt part. A changed info line (another branch) counts as output.
{
  const rows = [
    "~/p main", "❯ ls", "a.txt",
    "", "~/p main", "❯ pwd", "/p",
  ];
  const last = { startLine: 5, end: 7, running: false, endSharesNextRow: false };
  const after = (lines: string[]) => tail([...rows, ...lines], { last, previousEnd: 3 });
  assert.equal(after(["", "~/p main", "❯ ", "", "~/p main", "❯ "]), undefined);
  assert.equal(after(["", "~/p main", "❯ abc", "", "~/p main", "❯ "]), undefined);
  assert.ok(after(["", "~/p main", "❯ ", "done", "", "~/p main", "❯ "]));
  assert.ok(after(["", "~/p dev", "❯ ", "", "~/p main", "❯ "]));
}

// Two-line prompts are measured on the prompt before the last block.
{
  const rows = [
    "~/src main", "❯ ls", "a.txt", // block 1: rows 1-2
    "", "~/src main", "❯ pwd", "/src", // prompt info row 4, block 2: rows 5-6
    "", "~/src main", "❯ ", // bare two-line prompt
  ];
  const last = { startLine: 5, end: 7, running: false, endSharesNextRow: false };
  assert.equal(measurePromptLines(reader(rows), 3, 5), 2);
  assert.equal(tail(rows, { last, previousEnd: 3 }), undefined);
  assert.deepEqual(tail([...rows, "job done"], { last, previousEnd: 3 }), {
    start: 8,
    end: 11,
  });
}

// Transient prompts (Powerlevel10k, Starship) rewrite each accepted prompt to
// one line (`❯ cmd`), while the live prompt after the last block keeps two:
// the live prompt is measured on itself, from the blank row above it.
{
  const rows = [
    "❯ ls", "a.txt", // block 1: rows 0-1 (transient prompt)
    "❯ pwd", "/p", // block 2: rows 2-3 (transient prompt)
  ];
  const last = { startLine: 2, end: 4, running: false, endSharesNextRow: false };
  const after = (lines: string[], cursorLine?: number) =>
    tail([...rows, ...lines], {
      last,
      previousEnd: 2,
      ...(cursorLine === undefined ? {} : { cursorLine }),
    });
  assert.equal(measurePromptLines(reader(rows), 2, 2), 1, "the transient prompt is one line");
  assert.equal(measureLivePromptLines(reader([...rows, "", "~/p  main", "❯ "]), 6, 4), 2);
  assert.equal(after(["", "~/p  main", "❯ "]), undefined, "the live two-line prompt");
  assert.equal(after(["", "~/p  main", "❯ git sta"]), undefined, "being typed at");
  // An empty Enter: the old live prompt turns transient, a new one follows.
  assert.equal(after(["❯", "", "~/p  main", "❯ "]), undefined);
  // Real output still shows: above the live prompt, or printed onto it.
  assert.ok(after(["", "~/p  main", "❯ ", "[1]  + done  make", "", "~/p  main", "❯ "]));
  assert.ok(after(["build finished", "", "~/p  main", "❯ "]));
  assert.ok(after(["", "~/p  main", "❯ later-output", ""], 8));
  assert.ok(after(["", "~/p  main", "Overwrite? [y/N] "]), "a question in place of the prompt");
  // A one-line prompt with output right above it (no blank row between):
  // the live measurement does not apply, so the output still shows.
  assert.equal(measureLivePromptLines(reader(twoBlocks(["$ ", "build finished", "$ "])), 6, 4), 0);
  assert.ok(tail(twoBlocks(["$ ", "build finished", "$ "]), { last: lastBlock(), previousEnd: 2 }));
  // Taller than PROMPT_MAX_LINES above a blank row: not a prompt.
  assert.equal(
    measureLivePromptLines(reader(["$ ls", "x", "", "l1", "l2", "l3", "$ "]), 6, 2),
    0,
  );
  assert.ok(tail(["$ ls", "x", "", "l1", "l2", "l3", "$ "], {
    last: { startLine: 0, end: 2, running: false, endSharesNextRow: false },
  }));
  // A wrapped input line counts once.
  assert.equal(measureLivePromptLines(reader(["$ ls", "x", "", "~/p", "❯ long", "↪input"]), 5, 2), 2);
}

// Output without a trailing newline shares its last row with the next
// prompt; that row belongs to the block, so nothing follows a bare prompt.
{
  // block 2 "printf hi" ends on row 3 "hi$ " (shared with the prompt).
  const rows = ["$ ls", "a.txt", "$ printf hi", "hi$ "];
  const last = { startLine: 2, end: 4, running: false, endSharesNextRow: true };
  assert.equal(tail(rows, { last, previousEnd: 2 }), undefined);
  assert.deepEqual(tail([...rows, "late output"], { last, previousEnd: 2 }), {
    start: 4,
    end: 5,
  });
}
// The previous block shared its row with the last block's prompt: the input
// row alone is the prompt.
{
  const rows = ["$ printf x", "x$ ls", "a.txt", "$ "];
  const last = { startLine: 1, end: 3, running: false, endSharesNextRow: false };
  assert.equal(measurePromptLines(reader(rows), 2, 1), 1);
  assert.equal(tail(rows, { last, previousEnd: 2 }), undefined);
}
// One block only: the prompt is measured on the lines right above the first
// block's input row (up to a blank row or the top).
{
  const rows = ["$ ls", "a.txt", "$ "];
  const last = { startLine: 0, end: 2, running: false, endSharesNextRow: false };
  assert.equal(measureFirstPromptLines(reader(rows), 0), 1);
  assert.equal(tail(rows, { last }), undefined);
  assert.deepEqual(tail([...rows, "bg output"], { last }), { start: 2, end: 4 });
}
{
  // Banner, a blank row, then a one-line prompt.
  const rows = ["Last login: Mon", "", "$ ls", "a.txt", "$ "];
  const last = { startLine: 2, end: 4, running: false, endSharesNextRow: false };
  assert.equal(measureFirstPromptLines(reader(rows), 2), 1);
  assert.equal(tail(rows, { last }), undefined);
  assert.deepEqual(tail([...rows, "bg output"], { last }), { start: 4, end: 6 });
}
// A two-line prompt (Starship, Powerlevel10k) after one finished block: the
// bare prompt is no output; real output after it is.
{
  const rows = [
    "", "~/proj on main", "❯ ls", "a.txt", // the first prompt and block (rows 2-3)
    "", "~/proj on main", "❯ ", // bare two-line prompt
  ];
  const last = { startLine: 2, end: 4, running: false, endSharesNextRow: false };
  assert.equal(measureFirstPromptLines(reader(rows), 2), 2);
  assert.equal(tail(rows, { last }), undefined, "bare two-line prompt");
  assert.equal(
    tail(rows, { last, cursorLine: 6 }),
    undefined,
    "the cursor on the input line",
  );
  assert.deepEqual(
    tail([...rows, "[1]+ Done  make"], { last }),
    { start: 5, end: 8 },
    "output below the prompt",
  );
  assert.deepEqual(
    tail(["", "~/proj on main", "❯ ls", "a.txt", "build finished", "", "~/proj on main", "❯ "], {
      last,
    }),
    { start: 4, end: 8 },
    "output above a redrawn prompt",
  );
  // Printed onto the input line: the cursor moved to a fresh row.
  assert.deepEqual(
    tail(["", "~/proj on main", "❯ ls", "a.txt", "", "~/proj on main", "❯ later", ""], {
      last,
      cursorLine: 7,
    }),
    { start: 5, end: 7 },
  );
}
// A run above the prompt taller than PROMPT_MAX_LINES (with its input line)
// is output, not a prompt: a banner right above the first prompt.
{
  const banner = ["The default shell is zsh.", "Run chsh to change.", "Visit the docs.", "$ ls", "a.txt"];
  const last = { startLine: 3, end: 5, running: false, endSharesNextRow: false };
  assert.equal(readPromptInfoLines(reader(banner), 0, 3), undefined);
  assert.equal(measureFirstPromptLines(reader(banner), 3), 1);
  assert.equal(tail([...banner, "$ "], { last }), undefined);
  assert.ok(tail([...banner, "$ ", "bg output", "$ "], { last }), "output after it shows");
  // The cursor rule still shows output printed onto the prompt line.
  assert.deepEqual(tail([...banner, "$ later", ""], { last, cursorLine: 6 }), {
    start: 5,
    end: 6,
  });
  // A shorter banner fits the bound, but the live prompt does not repeat
  // it, so it is not part of the prompt: output after the prompt shows.
  const short = ["Welcome!", "$ ls", "a.txt"];
  const lastShort = { startLine: 1, end: 3, running: false, endSharesNextRow: false };
  assert.deepEqual(readPromptInfoLines(reader(short), 0, 1), ["Welcome!"]);
  assert.equal(tail([...short, "$ "], { last: lastShort }), undefined);
  assert.ok(tail([...short, "$ ", "bg output"], { last: lastShort }));
  // A wrapped first-prompt line counts once.
  assert.equal(measureFirstPromptLines(reader(["", "long info", "↪line", "❯ ls"]), 3), 2);
}

// Untracked output between the last two blocks (a background job) is not
// the prompt's height, so output after the last block still shows. The
// measurement reads at most PROMPT_MAX_LINES rows above the input row.
{
  const gap = ["$ make &", "[1] 123", "make: building a", "make: building b", "make: building c", "$ ls", "file"];
  const last = { startLine: 5, end: 7, running: false, endSharesNextRow: false };
  const withDone = [...gap, "[1]+ Done make", "$ "];
  assert.equal(readPromptInfoLines(reader(gap), 2, 5), undefined, "too tall to be a prompt");
  assert.deepEqual(tail(withDone, { last, previousEnd: 2, cursorLine: 8 }), { start: 7, end: 9 });
  // Without the gap output: the same.
  const plain = ["$ make &", "[1] 123", "$ ls", "file", "[1]+ Done make", "$ "];
  assert.deepEqual(
    tail(plain, { last: { ...last, startLine: 2, end: 4 }, previousEnd: 2, cursorLine: 5 }),
    { start: 4, end: 6 },
  );
  // One or two lines of gap output fit the bound, but the live prompt does
  // not repeat them: still shown.
  for (const lines of [["make: done"], ["make: a", "make: b"]]) {
    const rows = ["$ make &", "[1] 123", ...lines, "$ ls", "file", "[1]+ Done make", "$ "];
    const startLine = 2 + lines.length;
    assert.ok(
      tail(rows, { last: { ...last, startLine, end: startLine + 2 }, previousEnd: 2 }),
      JSON.stringify(lines),
    );
  }
  // The measurement reads a bounded number of rows, however long the gap.
  const long = ["$ yes &", ...Array.from({ length: 5000 }, (_, i) => `y ${i}`), "$ ls", "file"];
  let reads = 0;
  const counting: TailRowReader = (line) => {
    reads += 1;
    return reader(long)(line);
  };
  assert.equal(readPromptInfoLines(counting, 1, long.length - 2), undefined);
  assert.ok(reads <= PROMPT_MAX_LINES + 1, `${reads} rows read`);
}

// A running block shows its own live tail to the end: nothing after it.
assert.equal(
  tail(twoBlocks(["$ ", "Overwrite? [y/N] "]), {
    last: lastBlock({ running: true }),
    previousEnd: 2,
  }),
  undefined,
);
// A block without an end marker reaches the end of the buffer.
assert.equal(
  tail(twoBlocks(["$ ", "more"]), { last: lastBlock({ end: 6 }), previousEnd: 2 }),
  undefined,
);
// Out-of-range input is clamped.
assert.equal(tail(["$ "], { last: lastBlock({ end: 99 }), previousEnd: 2 }), undefined);
assert.deepEqual(tail(["x"], { viewportTop: -5 }), { start: 0, end: 1 });

// Invariants on random buffers: the tail lies after the blocks (or on the
// visible screen), starts and ends on visible rows, and is capped.
{
  let seed = 11;
  const random = () => {
    seed = (seed * 1103515245 + 12345) % 2 ** 31;
    return seed / 2 ** 31;
  };
  const pick = () => {
    const value = random();
    return value < 0.35 ? "" : value < 0.5 ? "↪wrap" : `row ${Math.floor(value * 100)}`;
  };
  for (let step = 0; step < 3000; step += 1) {
    const rows = Array.from({ length: Math.floor(random() * 40) }, pick);
    const hasBlock = random() < 0.7 && rows.length > 2;
    const end = hasBlock ? 1 + Math.floor(random() * (rows.length - 1)) : 0;
    const startLine = hasBlock ? Math.floor(random() * end) : 0;
    const viewportTop = Math.floor(random() * Math.max(1, rows.length));
    const maxRows = 1 + Math.floor(random() * 10);
    const result = tail(rows, {
      viewportTop,
      maxRows,
      cursorLine: Math.floor(random() * Math.max(1, rows.length)),
      last: hasBlock
        ? { startLine, end, running: random() < 0.2, endSharesNextRow: random() < 0.3 }
        : undefined,
      previousEnd: hasBlock && random() < 0.6 ? Math.floor(random() * (startLine + 1)) : undefined,
    });
    if (!result) continue;
    const regionStart = hasBlock ? end : viewportTop;
    assert.ok(result.start >= regionStart, "after the blocks / on screen");
    assert.ok(result.start < result.end && result.end <= rows.length);
    assert.ok(result.end - result.start <= maxRows, "capped");
    assert.ok(rows[result.start].replace("↪", "").trim(), "starts on a visible row");
    assert.ok(rows[result.end - 1].replace("↪", "").trim(), "ends on a visible row");
  }
}

console.log(
  "PASS block pending tail: first-prompt questions, background output after blocks (own lines or onto the prompt), prompt height, shared rows, running blocks, and invariants",
);
