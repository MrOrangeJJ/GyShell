import { homedir } from "node:os";
import type {
  GatewayInstanceDescription,
  TerminalTabDescription,
} from "@gyshell/shared";
import type { Command } from "../frame/command";
import { describeUrl } from "../frame/endpoint";
import { formatDuration, oneLine, table } from "../frame/format";
import { gyllVersion } from "../frame/version";
import { listApprovals, listSessions } from "./agent";
import { describeHost, describeRunning, listTabs } from "./tabs";

const describeTabState = (tab: TerminalTabDescription): string => {
  if (tab.running) return `busy: ${describeRunning(tab.running)}`;
  if (tab.unsentInput) return "idle, but unsent text stands at its prompt";
  return {
    idle: "idle",
    busy: "busy: not at its prompt",
    untracked: "no exec here: its shell cannot report commands",
    initializing: `starting${tab.connectionNote ? `: ${tab.connectionNote}` : ""}`,
    disconnected: `disconnected${tab.connectionNote ? `: ${tab.connectionNote}` : ""}`,
  }[tab.state];
};

const section = (title: string, rows: string[][]): string =>
  rows.length ? `\n${title}\n${table(rows.map((row) => ["", ...row]))}\n` : "";

export const status: Command = {
  name: "status",
  usage: "",
  about:
    "where you are: tabs and what runs in them, saved connections, open approvals",
  details:
    "Start here. The first line names the GyShell you talk to: check that it is the one you mean.",
  examples: ["gyll status"],
  async run(args, context) {
    args.positional();
    const gateway = await context.gateway();
    const [instance, inventory, sessions, approvals] = await Promise.all([
      gateway.request<GatewayInstanceDescription>("gateway:describe"),
      listTabs(context),
      listSessions(gateway),
      listApprovals(gateway),
    ]);
    const working = sessions.filter((session) => session.isBusy);
    // Said as well: nothing about it could also mean that it is not shown here.
    const quiet = [
      ...(working.length === 0 ? ["GyShell's agent is not working."] : []),
      ...(approvals.length === 0 ? ["Nothing waits for an approval."] : []),
    ];
    const home = homedir();
    const text = [
      `GyShell ${instance.version} at ${describeUrl(context.endpoint.url)} on ${instance.hostname}, data in ${instance.dataDir.startsWith(`${home}/`) ? `~${instance.dataDir.slice(home.length)}` : instance.dataDir}\n`,
      inventory.tabs.length === 0 ? "\nNo tab is open.\n" : "",
      section(
        "Tabs (-t takes the id or the title)",
        inventory.tabs.map((tab) => [
          tab.id,
          JSON.stringify(tab.title),
          tab.host ? describeHost(tab) : tab.type,
          tab.cwd ?? "-",
          describeTabState(tab),
        ]),
      ),
      section(
        "Saved connections (gyll open <name>)",
        inventory.savedConnections.map((connection) => [
          connection.name,
          connection.host,
        ]),
      ),
      section(
        "Agent at work",
        working.map((session) => [
          session.id,
          JSON.stringify(session.title),
          `since ${formatDuration(Date.now() - session.updatedAt)}`,
        ]),
      ),
      section(
        "Waiting for an approval (gyll agent approve <id> | gyll agent deny <id>)",
        approvals.map((approval) => [
          approval.approvalId,
          `session ${approval.sessionId}`,
          oneLine(approval.command, 200),
        ]),
      ),
      quiet.length ? `\n${quiet.join(" ")}\n` : "",
    ].join("");
    return {
      text,
      notes:
        instance.version === gyllVersion
          ? []
          : [
              `this gyll is version ${gyllVersion}, GyShell is ${instance.version}`,
            ],
      json: {
        instance: { ...instance, gyll: gyllVersion },
        tabs: inventory.tabs,
        savedConnections: inventory.savedConnections,
        workingSessions: working,
        approvals,
      },
    };
  },
};
