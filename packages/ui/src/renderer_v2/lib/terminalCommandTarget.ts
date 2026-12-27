import {
  readOpaqueNonBlankWellFormedString,
  type TerminalActivitySnapshot,
} from "@gyshell/shared";

/** What finds a command among its terminal's Activities. */
export interface TerminalCommandRef {
  /** The command's Activity: known once the chat has the first result. */
  activityId?: string;
  /** The tool call that ran it, known from the start; its Activity carries the same id. */
  messageId?: string;
}

/** A command to show in its terminal (AppStore.showCommandInTerminal). */
export interface TerminalCommandTarget {
  terminalId: string;
  command: TerminalCommandRef;
}

/** A command another window names: null unless at least one id is usable and nothing else is there. */
export const readTerminalCommandRef = (
  value: unknown,
): TerminalCommandRef | null => {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return null;
  }
  const command: TerminalCommandRef = {};
  for (const [key, candidate] of Object.entries(value)) {
    if (key !== "activityId" && key !== "messageId") return null;
    const id = readOpaqueNonBlankWellFormedString(candidate);
    if (id === undefined) return null;
    command[key] = id;
  }
  return command.activityId || command.messageId ? command : null;
};

/** The command's Activity among those the terminal still has. */
export const findTargetActivity = (
  activities: readonly TerminalActivitySnapshot[],
  { activityId, messageId }: TerminalCommandRef,
): TerminalActivitySnapshot | undefined =>
  activities.find((activity) => activity.id === activityId) ??
  (messageId
    ? activities.find((activity) => activity.messageId === messageId)
    : undefined);
