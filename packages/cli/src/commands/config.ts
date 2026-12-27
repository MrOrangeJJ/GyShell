import { MODEL_ROLES, REASONING_EFFORTS } from "@gyshell/shared";
import type { ParsedArguments } from "../frame/arguments";
import { boundText } from "../frame/boundedText";
import type { Answer, Command, CommandContext } from "../frame/command";
import { GyllError, usageError } from "../frame/errors";
import { oneLine, table } from "../frame/format";
import type { GatewayClient } from "../frame/gatewayClient";
import { readJsonObject } from "../frame/jsonInput";
import { redactSecrets, refuseRedacted } from "../frame/privacy";
import { readStdin } from "../frame/stdin";
import { nearest } from "../frame/suggest";

type Named = { id?: string; name: string };

/** One entry of a list by id or name; the error names the entries. */
function pick<T extends Named>(
  entries: readonly T[],
  selector: string,
  what: string,
): T {
  const matches =
    [
      entries.filter((entry) => entry.id === selector),
      entries.filter((entry) => entry.name === selector),
      entries.filter(
        (entry) => entry.name.toLowerCase() === selector.toLowerCase(),
      ),
    ].find((found) => found.length > 0) ?? [];
  if (matches.length === 1) return matches[0];
  const guess = nearest(
    selector,
    entries.map((entry) => entry.name),
  );
  const names = entries.map((entry) => entry.name).join(", ");
  throw new GyllError(
    "NOT_FOUND",
    matches.length
      ? `${matches.length} ${what}s are named ${selector}.`
      : `There is no ${what} ${JSON.stringify(selector)}.`,
    matches.length
      ? `Use an id: ${matches.map((entry) => entry.id).join(", ")}`
      : `${guess ? `Did you mean ${JSON.stringify(guess)}? ` : ""}There are: ${oneLine(names, 600) || "none"}.`,
  );
}

const oneOf = <T extends string>(
  value: string,
  choices: readonly T[],
  what: string,
): T => {
  if (choices.includes(value as T)) return value as T;
  throw usageError(
    `${what} must be one of ${choices.join(", ")}, not ${JSON.stringify(value)}.`,
  );
};

const lines = (rows: ReadonlyArray<readonly string[]>): string =>
  rows.length ? `${table(rows)}\n` : "";

interface Profiles {
  activeProfileId: string;
  profiles: Array<Named & { id: string; modelName?: string; kind?: string }>;
}

const presentProfiles = ({ activeProfileId, profiles }: Profiles): Answer => ({
  text: lines(
    profiles.map((profile) => [
      profile.id === activeProfileId ? "*" : " ",
      profile.name,
      profile.modelName ?? "-",
      profile.id,
    ]),
  ),
  notes: ["* is the profile the agent uses"],
  json: { activeProfileId, profiles },
});

const loadProfiles = async (gateway: GatewayClient): Promise<Profiles> =>
  await gateway.request<Profiles>("models:getProfiles");

const profileCommands: Command[] = [
  {
    name: "config profile list",
    usage: "",
    about: "model profiles of the GyShell agent",
    namesInstance: true,
    examples: ["gyll config profile list"],
    async run(args, context) {
      args.positional();
      return presentProfiles(await loadProfiles(await context.gateway()));
    },
  },
  {
    name: "config profile use",
    usage: "<name or id>",
    about: "switch the profile the agent uses from now on",
    namesInstance: true,
    examples: ["gyll config profile use Fast"],
    async run(args, context) {
      const [selector] = args.positional("name or id");
      const gateway = await context.gateway();
      const { profiles } = await loadProfiles(gateway);
      const profile = pick(profiles, selector!, "profile");
      return presentProfiles(
        await gateway.request<Profiles>("models:setActiveProfile", {
          profileId: profile.id,
        }),
      );
    },
  },
  {
    name: "config profile effort",
    usage: "<level> [--profile <name>] [--role <role>]",
    about: "how hard the model thinks",
    flags: [
      { name: "profile", value: "name", about: "default: the profile in use" },
      {
        name: "role",
        value: "role",
        about: `${MODEL_ROLES.join(", ")} (default main)`,
      },
    ],
    details: `Levels: ${REASONING_EFFORTS.join(", ")}. A model without the level uses the nearest one it has.`,
    namesInstance: true,
    examples: ["gyll config profile effort high"],
    async run(args, context) {
      const [level] = args.positional("level");
      const effort = oneOf(level!, REASONING_EFFORTS, "The level");
      const role = oneOf(args.get("role") ?? "main", MODEL_ROLES, "--role");
      const gateway = await context.gateway();
      const { profiles, activeProfileId } = await loadProfiles(gateway);
      const selector = args.get("profile");
      const profile = pick(profiles, selector ?? activeProfileId, "profile");
      await gateway.request("models:setProfileEffort", {
        profileId: profile.id,
        role,
        effort,
      });
      return {
        notes: [`${profile.name}: effort of ${role} is ${effort}`],
        json: { profileId: profile.id, role, effort },
      };
    },
  },
];

