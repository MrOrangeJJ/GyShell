/**
 * Where to land when the user jumps from a Block to the Classic terminal.
 *
 * The command row goes near the top with a little of the previous output
 * above it, so the reader sees where the command starts (not a row cut at the
 * edge) and as much of its output as fits. Short scrollback clamps naturally.
 */
export const resolveTerminalRevealContextRows = (viewportRows: number): number => {
  const rows = Math.max(0, Math.floor(viewportRows));
  // Never let context push the command row itself off screen.
  return Math.min(Math.max(0, rows - 1), Math.max(1, Math.min(3, Math.floor(rows / 12))));
};

export const resolveTerminalRevealTop = (input: {
  commandLine: number;
  viewportRows: number;
  /** Largest valid viewport top (buffer.baseY). */
  maxTop: number;
}): number => {
  const context = resolveTerminalRevealContextRows(input.viewportRows);
  const top = Math.floor(input.commandLine) - context;
  return Math.max(0, Math.min(Math.max(0, Math.floor(input.maxTop)), top));
};

/** Why a command asked for in a chat cannot be shown. */
export type TerminalRevealNote = "missing" | "covered";

/** After the replay a command that is only starting may still get its Activity. */
export const COMMAND_LOOKUP_GRACE_MS = 1000;
/** A replay that takes longer than this has failed. */
export const COMMAND_LOOKUP_REPLAY_LIMIT_MS = 15_000;

/**
 * What to do next about a command asked for in a chat: `show` it, `wait` for it, or say why it cannot be shown. The
 * terminal may still be replaying its history, and its rows may have left the scrollback.
 */
export const resolveCommandLookup = (input: {
  /** The command's Activity is known and its rows are still there (in the Block view: as a block). */
  located: boolean;
  running: boolean;
  alternateScreen: boolean;
  replaying: boolean;
  /** Since the request, and since the replay was last seen running. */
  waitedMs: number;
  waitedAfterReplayMs: number;
}): "show" | "on-screen" | "wait" | TerminalRevealNote => {
  if (input.located) {
    if (!input.alternateScreen) return "show";
    // a full-screen program that is the command itself is what the terminal shows already
    return input.running ? "on-screen" : "covered";
  }
  const isPatient = input.replaying
    ? input.waitedMs < COMMAND_LOOKUP_REPLAY_LIMIT_MS
    : input.waitedAfterReplayMs < COMMAND_LOOKUP_GRACE_MS;
  return isPatient ? "wait" : "missing";
};

/**
 * Where to put a Block's top edge when it is the target of a jump: a small
 * gap below the stream's top edge, so the header does not touch the edge and
 * the previous block's last row stays visible as context.
 */
export const resolveBlockRevealScrollTop = (input: {
  blockTop: number;
  viewportHeight: number;
  maxScrollTop: number;
  rowHeight: number;
}): number => {
  const gap = Math.min(
    Math.max(0, input.rowHeight) * 1.5,
    Math.max(0, input.viewportHeight) * 0.15,
  );
  const top = Math.round(input.blockTop - gap);
  return Math.max(0, Math.min(Math.max(0, input.maxScrollTop), top));
};
