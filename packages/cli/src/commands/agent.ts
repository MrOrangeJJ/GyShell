import fs from "node:fs/promises";
import path from "node:path";
import type {
  AgentRunActivity,
  AgentRunReport,
  PendingApprovalDescription,
} from "@gyshell/shared";
import type { ParsedArguments } from "../frame/arguments";
import { boundText } from "../frame/boundedText";
import type { Answer, Command, CommandContext, Flag } from "../frame/command";
import { EXIT_FAILED, EXIT_NOT_FINISHED } from "../frame/exitCodes";
import { GyllError, usageError } from "../frame/errors";
import {
  formatDuration,
  formatTime,
  oneLine,
  plainText,
  table,
} from "../frame/format";
import { GatewayError, type GatewayClient } from "../frame/gatewayClient";
import { readStdin } from "../frame/stdin";
import { readWaitMs, WAIT_FLAG } from "./exec";

const FIRST_NOTE_MS = 5_000;
const WAIT_STEP_MS = 50_000;
const TITLE_LENGTH = 60;

export interface SessionSummary {
  id: string;
  title: string;
  updatedAt: number;
  messagesCount: number;
  isBusy: boolean;
}

const SESSION_FLAG: Flag = {
  name: "session",
  short: "s",
  value: "session-id",
  about: "go on in this session (default: a new one)",
};

const IMAGE_TYPES: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
};

const remaining = (approval: PendingApprovalDescription): string =>
  formatDuration(approval.expiresAt - Date.now());

const timeLeft = (approval: PendingApprovalDescription): string =>
  `open, ${remaining(approval)} left`;

const plural = (count: number, one: string): string =>
  `${count} ${one}${count === 1 ? "" : "s"}`;

/** What the run did, for a reader who has only the agent's word for it. */
const describeActivity = (activity: AgentRunActivity): string => {
  const { commands, failedCommands, openCommands } = activity;
  const outcomes = [
    ...(failedCommands ? [`${failedCommands} failed`] : []),
    ...(openCommands ? [`${openCommands} without a result`] : []),
  ];
  return [
    commands
      ? `ran ${plural(commands, "command")}${outcomes.length ? ` (${outcomes.join(", ")})` : ""}`
      : "ran no command",
    ...(activity.refusedCommands
      ? [`was refused ${plural(activity.refusedCommands, "command")}`]
      : []),
    ...(activity.changedFiles
      ? [`changed ${plural(activity.changedFiles, "file")}`]
      : commands
        ? []
        : ["changed no file"]),
  ].join(", ");
};

const describeApproval = (approval: PendingApprovalDescription): string[] => [
  `the agent asks to run: ${approval.command}`,
  `allow: gyll agent approve ${approval.approvalId}   refuse: gyll agent deny ${approval.approvalId}   (refused by itself in ${remaining(approval)})`,
];

const explainMissing = (error: unknown): never => {
  if (error instanceof GatewayError && error.code === "NOT_FOUND") {
    throw new GyllError(
      "NOT_FOUND",
      error.message,
      "Sessions: gyll agent sessions. Open approvals: gyll agent approvals",
    );
  }
  throw error;
};

