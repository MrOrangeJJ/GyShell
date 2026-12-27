import type {
  RunningCommandDescription,
  SavedConnectionDescription,
  TerminalTabDescription,
} from "@gyshell/shared";
import type { ParsedArguments } from "../frame/arguments";
import type { Command, CommandContext, Flag } from "../frame/command";
import { EXIT_NOT_FINISHED } from "../frame/exitCodes";
import { GyllError } from "../frame/errors";
import { formatDuration, oneLine, shellWord } from "../frame/format";
import { GatewayError } from "../frame/gatewayClient";
import { nearest } from "../frame/suggest";

export const TAB_FLAG: Flag = {
  name: "tab",
  short: "t",
  value: "tab",
  about: "id or title of the tab (see `gyll status`)",
};

const READY_WAIT_MS = 45_000;

/** A tab, and the word that named it in this call. */
export interface NamedTab extends TerminalTabDescription {
  calledAs?: string;
}

/** The tab for `-t` in a hint: the caller's own word, else the id, which is the tab's for good. */
export const tabWord = ({
  id,
  calledAs,
}: Pick<NamedTab, "id" | "calledAs">): string => shellWord(calledAs ?? id);

export interface TabInventory {
  tabs: TerminalTabDescription[];
  savedConnections: SavedConnectionDescription[];
}

export const listTabs = async (
  context: CommandContext,
): Promise<TabInventory> =>
  await (await context.gateway()).request<TabInventory>("terminal:describe");

export const describeRunning = (running: RunningCommandDescription): string => {
  const who = {
    user: "typed by the user",
    "gyshell-agent": "started by the GyShell agent",
    external: "started by a gyll client",
  }[running.by];
  const what = running.command
    ? `\`${oneLine(running.command, 80)}\``
    : "a command";
  return `${what}, ${who} ${formatDuration(Date.now() - running.startedAt)} ago${running.commandId ? ` (command ${running.commandId})` : ""}`;
};

const listForError = (tabs: readonly TerminalTabDescription[]): string =>
  tabs.length === 0
    ? "No tab is open. Open one: gyll open"
    : `Open tabs: ${tabs.map((tab) => `${tab.id} (${JSON.stringify(tab.title)})`).join(", ")}.`;

/** The tab a word names: its id, its title, or its title in other letter case. Never a guess. */
function findTab(
  tabs: readonly TerminalTabDescription[],
  selector: string,
): TerminalTabDescription {
  const byId = tabs.find((tab) => tab.id === selector);
  if (byId) return byId;
  const matches =
    [
      tabs.filter((tab) => tab.title === selector),
      tabs.filter((tab) => tab.title.toLowerCase() === selector.toLowerCase()),
    ].find((found) => found.length > 0) ?? [];
  if (matches.length === 1) return matches[0];
  if (matches.length > 1) {
    throw new GyllError(
      "AMBIGUOUS_TAB",
      `${matches.length} tabs have the title ${JSON.stringify(selector)}.`,
      `Use an id. ${listForError(matches)}`,
    );
  }
  const guess = nearest(
    selector,
    tabs.flatMap((tab) => [tab.id, tab.title]),
  );
  throw new GyllError(
    "NO_SUCH_TAB",
    `No open tab has the id or title ${JSON.stringify(selector)}.`,
    `${guess ? `Did you mean ${JSON.stringify(guess)}? ` : ""}${listForError(tabs)}`,
  );
}

export async function requireTab(
  args: ParsedArguments,
  context: CommandContext,
  flag = "tab",
): Promise<NamedTab> {
  const selector = args.get(flag);
  const { tabs } = await listTabs(context);
  if (!selector) {
    throw new GyllError(
      "USAGE",
      flag === "tab"
        ? "Which tab? Name it with -t."
        : `--${flag} <tab> is missing.`,
      listForError(tabs),
    );
  }
  return { ...findTab(tabs, selector), calledAs: selector };
}

