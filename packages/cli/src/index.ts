import process from "node:process";
import { GLOBAL_FLAGS, parseArguments } from "./frame/arguments";
import type {
  Answer,
  Command,
  CommandContext,
  ProgramIo,
} from "./frame/command";
import {
  describeUrl,
  resolveEndpoint,
  type Endpoint,
  type Environment,
} from "./frame/endpoint";
import { toGyllError, usageError, type GyllError } from "./frame/errors";
import { EXIT_FAILED } from "./frame/exitCodes";
import { connectGateway, type GatewayClient } from "./frame/gatewayClient";
import { plainText } from "./frame/format";
import { gyllVersion } from "./frame/version";
import { describeCommand, describeGroup, describeProgram } from "./help";
import {
  COMMANDS_BY_NAME,
  commandsUnder,
  findCommand,
  GROUPS,
} from "./program";

const DEFAULT_TIMEOUT_S = 15;

export interface RunOptions {
  argv: readonly string[];
  environment: Environment;
  io: ProgramIo;
  connect?: (endpoint: Endpoint, timeoutMs: number) => Promise<GatewayClient>;
}

const endsLine = (text: string | Buffer): boolean =>
  text.at(-1) === "\n" || text.at(-1) === 0x0a;

/** Notes follow text that may not end its line; a line break belongs to them then, not to the result. */
const writeNotes = (
  stderr: ProgramIo["stderr"],
  notes: readonly string[],
  after: string | Buffer | undefined,
): void => {
  if (notes.length === 0) return;
  const lead = after?.length && !endsLine(after) ? "\n" : "";
  stderr.write(
    `${lead}${notes.map((note) => `gyll: ${plainText(note).replace(/\n/g, "\n      ")}\n`).join("")}`,
  );
};

/** The address goes in front of what is said anyway: a line of its own would bury the useful ones. */
const nameInstance = (
  notes: readonly string[],
  instance: string | undefined,
): readonly string[] =>
  instance === undefined || notes.length === 0
    ? notes
    : [`[${instance}] ${notes[0]}`, ...notes.slice(1)];

const describeHelp = (words: readonly string[]): string => {
  if (words.length === 0) return describeProgram(COMMANDS_BY_NAME, GROUPS);
  const found = findCommand(words);
  if ("command" in found) return describeCommand(found.command);
  const group = GROUPS.find(({ name }) => name === found.group.split(" ")[0]);
  // a first word with a single command behind it is no group of its own
  if (!group) return describeCommand(commandsUnder(found.group)[0]);
  return describeGroup(
    { ...group, name: found.group },
    commandsUnder(found.group),
  );
};

/** Words before the command that are global flags, moved behind it. */
const splitLeadingFlags = (
  argv: readonly string[],
): { leading: readonly string[]; words: readonly string[] } => {
  let index = 0;
  while (
    index < argv.length &&
    argv[index].startsWith("-") &&
    argv[index] !== "--"
  ) {
    const [name] = argv[index].replace(/^-+/, "").split("=");
    const flag = GLOBAL_FLAGS.find(
      (known) => known.name === name || known.short === name,
    );
    if (!flag) break;
    index += flag.value !== undefined && !argv[index].includes("=") ? 2 : 1;
  }
  return { leading: argv.slice(0, index), words: argv.slice(index) };
};