type Skill = Named & { description?: string; enabled: boolean };
type Tool = Skill & { kind: "built-in" | "mcp"; status?: string };

const onOff = (enabled: boolean): string => (enabled ? "on" : "off");

const presentSkills = (skills: Skill[]): Answer => {
  const { text, omittedBytes } = boundText(
    lines(
      skills.map((skill) => [
        onOff(skill.enabled),
        skill.name,
        oneLine(skill.description ?? "", 100),
      ]),
    ),
  );
  return {
    text,
    notes: omittedBytes
      ? ["the list is cut; search it: gyll config skill list --json | jq ..."]
      : [],
    json: { skills },
  };
};

const loadSkills = async (gateway: GatewayClient): Promise<Skill[]> =>
  (await gateway.request<{ skills: Skill[] }>("skills:list")).skills;

const switchSkill = (enabled: boolean): Command => ({
  name: `config skill ${enabled ? "enable" : "disable"}`,
  usage: "<name>",
  about: `turn a skill of the agent ${onOff(enabled)}`,
  namesInstance: true,
  examples: [`gyll config skill ${enabled ? "enable" : "disable"} office`],
  async run(args, context) {
    const [name] = args.positional("name");
    const gateway = await context.gateway();
    const skill = pick(await loadSkills(gateway), name!, "skill");
    await gateway.request("skills:setEnabled", { name: skill.name, enabled });
    return {
      notes: [`${skill.name} is ${onOff(enabled)}`],
      json: { name: skill.name, enabled },
    };
  },
});

const skillCommands: Command[] = [
  {
    name: "config skill list",
    usage: "[--reload]",
    about: "skills of the GyShell agent",
    flags: [{ name: "reload", about: "read the skill folders again first" }],
    namesInstance: true,
    examples: ["gyll config skill list --reload"],
    async run(args, context) {
      args.positional();
      const gateway = await context.gateway();
      if (args.has("reload")) await gateway.request("skills:reload");
      return presentSkills(await loadSkills(gateway));
    },
  },
  switchSkill(true),
  switchSkill(false),
];

const loadTools = async (gateway: GatewayClient): Promise<Tool[]> => {
  const [mcp, builtIn] = await Promise.all([
    gateway.request<Array<Omit<Tool, "kind">>>("tools:getMcp"),
    gateway.request<Array<Omit<Tool, "kind">>>("tools:getBuiltIn"),
  ]);
  return [
    ...builtIn.map((tool) => ({ ...tool, kind: "built-in" as const })),
    ...mcp.map((tool) => ({ ...tool, kind: "mcp" as const })),
  ];
};

/** The names of the tools an answer asks a confirmation for, or undefined for an ordinary answer. */
const experimentalTools = (answer: unknown): string[] | undefined => {
  const { kind, experimentalToolNames } = (answer ?? {}) as Record<
    string,
    unknown
  >;
  return kind === "experimental_tool_confirmation_required" &&
    Array.isArray(experimentalToolNames)
    ? experimentalToolNames.filter(
        (name): name is string => typeof name === "string",
      )
    : undefined;
};

const RISK_FLAG = {
  name: "accept-experimental-risk",
  about:
    "the user knows that the agent may use the experimental tools without asking",
};

/** Asks again with the consent the user gave, or says that it is needed. */
async function withConsent(
  args: ParsedArguments,
  ask: (acknowledged: string[]) => Promise<unknown>,
): Promise<unknown> {
  const first = await ask([]);
  const names = experimentalTools(first);
  if (!names) return first;
  if (!args.has(RISK_FLAG.name)) {
    throw new GyllError(
      "CONSENT_NEEDED",
      `This turns on experimental tools: ${names.join(", ")}. The agent may then use them without asking.`,
      `Ask the user. If they agree: --${RISK_FLAG.name}`,
    );
  }
  const second = await ask(names);
  if (experimentalTools(second)) {
    throw new GyllError(
      "CHANGED",
      "The experimental tools changed meanwhile.",
      "Run the command again.",
    );
  }
  return second;
}