/** The gateway's refusals that name a tab, in words that say what to do. */
export function explainTabError(error: unknown, tab: NamedTab): never {
  if (!(error instanceof GatewayError)) throw error;
  const now = (error.details.tab as TerminalTabDescription | undefined) ?? tab;
  const name = tabWord(tab);
  if (error.details.unsentInput === true) {
    throw new GyllError(
      "UNSENT_TEXT",
      `Text that nobody has sent yet stands at the prompt of ${JSON.stringify(now.title)}${typeof error.details.unsentText === "string" ? `: ${JSON.stringify(error.details.unsentText)}` : ""}. A command now would be added to it and run with it.`,
      `Use another tab: gyll open${now.type === "ssh" ? " <connection>" : ""}. Only if you typed it yourself, discard it: gyll send -t ${name} C-c`,
    );
  }
  if (error.code === "BUSY") {
    const { running } = now;
    throw new GyllError(
      "TAB_BUSY",
      `The tab ${JSON.stringify(now.title)} is busy: ${running ? describeRunning(running) : "its shell is not at the prompt"}.`,
      [
        running?.commandId
          ? `Wait for it: gyll wait ${running.commandId}.`
          : `Look: gyll screen -t ${name}.`,
        `Or use another tab: gyll open${now.type === "ssh" ? " <connection>" : ""}.`,
        "Interrupt it only if it is yours:",
        `gyll interrupt -t ${name}.`,
      ].join(" "),
    );
  }
  if (error.code === "NOT_READY" && now.state === "disconnected") {
    throw new GyllError(
      "TAB_DISCONNECTED",
      `The tab ${JSON.stringify(now.title)} is disconnected.${now.connectionNote ? ` ${now.connectionNote}` : ""}`,
      now.reconnectable && !/only the user/i.test(now.connectionNote ?? "")
        ? `gyll reconnect -t ${name}. The new shell starts in the home directory without your variables.`
        : undefined,
    );
  }
  if (error.code === "NOT_READY") {
    throw new GyllError(
      "TAB_STARTING",
      `The tab ${JSON.stringify(now.title)} is still starting.${now.connectionNote ? ` ${now.connectionNote}` : ""}`,
      "Try again in a few seconds, or look with: gyll status",
    );
  }
  if (error.code === "UNSUPPORTED" && now.state === "untracked") {
    throw new GyllError(
      "UNTRACKED_SHELL",
      `The shell of ${JSON.stringify(now.title)} cannot report when a command ends, so exec does not work there.`,
      `Use a tab with bash, zsh or PowerShell, or type into it: gyll send -t ${name} '<text>' Enter`,
    );
  }
  throw error;
}

/** The address, and which saved connection it is: several can have the same address. */
export const describeHost = ({
  host,
  connection,
}: TerminalTabDescription): string =>
  `${host}${connection ? ` (connection ${JSON.stringify(connection.name)})` : ""}`;

const describeOpened = (tab: TerminalTabDescription): string =>
  `${JSON.stringify(tab.title)}${tab.host ? ` on ${describeHost(tab)}` : ""}${tab.cwd ? `, in ${tab.cwd}` : ""}`;

async function waitUntilReady(
  context: CommandContext,
  terminalId: string,
): Promise<TerminalTabDescription> {
  return await (
    await context.gateway()
  ).request<TerminalTabDescription>(
    "terminal:waitReady",
    { terminalId, waitMs: READY_WAIT_MS },
    READY_WAIT_MS,
  );
}

function reportReadiness(tab: TerminalTabDescription, done: string) {
  if (tab.state === "disconnected") {
    throw new GyllError(
      "NOT_CONNECTED",
      `${JSON.stringify(tab.title)} did not connect. ${tab.connectionNote ?? ""}`.trim(),
      `The tab stays open (id ${tab.id}): the user sees the reason there.`,
    );
  }
  const ready = tab.state !== "initializing";
  return {
    text: `${tab.id}\n`,
    notes: [
      ready
        ? `${done} ${describeOpened(tab)}. Use it with -t ${tab.id}`
        : `${done} ${JSON.stringify(tab.title)}, still starting after ${READY_WAIT_MS / 1000} s. ${tab.connectionNote ?? ""} Look: gyll status`,
    ],
    json: { tab },
    ...(ready ? {} : { exitCode: EXIT_NOT_FINISHED }),
  };
}