async function runCommand(
  command: Command,
  words: readonly string[],
  { environment, io, connect = connectGateway }: RunOptions,
): Promise<number> {
  const args = parseArguments(command, words);
  if (args.has("help")) {
    io.stdout.write(describeCommand(command));
    return 0;
  }
  const timeoutS =
    args.number("timeout", { min: 1, max: 600 }) ?? DEFAULT_TIMEOUT_S;
  let endpoint: Endpoint | undefined;
  let connection: Promise<GatewayClient> | undefined;
  const isJson = args.has("json");
  const context: CommandContext = {
    environment,
    stdin: io.stdin,
    get endpoint() {
      return (endpoint ??= resolveEndpoint(
        { url: args.get("url"), token: args.get("token") },
        environment,
      ));
    },
    gateway: () => (connection ??= connect(context.endpoint, timeoutS * 1000)),
    tell: (note) => writeNotes(io.stderr, [note], undefined),
  };
  try {
    const answer: Answer = await command.run(args, context);
    const instance = endpoint && describeUrl(endpoint.url);
    if (isJson) {
      io.stdout.write(
        `${JSON.stringify({ ok: true, ...(instance ? { gyshell: instance } : {}), ...answer.json })}\n`,
      );
    } else {
      if (answer.text) io.stdout.write(answer.text);
      writeNotes(
        io.stderr,
        nameInstance(
          answer.notes ?? [],
          command.namesInstance && !endpoint?.isDefault ? instance : undefined,
        ),
        answer.text,
      );
    }
    return answer.exitCode ?? 0;
  } catch (error) {
    // "No such tab" may mean the wrong GyShell: an error names it like an answer does.
    throw toGyllError(error).at(
      connection && endpoint && !endpoint.isDefault
        ? describeUrl(endpoint.url)
        : undefined,
    );
  } finally {
    await connection?.then(
      (client) => client.close(),
      () => undefined,
    );
  }
}

const writeError = (error: GyllError, isJson: boolean, io: ProgramIo): void => {
  const { code, message, hint, instance } = error;
  if (isJson) {
    io.stdout.write(
      `${JSON.stringify({ ok: false, ...(instance ? { gyshell: instance } : {}), error: { code, message, ...(hint ? { hint } : {}) } })}\n`,
    );
    return;
  }
  writeNotes(
    io.stderr,
    nameInstance(
      [message, ...(hint ? [hint] : [])],
      message.includes(instance ?? "") ? undefined : instance,
    ),
    undefined,
  );
};

/** Runs one command and returns gyll's exit code. */
export async function runGyll(options: RunOptions): Promise<number> {
  const { argv, io } = options;
  const { leading, words } = splitLeadingFlags(argv);
  const ownWords = argv.includes("--")
    ? argv.slice(0, argv.indexOf("--"))
    : argv;
  try {
    if (words.length === 0 || words[0] === "help") {
      if (
        words[0] === "--version" ||
        leading.length === 0 ||
        words[0] === "help" ||
        leading.some((word) => /^--?h(?:elp)?$/.test(word))
      ) {
        io.stdout.write(
          describeHelp(words.slice(1).filter((word) => !word.startsWith("-"))),
        );
        return 0;
      }
      throw usageError("There is no command.", "All commands: gyll help");
    }
    if (words[0] === "--version" || words[0] === "version") {
      io.stdout.write(`${gyllVersion}\n`);
      return 0;
    }
    if (words[0].startsWith("-")) {
      throw usageError(
        `${words[0]} stands before the command.`,
        "The command comes first: gyll exec -t <tab> -- <command>",
      );
    }
    const found = findCommand(words);
    if ("command" in found) {
      return await runCommand(
        found.command,
        [...leading, ...found.rest],
        options,
      );
    }
    if (found.rest.some((word) => word === "--help" || word === "-h")) {
      io.stdout.write(describeHelp(found.group.split(" ")));
      return 0;
    }
    throw usageError(
      `gyll ${found.group} needs one more word.`,
      `One of: ${[...new Set(commandsUnder(found.group).map(({ name }) => name.slice(found.group.length + 1).split(" ")[0]))].join(", ")}. See gyll help ${found.group}`,
    );
  } catch (error) {
    writeError(toGyllError(error), ownWords.includes("--json"), io);
    return EXIT_FAILED;
  }
}

/** The program: this process's arguments, streams and exit code. */
export async function main(): Promise<void> {
  // `gyll exec ... | head -1` closes the pipe before everything is written. The rest is dropped; the exit code still is
  // that of the command, which `set -o pipefail` looks at.
  for (const stream of [process.stdout, process.stderr]) {
    stream.on("error", (error: NodeJS.ErrnoException) => {
      if (error.code !== "EPIPE" && error.code !== "ERR_STREAM_DESTROYED")
        throw error;
    });
  }
  process.exitCode = await runGyll({
    argv: process.argv.slice(2),
    environment: process.env,
    io: {
      stdin: process.stdin,
      stdout: process.stdout,
      stderr: process.stderr,
    },
  });
}
