import type { Command, Flag } from "./command";
import { usageError } from "./errors";
import { nearest } from "./suggest";

export const GLOBAL_FLAGS: readonly Flag[] = [
  { name: "json", about: "one JSON document on stdout, errors too" },
  {
    name: "url",
    value: "ws-url",
    about: "which GyShell (default: GYSHELL_URL, else ws://127.0.0.1:17888)",
  },
  {
    name: "token",
    value: "token",
    about: "access token (better: GYSHELL_TOKEN)",
  },
  {
    name: "timeout",
    value: "seconds",
    about: "for one answer, waiting not counted (default 15)",
  },
  { name: "help", short: "h", about: "help for the command" },
];

export class ParsedArguments {
  constructor(
    /** Words that belong to no flag. */
    readonly words: readonly string[],
    /** The words after `--`; undefined when there was no `--`. */
    readonly command: readonly string[] | undefined,
    private readonly values: ReadonlyMap<string, readonly string[]>,
    private readonly usage: string,
  ) {}

  has(name: string): boolean {
    return this.values.has(name);
  }

  get(name: string): string | undefined {
    return this.values.get(name)?.at(-1);
  }

  all(name: string): readonly string[] {
    return this.values.get(name) ?? [];
  }

  required(name: string, what: string): string {
    const value = this.get(name);
    if (value === undefined || value === "") {
      throw usageError(`${what} is missing.`, `Usage: ${this.usage}`);
    }
    return value;
  }

  number(
    name: string,
    range: { min: number; max: number },
  ): number | undefined {
    const value = this.get(name);
    if (value === undefined) return undefined;
    const number = Number(value);
    if (
      !/^\d+(\.\d+)?$/.test(value) ||
      number < range.min ||
      number > range.max
    ) {
      throw usageError(
        `--${name} must be a number from ${range.min} to ${range.max}, not ${JSON.stringify(value)}.`,
      );
    }
    return number;
  }

  integer(
    name: string,
    range: { min: number; max: number },
  ): number | undefined {
    const number = this.number(name, range);
    if (number !== undefined && !Number.isInteger(number)) {
      throw usageError(`--${name} must be a whole number.`);
    }
    return number;
  }

  /** The words by position; `names` ending in `?` may be missing. */
  positional(...names: string[]): Array<string | undefined> {
    const missing = names.findIndex(
      (name, index) => !name.endsWith("?") && !this.words[index],
    );
    if (missing !== -1) {
      throw usageError(
        `<${names[missing]}> is missing.`,
        `Usage: ${this.usage}`,
      );
    }
    if (this.words.length > names.length) {
      throw usageError(
        `Unexpected argument ${JSON.stringify(this.words[names.length])}.`,
        `Usage: ${this.usage}`,
      );
    }
    return names.map((_, index) => this.words[index]);
  }
}

const findFlag = (flags: readonly Flag[], word: string): Flag | undefined =>
  word.startsWith("--")
    ? flags.find((flag) => flag.name === word.slice(2))
    : flags.find((flag) => flag.short === word.slice(1));

export const usageOf = (command: Command): string =>
  `gyll ${command.name}${command.usage ? ` ${command.usage}` : ""}`;

const unknownFlag = (
  command: Command,
  flags: readonly Flag[],
  word: string,
) => {
  const guess = nearest(
    word.replace(/^-+/, ""),
    flags.map((flag) => flag.name),
  );
  const hint = guess
    ? `Did you mean --${guess}?`
    : command.takesCommand
      ? "What the tab should run comes after `--`."
      : `Its flags: ${flags.map((flag) => `--${flag.name}`).join(", ")}.`;
  return usageError(
    `gyll ${command.name} has no flag ${word}.`,
    `${hint} Usage: ${usageOf(command)}`,
  );
};

/** Reads what follows the command's name. */
export function parseArguments(
  command: Command,
  words: readonly string[],
): ParsedArguments {
  const flags = [...(command.flags ?? []), ...GLOBAL_FLAGS];
  const positional: string[] = [];
  const values = new Map<string, string[]>();
  let afterDashes: string[] | undefined;
  for (let index = 0; index < words.length; index += 1) {
    const word = words[index];
    if (word === "--") {
      const rest = words.slice(index + 1);
      if (command.takesCommand) afterDashes = rest;
      else positional.push(...rest);
      break;
    }
    if (!/^-(?:-?[A-Za-z])/.test(word)) {
      positional.push(word);
      continue;
    }
    const equals = word.startsWith("--") ? word.indexOf("=") : -1;
    const flag = findFlag(flags, equals === -1 ? word : word.slice(0, equals));
    if (!flag) throw unknownFlag(command, flags, word);
    const collected = values.get(flag.name) ?? [];
    if (flag.value === undefined) {
      if (equals !== -1) throw usageError(`--${flag.name} takes no value.`);
      collected.push("");
    } else if (equals !== -1) {
      collected.push(word.slice(equals + 1));
    } else {
      const next = words[index + 1];
      if (next === undefined || next === "--" || findFlag(flags, next)) {
        throw usageError(
          `--${flag.name} needs a value (${flag.value}).`,
          next === undefined
            ? undefined
            : `To pass ${JSON.stringify(next)} itself: --${flag.name}=${next}`,
        );
      }
      collected.push(next);
      index += 1;
    }
    if (collected.length > 1 && !flag.repeatable) {
      throw usageError(`--${flag.name} is given twice.`);
    }
    values.set(flag.name, collected);
  }
  if (command.takesCommand && positional.length > 0) {
    throw usageError(
      `gyll ${command.name} does not know what ${JSON.stringify(positional.join(" "))} is.`,
      `What the tab should run comes after \`--\`: gyll ${command.name} -t <tab> -- ${positional.join(" ")}`,
    );
  }
  return new ParsedArguments(positional, afterDashes, values, usageOf(command));
}
