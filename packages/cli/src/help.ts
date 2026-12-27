import { GLOBAL_FLAGS, usageOf } from "./frame/arguments";
import type { Command, CommandGroup, Flag } from "./frame/command";
import { table } from "./frame/format";

const flagLabel = (flag: Flag): string =>
  `${flag.short ? `-${flag.short}, ` : ""}--${flag.name}${flag.value ? ` <${flag.value}>` : ""}`;

const indent = (text: string): string => text.replace(/^(?=.)/gm, "  ");

/** Everything about one command. */
export function describeCommand(command: Command): string {
  const flags = [...(command.flags ?? []), ...GLOBAL_FLAGS];
  return [
    `${usageOf(command)}\n\n${command.about[0].toUpperCase()}${command.about.slice(1)}.\n`,
    command.details ? `\n${command.details}\n` : "",
    `\nFlags\n${indent(table(flags.map((flag) => [flagLabel(flag), flag.about])))}\n`,
    command.examples?.length
      ? `\nExamples\n${indent(command.examples.join("\n"))}\n`
      : "",
  ].join("");
}

/** The commands of a group, one line each. */
export function describeGroup(
  group: CommandGroup,
  commands: readonly Command[],
): string {
  return `gyll ${group.name}: ${group.about}\n\n${indent(
    table(
      commands.map((command) => [
        usageOf(command).slice("gyll ".length),
        command.about,
      ]),
    ),
  )}\n\nMore: gyll help ${commands[0].name}\n`;
}

/** One screen: what an agent needs to start, and where the rest is. */
export function describeProgram(
  commands: ReadonlyMap<string, Command>,
  groups: readonly CommandGroup[],
): string {
  const about = (...names: string[]): string =>
    indent(table(names.map((name) => [name, commands.get(name)!.about])));
  return `gyll works in the terminal tabs of a running GyShell (local and SSH) and gives tasks to its agent.

Start
${about("status", "guide")}

Commands in a tab
${about("exec", "wait", "output", "interrupt", "history")}

Programs that ask or read keys
${about("send", "screen")}

Tabs
${about("open", "close", "reconnect")}

Groups (gyll help <group>)
${indent(table(groups.map((group) => [group.name, group.about])))}

Also
${about("rpc", "skill install")}

  gyll exec -t web -- 'cd /srv/app && make test'
  gyll exec -t web <<'EOF'      several lines, or quotes: from stdin
  ...
  EOF

A tab is named with -t by id or title. stdout holds the result, stderr lines with "gyll:" what to know and to do next.
Exit codes: that of the command for exec and wait; 124 not finished yet, still running; 125 gyll could not do it.
--json gives one JSON document. More: gyll help <command>
`;
}