export const open: Command = {
  name: "open",
  usage: "[<connection>] [--title <title>]",
  about: "open a tab: local, or of a saved SSH connection",
  flags: [
    {
      name: "title",
      value: "title",
      about: "title of the tab (default: the name of the connection, or Local)",
    },
    { name: "cwd", value: "folder", about: "start folder (local tabs)" },
    { name: "shell", value: "path", about: "shell to run (local tabs)" },
  ],
  details:
    "Prints the id of the new tab as soon as it takes commands (45 s at most). The user sees the tab. Saved\nconnections are listed by `gyll status`; gyll cannot create one, the user does that in GyShell.",
  examples: [
    "gyll open --title build",
    "gyll open web",
    "TAB=$(gyll open web)",
  ],
  namesInstance: true,
  async run(args, context) {
    const [connection] = args.positional("connection?");
    for (const flag of ["cwd", "shell"]) {
      if (connection && args.has(flag)) {
        throw new GyllError("USAGE", `--${flag} works for local tabs only.`);
      }
    }
    const gateway = await context.gateway();
    try {
      const tab = await gateway.request<TerminalTabDescription>(
        "terminal:open",
        {
          ...(connection ? { connection } : {}),
          ...Object.fromEntries(
            ["title", "cwd", "shell"].flatMap((flag) =>
              args.get(flag) ? [[flag, args.get(flag)]] : [],
            ),
          ),
        },
      );
      const answer = reportReadiness(
        await waitUntilReady(context, tab.id),
        "Opened",
      );
      // GyShell numbers a title that is taken: the plain one still names the other tab.
      const taken = / \(\d+\)$/.test(answer.json.tab.title)
        ? answer.json.tab.title.replace(/ \(\d+\)$/, "")
        : undefined;
      const { tabs } = taken ? await listTabs(context) : { tabs: [] };
      if (tabs.some((other) => other.title === taken)) {
        answer.notes.push(
          `${JSON.stringify(taken)} is another tab, which was open before: -t ${shellWord(taken!)} is not this one`,
        );
      }
      return answer;
    } catch (error) {
      if (!(error instanceof GatewayError)) throw error;
      const saved = error.details.savedConnections;
      if (!Array.isArray(saved)) throw error;
      const names = saved
        .map((entry) => `${entry.name} (id ${entry.id})`)
        .join(", ");
      throw new GyllError(
        "NO_SUCH_CONNECTION",
        error.message,
        names
          ? `Saved connections: ${names}.`
          : "There are no saved connections. The user adds one in GyShell.",
      );
    }
  },
};

export const close: Command = {
  name: "close",
  usage: "-t <tab> [--force]",
  about: "close a tab",
  flags: [
    TAB_FLAG,
    { name: "force", about: "also when something runs in it; that is ended" },
  ],
  details: "Close only tabs you opened: the others are the user's.",
  examples: ["gyll close -t build"],
  namesInstance: true,
  async run(args, context) {
    args.positional();
    const tab = await requireTab(args, context);
    if (tab.running && !args.has("force")) {
      throw new GyllError(
        "TAB_BUSY",
        `Something runs in ${JSON.stringify(tab.title)}: ${describeRunning(tab.running)}.`,
        "Closing the tab ends it. If that is wanted: --force",
      );
    }
    await (
      await context.gateway()
    ).request("terminal:kill", { terminalId: tab.id });
    return {
      notes: [`Closed ${JSON.stringify(tab.title)}.`],
      json: { tab: { id: tab.id, title: tab.title } },
    };
  },
};

export const reconnect: Command = {
  name: "reconnect",
  usage: "-t <tab>",
  about: "connect a disconnected SSH tab again",
  flags: [TAB_FLAG],
  details:
    "The tab gets a new shell: directory, variables and running programs of the old one are gone.",
  examples: ["gyll reconnect -t web"],
  namesInstance: true,
  async run(args, context) {
    args.positional();
    const { calledAs: _word, ...tab } = await requireTab(args, context);
    if (tab.state !== "disconnected") {
      return {
        text: `${tab.id}\n`,
        notes: [`${JSON.stringify(tab.title)} is connected; nothing was done.`],
        json: { tab },
      };
    }
    if (/only the user/i.test(tab.connectionNote ?? "")) {
      throw new GyllError("USER_DECISION", tab.connectionNote!);
    }
    await (
      await context.gateway()
    ).request("terminal:reconnect", { terminalId: tab.id }, READY_WAIT_MS);
    return reportReadiness(
      await waitUntilReady(context, tab.id),
      "Reconnected",
    );
  },
};