function presentRun(report: AgentRunReport, waitedMs: number): Answer {
  const { sessionId, state } = report;
  const goOn = `gyll agent wait ${sessionId}`;
  const reply = boundText(
    report.reply ? `${plainText(report.reply).trimEnd()}\n` : "",
  );
  const notes = {
    completed: [
      ...(report.reply ? [] : ["the agent ended without a reply"]),
      `the agent ${describeActivity(report.activity)}. Check the result yourself`,
      `session ${sessionId}. Follow up: gyll agent run -s ${sessionId} -- '<text>'`,
    ],
    failed: [],
    stopped: [
      `the run was stopped before the agent was done, by the user or a client. Until then it ${describeActivity(report.activity)}`,
      `ask the user whether it is to go on. If so: gyll agent run -s ${sessionId} -- 'Go on.'`,
    ],
    unknown: [
      "GyShell has been restarted since this run: whether the agent was done is unknown",
      `what was said: gyll agent transcript ${sessionId}`,
    ],
    running: [
      `still working${waitedMs ? ` after ${formatDuration(waitedMs)}` : ""} (session ${sessionId}); so far the agent ${describeActivity(report.activity)}. Go on waiting: ${goOn}`,
    ],
    approval: [
      ...report.approvals.flatMap(describeApproval),
      `the session is ${sessionId}`,
    ],
  }[state];
  if (state === "failed") {
    throw new GyllError(
      "AGENT_FAILED",
      `The agent's run failed: ${report.error}`,
      `Before that it ${describeActivity(report.activity)}. Transcript: gyll agent transcript ${sessionId}`,
    );
  }
  return {
    // While it works, its text so far is no result.
    text: state === "completed" ? reply.text : "",
    notes: [
      ...(state !== "completed" && report.reply
        ? [
            `${state === "running" || state === "approval" ? "so far it said" : "the last it said"}: ${oneLine(report.reply, 300)}`,
          ]
        : []),
      ...(reply.omittedBytes && state === "completed"
        ? [
            `the reply is cut; all of it: gyll agent transcript ${sessionId} --full`,
          ]
        : []),
      ...notes,
    ],
    json: {
      sessionId,
      state,
      ...(report.reply ? { reply: report.reply } : {}),
      approvals: report.approvals,
      activity: report.activity,
    },
    exitCode: {
      completed: 0,
      stopped: EXIT_FAILED,
      unknown: EXIT_FAILED,
      running: EXIT_NOT_FINISHED,
      approval: EXIT_NOT_FINISHED,
    }[state],
  };
}

async function waitOnRun(
  gateway: GatewayClient,
  first: AgentRunReport,
  deadline: number,
): Promise<AgentRunReport> {
  let report = first;
  while (report.state === "running") {
    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) break;
    const waitMs = Math.min(WAIT_STEP_MS, remainingMs);
    report = await gateway.request<AgentRunReport>(
      "agent:waitForRun",
      { sessionId: report.sessionId, waitMs: Math.ceil(waitMs) },
      waitMs,
    );
  }
  return report;
}

const followRun = async (
  context: CommandContext,
  sessionId: string,
  waitMs: number,
): Promise<Answer> => {
  const gateway = await context.gateway();
  const deadline = Date.now() + waitMs;
  const first = await gateway
    .request<AgentRunReport>("agent:waitForRun", { sessionId, waitMs: 0 })
    .catch(explainMissing);
  return presentRun(await waitOnRun(gateway, first, deadline), waitMs);
};

const uploadImages = async (gateway: GatewayClient, files: readonly string[]) =>
  await Promise.all(
    files.map(async (file) => {
      const mimeType = IMAGE_TYPES[path.extname(file).toLowerCase()];
      if (!mimeType)
        throw usageError(
          `${file} is no image gyll can send (png, jpg, gif, webp).`,
        );
      const bytes = await fs.readFile(file).catch(() => {
        throw new GyllError(
          "NO_SUCH_FILE",
          `${file} cannot be read on this machine.`,
        );
      });
      return await gateway.request<Record<string, unknown>>(
        "system:saveImageAttachment",
        {
          payload: {
            dataBase64: bytes.toString("base64"),
            fileName: path.basename(file),
            mimeType,
          },
        },
      );
    }),
  );