const switchTool = (enabled: boolean): Command => ({
  name: `config tool ${enabled ? "enable" : "disable"}`,
  usage: "<name> [--kind built-in|mcp]",
  about: `turn a tool of the agent ${onOff(enabled)}`,
  flags: [
    {
      name: "kind",
      value: "kind",
      about: "built-in or mcp, when both have the name",
    },
    ...(enabled ? [RISK_FLAG] : []),
  ],
  namesInstance: true,
  examples: [`gyll config tool ${enabled ? "enable" : "disable"} web_search`],
  async run(args, context) {
    const [name] = args.positional("name");
    const kind = args.get("kind");
    if (kind !== undefined) oneOf(kind, ["built-in", "mcp"], "--kind");
    const gateway = await context.gateway();
    const tools = (await loadTools(gateway)).filter(
      (tool) => !kind || tool.kind === kind,
    );
    if (tools.filter((tool) => tool.name === name).length > 1) {
      throw usageError(
        `Both a built-in tool and an MCP server are named ${name}.`,
        "Say which: --kind built-in or --kind mcp",
      );
    }
    const tool = pick(tools, name!, "tool");
    const method =
      tool.kind === "mcp" ? "tools:setMcpEnabled" : "tools:setBuiltInEnabled";
    await withConsent(args, (acknowledgedExperimentalToolNames) =>
      gateway.request(
        method,
        { name: tool.name, enabled, acknowledgedExperimentalToolNames },
        30_000,
      ),
    );
    return {
      notes: [`${tool.name} (${tool.kind}) is ${onOff(enabled)}`],
      json: { name: tool.name, kind: tool.kind, enabled },
    };
  },
});

const toolCommands: Command[] = [
  {
    name: "config tool list",
    usage: "[--reload]",
    about: "built-in tools and MCP servers of the GyShell agent",
    flags: [
      { name: "reload", about: "connect to the MCP servers again first" },
    ],
    namesInstance: true,
    examples: ["gyll config tool list"],
    async run(args, context) {
      args.positional();
      const gateway = await context.gateway();
      if (args.has("reload"))
        await gateway.request("tools:reloadMcp", {}, 45_000);
      const tools = await loadTools(gateway);
      return {
        text: lines(
          tools.map((tool) => [
            onOff(tool.enabled),
            tool.kind,
            tool.name,
            tool.status ?? "",
            oneLine(tool.description ?? "", 90),
          ]),
        ),
        json: { tools: redactSecrets(tools) as Tool[] },
      };
    },
  },
  switchTool(true),
  switchTool(false),
];

interface Memory {
  filePath: string;
  content: string;
}

const memoryCommands: Command[] = [
  {
    name: "config memory get",
    usage: "",
    about: "what the GyShell agent remembers across sessions",
    examples: ["gyll config memory get"],
    async run(args, context) {
      args.positional();
      const memory = await (
        await context.gateway()
      ).request<Memory>("memory:get");
      return { text: memory.content, json: { ...memory } };
    },
  },
  {
    name: "config memory set",
    usage: "<<'EOF' ... EOF",
    about: "replace the agent's memory with what comes on stdin",
    details:
      "Read it first and keep what you do not mean to remove: the whole text is replaced.",
    namesInstance: true,
    examples: [
      "gyll config memory set <<'EOF'\n# Memory\n- The staging host is web.\nEOF",
    ],
    async run(args, context) {
      args.positional();
      const content = await readStdin(context.stdin, {
        message: "No text came on stdin, so the memory is unchanged.",
        hint: "gyll config memory set <<'EOF' ...",
      });
      if (!content.trim())
        throw usageError(
          "The text on stdin is empty, so the memory is unchanged.",
        );
      const memory = await (
        await context.gateway()
      ).request<Memory>("memory:setContent", { content });
      return { notes: [`stored in ${memory.filePath}`], json: { ...memory } };
    },
  },
];

const POLICY_LISTS = ["allowlist", "denylist", "asklist"] as const;
type PolicyLists = Record<(typeof POLICY_LISTS)[number], string[]>;

/** What happens to a command that is on none of the lists. Without it the lists do not tell whether the agent asks. */
const POLICY_MODES: Record<string, string> = {
  safe: "a command on none of these lists is refused",
  standard: "the agent asks before a command on none of these lists",
  smart: "a command on none of these lists runs without asking",
};

const loadPolicyMode = async (gateway: GatewayClient): Promise<string> =>
  (await gateway.request<{ commandPolicyMode: string }>("settings:get"))
    .commandPolicyMode;

const presentPolicy = (
  mode: string,
  policy: PolicyLists,
  notes: string[] = [],
): Answer => ({
  text: `${table([
    ["mode:", `${mode}: ${POLICY_MODES[mode] ?? "unknown to this gyll"}`],
    ...(["denylist", "asklist", "allowlist"] as const).map((list) => [
      `${list}:`,
      policy[list].map((rule) => JSON.stringify(rule)).join(", ") || "(empty)",
    ]),
  ])}\n`,
  notes,
  json: { mode, ...policy },
});

