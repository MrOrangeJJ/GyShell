import type { CommandContext } from "./command";
import { usageError } from "./errors";
import { readStdin } from "./stdin";

/** The error of JSON.parse can quote its input, which may hold an API key: only the position is told. */
const parseObject = (text: string, what: string): Record<string, unknown> => {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (error) {
    const position =
      error instanceof Error
        ? /at position (\d+)/.exec(error.message)?.[1]
        : undefined;
    throw usageError(
      `${what} is no valid JSON${position ? ` (first error at position ${position})` : ""}.`,
    );
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw usageError(`${what} must be a JSON object.`);
  }
  return value as Record<string, unknown>;
};

/** A JSON object given as an argument, or on stdin. */
export const readJsonObject = async (
  argument: string | undefined,
  context: CommandContext,
  what: string,
): Promise<Record<string, unknown>> =>
  parseObject(
    argument ??
      (await readStdin(context.stdin, {
        message: `${what} is missing.`,
        hint: "Give a JSON object as argument, or on stdin (best for secrets: arguments are visible to other processes).",
      })),
    what,
  );