export const run: Command = {
  name: "agent run",
  usage: "[-s <session>] [--wait <s>] [-- <task>]",
  about: "give GyShell's own agent a task and print its final reply",
  flags: [
    SESSION_FLAG,
    WAIT_FLAG,
    {
      name: "image",
      value: "file",
      repeatable: true,
      about: "a picture for the task (png, jpg, gif, webp)",
    },
  ],
  takesCommand: true,
  namesInstance: true,
  details: [
    "The task comes after `--` or from stdin. The agent has its own model, tools and rules and sees none of your",
    "conversation: name the tab, the goal, the limits, and what the reply should contain. It works in the same tabs.",
    "Exit code 0: it has replied. Whether the work is done is for you to check: stderr says how many commands it ran.",
    "124: it still works, or it waits for an approval; stderr says which and what to do. 125: the run failed or was stopped.",
    "A busy session takes the text into the work it is doing.",
  ].join("\n"),
  examples: [
    "gyll agent run -- 'On tab web: find out why nginx does not start. Change nothing. Reply with the cause.'",
    "gyll agent run -s 5e0c6a1e-55c9-4d0b-8f0e-4d0c9a530f6f -- 'Now fix it.'",
  ],
  async run(args, context) {
    const task = (
      args.command
        ? args.command.join(" ")
        : await readStdin(context.stdin, {
            message: "There is no task.",
            hint: "Give it after `--` or on stdin: gyll agent run -- '<task>'",
          })
    ).trim();
    if (!task) throw usageError("The task is empty.");
    const waitMs = readWaitMs(args);
    const deadline = Date.now() + waitMs;
    const gateway = await context.gateway();
    const images = await uploadImages(gateway, args.all("image"));
    const sessionId = args.get("session");
    const firstWaitMs = Math.min(waitMs, FIRST_NOTE_MS);
    const first = await gateway
      .request<AgentRunReport>(
        "agent:runTask",
        {
          ...(sessionId ? { sessionId } : {}),
          userInput: { text: task, ...(images.length ? { images } : {}) },
          waitMs: Math.ceil(firstWaitMs),
        },
        firstWaitMs,
      )
      .catch(explainMissing);
    if (first.state === "running" && waitMs > firstWaitMs) {
      context.tell(
        `working in session ${first.sessionId}. If this call is cut off: gyll agent wait ${first.sessionId}`,
      );
    }
    return presentRun(await waitOnRun(gateway, first, deadline), waitMs);
  },
};

export const waitForAgent: Command = {
  name: "agent wait",
  usage: "<session-id> [--wait <s>]",
  about: "go on waiting for the agent; prints its final reply",
  flags: [WAIT_FLAG],
  examples: ["gyll agent wait 5e0c6a1e-55c9-4d0b-8f0e-4d0c9a530f6f"],
  async run(args, context) {
    const [sessionId] = args.positional("session-id");
    return await followRun(context, sessionId!, readWaitMs(args));
  },
};

export const stop: Command = {
  name: "agent stop",
  usage: "<session-id>",
  about: "stop what the agent does in a session",
  details: "A command it started in a tab goes on: look with `gyll status`.",
  examples: ["gyll agent stop 5e0c6a1e-55c9-4d0b-8f0e-4d0c9a530f6f"],
  namesInstance: true,
  async run(args, context) {
    const [sessionId] = args.positional("session-id");
    const gateway = await context.gateway();
    const before = await gateway
      .request<AgentRunReport>("agent:waitForRun", { sessionId, waitMs: 0 })
      .catch(explainMissing);
    const wasWorking =
      before.state === "running" || before.state === "approval";
    if (wasWorking) await gateway.request("agent:stopTask", { sessionId });
    return {
      notes: [
        wasWorking ? "stopped" : "the agent was not working in this session",
      ],
      json: { sessionId, stopped: wasWorking },
    };
  },
};

/** Never more than what tells one session from another: previews are the user's private text. */
export const listSessions = async (
  gateway: GatewayClient,
): Promise<SessionSummary[]> =>
  (
    await gateway.request<{ sessions: SessionSummary[] }>("session:list")
  ).sessions.map(({ id, title, updatedAt, messagesCount, isBusy }) => ({
    id,
    title: oneLine(title, TITLE_LENGTH),
    updatedAt,
    messagesCount,
    isBusy,
  }));