const changePolicy = (action: "add" | "remove", method: string): Command => ({
  name: `config policy ${action}`,
  usage: "<allowlist|denylist|asklist> <rule>",
  about:
    action === "add" ? "add a rule for the agent's commands" : "remove a rule",
  details:
    "Rules are for the commands of GyShell's own agent. What you run with gyll is not checked against them.\nA rule in the allowlist lets the agent run matching commands without asking the user.",
  namesInstance: true,
  examples: [`gyll config policy ${action} asklist 'git push*'`],
  async run(args, context) {
    const [list, rule] = args.positional("list", "rule");
    const listName = oneOf(list!, POLICY_LISTS, "The list");
    const gateway = await context.gateway();
    if (action === "remove") {
      const now = await gateway.request<PolicyLists>(
        "settings:getCommandPolicyLists",
      );
      if (!now[listName].includes(rule!)) {
        throw new GyllError(
          "NO_SUCH_RULE",
          `The ${listName} has no rule ${JSON.stringify(rule)}. Nothing was changed.`,
          "The rules, exactly as they are written: gyll config policy list",
        );
      }
    }
    return presentPolicy(
      await loadPolicyMode(gateway),
      await gateway.request<PolicyLists>(method, { listName, rule }),
      [
        `${action === "add" ? "added to" : "removed from"} the ${listName}: ${JSON.stringify(rule)}`,
      ],
    );
  },
});

const policyCommands: Command[] = [
  {
    name: "config policy list",
    usage: "",
    about: "which commands the agent may run, must ask for, or never runs",
    details:
      "The first list that matches decides, in the order shown; the mode decides for the rest. Each command of a\nline is checked by itself, and the strictest result counts. File changes with the agent's own tools are not checked.",
    namesInstance: true,
    examples: ["gyll config policy list"],
    async run(args, context) {
      args.positional();
      const gateway = await context.gateway();
      return presentPolicy(
        await loadPolicyMode(gateway),
        await gateway.request<PolicyLists>("settings:getCommandPolicyLists"),
      );
    },
  },
  changePolicy("add", "settings:addCommandPolicyRule"),
  changePolicy("remove", "settings:deleteCommandPolicyRule"),
];

const SECRETS_FLAG = {
  name: "include-secrets",
  about: "print passwords and API keys as they are; never show them to anyone",
};

const presentJson = (
  value: unknown,
  json: Record<string, unknown>,
  narrower: string,
): Answer => {
  const { text, omittedBytes } = boundText(
    `${JSON.stringify(value, null, 2)}\n`,
  );
  return {
    text,
    notes: omittedBytes
      ? [`cut in the middle, so this is no valid JSON. ${narrower}`]
      : [],
    json,
  };
};

const followPath = (value: unknown, steps: string): unknown =>
  steps.split(".").reduce<unknown>((current, step) => {
    const next =
      current && typeof current === "object"
        ? (current as Record<string, unknown>)[step]
        : undefined;
    if (next === undefined) {
      const names =
        current && typeof current === "object"
          ? Object.keys(current).join(", ")
          : "nothing";
      throw usageError(
        `The settings have no ${JSON.stringify(steps)}.`,
        `At ${JSON.stringify(step)} there is: ${oneLine(names, 400)}`,
      );
    }
    return next;
  }, value);

