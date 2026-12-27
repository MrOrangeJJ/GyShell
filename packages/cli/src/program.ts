import * as agent from "./commands/agent";
import { configCommands } from "./commands/config";
import * as exec from "./commands/exec";
import * as files from "./commands/files";
import * as folders from "./commands/folders";
import * as interact from "./commands/interact";
import { rpc } from "./commands/rpc";
import { guide, installSkill } from "./commands/skill";
import { status } from "./commands/status";
import * as tabs from "./commands/tabs";
import * as transfers from "./commands/transfers";
import type { Command, CommandGroup } from "./frame/command";
import { usageError } from "./frame/errors";
import { nearest } from "./frame/suggest";

export const COMMANDS: readonly Command[] = [
  status,
  tabs.open,
  tabs.close,
  tabs.reconnect,
  exec.exec,
  exec.wait,
  exec.output,
  exec.interrupt,
  exec.history,
  interact.send,
  interact.screen,
  files.read,
  files.write,
  files.edit,
  folders.ls,
  folders.stat,
  folders.mkdir,
  folders.mv,
  folders.rm,
  transfers.put,
  transfers.get,
  transfers.copy,
  transfers.waitForCopy,
  agent.run,
  agent.waitForAgent,
  agent.stop,
  agent.sessions,
  agent.transcript,
  agent.approvals,
  agent.approve,
  agent.deny,
  agent.rename,
  agent.remove,
  ...configCommands,
  rpc,
  guide,
  installSkill,
];

export const GROUPS: readonly CommandGroup[] = [
  {
    name: "file",
    about: "read, write, edit and copy files on a tab's machine",
  },
  {
    name: "agent",
    about:
      "give GyShell's own agent a task, answer its approvals, read its reply",
  },
  {
    name: "config",
    about:
      "models, skills, tools, memory, command policy and settings of GyShell",
  },
];

export const COMMANDS_BY_NAME: ReadonlyMap<string, Command> = new Map(
  COMMANDS.map((command) => [command.name, command]),
);

/** What a word that is no command was probably meant to be. */
const OTHER_NAMES: Record<string, string> = {
  run: "exec",
  sh: "exec",
  bash: "exec",
  terminal: "status",
  tabs: "status",
  tab: "status",
  ls: "status",
  list: "status",
  connect: "open",
  new: "open",
  create: "open",
  kill: "interrupt",
  stop: "interrupt",
  write: "send",
  type: "send",
  keys: "send",
  "send-keys": "send",
  buffer: "screen",
  capture: "screen",
  log: "output",
  logs: "output",
  read: "output",
  chat: "agent run",
  ask: "agent run",
  session: "agent sessions",
  approval: "agent approvals",
  cp: "file copy",
  edit: "file edit",
  upload: "file put",
  download: "file get",
  profile: "config profile list",
  skill: "config skill list",
  tool: "config tool list",
  memory: "config memory get",
  policy: "config policy list",
  settings: "config settings get",
};

const isPrefix = (words: string): boolean =>
  COMMANDS.some((command) => command.name.startsWith(`${words} `));

/** Commands whose name starts with these words. */
export const commandsUnder = (words: string): Command[] =>
  COMMANDS.filter((command) => command.name.startsWith(`${words} `));

const unknownCommand = (words: readonly string[], at: number) => {
  const word = words[at];
  const parent = words.slice(0, at).join(" ");
  const siblings = [
    ...new Set(
      (parent ? commandsUnder(parent) : COMMANDS).map(
        (command) => command.name.split(" ")[at],
      ),
    ),
  ];
  const guess = nearest(word, siblings);
  const other = parent ? undefined : OTHER_NAMES[word];
  const suggestion = guess ? `${parent ? `${parent} ` : ""}${guess}` : other;
  return usageError(
    `gyll has no command ${JSON.stringify(words.slice(0, at + 1).join(" "))}.`,
    suggestion
      ? `Did you mean: gyll ${suggestion}? All commands: gyll help`
      : `There is: ${siblings.join(", ")}. See gyll help${parent ? ` ${parent}` : ""}`,
  );
};

/** The command that the first words name, and the words after it. */
export function findCommand(
  words: readonly string[],
):
  | { command: Command; rest: readonly string[] }
  | { group: string; rest: readonly string[] } {
  let name = "";
  for (let index = 0; index < words.length; index += 1) {
    const word = words[index];
    if (word.startsWith("-")) return { group: name, rest: words.slice(index) };
    const next = name ? `${name} ${word}` : word;
    const command = COMMANDS_BY_NAME.get(next);
    if (command) return { command, rest: words.slice(index + 1) };
    if (!isPrefix(next)) throw unknownCommand(words, index);
    name = next;
  }
  return { group: name, rest: [] };
}