export const sessions: Command = {
  name: "agent sessions",
  usage: "[--limit <n>]",
  about: "the newest sessions: id, state, time, title",
  flags: [{ name: "limit", value: "n", about: "how many (default 20)" }],
  details:
    "They are the user's chats. Read only one you were asked about or started yourself.",
  examples: ["gyll agent sessions --limit 5"],
  namesInstance: true,
  async run(args, context) {
    args.positional();
    const limit = args.integer("limit", { min: 1, max: 1000 }) ?? 20;
    const all = await listSessions(await context.gateway());
    const shown = all.slice(0, limit);
    return {
      text: shown.length
        ? `${table(
            shown.map((session) => [
              session.id,
              session.isBusy ? "working" : "idle",
              formatTime(session.updatedAt),
              JSON.stringify(session.title),
            ]),
          )}\n`
        : "",
      notes: [
        all.length === 0
          ? "there are no sessions"
          : `${shown.length} of ${all.length} sessions`,
      ],
      json: { sessions: shown, total: all.length },
    };
  },
};

interface TranscriptMessage {
  role: string;
  type: string;
  content: string;
  timestamp: number;
  metadata?: {
    exitCode?: number;
    tabName?: string;
    decision?: string;
    toolName?: string;
    subToolTitle?: string;
    approvalId?: string;
    output?: string;
    filePath?: string;
    action?: string;
    commandOutput?: { historyCommandMatchId?: string };
  };
}

/** A question in a transcript, in the words of `agent approvals`. */
function describeAsk(
  { metadata = {} }: TranscriptMessage,
  pending: readonly PendingApprovalDescription[],
): string {
  if (metadata.decision)
    return metadata.decision === "allow" ? "allowed" : "refused";
  const open = pending.find(
    ({ approvalId }) => approvalId === metadata.approvalId,
  );
  return open
    ? `${timeLeft(open)}, gyll agent approve ${open.approvalId}`
    : "expired without an answer";
}

function formatMessage(
  message: TranscriptMessage,
  pending: readonly PendingApprovalDescription[],
): string | undefined {
  const { metadata = {}, content } = message;
  switch (message.type) {
    case "text":
      return content.trim()
        ? `${message.role === "user" ? "USER" : "AGENT"}: ${content.trim()}`
        : undefined;
    case "command": {
      const id = metadata.commandOutput?.historyCommandMatchId;
      const { exitCode } = metadata;
      if (!id && exitCode !== undefined && exitCode !== 0) {
        const reason = /blocked by policy/i.test(metadata.output ?? "")
          ? "blocked by GyShell's command rules"
          : "refused, or not allowed in time";
        return `NOT RUN${metadata.tabName ? ` on ${metadata.tabName}` : ""}: ${oneLine(content, 400)} (${reason})`;
      }
      return `COMMAND${metadata.tabName ? ` on ${metadata.tabName}` : ""}: ${oneLine(content, 400)}${exitCode === undefined ? "" : exitCode < 0 ? " -> result unknown" : ` -> exit ${exitCode}`}${id ? ` (gyll output ${id})` : ""}`;
    }
    case "file_edit":
      return `FILE ${metadata.action ?? "edited"}: ${metadata.filePath ?? content}`;
    case "tool_call":
    case "sub_tool":
      return `TOOL: ${oneLine(metadata.subToolTitle ?? metadata.toolName ?? content, 200)}`;
    case "ask":
      return `APPROVAL ${describeAsk(message, pending)}: ${oneLine(content, 400)}`;
    case "error":
      return `ERROR: ${content.trim()}`;
    default:
      return undefined;
  }
}

export const transcript: Command = {
  name: "agent transcript",
  usage: "<session-id> [--full]",
  about: "what was said and done in one session",
  flags: [
    { name: "full", about: "all of it (default: 16 KB, beginning and end)" },
  ],
  details:
    "Private text of the user: only for a session you were asked about or started yourself.",
  examples: ["gyll agent transcript 5e0c6a1e-55c9-4d0b-8f0e-4d0c9a530f6f"],
  async run(args, context) {
    const [sessionId] = args.positional("session-id");
    const gateway = await context.gateway();
    const { session } = await gateway
      .request<{
        session: {
          title: string;
          isBusy: boolean;
          messages: TranscriptMessage[];
        };
      }>("session:get", { sessionId }, 30_000)
      .catch(explainMissing);
    const pending = await listApprovals(gateway);
    const entries = session.messages.flatMap(
      (message) => formatMessage(message, pending) ?? [],
    );
    const text = boundText(
      entries.length ? `${plainText(entries.join("\n\n"))}\n` : "",
      args.has("full"),
    );
    return {
      text: text.text,
      notes: [
        ...(text.omittedBytes ? ["cut in the middle; all of it: --full"] : []),
        ...(session.isBusy ? ["the agent is still working"] : []),
        ...(entries.length ? [] : ["the session is empty"]),
      ],
      json: {
        sessionId,
        title: oneLine(session.title, TITLE_LENGTH),
        isBusy: session.isBusy,
        transcript: text.text,
      },
    };
  },
};