const settingsCommands: Command[] = [
  {
    name: "config settings get",
    usage: "[<path>] [--include-secrets]",
    about: "the settings as JSON, passwords and keys hidden",
    flags: [SECRETS_FLAG],
    namesInstance: true,
    examples: [
      "gyll config settings get",
      "gyll config settings get connections.ssh",
    ],
    async run(args, context) {
      const [steps] = args.positional("path?");
      const settings = await (await context.gateway()).request("settings:get");
      // Redacted before the path is followed: the last step alone would not tell a secret.
      const shown = args.has(SECRETS_FLAG.name)
        ? settings
        : redactSecrets(settings);
      const value = steps ? followPath(shown, steps) : shown;
      return presentJson(
        value,
        { settings: value },
        "Ask for a part: gyll config settings get <path>, or use --json.",
      );
    },
  },
  {
    name: "config settings set",
    usage: "['<json>']",
    about: "change settings with a partial JSON object",
    details:
      "The object is merged into the settings; from stdin when it is no argument. Models are changed with\n`config settings models`, the gateway only by the user in GyShell.",
    namesInstance: true,
    examples: [`gyll config settings set '{"memory":{"enabled":true}}'`],
    async run(args, context) {
      const [json] = args.positional("json?");
      const settings = await readJsonObject(json, context, "The settings");
      refuseRedacted(settings);
      await (await context.gateway()).request("settings:set", { settings });
      return {
        notes: [`changed: ${Object.keys(settings).join(", ")}`],
        json: { changed: Object.keys(settings) },
      };
    },
  },
  {
    name: "config settings models",
    usage: "['<json>']",
    about: "make one change to models and profiles",
    details: [
      'One of {"type":"upsertModel","model":{...}}, {"type":"removeModel","id":"..."},',
      '{"type":"upsertProfile","profile":{...}}, {"type":"removeProfile","id":"..."}, {"type":"setActiveProfile","id":"..."}.',
      "upsert replaces the whole entry with that id. Read it first with --include-secrets, and send it on stdin.",
    ].join("\n"),
    namesInstance: true,
    examples: [
      `gyll config settings models '{"type":"removeModel","id":"old"}'`,
    ],
    async run(args, context) {
      const [json] = args.positional("json?");
      const change = await readJsonObject(json, context, "The change");
      refuseRedacted(change);
      await (
        await context.gateway()
      ).request("settings:changeModels", { change });
      return {
        notes: [`done: ${String(change.type)}`],
        json: { type: change.type },
      };
    },
  },
];

interface AgentSettings {
  activeProfileId: string | null;
  profiles: Array<Named & { id: string }>;
}

const presentAgentSettings = ({
  activeProfileId,
  profiles,
}: AgentSettings): Answer => ({
  text: lines(
    profiles.map((entry) => [
      entry.id === activeProfileId ? "*" : " ",
      entry.name,
      entry.id,
    ]),
  ),
  notes: [profiles.length ? "* is in use" : "no agent settings are saved"],
  json: {
    activeProfileId,
    agentSettings: profiles.map(({ id, name }) => ({ id, name })),
  },
});

const loadAgentSettings = async (
  gateway: GatewayClient,
): Promise<AgentSettings> =>
  await gateway.request<AgentSettings>("agentSettings:get");

const changeAgentSetting = (
  action: string,
  about: string,
  act: (
    gateway: GatewayClient,
    profileId: string,
    args: ParsedArguments,
  ) => Promise<unknown>,
  flags: Command["flags"] = [],
): Command => ({
  name: `config agent-setting ${action}`,
  usage: "<name or id>",
  about,
  flags,
  namesInstance: true,
  examples: [`gyll config agent-setting ${action} Review`],
  async run(args, context) {
    const [selector] = args.positional("name or id");
    const gateway = await context.gateway();
    const entry = pick(
      (await loadAgentSettings(gateway)).profiles,
      selector!,
      "agent setting",
    );
    await act(gateway, entry.id, args);
    return presentAgentSettings(await loadAgentSettings(gateway));
  },
});

const agentSettingCommands: Command[] = [
  {
    name: "config agent-setting list",
    usage: "",
    about: "saved sets of tools, skills, policy and memory",
    namesInstance: true,
    examples: ["gyll config agent-setting list"],
    async run(args, context) {
      args.positional();
      return presentAgentSettings(
        await loadAgentSettings(await context.gateway()),
      );
    },
  },
  {
    name: "config agent-setting save",
    usage: "",
    about: "save what is set now as a new one",
    namesInstance: true,
    examples: ["gyll config agent-setting save"],
    async run(args, context: CommandContext) {
      args.positional();
      const gateway = await context.gateway();
      await gateway.request("agentSettings:saveCurrent");
      return presentAgentSettings(await loadAgentSettings(gateway));
    },
  },
  changeAgentSetting(
    "apply",
    "use a saved one",
    (gateway, profileId, args) =>
      withConsent(args, (acknowledgedExperimentalToolNames) =>
        gateway.request(
          "agentSettings:apply",
          { profileId, acknowledgedExperimentalToolNames },
          30_000,
        ),
      ),
    [RISK_FLAG],
  ),
  changeAgentSetting(
    "overwrite",
    "store what is set now in a saved one",
    (gateway, profileId) =>
      gateway.request("agentSettings:overwrite", { profileId }),
  ),
  changeAgentSetting("delete", "delete a saved one", (gateway, profileId) =>
    gateway.request("agentSettings:delete", { profileId }),
  ),
];

export const configCommands: readonly Command[] = [
  ...profileCommands,
  ...skillCommands,
  ...toolCommands,
  ...memoryCommands,
  ...policyCommands,
  ...settingsCommands,
  ...agentSettingCommands,
];
