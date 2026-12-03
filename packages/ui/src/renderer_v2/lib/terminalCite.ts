import {
  CHAT_CITE_COMMAND_LINE_CHAR_LIMIT,
  CHAT_CITE_TERMINAL_TITLE_CHAR_LIMIT,
  normalizeChatCiteText,
  type ChatCite,
  type TerminalActivitySnapshot,
} from "@gyshell/shared";

/** The terminal tab a cite comes from, as the cite names it. */
export interface TerminalCiteTab {
  id: string;
  title: string;
}

const bounded = (value: string, limit: number): string => {
  const chars = Array.from(value);
  return chars.length > limit
    ? `${chars.slice(0, limit - 1).join("")}…`
    : value;
};

const citeTerminal = (tab: TerminalCiteTab) => ({
  id: tab.id,
  title: bounded(
    tab.title.trim() || tab.id,
    CHAT_CITE_TERMINAL_TITLE_CHAR_LIMIT,
  ),
});

/** A cite of text selected in a terminal tab; null when nothing (or only whitespace) is selected. */
export const buildTerminalSelectionCite = (
  tab: TerminalCiteTab,
  selectionText: string,
): ChatCite | null => {
  // terminal text is laid out in columns: the first line keeps its indentation
  const text = normalizeChatCiteText(selectionText, { indent: true });
  return text
    ? { source: "terminal", text, terminal: citeTerminal(tab) }
    : null;
};

/**
 * A cite of one command of a terminal tab: the command as run, its outcome, its output as the terminal shows it (its
 * start and, larger, its end when long), and for an agent command its id (the model reads the full output with it).
 * Null when there is neither a command line nor output to cite.
 */
export const buildTerminalCommandCite = (
  tab: TerminalCiteTab,
  input: {
    activity: TerminalActivitySnapshot;
    /** the command as run (the Activity's record, or the line read after the prompt) */
    command: string | undefined;
    output: string;
  },
): ChatCite | null => {
  const { activity } = input;
  const line = bounded(
    // as run: a command over several lines keeps them
    (input.command ?? "").replace(/\r\n?/g, "\n").trim(),
    CHAT_CITE_COMMAND_LINE_CHAR_LIMIT,
  );
  const text = normalizeChatCiteText(input.output, { keep: "ends" });
  if (!line && !text) return null;
  return {
    source: "command",
    text,
    terminal: citeTerminal(tab),
    command: {
      line,
      status: activity.status,
      ...(activity.exitCode !== undefined
        ? { exitCode: activity.exitCode }
        : {}),
      actor: activity.actor,
      // an agent command's Activity is its command task: read_command_output reads it by this id
      ...(activity.origin === "agent-exec-command"
        ? { commandId: activity.id }
        : {}),
    },
  };
};