export const listApprovals = async (
  gateway: GatewayClient,
): Promise<PendingApprovalDescription[]> =>
  (
    await gateway.request<{ approvals: PendingApprovalDescription[] }>(
      "agent:listApprovals",
    )
  ).approvals;

export const approvals: Command = {
  name: "agent approvals",
  usage: "",
  about: "commands the agent waits to be allowed to run",
  examples: ["gyll agent approvals"],
  namesInstance: true,
  async run(args, context) {
    args.positional();
    const pending = await listApprovals(await context.gateway());
    return {
      text: pending
        .map(
          (approval) =>
            `${approval.approvalId}  session ${approval.sessionId}  ${timeLeft(approval)}  ${oneLine(approval.command, 400)}\n`,
        )
        .join(""),
      notes: pending.length
        ? ["allow: gyll agent approve <id>   refuse: gyll agent deny <id>"]
        : ["nothing waits for an approval"],
      json: { approvals: pending },
    };
  },
};

const answerCommand = (
  name: string,
  decision: "allow" | "deny",
  about: string,
  details: string,
): Command => ({
  name,
  usage: "<approval-id> [--wait <s>]",
  about,
  flags: [WAIT_FLAG],
  details,
  examples: [`gyll ${name} call_8f0e4d0c`],
  namesInstance: true,
  async run(args: ParsedArguments, context: CommandContext) {
    const [approvalId] = args.positional("approval-id");
    const waitMs = readWaitMs(args);
    const gateway = await context.gateway();
    const approval = await gateway
      .request<PendingApprovalDescription>("agent:answerApproval", {
        approvalId,
        decision,
      })
      .catch(explainMissing);
    context.tell(
      `${decision === "allow" ? "allowed" : "refused"}: ${oneLine(approval.command, 200)}`,
    );
    return await followRun(context, approval.sessionId, waitMs);
  },
});

export const approve = answerCommand(
  "agent approve",
  "allow",
  "allow a command, then wait for the agent as `agent wait` does",
  "The command runs on the user's machine or host. Allow it only when the user has agreed to this kind of command;\notherwise show it to them first.",
);

export const deny = answerCommand(
  "agent deny",
  "deny",
  "refuse a command, then wait for the agent",
  "The agent is told that it was refused and goes on without it.",
);

export const rename: Command = {
  name: "agent rename",
  usage: "<session-id> <title>",
  about: "give a session another title",
  examples: [
    "gyll agent rename 5e0c6a1e-55c9-4d0b-8f0e-4d0c9a530f6f 'nginx on web'",
  ],
  namesInstance: true,
  async run(args, context) {
    const [sessionId, title] = args.positional("session-id", "title");
    await (await context.gateway())
      .request("agent:renameSession", { sessionId, newTitle: title })
      .catch(explainMissing);
    return { notes: ["renamed"], json: { sessionId, title } };
  },
};

export const remove: Command = {
  name: "agent delete",
  usage: "<session-id>",
  about: "delete a session for good",
  details: "Only a session you started yourself, or one the user named.",
  examples: ["gyll agent delete 5e0c6a1e-55c9-4d0b-8f0e-4d0c9a530f6f"],
  namesInstance: true,
  async run(args, context) {
    const [sessionId] = args.positional("session-id");
    const gateway = await context.gateway();
    await gateway
      .request("agent:waitForRun", { sessionId, waitMs: 0 })
      .catch(explainMissing);
    await gateway.request("agent:deleteChatSession", { sessionId }, 30_000);
    return { notes: ["deleted"], json: { sessionId } };
  },
};
