import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import type { CommandReport, TerminalTabDescription } from "@gyshell/shared";
import { refuseRewrittenPath } from "./commands/fileAccess";
import { parseEditBlocks } from "./commands/files";
import type { Environment } from "./frame/endpoint";
import { GatewayError, type GatewayClient } from "./frame/gatewayClient";
import { redactSecrets, withoutUserOnlyAdvice } from "./frame/privacy";
import { runGyll } from "./index";
import { COMMANDS } from "./program";

/** Every case talks to a fake gateway: no case can reach a GyShell that runs on this machine. */

const runCase = async (
  name: string,
  fn: () => Promise<void> | void,
): Promise<void> => {
  await fn();
  console.log(`PASS ${name}`);
};

type Handler = (params: Record<string, unknown>) => unknown;

const COMMAND_ID = "0c1f3c1e-8f0e-4d0c-9a53-0f6f3a1b2c4d";

const tab = (
  id: string,
  title: string,
  more: Partial<TerminalTabDescription> = {},
): TerminalTabDescription => ({
  id,
  title,
  type: "ssh",
  state: "idle",
  ...more,
});

const report = (
  more: Partial<CommandReport> = {},
  text = "out\n",
): CommandReport => ({
  commandId: COMMAND_ID,
  terminalId: "t1",
  command: "make",
  state: "finished",
  exitCode: 0,
  startedAt: 1,
  endedAt: 2,
  output: {
    parts: text ? [{ text, fromLine: 1, fromByte: 0 }] : [],
    totalLines: text.split("\n").length - 1,
    totalBytes: Buffer.byteLength(text),
    nextLine: text.split("\n").length,
  },
  capture: { state: "complete", lostBytes: 0, expired: false },
  ...more,
});

const call = async (
  argv: string[],
  {
    handlers = {},
    stdin,
    environment = {},
  }: {
    handlers?: Record<string, Handler>;
    stdin?: string | Readable;
    environment?: Environment;
  } = {},
) => {
  const calls: Array<[string, Record<string, unknown>]> = [];
  const connections: string[] = [];
  let stdout = "";
  let stderr = "";
  const all: Record<string, Handler> = {
    "terminal:describe": () => ({
      tabs: [tab("t1", "web"), tab("t2", "Web 2"), tab("web-id", "other")],
      savedConnections: [],
    }),
    ...handlers,
  };
  const client: GatewayClient = {
    request: async (method, params = {}) => {
      calls.push([method, params]);
      if (!all[method]) throw new Error(`unexpected request ${method}`);
      return all[method](params) as never;
    },
    close: () => connections.push("closed"),
  };
  const input =
    stdin instanceof Readable
      ? stdin
      : Readable.from(stdin === undefined ? [] : [stdin]);
  const exitCode = await runGyll({
    argv,
    environment,
    io: {
      stdin: input,
      stdout: { write: (text: string) => ((stdout += text), true) },
      stderr: { write: (text: string) => ((stderr += text), true) },
    },
    connect: async (endpoint) => {
      connections.push(endpoint.url);
      return client;
    },
  });
  return {
    exitCode,
    stdout,
    stderr,
    calls,
    connections,
    sent: (method: string) => calls.find(([name]) => name === method)?.[1],
  };
};

const run = async (): Promise<void> => {
  await runCase(
    "exec: stdout is the output alone, the exit code is the command's",
    async () => {
      for (const [exitCode, seen] of [
        [0, 0],
        [3, 3],
        [255, 255],
        [256, 1],
        [-1073741510, 58],
        [3221225786, 58],
      ] as const) {
        const result = await call(["exec", "-t", "web", "--", "make"], {
          handlers: { "terminal:runCommand": () => report({ exitCode }) },
        });
        assert.equal(result.exitCode, seen, `exit code ${exitCode}`);
        assert.equal(result.stdout, "out\n");
        assert.equal(result.stderr.includes("exit code"), exitCode !== 0);
        assert.equal(result.connections.at(-1), "closed");
      }
    },
  );

  await runCase(
    "exec: a last line without an end keeps the notes off it, and stdout unchanged",
    async () => {
      const result = await call(["exec", "-t", "web", "--", "x"], {
        handlers: {
          "terminal:runCommand": () => report({ exitCode: 1 }, "no newline"),
        },
      });
      assert.equal(result.stdout, "no newline");
      assert.ok(result.stderr.startsWith("\ngyll: exit code 1"));
    },
  );

  await runCase(
    "exec: 124 names the command that goes on, from the first line not seen yet",
    async () => {
      const running = report(
        { state: "running", exitCode: undefined },
        "a\nb\npart",
      );
      running.output.nextLine = 3;
      const result = await call(
        ["exec", "-t", "web", "--wait", "0", "--", "x"],
        {
          handlers: { "terminal:runCommand": () => running },
        },
      );
      assert.equal(result.exitCode, 124);
      assert.ok(
        result.stderr.includes(`gyll wait ${COMMAND_ID} --from-line 3`),
      );
      assert.equal(
        result.calls.filter(([method]) => method === "terminal:waitCommand")
          .length,
        0,
      );
    },
  );

  await runCase(
    "exec: tells how to go on before it waits longer, for a call that is cut off",
    async () => {
      const order: string[] = [];
      const result = await call(
        ["exec", "-t", "web", "--wait", "9", "--", "x"],
        {
          handlers: {
            "terminal:runCommand": () => (
              order.push("run"),
              report({ state: "running", exitCode: undefined })
            ),
            "terminal:waitCommand": () => (
              order.push("wait"),
              report({ exitCode: 0 })
            ),
          },
        },
      );
      assert.deepEqual(order, ["run", "wait"]);
      assert.equal(result.exitCode, 0);
      assert.ok(
        result.stderr.includes(
          `If this call is cut off: gyll wait ${COMMAND_ID}`,
        ),
      );
    },
  );

  await runCase(
    "exec: words are passed on as split, one word is shell code, stdin is a script",
    async () => {
      const handlers = { "terminal:runCommand": () => report() };
      const words = await call(
        ["exec", "-t", "web", "--", "grep", "-n", "a b", "--json"],
        { handlers },
      );
      assert.deepEqual(words.sent("terminal:runCommand")?.args, [
        "grep",
        "-n",
        "a b",
        "--json",
      ]);
      const code = await call(["exec", "-t", "web", "--", "cd /x && ls"], {
        handlers,
      });
      assert.equal(code.sent("terminal:runCommand")?.command, "cd /x && ls");
      const script = "for i in 1; do\n  echo \"$i\" 'x'\ndone\n";
      const piped = await call(["exec", "-t", "web"], {
        handlers,
        stdin: script,
      });
      assert.equal(piped.sent("terminal:runCommand")?.command, script);
    },
  );

  await runCase(
    "exec: no command and a stdin nobody writes to is an error and not a hang",
    async () => {
      const started = Date.now();
      const result = await call(["exec", "-t", "web"], {
        stdin: new Readable({ read() {} }),
      });
      assert.equal(result.exitCode, 125);
      assert.ok(Date.now() - started < 7_000);
      assert.equal(
        (await call(["exec", "-t", "web"], { stdin: " \n" })).exitCode,
        125,
      );
      assert.equal((await call(["exec", "-t", "web", "--"])).exitCode, 125);
    },
  );

  await runCase(
    "exec --until: 0 on a match, never 0 when the command ended without one",
    async () => {
      const until = async (more: Partial<CommandReport>) =>
        await call(["exec", "-t", "web", "--until", "ready", "--", "x"], {
          handlers: { "terminal:runCommand": () => report(more) },
        });
      assert.equal(
        (
          await until({
            state: "running",
            exitCode: undefined,
            untilMatched: true,
          })
        ).exitCode,
        0,
      );
      assert.equal(
        (await until({ exitCode: 0, untilMatched: false })).exitCode,
        125,
      );
      assert.equal(
        (await until({ exitCode: 7, untilMatched: false })).exitCode,
        7,
      );
      assert.equal(
        (await until({ exitCode: 7, untilMatched: true })).exitCode,
        7,
      );
    },
  );

  await runCase(
    "exec: an unknown outcome is 125 and warns before a repetition",
    async () => {
      const result = await call(["exec", "-t", "web", "--", "x"], {
        handlers: {
          "terminal:runCommand": () =>
            report({
              state: "outcome_unknown",
              exitCode: undefined,
              note: "Terminal exited.",
            }),
        },
      });
      assert.equal(result.exitCode, 125);
      assert.match(
        result.stderr,
        /outcome in "web" is unknown\. Terminal exited\.[\s\S]*before you run it again/,
      );
    },
  );

  await runCase(
    "an output whose middle is not kept: --full names each gap at its place, also while the command goes on",
    async () => {
      const { CommandTranscriptCapture } =
        await import("../../backend/src/services/terminal/CommandTranscriptCapture");
      const { sliceCommandOutput, splitOutput } =
        await import("../../backend/src/services/terminal/commands/commandOutputSlice");
      const lineOf = (number: number) =>
        `${number} ${"x".repeat(number % 90)}\n`;
      const readFull = async (linesBetweenParts: number, ...argv: string[]) => {
        const capture = new CommandTranscriptCapture(64 * 1024);
        let printed = 0;
        const print = (lines: number) => {
          for (const end = printed + lines; printed < end; )
            capture.append(lineOf((printed += 1)));
        };
        print(4_000);
        const { stdout, stderr } = await call(
          ["output", COMMAND_ID, "--full", ...argv],
          {
            handlers: {
              "terminal:readCommandOutput": ({
                commandId,
                terminalId,
                maxBytes,
                ...request
              }) => {
                const gap = capture.getGap();
                const output = sliceCommandOutput(
                  splitOutput(capture.getLiveText(), [], gap),
                  {
                    ...request,
                    maxBytes: Math.min(Number(maxBytes), 9_000),
                  },
                );
                if (printed < 9_000) print(linesBetweenParts);
                return {
                  ...report(),
                  output,
                  capture: {
                    state: "incomplete",
                    lostBytes: gap!.utf8Bytes,
                    expired: false,
                  },
                };
              },
            },
          },
        );
        return { stdout, stderr, printed };
      };
      for (const [linesBetweenParts, ...argv] of [
        [0],
        [300],
        [0, "--from-line", "2000"],
      ] as const) {
        const { stdout, stderr } = await readFull(linesBetweenParts, ...argv);
        let next = 0;
        let gaps = 0;
        const lines = stdout.split("\n").slice(0, -1);
        const readGap = (line: string | undefined) =>
          /^\[gyll: lines (\d+)-(\d+), .* are not kept\]$/.exec(line ?? "");
        for (const [index, line] of lines.entries()) {
          const gap = readGap(line);
          if (gap) {
            if (next > 0) assert.equal(Number(gap[1]), next);
            next = Number(gap[2]) + 1;
            gaps += 1;
            continue;
          }
          next ||= 1;
          if (`${line}\n` === lineOf(next)) next += 1;
          else
            assert.ok(
              readGap(lines[index + 1]) && lineOf(next).startsWith(line),
              `line ${next} is cut only where the gap begins: ${line}`,
            );
        }
        assert.ok(gaps > 0 && next > 4_000, `${gaps} gaps, up to ${next}`);
        assert.match(stderr, /lines \d+-\d+, .* in the middle are missing/);
      }
    },
  );

  await runCase(
    "long output: a marker in the gap, the command that reads it, all of it with --full",
    async () => {
      const cut = report();
      cut.output = {
        parts: [
          { text: "first\n", fromLine: 1, fromByte: 0 },
          { text: "last\n", fromLine: 90, fromByte: 900 },
        ],
        omitted: { fromLine: 2, toLine: 89, fromByte: 6, bytes: 894 },
        totalLines: 90,
        totalBytes: 905,
        nextLine: 91,
      };
      const handlers: Record<string, Handler> = {
        "terminal:runCommand": () => cut,
        "terminal:readCommandOutput": ({ fromByte }) =>
          fromByte === undefined
            ? {
                ...report({}, "part 1\n"),
                output: {
                  ...report({}, "part 1\n").output,
                  omitted: { fromLine: 2, toLine: 3, fromByte: 7, bytes: 7 },
                },
              }
            : report({}, "part 2\n"),
      };
      const short = await call(["exec", "-t", "web", "--", "x"], { handlers });
      assert.match(
        short.stdout,
        /^first\n\[gyll: lines 2-89, 894 bytes left out here\]\nlast\n$/,
      );
      assert.ok(
        short.stderr.includes(`gyll output ${COMMAND_ID} --from-line 2`),
      );
      const full = await call(["exec", "-t", "web", "--full", "--", "x"], {
        handlers,
      });
      assert.equal(full.stdout, "part 1\npart 2\n");
      assert.equal(full.stderr, "");
      const oneLine = {
        ...cut,
        output: {
          ...cut.output,
          parts: [
            { text: "cut in", fromLine: 1, fromByte: 0 },
            cut.output.parts[1],
          ],
          omitted: { fromLine: 1, toLine: 5, fromByte: 6, bytes: 894 },
        },
      };
      const bytes = await call(["exec", "-t", "web", "--", "x"], {
        handlers: { "terminal:runCommand": () => oneLine },
      });
      assert.ok(bytes.stderr.includes("--from-byte 6"));
    },
  );

  await runCase("binary output is named, not printed", async () => {
    const result = await call(["exec", "-t", "web", "--", "x"], {
      handlers: {
        "terminal:runCommand": () =>
          report({}, `\u007fELF${"\ufffd".repeat(400)}`),
      },
    });
    assert.equal(result.stdout, "");
    assert.match(result.stderr, /output is binary/);
  });

  await runCase(
    "a tab is found by id, title, or title in other case, and never guessed",
    async () => {
      const target = async (selector: string) => {
        const result = await call(["exec", "-t", selector, "--", "x"], {
          handlers: { "terminal:runCommand": () => report() },
        });
        return result.sent("terminal:runCommand")?.terminalId ?? result.stderr;
      };
      assert.equal(await target("t1"), "t1");
      assert.equal(await target("web"), "t1");
      assert.equal(await target("WEB 2"), "t2");
      assert.match(
        String(await target("wbe")),
        /No open tab[\s\S]*Did you mean "web"\?[\s\S]*t1 \("web"\)/,
      );
      assert.match(String(await target("we")), /No open tab/);
      const missing = await call(["exec", "--", "x"]);
      assert.equal(missing.exitCode, 125);
      assert.match(
        missing.stderr,
        /Which tab\?[\s\S]*t1 \("web"\), t2 \("Web 2"\)/,
      );
      const twins = {
        "terminal:describe": () => ({
          tabs: [tab("a", "Same"), tab("b", "same"), tab("Same", "x")],
          savedConnections: [],
        }),
        "terminal:runCommand": () => report(),
      };
      assert.equal(
        (
          await call(["exec", "-t", "Same", "--", "x"], { handlers: twins })
        ).sent("terminal:runCommand")?.terminalId,
        "Same",
        "an id wins over a title that looks like it",
      );
      const ambiguous = await call(["exec", "-t", "SAME", "--", "x"], {
        handlers: twins,
      });
      assert.match(
        ambiguous.stderr,
        /2 tabs have the title "SAME"[\s\S]*a \("Same"\), b \("same"\)/,
      );
    },
  );

  await runCase("a busy tab says what runs in it and what to do", async () => {
    const busy = tab("t1", "web", {
      state: "busy",
      running: {
        commandId: COMMAND_ID,
        command: "npm run dev",
        startedAt: Date.now() - 65_000,
        by: "gyshell-agent",
      },
    });
    const result = await call(["exec", "-t", "web", "--", "x"], {
      handlers: {
        "terminal:runCommand": () => {
          throw new GatewayError("BUSY", "busy", { tab: busy });
        },
      },
    });
    assert.equal(result.exitCode, 125);
    assert.match(
      result.stderr,
      /`npm run dev`, started by the GyShell agent 1m5s ago/,
    );
    assert.ok(result.stderr.includes(`gyll wait ${COMMAND_ID}`));
  });

  await runCase(
    "--json is one document on stdout, for an error too",
    async () => {
      const good = await call(["exec", "-t", "web", "--json", "--", "x"], {
        handlers: { "terminal:runCommand": () => report({ exitCode: 4 }) },
      });
      const answer = JSON.parse(good.stdout);
      assert.deepEqual(
        [
          answer.ok,
          answer.exitCode,
          answer.output,
          answer.commandId,
          answer.tab.id,
        ],
        [true, 4, "out\n", COMMAND_ID, "t1"],
      );
      assert.equal(good.exitCode, 4);
      const bad = await call(["--json", "exec", "-t", "nope", "--", "x"]);
      assert.equal(JSON.parse(bad.stdout).error.code, "NO_SUCH_TAB");
      assert.equal(bad.stderr, "");
      assert.equal(bad.exitCode, 125);
      const inCommand = await call(["exec", "-t", "nope", "--", "x", "--json"]);
      assert.equal(
        inCommand.stdout,
        "",
        "a flag of the command is not a flag of gyll",
      );
    },
  );

  await runCase(
    "the address: flag, variable, port, default; set but empty is an error before any connection",
    async () => {
      const status = { "gateway:ping": () => ({}) };
      const address = async (environment: Environment, argv: string[] = []) => {
        const result = await call(["rpc", "gateway:ping", ...argv], {
          environment,
          handlers: status,
        });
        return { url: result.connections[0], result };
      };
      assert.equal((await address({})).url, "ws://127.0.0.1:17888");
      assert.equal(
        (await address({ GYSHELL_URL: "ws://h:1" })).url,
        "ws://h:1",
      );
      assert.equal(
        (await address({ GYSHELL_URL: "h:1" }, ["--url", "ws://i:2"])).url,
        "ws://i:2",
      );
      assert.equal(
        (await address({ GYSHELL_WS_PORT: "19000" })).url,
        "ws://127.0.0.1:19000",
      );
      for (const environment of [
        { GYSHELL_URL: "" },
        { GYSHELL_URL: "  " },
        { GYSHELL_WS_URL: "" },
        { GYLL_URL: "" },
        { GYSHELL_WS_PORT: "" },
        { GYSHELL_WS_PORT: "x" },
        { GYSHELL_URL: "http://h" },
      ]) {
        const { url, result } = await address(environment);
        assert.equal(
          url,
          undefined,
          `no connection for ${JSON.stringify(environment)}`,
        );
        assert.equal(result.exitCode, 125);
      }
      assert.equal(
        (await address({}, ["--url", ""])).url,
        undefined,
        "an empty --url is no default either",
      );
    },
  );

  await runCase(
    "an answer says which GyShell it is from unless that is the default one",
    async () => {
      const handlers = { "terminal:runCommand": () => report() };
      const other = await call(["exec", "-t", "web", "--", "x"], {
        handlers,
        environment: { GYSHELL_URL: "ws://user:pw@h:1/?access_token=abc" },
      });
      assert.equal(other.stderr, "", "a command that went well says nothing");
      const failing = await call(["exec", "-t", "web", "--", "x"], {
        handlers: { "terminal:runCommand": () => report({ exitCode: 2 }) },
        environment: { GYSHELL_URL: "ws://user:pw@h:1/?access_token=abc" },
      });
      assert.equal(failing.stderr, 'gyll: exit code 2 in "web"\n');
      const opening = await call(["open", "web"], {
        handlers: {
          "terminal:open": () => tab("t9", "web (1)"),
          "terminal:waitReady": () => tab("t9", "web (1)"),
        },
        environment: { GYSHELL_URL: "ws://user:pw@h:1/?access_token=abc" },
      });
      assert.match(
        opening.stderr,
        /^gyll: \[ws:\/\/h:1\] Opened "web \(1\)"[^\n]*-t t9\ngyll: "web" is another tab[^\n]*\n$/,
      );
      assert.ok(!/pw|abc/.test(opening.stderr + opening.stdout));
      const json = await call(["exec", "-t", "web", "--json", "--", "x"], {
        handlers,
        environment: { GYSHELL_URL: "ws://h:1" },
      });
      assert.equal(JSON.parse(json.stdout).gyshell, "ws://h:1");
      assert.ok(!/pw|abc/.test(other.stderr + other.stdout));
      assert.equal(
        (await call(["exec", "-t", "web", "--", "x"], { handlers })).stderr,
        "",
      );
      const wrongPlace = await call(["exec", "-t", "nope", "--", "x"], {
        environment: { GYSHELL_URL: "ws://h:1" },
      });
      assert.match(
        wrongPlace.stderr,
        /^gyll: \[ws:\/\/h:1\] No open tab/,
        "an error says it too",
      );
      assert.ok(
        !(await call(["exec", "-t", "nope", "--", "x"])).stderr.includes(
          "at ws:",
        ),
      );
    },
  );

  await runCase(
    "status and the session list show no previews and no whole first message",
    async () => {
      const secret = "my password is hunter2";
      const handlers: Record<string, Handler> = {
        "gateway:describe": () => ({
          version: "0.0.1",
          hostname: "box",
          platform: "linux",
          dataDir: "/data",
        }),
        "session:list": () => ({
          sessions: [
            {
              id: "s1",
              title: `${"long title ".repeat(9)}${secret}`,
              updatedAt: Date.now(),
              messagesCount: 3,
              isBusy: true,
              lastMessagePreview: secret,
            },
          ],
        }),
        "agent:listApprovals": () => ({ approvals: [] }),
      };
      for (const argv of [
        ["status"],
        ["status", "--json"],
        ["agent", "sessions"],
        ["agent", "sessions", "--json"],
      ]) {
        const result = await call(argv, { handlers });
        assert.equal(result.exitCode, 0, argv.join(" "));
        assert.ok(result.stdout.includes("s1"));
        assert.ok(
          !(result.stdout + result.stderr).includes("hunter2"),
          argv.join(" "),
        );
        assert.ok(!result.stdout.includes("lastMessagePreview"));
      }
      const status = await call(["status"], { handlers });
      assert.match(
        status.stdout,
        /^GyShell 0\.0\.1 at ws:\/\/127\.0\.0\.1:17888 on box, data in \/data\n/,
      );
      assert.match(status.stderr, /this gyll is version/);
    },
  );

  await runCase(
    "no output holds advice for the user only, or a credential",
    async () => {
      const lines = [
        { level: "error", text: "changed" },
        { level: "error", text: "ssh-keygen -R h", userOnly: true },
      ];
      const raw = await call(["rpc", "terminal:list", "--json"], {
        handlers: {
          "terminal:list": () => ({
            terminals: [{ connectionStatus: { lines } }],
            settings: { apiKey: "sk-1", max_tokens: 5 },
          }),
        },
      });
      assert.ok(
        raw.stdout.includes("changed") &&
          !raw.stdout.includes("ssh-keygen") &&
          !raw.stdout.includes("sk-1"),
      );
      assert.deepEqual(withoutUserOnlyAdvice({ lines }), { lines: [lines[0]] });
      const redacted = redactSecrets({
        password: "p",
        apiKey: "k",
        accessToken: "t",
        api_token: "u",
        privateKeyPath: "/id",
        maxTokens: 9,
        tokens: 3,
        empty: "",
        headers: { "X-Custom": "v" },
        env: { PLAIN: "w" },
        url: "https://u:p2@h/x?api_key=q&b=1",
        nested: [{ secret: "z", passphrase: null }],
        ok: true,
      });
      const text = JSON.stringify(redacted);
      for (const value of [
        '"p"',
        '"k"',
        '"t"',
        '"u"',
        '"v"',
        '"w"',
        "p2",
        "=q",
        '"z"',
      ])
        assert.ok(!text.includes(value), value);
      for (const value of ["/id", "9", "b=1", '"empty":""', "null", "true"])
        assert.ok(text.includes(value), value);
      const settings = {
        "settings:get": () => ({
          connections: { ssh: [{ name: "a", password: "hunter2" }] },
        }),
      };
      assert.ok(
        !(
          await call(
            ["config", "settings", "get", "connections.ssh.0.password"],
            { handlers: settings },
          )
        ).stdout.includes("hunter2"),
      );
      assert.ok(
        (
          await call(["config", "settings", "get", "--include-secrets"], {
            handlers: settings,
          })
        ).stdout.includes("hunter2"),
      );
      const back = await call(
        [
          "config",
          "settings",
          "set",
          '{"connections":{"ssh":[{"password":"[REDACTED]"}]}}',
        ],
        { handlers: { "settings:set": () => ({}) } },
      );
      assert.equal(
        back.exitCode,
        125,
        "a redacted value must not replace the real one",
      );
      assert.equal(back.sent("settings:set"), undefined);
    },
  );

  await runCase("invalid JSON is refused without quoting it", async () => {
    const result = await call([
      "config",
      "settings",
      "set",
      '{"apiKey": sk-secret}',
    ]);
    assert.equal(result.exitCode, 125);
    assert.ok(!result.stderr.includes("sk-secret"));
  });

  await runCase(
    "file edit: the diff shows every changed line, also those that look like its header",
    async () => {
      const { createBoundedPatch } =
        await import("../../backend/src/services/AgentHelper/tools/boundedDiff");
      const before = "a\n-- old comment\n++ x\n=====\nIndex: 1\nz\n";
      const after = "a\n-- new comment\n++ y\n=======\nIndex: 2\nz\n";
      const { stdout } = await call(
        ["file", "edit", "-t", "web", "/f", "--old", "a", "--new", "b"],
        {
          handlers: {
            "filesystem:editTextFile": () => ({
              path: "/f",
              replacements: 1,
              diff: createBoundedPatch("/f", before, after),
            }),
          },
        },
      );
      const lines = stdout.split("\n");
      assert.match(lines[0], /^@@ /);
      for (const line of before.split("\n").slice(1, 5))
        assert.ok(lines.includes(`-${line}`), line);
      for (const line of after.split("\n").slice(1, 5))
        assert.ok(lines.includes(`+${line}`), line);
    },
  );

  await runCase(
    "arguments: values may look like flags, missing ones are named, unknown ones get the nearest",
    async () => {
      const handlers = {
        "filesystem:editTextFile": () => ({
          path: "f",
          replacements: 1,
          diff: "-a\n+b\n",
        }),
      };
      const edit = await call(
        ["file", "edit", "-t", "web", "f", "--old", "--port 80", "--new", "-x"],
        { handlers },
      );
      assert.deepEqual(edit.sent("filesystem:editTextFile")?.edits, [
        { oldText: "--port 80", newText: "-x" },
      ]);
      const empty = await call(
        ["file", "edit", "-t", "web", "f", "--old", "a", "--new", ""],
        { handlers },
      );
      assert.deepEqual(empty.sent("filesystem:editTextFile")?.edits, [
        { oldText: "a", newText: "" },
      ]);
      const windows = await call(
        [
          "file",
          "edit",
          "-t",
          "web",
          "C:\\Users\\me\\a b.txt",
          "--old=x",
          "--new=y",
        ],
        { handlers },
      );
      assert.equal(
        windows.sent("filesystem:editTextFile")?.filePath,
        "C:\\Users\\me\\a b.txt",
      );
      const errors: Array<[string[], RegExp]> = [
        [
          ["exec", "-t", "web", "--intent", "--wait", "5", "--", "x"],
          /--intent needs a value/,
        ],
        [
          ["exec", "-t", "web", "--unitl", "x", "--", "x"],
          /Did you mean --until\?/,
        ],
        [
          ["exec", "-t", "web", "ls", "-la"],
          /has no flag -la[\s\S]*after `--`/,
        ],
        [["exec", "-t", "web", "ls"], /gyll exec -t <tab> -- ls/],
        [
          ["exec", "-t", "web", "--wait", "soon", "--", "x"],
          /--wait must be a number/,
        ],
        [["exec", "-t", "a", "-t", "b", "--", "x"], /--tab is given twice/],
        [["exce"], /Did you mean: gyll exec\?/],
        [["file", "raed"], /Did you mean: gyll file read\?/],
        [["terminal", "list"], /Did you mean: gyll status\?/],
        [["chat", "send"], /Did you mean: gyll agent run\?/],
        [["file"], /needs one more word[\s\S]*read, write/],
        [["config", "tool"], /needs one more word[\s\S]*list, enable, disable/],
        [["-t", "web", "exec"], /The command comes first/],
        [["wait", "web"], /is no command id/],
        [["file", "write", "-t", "web"], /<path> is missing/],
      ];
      for (const [argv, expected] of errors) {
        const result = await call(argv);
        assert.equal(result.exitCode, 125, argv.join(" "));
        assert.match(result.stderr, expected);
        assert.equal(result.stdout, "");
      }
    },
  );

  await runCase(
    "file write: a missing or empty stdin never empties a file",
    async () => {
      const handlers = {
        "filesystem:stat": () => ({
          path: "/f",
          exists: false,
          isDirectory: false,
        }),
        "filesystem:writeFileChunk": () => ({}),
      };
      assert.equal(
        (await call(["file", "write", "-t", "web", "/f"], { handlers })).sent(
          "filesystem:writeFileChunk",
        ),
        undefined,
      );
      const empty = await call(
        ["file", "write", "-t", "web", "/f", "--empty"],
        { handlers },
      );
      assert.deepEqual(empty.sent("filesystem:writeFileChunk"), {
        terminalId: "t1",
        filePath: "/f",
        offset: 0,
        contentBase64: "",
        last: true,
      });
      const text = 'ünï "q" $x\r\n';
      const written = await call(["file", "write", "-t", "web", "/f"], {
        handlers,
        stdin: text,
      });
      assert.equal(
        Buffer.from(
          String(written.sent("filesystem:writeFileChunk")?.contentBase64),
          "base64",
        ).toString(),
        text,
      );
    },
  );

  await runCase(
    "a request that was sent and lost says what is unknown and where to look",
    async () => {
      const { connectGateway } = await import("./frame/gatewayClient");
      const { WebSocketServer } = await import("ws");
      const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
      await new Promise((resolve) => server.once("listening", resolve));
      const { port } = server.address() as { port: number };
      server.on("connection", (socket) =>
        socket.on("message", (raw) => {
          const { id, method } = JSON.parse(String(raw));
          if (method === "gateway:ping")
            socket.send(
              JSON.stringify({
                type: "gateway:response",
                id,
                ok: true,
                result: {},
              }),
            );
          else if (method !== "memory:setContent") socket.terminate();
        }),
      );
      const lose = async (method: string, params = {}, timeoutMs = 2_000) => {
        const client = await connectGateway(
          { url: `ws://127.0.0.1:${port}`, isDefault: false },
          timeoutMs,
        );
        const error = await client.request(method, params).then(
          () => undefined,
          (reason) => reason,
        );
        const nextCode = await client.request("gateway:ping").then(
          () => undefined,
          (reason) => reason.code,
        );
        client.close();
        return {
          text: `${error.message} ${error.hint}`,
          code: error.code,
          nextCode,
        };
      };
      const started = await lose("terminal:runCommand", {
        terminalId: "ssh-1",
        command: "x",
      });
      assert.equal(started.code, "CONNECTION_LOST");
      assert.match(
        started.text,
        /was lost .*after terminal:runCommand had been sent\. Whether it was done is unknown\..*gyll history -t ssh-1/,
      );
      assert.ok(!/No GyShell answers/.test(started.text));
      assert.equal(
        started.nextCode,
        "CONNECTION_LOST",
        "what comes after it is not sent any more",
      );
      assert.match(
        (await lose("terminal:waitCommand", { commandId: "c1" })).text,
        /lost \([^)]*\)\. Ask again: gyll wait c1/,
      );
      assert.match(
        (await lose("agent:runTask", {})).text,
        /unknown.*gyll agent sessions/,
      );
      assert.match(
        (await lose("filesystem:writeFileChunk", {})).text,
        /unknown.*may be incomplete/,
      );
      assert.match(
        (await lose("filesystem:deletePath", {})).text,
        /unknown.*gyll file ls/,
      );
      const reading = await lose("session:list");
      assert.match(reading.text, /changed nothing/);
      assert.ok(!reading.text.includes("unknown"));
      const slow = await lose("memory:setContent", {}, 150);
      assert.equal(slow.code, "TIMEOUT");
      assert.match(slow.text, /did not answer within 0 s.*unknown/);
      server.close();
      for (const socket of server.clients) socket.terminate();
    },
  );

  await runCase(
    "a call that is cut off, at whatever request, never says that nothing was changed when something was",
    async () => {
      const { connectGateway } = await import("./frame/gatewayClient");
      const { WebSocketServer } = await import("ws");
      const folder = fs.mkdtempSync(path.join(os.tmpdir(), "gyll-cut-"));
      const local = path.join(folder, "local");
      const tabs = [
        tab("t1", "web"),
        tab("t2", "gone", { state: "disconnected" }),
      ];
      const answers: Record<string, Handler> = {
        "terminal:describe": () => ({ tabs, savedConnections: [] }),
        "terminal:open": () => tab("t9", "new"),
        "terminal:waitReady": () => tab("t9", "new"),
        "terminal:reconnect": () => ({}),
        "terminal:kill": () => ({}),
        "terminal:sendInput": () => ({
          screen: { text: "x", state: "busy", fullScreen: false },
        }),
        "terminal:runCommand": () =>
          report({ state: "running", exitCode: undefined }),
        "terminal:waitCommand": () => report(),
        "terminal:readCommandOutput": () => report(),
        "filesystem:stat": ({ filePath, targetPath }) => {
          const file = String(filePath ?? targetPath);
          const exists = !file.includes("new");
          return { path: file, exists, isDirectory: false, size: 3 };
        },
        "filesystem:readFileChunk": ({ offset }) => ({
          contentBase64: "eA==",
          nextOffset: Number(offset) + 1,
          totalSize: 3,
          eof: offset === 2,
        }),
        "filesystem:writeFileChunk": () => ({}),
        "filesystem:renamePath": () => ({}),
        "filesystem:deletePath": () => ({}),
        "filesystem:createDirectory": () => ({}),
        "settings:get": () => ({ commandPolicyMode: "standard" }),
        "settings:addCommandPolicyRule": () => ({
          allowlist: ["ls *"],
          denylist: [],
          asklist: [],
        }),
      };
      const isChange = (method: string) =>
        !/:(describe|waitReady|waitCommand|readCommandOutput|stat|readFileChunk|get\w*)$/.test(
          method,
        );
      try {
        for (const argv of [
          ["open", "--title", "x"],
          ["reconnect", "-t", "gone"],
          ["close", "-t", "web"],
          ["send", "-t", "web", "x"],
          ["exec", "-t", "web", "--full", "--", "x"],
          ["file", "put", "-t", "web", local, "/new"],
          ["file", "get", "-t", "web", "/f", local],
          ["file", "write", "-t", "web", "/new"],
          ["file", "mv", "-t", "web", "/f", "/new"],
          ["file", "rm", "-t", "web", "/f"],
          ["file", "mkdir", "-t", "web", "/new"],
          ["config", "policy", "add", "allowlist", "ls *"],
        ]) {
          let requests = 1;
          for (let cutAt = 1; cutAt <= requests; cutAt += 1) {
            fs.rmSync(folder, { recursive: true });
            fs.mkdirSync(folder);
            fs.writeFileSync(local, "old");
            const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
            await new Promise((resolve) => server.once("listening", resolve));
            const { port } = server.address() as { port: number };
            const seen: string[] = [];
            server.on("connection", (socket) =>
              socket.on("message", (raw) => {
                const { id, method, params } = JSON.parse(String(raw));
                seen.push(method);
                if (seen.length === cutAt) return void socket.terminate();
                assert.ok(answers[method], `unexpected request ${method}`);
                const result = answers[method](params);
                socket.send(
                  JSON.stringify({
                    type: "gateway:response",
                    id,
                    ok: true,
                    result,
                  }),
                );
              }),
            );
            let text = "";
            const write = (more: string) => ((text += more), true);
            const exitCode = await runGyll({
              argv,
              environment: {},
              io: {
                stdin: Readable.from(["new"]),
                stdout: { write },
                stderr: { write },
              },
              connect: async () =>
                await connectGateway(
                  { url: `ws://127.0.0.1:${port}`, isDefault: false },
                  2_000,
                ),
            });
            server.close();
            const what = `${argv.join(" ")}, cut at ${cutAt}: ${seen.join(", ")}`;
            if (seen.length >= cutAt) {
              requests = cutAt + 1;
              assert.equal(exitCode, 125, what);
              const changed = seen.some(isChange);
              assert.equal(
                /changed nothing/.test(text),
                !changed && !/Ask again/.test(text),
                `${what}\n${text}`,
              );
              assert.equal(
                fs.readdirSync(folder).join(),
                "local",
                `nothing is left on this machine: ${what}`,
              );
              assert.equal(fs.readFileSync(local, "utf8"), "old", what);
            } else assert.equal(exitCode, 0, `${what}\n${text}`);
          }
          assert.ok(requests > 2, argv.join(" "));
        }
      } finally {
        fs.rmSync(folder, { recursive: true, force: true });
      }
    },
  );

  await runCase(
    "file get: the old file stays until the new one is complete, and a part goes on where it stopped",
    async () => {
      if (process.platform === "win32") return;
      const folder = fs.mkdtempSync(path.join(os.tmpdir(), "gyll-get-"));
      const at = (name: string) => path.join(folder, name);
      let content = "0123456789";
      const get = async (target: string, failAt = 99, ...argv: string[]) =>
        await call(["file", "get", "-t", "web", "/f", target, ...argv], {
          handlers: {
            "filesystem:stat": () => ({
              path: "/f",
              exists: true,
              isDirectory: false,
              size: content.length,
              mode: 0o755,
            }),
            "filesystem:readFileChunk": ({ offset }) => {
              const from = Number(offset);
              if (from >= failAt) throw new Error("Failure of the disk");
              return {
                contentBase64: Buffer.from(
                  content.slice(from, from + 3),
                ).toString("base64"),
                nextOffset: from + 3,
                totalSize: content.length,
                eof: from + 3 >= content.length,
              };
            },
          },
        });
      const modeOf = (name: string) =>
        (fs.statSync(at(name)).mode & 0o7777).toString(8);
      const files = () => fs.readdirSync(folder).sort().join();
      try {
        fs.writeFileSync(at("a"), "an older and longer content");
        fs.chmodSync(at("a"), 0o640);
        const failed = await get(at("a"), 6);
        assert.equal(failed.exitCode, 125);
        assert.equal(
          fs.readFileSync(at("a"), "utf8"),
          "an older and longer content",
        );
        assert.equal(files(), "a", "and nothing is left");

        const paused = await get(at("a"), 99, "--wait", "0");
        assert.equal(paused.exitCode, 124);
        assert.match(paused.stderr, /3 bytes of 10 bytes .*--from-byte 3\n/);
        assert.match(paused.stderr, /a\.gyll-part, and \S+\/a is not touched/);
        assert.ok(fs.readFileSync(at("a"), "utf8").startsWith("an older"));
        assert.equal(
          (await get(at("a"), 6, "--from-byte", "3")).exitCode,
          125,
          "it fails on the way",
        );
        assert.equal(files(), "a,a.gyll-part", "what was there is kept");
        assert.equal((await get(at("a"), 99, "--from-byte", "3")).exitCode, 0);
        assert.deepEqual(
          [fs.readFileSync(at("a"), "utf8"), modeOf("a"), files()],
          [content, "640", "a"],
        );
        await get(at("a"), 99, "--wait", "0");
        await get(at("a"), 6, "--from-byte", "3");
        content = "01234";
        await get(at("a"), 99, "--from-byte", "3");
        assert.equal(
          fs.readFileSync(at("a"), "utf8"),
          content,
          "the source has become shorter than the part",
        );
        content = "0123456789";
        await get(at("a"));
        const lost = await get(at("a"), 99, "--from-byte", "3");
        assert.equal(lost.exitCode, 125);
        assert.match(
          lost.stderr,
          /is not there any more.*\n?.*without --from-byte/,
        );
        assert.deepEqual(
          [files(), fs.readFileSync(at("a"), "utf8")],
          ["a", content],
        );

        fs.symlinkSync("a", at("link"));
        fs.writeFileSync(at("a"), "old");
        await get(at("link"));
        assert.equal(fs.readlinkSync(at("link")), "a", "the link stays");
        assert.equal(fs.readFileSync(at("a"), "utf8"), content);
        fs.rmSync(at("link"));

        // No file can be created beside it: then it is written in place, and a failure says so.
        fs.writeFileSync(at("a"), "an older and longer content");
        fs.chmodSync(folder, 0o500);
        const inPlace = await get(at("a"));
        assert.deepEqual(
          [inPlace.exitCode, fs.readFileSync(at("a"), "utf8")],
          [0, content],
        );
        assert.match(
          (await get(at("a"), 6)).stderr,
          /\/a is incomplete now\. The same call again writes all of it/,
        );
        const pausedInPlace = await get(at("a"), 99, "--wait", "0");
        assert.ok(!pausedInPlace.stderr.includes("not touched"));
        await get(at("a"), 99, "--from-byte", "3");
        assert.equal(fs.readFileSync(at("a"), "utf8"), content);
        assert.match(
          (await get(at("b"))).stderr,
          /b cannot be written on this machine/,
        );
        fs.chmodSync(folder, 0o700);
        assert.equal((await get("/dev/null")).exitCode, 0);
        // As with `gyll file get ... /dev/stdout > file`: the open file counts, not its name.
        const open = fs.openSync(at("stdout"), "w");
        try {
          fs.writeSync(open, "before\n");
          assert.equal((await get(`/dev/fd/${open}`)).exitCode, 0);
        } finally {
          fs.closeSync(open);
        }
        assert.ok(fs.readFileSync(at("stdout"), "utf8").endsWith(content));
        assert.equal(files(), "a,stdout");
      } finally {
        fs.chmodSync(folder, 0o700);
        fs.rmSync(folder, { recursive: true, force: true });
      }
    },
  );

  await runCase(
    "rest of an output that ends inside a line is read from a byte, and the way on never repeats",
    async () => {
      const line = "y".repeat(40_000);
      const output = `short\n${line}\nend\n`;
      const { sliceCommandOutput } =
        await import("../../backend/src/services/terminal/commands/commandOutputSlice");
      const handlers: Record<string, Handler> = {
        "terminal:readCommandOutput": ({
          commandId,
          terminalId,
          ...request
        }) => ({
          ...report(),
          output: sliceCommandOutput(output, request as never),
        }),
      };
      let argv = ["output", COMMAND_ID, "--from-line", "2"];
      let read = "";
      for (let calls = 0; ; calls += 1) {
        assert.ok(calls < 6, "it comes to an end");
        const part = await call(argv, { handlers });
        read += part.stdout.replace(/\n\[gyll: [^\]]*left out here\]\n$/, "");
        const next = /--from-(line|byte) (\d+)/.exec(part.stderr);
        if (!next) break;
        assert.equal(next[1], "byte");
        argv = ["output", COMMAND_ID, `--from-${next[1]}`, next[2]];
      }
      assert.equal(read, `${line}\nend\n`);
    },
  );

  await runCase(
    "bytes stay bytes: write, read, and text that is none is refused",
    async () => {
      const bytes = Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x0a, 0x00, 0xff]);
      const handlers = {
        "filesystem:stat": () => ({
          path: "/f",
          exists: false,
          isDirectory: false,
        }),
        "filesystem:writeFileChunk": () => ({}),
        "terminal:runCommand": () => report(),
        "filesystem:editTextFile": () => ({}),
      };
      const write = await call(["file", "write", "-t", "web", "/f"], {
        handlers,
        stdin: Readable.from([bytes]),
      });
      assert.equal(
        write.sent("filesystem:writeFileChunk")?.contentBase64,
        bytes.toString("base64"),
      );
      for (const argv of [
        ["exec", "-t", "web"],
        ["file", "edit", "-t", "web", "/f"],
      ]) {
        const refused = await call(argv, {
          handlers,
          stdin: Readable.from([bytes]),
        });
        assert.equal(refused.exitCode, 125);
        assert.match(refused.stderr, /not UTF-8 text, so nothing was done/);
        assert.equal(
          refused.sent("terminal:runCommand") ??
            refused.sent("filesystem:editTextFile"),
          undefined,
        );
      }
      const latin = Buffer.from("caf\xe9\n".repeat(5_000), "latin1");
      const written: Buffer[] = [];
      let stderr = "";
      const read = async (argv: string[]) =>
        await runGyll({
          argv,
          environment: {},
          io: {
            stdin: Readable.from([]),
            stdout: {
              write: (part: string | Buffer) => (
                written.push(Buffer.from(part)),
                true
              ),
            },
            stderr: { write: (part: string) => ((stderr += part), true) },
          },
          connect: async () => ({
            request: async (method, params: Record<string, unknown> = {}) => {
              if (method === "terminal:describe")
                return {
                  tabs: [tab("t1", "web")],
                  savedConnections: [],
                } as never;
              const part = latin.subarray(
                Number(params.offset),
                Number(params.offset) + 7_000,
              );
              const nextOffset = Number(params.offset) + part.length;
              return {
                contentBase64: part.toString("base64"),
                nextOffset,
                totalSize: latin.length,
                eof: nextOffset >= latin.length,
              } as never;
            },
            close() {},
          }),
        });
      await read(["file", "read", "-t", "web", "/f", "--full"]);
      assert.ok(
        Buffer.concat(written).equals(latin),
        "read prints the bytes of the file",
      );
      assert.match(stderr, /not UTF-8 text/);
    },
  );

  await runCase(
    "put and get: a new file has the rights of its source, an old one keeps its own",
    async () => {
      if (process.platform === "win32") return;
      const folder = fs.mkdtempSync(path.join(os.tmpdir(), "gyll-modes-"));
      const at = (name: string) => path.join(folder, name);
      const modeOf = (name: string) =>
        (fs.statSync(at(name)).mode & 0o7777).toString(8);
      const umask = process.umask(0o022);
      try {
        fs.writeFileSync(at("key"), "x".repeat(100));
        fs.chmodSync(at("key"), 0o600);
        const put = await call(
          ["file", "put", "-t", "web", at("key"), "/key"],
          {
            handlers: {
              "filesystem:stat": () => ({
                path: "/key",
                exists: false,
                isDirectory: false,
                size: 100,
              }),
              "filesystem:writeFileChunk": () => ({}),
            },
          },
        );
        assert.equal(put.sent("filesystem:writeFileChunk")?.sourceMode, 0o600);
        const get = async (name: string, mode: number | undefined) =>
          await call(["file", "get", "-t", "web", "/f", at(name)], {
            handlers: {
              "filesystem:stat": () => ({
                path: "/f",
                exists: true,
                isDirectory: false,
                size: 1,
                mode,
              }),
              "filesystem:readFileChunk": () => ({
                contentBase64: "eA==",
                nextOffset: 1,
                totalSize: 1,
                eof: true,
              }),
            },
          });
        for (const [name, mode, expected] of [
          ["secret", 0o600, "600"],
          ["script", 0o755, "755"],
          ["wide", 0o666, "644"],
          ["read-only", 0o444, "444"],
          ["unknown", undefined, "644"],
          ["key", 0o644, "600"],
        ] as const) {
          assert.equal((await get(name, mode)).exitCode, 0);
          assert.deepEqual(
            [modeOf(name), fs.readFileSync(at(name), "utf8")],
            [expected, "x"],
            name,
          );
        }
      } finally {
        process.umask(umask);
        fs.rmSync(folder, { recursive: true, force: true });
      }
    },
  );

  await runCase("file write says whether it replaced a file", async () => {
    for (const exists of [true, false]) {
      const write = async (...more: string[]) =>
        await call(["file", "write", "-t", "web", "/f", ...more], {
          handlers: {
            "filesystem:stat": () => ({
              path: "/f",
              exists,
              isDirectory: false,
            }),
            "filesystem:writeFileChunk": () => ({}),
          },
          stdin: Readable.from(["x"]),
        });
      assert.equal(
        (await write()).stderr.includes("replacing the file that was there"),
        exists,
      );
      assert.equal(JSON.parse((await write("--json")).stdout).replaced, exists);
    }
  });

  await runCase(
    "a file of one huge line is read on by bytes, without a gap",
    async () => {
      const file = Buffer.from(`first\n${"ü".repeat(30_000)}`);
      const handlers: Record<string, Handler> = {
        "filesystem:readFileChunk": ({ offset }) => {
          const part = file.subarray(Number(offset), Number(offset) + 9_000);
          const nextOffset = Number(offset) + part.length;
          return {
            contentBase64: part.toString("base64"),
            nextOffset,
            totalSize: file.length,
            eof: nextOffset >= file.length,
          };
        },
      };
      let argv = ["file", "read", "-t", "web", "/f", "--from-line", "2"];
      let read = "";
      for (let calls = 0; ; calls += 1) {
        assert.ok(calls < 8);
        const part = await call(argv, { handlers });
        read += part.stdout;
        const next = /--from-byte (\d+)/.exec(part.stderr);
        if (!next) break;
        argv = ["file", "read", "-t", "web", "/f", "--from-byte", next[1]];
      }
      assert.equal(read, "ü".repeat(30_000));
      const lines = JSON.parse(
        (
          await call(
            [
              "file",
              "read",
              "-t",
              "web",
              "/f",
              "--from-byte",
              "0",
              "--lines",
              "1",
              "--json",
            ],
            { handlers },
          )
        ).stdout,
      );
      assert.deepEqual(
        [lines.content, lines.fromByte, lines.nextByte, lines.nextLine],
        ["first\n", 0, 6, undefined],
      );
    },
  );

  await runCase(
    "files that are none, links that lead nowhere, and a file taken for a folder",
    async () => {
      const kinds: Record<string, object> = {
        "/file": { exists: true, isDirectory: false, size: 2 },
        "/pipe": { exists: true, isDirectory: false, isSpecial: true, size: 0 },
        "/in": { exists: true, isDirectory: true },
        "/broken": { isSymbolicLink: true },
        "/linked": { exists: true, isDirectory: true, isSymbolicLink: true },
      };
      const refusal = (message: string) => () => {
        throw new GatewayError("INTERNAL_ERROR", message);
      };
      const handlers: Record<string, Handler> = {
        "filesystem:stat": ({ filePath }) => ({
          path: filePath,
          exists: false,
          isDirectory: false,
          ...kinds[String(filePath)],
        }),
        "filesystem:list": refusal(
          "Failed to list remote directory: No such file (code: 2)",
        ),
        "filesystem:deletePath": () => ({}),
        "filesystem:startTransfer": () => ({ id: "x" }),
      };
      const file = async (
        words: string[],
        more: Record<string, Handler> = {},
      ) =>
        await call(["file", words[0], "-t", "web", ...words.slice(1)], {
          handlers: { ...handlers, ...more },
        });
      assert.match(
        (await file(["ls", "/file"])).stderr,
        /\/file on "web" is a file, not a folder/,
      );
      assert.match(
        (await file(["ls", "/gone"])).stderr,
        /\/gone on "web" does not exist/,
      );
      assert.match(
        (await file(["ls", "/in"])).stderr,
        /Failed to list/,
        "another reason is told as it is",
      );
      assert.match((await file(["stat", "/pipe"])).stdout, /^special /);

      for (const link of ["/broken", "/linked"]) {
        const removed = await file(["rm", link]);
        assert.deepEqual(
          [removed.exitCode, removed.sent("filesystem:deletePath")?.recursive],
          [0, undefined],
          "a link needs no -r, whatever it leads to",
        );
        assert.match(removed.stderr, /deleted the link \/\w+ on "web"/);
      }
      assert.equal(
        (await file(["rm", "-r", "/linked"])).sent("filesystem:deletePath")
          ?.recursive,
        undefined,
        "and -r is not passed on for one",
      );
      assert.match((await file(["stat", "/linked"])).stdout, /^link to dir /);
      const waited = await call(["file", "wait", "x"], {
        handlers: {
          "filesystem:getTransfer": () => ({
            id: "x",
            status: "success",
            totalFiles: 2,
            transferredFiles: 2,
            totalBytes: 4,
            bytesDone: 4,
            errorMessage: null,
            targetDirPath: "/to",
            skippedLinks: ["/in/dead", "/in/a b"],
          }),
        },
      });
      assert.equal(waited.exitCode, 0);
      assert.match(
        waited.stderr,
        /skipped, because they lead nowhere or in a circle: \/in\/dead '\/in\/a b'/,
      );
      assert.match(
        (await file(["stat", "/broken"])).stderr,
        /\/broken on "web" is a link that leads nowhere/,
      );
      const gone = await file(["rm", "/gone"]);
      assert.deepEqual(
        [gone.exitCode, gone.sent("filesystem:deletePath")],
        [125, undefined],
      );
      assert.match(gone.stderr, /\/gone on "web" does not exist/);
      const moved = await file(["mv", "/broken", "/new"], {
        "filesystem:renamePath": () => ({}),
      });
      assert.equal(moved.exitCode, 0);
      assert.match(
        (await file(["mv", "/file", "/broken"])).stderr,
        /\/broken on "web" exists already/,
        "a link that leads nowhere has the name all the same",
      );
      const denied = await file(["rm", "/file"], {
        "filesystem:deletePath": refusal("Permission denied"),
      });
      assert.match(denied.stderr, /Permission denied/);
      assert.equal(
        (await file(["rm", "/in"])).sent("filesystem:deletePath"),
        undefined,
        "a folder needs -r",
      );

      const copied = await file(["copy", "/pipe", "--to", "web", "/in"]);
      assert.deepEqual(
        [copied.exitCode, copied.sent("filesystem:startTransfer")],
        [125, undefined],
      );
      assert.match(
        copied.stderr,
        /\/pipe on "web" is a pipe, a socket or a device/,
      );
    },
  );

  await runCase(
    "nothing found is said: a rule that is not there, a place behind the end of an output",
    async () => {
      const policy = { allowlist: [], denylist: [], asklist: ["git push*"] };
      const remove = async (rule: string) =>
        await call(["config", "policy", "remove", "asklist", rule], {
          handlers: {
            "settings:get": () => ({ commandPolicyMode: "standard" }),
            "settings:getCommandPolicyLists": () => policy,
            "settings:deleteCommandPolicyRule": () => ({
              ...policy,
              asklist: [],
            }),
          },
        });
      const absent = await remove("git push");
      assert.deepEqual(
        [absent.exitCode, absent.sent("settings:deleteCommandPolicyRule")],
        [125, undefined],
      );
      assert.match(
        absent.stderr,
        /asklist has no rule "git push"\. Nothing was changed/,
      );
      assert.equal((await remove("git push*")).exitCode, 0);

      const { sliceCommandOutput } =
        await import("../../backend/src/services/terminal/commands/commandOutputSlice");
      const output = async (...argv: string[]) =>
        await call(["output", COMMAND_ID, ...argv], {
          handlers: {
            "terminal:readCommandOutput": ({
              commandId,
              terminalId,
              ...request
            }) => ({
              ...report(),
              output: sliceCommandOutput("one\ntwo\n", request as never),
            }),
          },
        });
      assert.match(
        (await output("--from-line", "99")).stderr,
        /nothing there: the output has 2 lines, 8 bytes/,
      );
      assert.match(
        (await output("--from-byte", "99")).stderr,
        /nothing there: the output has 2 lines/,
      );
      assert.ok(
        !(await output("--from-line", "2")).stderr.includes("nothing there"),
      );
    },
  );

  await runCase(
    "control characters of names and texts do not act on the reader",
    async () => {
      const list = await call(["file", "ls", "-t", "web", "/"], {
        handlers: {
          "filesystem:list": () => ({
            path: "/",
            entries: [
              {
                name: "a\nb\x1b[31m",
                isDirectory: false,
                isSymbolicLink: false,
                size: 1,
              },
            ],
          }),
        },
      });
      assert.equal(list.stdout.trimEnd().split("\n").length, 1);
      assert.ok(list.stdout.includes("a\\x0ab\\x1b[31m"));
      const agent = await call(["agent", "run", "--", "x"], {
        handlers: {
          "agent:runTask": () => ({
            sessionId: "s",
            title: "t",
            state: "completed",
            reply: "\x1b[2Jred\n\tü",
            approvals: [],
            activity: {
              commands: 0,
              failedCommands: 0,
              openCommands: 0,
              refusedCommands: 0,
              changedFiles: 0,
            },
          }),
        },
      });
      assert.equal(agent.stdout, "red\n\tü\n");
    },
  );

  await runCase(
    "exec ... | head: the exit code stays that of the command",
    async () => {
      const { spawn } = await import("node:child_process");
      const { WebSocketServer } = await import("ws");
      const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
      await new Promise((resolve) => server.once("listening", resolve));
      const { port } = server.address() as { port: number };
      server.on("connection", (socket) =>
        socket.on("message", (raw) => {
          const { id, method } = JSON.parse(String(raw));
          const text = "line\n".repeat(3_000);
          const result =
            method === "terminal:describe"
              ? { tabs: [tab("t1", "web")], savedConnections: [] }
              : report({ exitCode: 7 }, text.repeat(40));
          socket.send(
            JSON.stringify({ type: "gateway:response", id, ok: true, result }),
          );
        }),
      );
      const root = path.resolve(
        path.dirname(new URL(import.meta.url).pathname),
        "../../..",
      );
      const status = await new Promise((resolve) => {
        const child = spawn(
          "bash",
          [
            "-c",
            `set -o pipefail; "$1" "$2" exec -t web -- x 2>/dev/null | head -1 >/dev/null`,
            "bash",
            path.join(root, "node_modules/.bin/tsx"),
            path.join(root, "apps/cli/src/index.ts"),
          ],
          {
            env: {
              PATH: process.env.PATH,
              HOME: os.tmpdir(),
              GYSHELL_URL: `ws://127.0.0.1:${port}`,
            },
            stdio: "ignore",
          },
        );
        child.on("exit", resolve);
      });
      server.close();
      for (const socket of server.clients) socket.terminate();
      if (process.platform !== "win32") assert.equal(status, 7);
    },
  );

  await runCase(
    "file read: lines from a place, cut after a line, binary files refused",
    async () => {
      const file = Buffer.from(
        Array.from({ length: 9000 }, (_, index) => `line ${index + 1}`).join(
          "\n",
        ),
      );
      const handlers = (content: Buffer): Record<string, Handler> => ({
        "filesystem:readFileChunk": ({ offset }) => {
          const from = Number(offset);
          const part = content.subarray(from, from + 20_000);
          return {
            contentBase64: part.toString("base64"),
            nextOffset: from + part.length,
            totalSize: content.length,
            eof: from + part.length >= content.length,
          };
        },
      });
      const start = await call(["file", "read", "-t", "web", "/f"], {
        handlers: handlers(file),
      });
      assert.ok(
        Buffer.byteLength(start.stdout) <= 16 * 1024 &&
          start.stdout.endsWith("\n"),
      );
      const next = Number(/--from-line (\d+)/.exec(start.stderr)?.[1]);
      const middle = await call(
        [
          "file",
          "read",
          "-t",
          "web",
          "/f",
          "--from-line",
          String(next),
          "--lines",
          "2",
        ],
        { handlers: handlers(file) },
      );
      assert.equal(middle.stdout, `line ${next}\nline ${next + 1}\n`);
      assert.ok(
        start.stdout.endsWith(`line ${next - 1}\n`),
        "no line is lost or repeated between two reads",
      );
      const all = await call(["file", "read", "-t", "web", "/f", "--full"], {
        handlers: handlers(file),
      });
      assert.equal(all.stdout, file.toString());
      const end = await call(
        ["file", "read", "-t", "web", "/f", "--from-line", "8999"],
        { handlers: handlers(file) },
      );
      assert.equal(end.stdout, "line 8999\nline 9000");
      const binary = await call(["file", "read", "-t", "web", "/f"], {
        handlers: handlers(Buffer.from([1, 0, 2])),
      });
      assert.match(binary.stderr, /binary file[\s\S]*gyll file get/);
      assert.equal(
        (
          await call(["file", "read", "-t", "web", "/f"], {
            handlers: handlers(Buffer.alloc(0)),
          })
        ).exitCode,
        0,
      );
    },
  );

  await runCase(
    "edit blocks: whole lines, several, deletions; a block that can be read in two ways is refused",
    () => {
      const blocks =
        "<<<<<<< SEARCH\na\n  b\n=======\nc\n>>>>>>> REPLACE\n\n<<<<<<< SEARCH\nd\n=======\n>>>>>>> REPLACE\n";
      assert.deepEqual(parseEditBlocks(blocks), [
        { oldText: "a\n  b\n", newText: "c\n", wholeLines: true },
        { oldText: "d\n", newText: "", wholeLines: true },
      ]);
      assert.deepEqual(
        parseEditBlocks(blocks.replace(/\n/g, "\r\n")),
        parseEditBlocks(blocks),
      );
      const heading =
        "<<<<<<< SEARCH\nTitle\n=====\n=======\nLonger title\n============\n>>>>>>> REPLACE\n";
      assert.deepEqual(parseEditBlocks(heading), [
        {
          oldText: "Title\n=====\n",
          newText: "Longer title\n============\n",
          wholeLines: true,
        },
      ]);
      const conflict = "<<<<<<< HEAD\nours\n=======\ntheirs\n>>>>>>> branch\n";
      assert.deepEqual(
        parseEditBlocks(
          `<<<<<<<<<< SEARCH\n${conflict}==========\nours\n>>>>>>>>>> REPLACE\n`,
        ),
        [{ oldText: conflict, newText: "ours\n", wholeLines: true }],
      );
      const longer =
        "<<<<<<<<<< SEARCH\nx\n==========\ny\n>>>>>>>>>> REPLACE\n";
      assert.deepEqual(
        parseEditBlocks(
          `<<<<<<< SEARCH\n${longer}=======\nz\n>>>>>>> REPLACE\n`,
        ),
        [{ oldText: longer, newText: "z\n", wholeLines: true }],
        "longer markers inside are text",
      );
      const refused: Array<[string, RegExp]> = [
        ["text", /outside of any block/],
        ["<<<<<<< SEARCH\na\n=======\nb\n", /has no end/],
        ["<<<<<<< SEARCH\na\n=======\nb\n>>>>>>>> REPLACE\n", /has no end/],
        ["<<<<<<< SEARCH\na\n>>>>>>> REPLACE\n", /no separator/],
        [
          "<<<<<<< SEARCH\na\n=====\nb\n>>>>>>> REPLACE\n",
          /no separator: a line of exactly 7/,
        ],
        ["<<<<<<< SEARCH\n=======\nb\n>>>>>>> REPLACE\n", /no old lines/],
        [
          "<<<<<<< SEARCH\nTitle A\n=======\n=======\nTitle B\n=======\n>>>>>>> REPLACE\n",
          /ambiguous: lines 3 and 4 and 6/,
        ],
        [
          `<<<<<<< SEARCH\n${conflict}=======\nours\n>>>>>>> REPLACE\n`,
          /ambiguous/,
        ],
        [
          "<<<<<<< SEARCH\na\n=======\n>>>>>>> branch\n>>>>>>> REPLACE\n",
          /ambiguous: line 4/,
        ],
        [
          "<<<<<<< SEARCH\na\n=======\nb\n<<<<<<< SEARCH\nc\n=======\nd\n>>>>>>> REPLACE\n",
          /ambiguous/,
        ],
      ];
      for (const [text, expected] of refused)
        assert.throws(() => parseEditBlocks(text), expected, text);
    },
  );

  await runCase(
    "a path that Git Bash rewrote is refused on Windows only",
    () => {
      const environment = {
        MSYSTEM: "MINGW64",
        EXEPATH: "C:\\Program Files\\Git\\bin",
      };
      assert.throws(
        () =>
          refuseRewrittenPath(
            "C:/Program Files/Git/srv/app",
            "win32",
            environment,
          ),
        /turned the path/,
      );
      refuseRewrittenPath("C:/work/app", "win32", environment);
      refuseRewrittenPath("C:/Program Files/Git/srv/app", "win32", {});
      refuseRewrittenPath("C:/Program Files/Git/srv/app", "linux", environment);
    },
  );

  await runCase(
    "send: keys and text; a key in other letter case is asked about, not typed",
    async () => {
      const handlers = {
        "terminal:sendInput": () => ({
          screen: { text: "x", state: "busy", fullScreen: false },
        }),
        "terminal:readScreen": () => ({
          text: "x",
          state: "busy",
          fullScreen: false,
        }),
      };
      const sent = await call(
        ["send", "-t", "web", "my text", "Tab", "C-c", "yes", "Enter"],
        { handlers },
      );
      assert.deepEqual(sent.sent("terminal:sendInput")?.input, [
        { text: "my text" },
        { key: "Tab" },
        { key: "C-c" },
        { text: "yes" },
        { key: "Enter" },
      ]);
      const wrong = await call(["send", "-t", "web", "y", "enter"], {
        handlers,
      });
      assert.equal(wrong.sent("terminal:sendInput"), undefined);
      assert.match(wrong.stderr, /Did you mean the key Enter\?/);
      const literal = await call(
        ["send", "-t", "web", "--literal", "enter", "Up"],
        { handlers },
      );
      assert.deepEqual(literal.sent("terminal:sendInput")?.input, [
        { text: "enter" },
        { text: "Up" },
      ]);
    },
  );

  await runCase(
    "status: which saved connection a tab is, who started what, and that there is nothing",
    async () => {
      const running = {
        commandId: COMMAND_ID,
        command: "make",
        startedAt: Date.now() - 60_000,
        by: "external" as const,
      };
      const status = async (sessions: object[], approvals: object[]) =>
        await call(["status"], {
          handlers: {
            "gateway:describe": () => ({
              version: "1",
              hostname: "box",
              platform: "linux",
              dataDir: "/data",
            }),
            "session:list": () => ({ sessions }),
            "agent:listApprovals": () => ({ approvals }),
            "terminal:describe": () => ({
              tabs: [
                tab("t1", "one", {
                  host: "me@h:22",
                  connection: { id: "c1", name: "web" },
                  running,
                  state: "busy",
                }),
                tab("t2", "two", {
                  host: "me@h:22",
                  connection: { id: "c2", name: "db" },
                }),
                tab("t3", "three", { host: "me@h:22" }),
              ],
              savedConnections: [],
            }),
          },
        });
      const quiet = (await status([], [])).stdout;
      assert.match(quiet, /"one" +me@h:22 \(connection "web"\)/);
      assert.match(quiet, /"two" +me@h:22 \(connection "db"\)/);
      assert.match(
        quiet,
        /"three" +me@h:22 +-/,
        "nothing where it is not known",
      );
      assert.match(quiet, /started by a gyll client 1m ago/);
      assert.match(
        quiet,
        /\nGyShell's agent is not working\. Nothing waits for an approval\.\n$/,
      );
      const session = {
        id: "s1",
        title: "t",
        isBusy: true,
        updatedAt: Date.now(),
      };
      const approval = {
        approvalId: "a1",
        sessionId: "s1",
        command: "x",
        toolName: "x",
        askedAt: 0,
        expiresAt: Date.now() + 9_000,
      };
      const working = (await status([session], [])).stdout;
      assert.match(
        working,
        /Agent at work\n[\s\S]*\nNothing waits for an approval\.\n$/,
      );
      assert.ok(!working.includes("is not working"));
      const asks = (await status([session], [approval])).stdout;
      assert.ok(!/is not working|Nothing waits/.test(asks));
    },
  );

  await runCase(
    "the way to go on keeps the pattern: without it a server would be waited for without end",
    async () => {
      const until = "it's ready: \\d+";
      const quoted = `--until 'it'\\''s ready: \\d+'`;
      const running = report(
        {
          state: "running",
          exitCode: undefined,
          startedAt: Date.now() - 90_000,
        },
        "a\nb\n",
      );
      const handlers = {
        "terminal:runCommand": () => running,
        "terminal:waitCommand": () => running,
      };
      const short = await call(
        ["exec", "-t", "web", "--wait", "0", "--until", until, "--", "x"],
        { handlers },
      );
      assert.ok(
        short.stderr.includes(
          `Go on waiting: gyll wait ${COMMAND_ID} ${quoted} --from-line 3\n`,
        ),
        short.stderr,
      );
      assert.match(short.stderr, /still running in "web", started 1m30s ago/);
      let waits = 0;
      const long = await call(
        ["exec", "-t", "web", "--wait", "9", "--until", until, "--", "x"],
        {
          handlers: {
            "terminal:runCommand": () => running,
            "terminal:waitCommand": () => ({
              ...running,
              untilMatched: (waits += 1) > 0,
            }),
          },
        },
      );
      assert.ok(
        long.stderr.includes(
          `If this call is cut off: gyll wait ${COMMAND_ID} ${quoted}\n`,
        ),
        long.stderr,
      );
      const again = await call(
        ["wait", COMMAND_ID, "--wait", "0", "--until", until],
        { handlers },
      );
      assert.ok(
        again.stderr.includes(`gyll wait ${COMMAND_ID} ${quoted}`),
        again.stderr,
      );
      const plain = await call(
        ["exec", "-t", "web", "--wait", "0", "--", "x"],
        { handlers },
      );
      assert.ok(!plain.stderr.includes("--until"));
    },
  );

  await runCase(
    "output of a running command says since when, and gives no advice to wait",
    async () => {
      const running = await call(["output", COMMAND_ID], {
        handlers: {
          "terminal:readCommandOutput": () =>
            report({
              state: "running",
              exitCode: undefined,
              startedAt: Date.now() - 210_000,
            }),
        },
      });
      assert.equal(running.stderr, "gyll: still running, started 3m30s ago\n");
    },
  );

  await runCase(
    "hints name a tab as the caller did, or by its id",
    async () => {
      const busy = () => {
        throw new GatewayError("BUSY", "busy", {
          tab: tab("t1", "web", { state: "busy" }),
        });
      };
      for (const name of ["t1", "web", "WEB"]) {
        const refused = await call(["exec", "-t", name, "--", "x"], {
          handlers: { "terminal:runCommand": busy },
        });
        assert.ok(
          refused.stderr.includes(`gyll screen -t ${name}.`),
          refused.stderr,
        );
        assert.ok(refused.stderr.includes(`gyll interrupt -t ${name}.`));
        assert.ok(refused.stderr.includes('The tab "web" is busy'));
      }
      const asks = report({
        state: "running",
        exitCode: undefined,
        waitingForInput: { line: "Name:", fullScreen: false },
      });
      const waiting = await call(["wait", COMMAND_ID], {
        handlers: { "terminal:waitCommand": () => asks },
      });
      assert.ok(
        waiting.stderr.includes("gyll send -t t1 '<text>' Enter"),
        waiting.stderr,
      );
      const connected = await call(["reconnect", "-t", "WEB", "--json"]);
      assert.equal(
        JSON.parse(connected.stdout).tab.calledAs,
        undefined,
        "it is no part of the tab",
      );
    },
  );

  await runCase(
    "interrupt prints what came after Ctrl+C, in JSON too",
    async () => {
      const handlers = {
        "terminal:interruptCommand": () => ({
          interrupted: true,
          tab: tab("t1", "web"),
          report: report({ exitCode: 130 }, "^C\nbye\n"),
        }),
      };
      const text = await call(["interrupt", "-t", "web"], { handlers });
      assert.deepEqual([text.stdout, text.exitCode], ["^C\nbye\n", 0]);
      const json = JSON.parse(
        (await call(["interrupt", "-t", "web", "--json"], { handlers })).stdout,
      );
      assert.deepEqual(
        [json.output, json.exitCode, json.stillRuns],
        ["^C\nbye\n", 130, false],
      );
    },
  );

  await runCase(
    "policy: the mode says what happens to a command on no list; a change says what it did",
    async () => {
      const lists = {
        allowlist: ["ls *"],
        denylist: [],
        asklist: ["git push*"],
      };
      const policy = async (mode: string, ...argv: string[]) =>
        await call(["config", "policy", ...argv], {
          handlers: {
            "settings:get": () => ({
              commandPolicyMode: mode,
              models: { apiKey: "secret-key" },
            }),
            "settings:getCommandPolicyLists": () => lists,
            "settings:addCommandPolicyRule": () => lists,
            "settings:deleteCommandPolicyRule": () => lists,
          },
          environment: { GYSHELL_URL: "ws://h:1" },
        });
      const list = await policy("standard", "list");
      assert.equal(
        list.stdout,
        'mode:       standard: the agent asks before a command on none of these lists\ndenylist:   (empty)\nasklist:    "git push*"\nallowlist:  "ls *"\n',
      );
      assert.equal(
        list.stderr,
        "",
        "an address without a message says nothing",
      );
      assert.match(
        (await policy("safe", "list")).stdout,
        /^mode: +safe: a command on none of these lists is refused\n/,
      );
      assert.match(
        (await policy("smart", "list")).stdout,
        /^mode: +smart: .* runs without asking\n/,
      );
      const json = await policy("smart", "list", "--json");
      assert.deepEqual(JSON.parse(json.stdout).mode, "smart");
      assert.ok(!json.stdout.includes("secret-key"));
      assert.equal(
        (await policy("smart", "add", "asklist", "x")).stderr,
        'gyll: [ws://h:1] added to the asklist: "x"\n',
      );
      assert.equal(
        (await policy("smart", "remove", "asklist", "git push*")).stderr,
        'gyll: [ws://h:1] removed from the asklist: "git push*"\n',
      );
    },
  );

  await runCase(
    "unsent text at a prompt is said by status and screen, in JSON too",
    async () => {
      const handlers: Record<string, Handler> = {
        "gateway:describe": () => ({
          version: "1",
          hostname: "box",
          platform: "linux",
          dataDir: "/data",
        }),
        "session:list": () => ({ sessions: [] }),
        "agent:listApprovals": () => ({ approvals: [] }),
        "terminal:describe": () => ({
          tabs: [tab("t1", "web", { unsentInput: true }), tab("t2", "db")],
          savedConnections: [],
        }),
        "terminal:readScreen": () => ({
          text: "me$ rm -r old",
          state: "idle",
          fullScreen: false,
          unsentInput: true,
          unsentText: "rm -r old",
        }),
        "terminal:listCommands": () => ({ commands: [] }),
      };
      const status = await call(["status"], { handlers });
      assert.match(
        status.stdout,
        /"web".*idle, but unsent text stands at its prompt\n/,
      );
      assert.match(status.stdout, /"db".*idle\n/);
      assert.ok(
        !status.stdout.includes("rm -r"),
        "the text itself is only on the screen",
      );
      assert.equal(
        JSON.parse((await call(["status", "--json"], { handlers })).stdout)
          .tabs[0].unsentInput,
        true,
      );
      const screen = await call(["screen", "-t", "web"], { handlers });
      assert.match(screen.stderr, /typed and not sent: "rm -r old"/);
      const json = JSON.parse(
        (await call(["screen", "-t", "web", "--json"], { handlers })).stdout,
      );
      assert.deepEqual(
        [json.unsentInput, json.unsentText],
        [true, "rm -r old"],
      );
      const history = await call(["history", "-t", "web"], { handlers });
      assert.match(
        history.stderr,
        /no command has been run in "web" yet: none typed[\s\S]*not sent stands at its prompt/,
      );
    },
  );

  await runCase(
    "send into a command prints its answer, and gyll's own exit code stays 0",
    async () => {
      const send = async (more: Partial<CommandReport>, text = "Ada\n") => {
        const result = await call(["send", "-t", "web", "Ada", "Enter"], {
          handlers: {
            "terminal:sendInput": () => ({ report: report(more, text) }),
          },
        });
        assert.equal(result.exitCode, 0);
        return result;
      };
      const ended = await send({ exitCode: 3 });
      assert.deepEqual(
        [ended.stdout, ended.stderr],
        ["Ada\n", 'gyll: the command in "web" has ended with exit code 3\n'],
      );
      assert.match(
        (await send({ exitCode: 0 })).stderr,
        /has ended with exit code 0/,
      );
      const asks = await send({
        state: "running",
        exitCode: undefined,
        waitingForInput: { line: "Color:", fullScreen: false },
      });
      assert.match(
        asks.stderr,
        /the command in "web" seems to wait for input at "Color:"/,
      );
      assert.match(
        (await send({ state: "running", exitCode: undefined })).stderr,
        /still running in "web"[\s\S]*gyll wait/,
      );
      const quiet = await call(["send", "-t", "web", "--no-screen", "x"], {
        handlers: { "terminal:sendInput": () => ({}) },
      });
      assert.equal(quiet.sent("terminal:sendInput")?.waitMs, undefined);
      assert.equal(quiet.stdout + quiet.stderr, "");
    },
  );

  await runCase(
    "copy: a folder, a new name, and never a guess between them",
    async () => {
      const copy = async (
        words: string[],
        existing: Record<string, "dir" | "file">,
      ) => {
        const result = await call(["file", "copy", "-t", "web", ...words], {
          handlers: {
            "filesystem:stat": ({ filePath }) => {
              const path = String(filePath);
              const kind =
                existing[path.length > 1 ? path.replace(/\/$/, "") : path];
              return {
                path,
                exists: kind !== undefined,
                isDirectory: kind === "dir",
              };
            },
            "filesystem:startTransfer": () => ({ id: "x" }),
            "filesystem:getTransfer": () => ({
              status: "success",
              totalFiles: 1,
              totalBytes: 1,
              targetDirPath: "/in",
              targetName: "b",
            }),
          },
        });
        const { targetDirPath, targetName, conflictStrategy } =
          result.sent("filesystem:startTransfer") ?? {};
        return { place: [targetDirPath, targetName], conflictStrategy, result };
      };
      const disk = {
        "/a": "file",
        "/a2": "file",
        "/in": "dir",
        "/in/old": "file",
        "/": "dir",
      } as const;
      assert.deepEqual(
        (await copy(["/a", "--to", "other", "/in"], disk)).place,
        ["/in", undefined],
      );
      const renamed = await copy(["/a", "--to", "other", "/in/b"], disk);
      assert.deepEqual(
        [renamed.place, renamed.conflictStrategy],
        [["/in", "b"], "error"],
      );
      assert.match(renamed.result.stderr, /to \/in\/b$/m);
      assert.deepEqual(
        (await copy(["/a", "--to", "other", "/b"], disk)).place,
        ["/", "b"],
      );
      const replaced = await copy(
        ["/a", "--to", "other", "/in/old", "--overwrite"],
        disk,
      );
      assert.deepEqual(
        [replaced.place, replaced.conflictStrategy],
        [["/in", "old"], "overwrite"],
      );
      for (const [words, expected] of [
        [
          ["/a", "--to", "other", "/new/"],
          /\/new\/ on "other" is no folder\.\n.*mkdir/,
        ],
        [["/a", "/a2", "--to", "other", "/in/b"], /several sources need one/],
        [["/a", "--to", "other", "/no/b"], /\/no on "other" is no folder/],
        [["/gone", "--to", "other", "/in"], /\/gone on "web" does not exist/],
      ] as const) {
        const refused = await copy([...words], disk);
        assert.deepEqual(
          [refused.result.exitCode, refused.place],
          [125, [undefined, undefined]],
        );
        assert.match(refused.result.stderr, expected);
      }
    },
  );

  await runCase(
    "transcript: an open approval, an expired one, and a command that was not run",
    async () => {
      const ask = (approvalId: string, decision?: string) => ({
        role: "system",
        type: "ask",
        content: `cmd ${approvalId}`,
        timestamp: 0,
        metadata: { approvalId, decision },
      });
      const command = (metadata: object) => ({
        role: "assistant",
        type: "command",
        content: "c",
        timestamp: 0,
        metadata,
      });
      const result = await call(["agent", "transcript", "s1"], {
        handlers: {
          "agent:listApprovals": () => ({
            approvals: [
              {
                approvalId: "a1",
                sessionId: "s1",
                command: "cmd a1",
                expiresAt: Date.now() + 80_400,
              },
            ],
          }),
          "session:get": () => ({
            session: {
              title: "t",
              isBusy: true,
              messages: [
                ask("a0"),
                ask("a2", "allow"),
                command({ exitCode: -1, output: "User rejected command: c" }),
                command({
                  exitCode: -1,
                  output: "Command blocked by policy: c",
                }),
                command({
                  exitCode: -2,
                  commandOutput: { historyCommandMatchId: "i" },
                }),
                command({
                  exitCode: 1,
                  commandOutput: { historyCommandMatchId: "i" },
                }),
                ask("a1"),
              ],
            },
          }),
        },
      });
      assert.deepEqual(result.stdout.trimEnd().split("\n\n"), [
        "APPROVAL expired without an answer: cmd a0",
        "APPROVAL allowed: cmd a2",
        "NOT RUN: c (refused, or not allowed in time)",
        "NOT RUN: c (blocked by GyShell's command rules)",
        "COMMAND: c -> result unknown (gyll output i)",
        "COMMAND: c -> exit 1 (gyll output i)",
        "APPROVAL open, 1m20s left, gyll agent approve a1: cmd a1",
      ]);
    },
  );

  await runCase(
    "agent run: the reply, an approval with what to do, a failure",
    async () => {
      const agent = async (
        more: Record<string, unknown>,
        argv = ["agent", "run", "--", "do", "it"],
      ) =>
        await call(argv, {
          handlers: {
            "agent:runTask": () => ({
              sessionId: "s1",
              title: "t",
              approvals: [],
              activity: idle,
              ...more,
            }),
          },
        });
      const idle = {
        commands: 0,
        failedCommands: 0,
        openCommands: 0,
        refusedCommands: 0,
        changedFiles: 0,
      };
      const done = await agent({ state: "completed", reply: "All good." });
      assert.match(
        done.stderr,
        /the agent ran no command, changed no file\. Check the result yourself/,
      );
      const worked = await agent({
        state: "completed",
        reply: "x",
        activity: {
          commands: 3,
          failedCommands: 1,
          openCommands: 1,
          refusedCommands: 1,
          changedFiles: 2,
        },
      });
      assert.match(
        worked.stderr,
        /the agent ran 3 commands \(1 failed, 1 without a result\), was refused 1 command, changed 2 files\./,
      );
      const json = await agent({ state: "completed", reply: "x" }, [
        "agent",
        "run",
        "--json",
        "--",
        "x",
      ]);
      assert.deepEqual(JSON.parse(json.stdout).activity, idle);
      assert.match(
        (
          await agent({
            state: "completed",
            reply: "x",
            activity: { ...idle, commands: 1 },
          })
        ).stderr,
        /the agent ran 1 command\. Check/,
      );
      assert.deepEqual([done.exitCode, done.stdout], [0, "All good.\n"]);
      assert.deepEqual(done.sent("agent:runTask")?.userInput, {
        text: "do it",
      });
      assert.ok(done.stderr.includes("gyll agent run -s s1"));
      const asks = await agent({
        state: "approval",
        approvals: [
          {
            approvalId: "a1",
            sessionId: "s1",
            command: "rm -rf build",
            toolName: "x",
            askedAt: 0,
            expiresAt: Date.now() + 90_000,
          },
        ],
      });
      assert.equal(asks.exitCode, 124);
      assert.equal(asks.stdout, "");
      assert.match(
        asks.stderr,
        /asks to run: rm -rf build[\s\S]*gyll agent approve a1[\s\S]*gyll agent deny a1[\s\S]*1m30s/,
      );
      for (const [state, expected] of [
        [
          "stopped",
          /stopped before the agent was done.*Until then it ran no command[\s\S]*ask the user/,
        ],
        ["unknown", /restarted since this run/],
      ] as const) {
        const ended = await agent({
          state,
          reply: "I will now delete the old backups.",
        });
        assert.deepEqual(
          [ended.exitCode, ended.stdout],
          [125, ""],
          "its last words are no result",
        );
        assert.match(ended.stderr, /the last it said: I will now delete/);
        assert.match(ended.stderr, expected);
      }
      const failed = await agent({ state: "failed", error: "no credit" });
      assert.equal(failed.exitCode, 125);
      assert.match(failed.stderr, /no credit/);
    },
  );

  await runCase("interrupt says what really happened", async () => {
    const after = async (exitCode: number | undefined) =>
      (
        await call(["interrupt", "-t", "web"], {
          handlers: {
            "terminal:interruptCommand": () => ({
              interrupted: true,
              tab: tab("t1", "web"),
              ...(exitCode === undefined
                ? {}
                : { report: report({ exitCode }, "") }),
            }),
          },
        })
      ).stderr;
    assert.match(
      await after(130),
      /^gyll: interrupted \(exit code 130\); "web" is free\n$/,
    );
    assert.match(
      await after(undefined),
      /^gyll: interrupted; "web" is free\n$/,
    );
    const wentOn = await after(0);
    assert.match(wentOn, /went on and ended by itself with exit code 0/);
    assert.ok(!wentOn.includes("interrupted"));
  });

  await runCase("an older GyShell gets a clear message", async () => {
    const socketCode = fs.readFileSync(
      new URL("./frame/gatewayClient.ts", import.meta.url),
      "utf8",
    );
    assert.ok(socketCode.includes("GYSHELL_TOO_OLD"));
    const { connectGateway } = await import("./frame/gatewayClient");
    const { WebSocketServer } = await import("ws");
    const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    await new Promise((resolve) => server.once("listening", resolve));
    const headers: unknown[] = [];
    server.on("connection", (socket, request) => {
      headers.push(
        request.headers["x-gyshell-events"],
        request.headers.authorization,
      );
      socket.on("message", (raw) => {
        const { id } = JSON.parse(String(raw));
        socket.send(
          JSON.stringify({
            type: "gateway:response",
            id,
            ok: false,
            error: {
              code: "UNKNOWN_METHOD",
              message: "Unsupported websocket method",
            },
          }),
        );
      });
    });
    const { port } = server.address() as { port: number };
    const client = await connectGateway(
      { url: `ws://127.0.0.1:${port}`, token: "tk", isDefault: false },
      2_000,
    );
    await assert.rejects(
      client.request("terminal:describe"),
      /older than this gyll/,
    );
    assert.deepEqual(headers, ["none", "Bearer tk"]);
    for (const socket of server.clients) socket.close(1008, "Unauthorized");
    await new Promise((resolve) => setTimeout(resolve, 50));
    await assert.rejects(client.request("x"), /access token is not valid/);
    client.close();
    server.close();
    await assert.rejects(
      connectGateway(
        { url: `ws://127.0.0.1:${port}`, isDefault: false },
        2_000,
      ),
      /No GyShell answers/,
    );
  });

  await runCase(
    "help: one screen, every command complete, every example names a real command",
    async () => {
      const help = await call(["help"]);
      assert.equal(help.exitCode, 0);
      assert.ok(help.stdout.split("\n").length <= 55, "one screen");
      for (const argv of [["--help"], ["-h"], []])
        assert.equal((await call(argv)).stdout, help.stdout);
      for (const command of COMMANDS) {
        const words = command.name.split(" ");
        const text = await call(["help", ...words]);
        assert.deepEqual(
          [text.exitCode, text.connections],
          [0, []],
          command.name,
        );
        assert.equal(
          (await call([...words, "--help"])).stdout,
          text.stdout,
          command.name,
        );
        for (const flag of command.flags ?? [])
          assert.ok(text.stdout.includes(`--${flag.name}`));
        assert.ok(command.examples?.length, `${command.name} has an example`);
        for (const example of command.examples!)
          assert.ok(example.includes(`gyll ${command.name}`), example);
      }
      assert.ok((await call(["help", "file"])).stdout.includes("file edit"));
      assert.ok((await call(["file", "--help"])).stdout.includes("file edit"));
      assert.equal(
        (await call(["help", "skill"])).stdout,
        (await call(["help", "skill", "install"])).stdout,
      );
    },
  );

  await runCase(
    "guide and skill: the same text; install replaces only gyll's own folders",
    async () => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), "gyll-skill-"));
      try {
        const guide = await call(["guide"]);
        assert.ok(guide.stdout.startsWith("# gyll\n"));
        const topics = JSON.parse((await call(["guide", "--json"])).stdout)
          .topics as string[];
        for (const topic of topics) {
          assert.ok(
            guide.stdout.includes(`\`${topic}\``),
            `${topic} is named in the main text`,
          );
          assert.equal((await call(["guide", topic])).exitCode, 0);
        }
        assert.match(
          (await call(["guide", "file"])).stderr,
          /Did you mean files\?/,
        );
        const old = path.join(root, "gyll-gyshell-control");
        fs.mkdirSync(old);
        fs.writeFileSync(
          path.join(old, "SKILL.md"),
          "---\nname: gyll-gyshell-control\n---\n",
        );
        fs.mkdirSync(path.join(root, "gyll"));
        const nowhere = await call(["skill", "install", "--dir", ""]);
        assert.equal(nowhere.exitCode, 125, "an empty variable is no folder");
        assert.match(nowhere.stderr, /--dir is empty/);
        const foreign = await call(["skill", "install", "--dir", root]);
        assert.equal(
          foreign.exitCode,
          125,
          "a folder that is not ours is left alone",
        );
        assert.ok(fs.existsSync(old));
        fs.rmdirSync(path.join(root, "gyll"));
        const installed = await call(["skill", "install", "--dir", root]);
        assert.equal(installed.stdout, `${path.join(root, "gyll")}\n`);
        assert.match(installed.stderr, /removed the old .*gyll-gyshell-control/);
        assert.ok(!fs.existsSync(old));
        fs.writeFileSync(
          path.join(root, "gyll", "references", "gone.md"),
          "from an older version",
        );
        assert.equal(
          (await call(["skill", "install", "--dir", path.join(root, "gyll")]))
            .exitCode,
          0,
        );
        assert.ok(
          !fs.existsSync(path.join(root, "gyll", "references", "gone.md")),
        );
        assert.ok(!fs.existsSync(path.join(root, "gyll", "gyll")));
        const elsewhere = fs.mkdtempSync(
          path.join(os.tmpdir(), "gyll-linked-"),
        );
        fs.writeFileSync(
          path.join(elsewhere, "SKILL.md"),
          "---\nname: gyll\n---\n",
        );
        fs.rmSync(path.join(root, "gyll"), { recursive: true });
        fs.symlinkSync(elsewhere, path.join(root, "gyll"));
        await call(["skill", "install", "--dir", root]);
        assert.ok(
          fs.existsSync(path.join(elsewhere, "SKILL.md")),
          "only the link is replaced",
        );
        fs.rmSync(elsewhere, { recursive: true });
      } finally {
        fs.rmSync(root, { recursive: true, force: true });
      }
    },
  );

  await runCase(
    "skill install without --dir writes to the common folder alone",
    async () => {
      const home = fs.mkdtempSync(path.join(os.tmpdir(), "gyll-home-"));
      const { HOME, USERPROFILE } = process.env;
      Object.assign(process.env, { HOME: home, USERPROFILE: home });
      try {
        fs.mkdirSync(path.join(home, ".claude", "skills"), { recursive: true });
        const target = path.join(home, ".agents", "skills", "gyll");
        const { stdout } = await call(["skill", "install", "--json"]);
        const { path: written, replaced } = JSON.parse(stdout);
        assert.deepEqual([written, replaced], [target, null]);
        assert.ok(fs.existsSync(path.join(target, "SKILL.md")));
        assert.deepEqual(
          fs.readdirSync(path.join(home, ".claude", "skills")),
          [],
          "Claude Code's own folder is only written when it is named",
        );

        const old = path.join(home, ".claude", "skills", "gyll-gyshell-control");
        fs.mkdirSync(old);
        fs.writeFileSync(
          path.join(old, "SKILL.md"),
          "---\nname: gyll-gyshell-control\n---\n",
        );
        const claude = ["skill", "install", "--dir", "~/.claude/skills"];
        if (process.platform !== "win32" && process.getuid?.() !== 0) {
          fs.chmodSync(old, 0o500);
          const { leftBehind } = JSON.parse(
            (await call([...claude, "--json"])).stdout,
          );
          assert.equal(leftBehind.path, old);
          assert.match((await call(claude)).stderr, /could not be removed/);
          fs.chmodSync(old, 0o700);
        }
        assert.equal(
          (await call(claude)).stdout,
          `${path.join(home, ".claude", "skills", "gyll")}\n`,
          "a ~ that the shell has left alone is the home folder",
        );
        assert.deepEqual(fs.readdirSync(path.dirname(old)), ["gyll"]);
      } finally {
        for (const [name, value] of Object.entries({ HOME, USERPROFILE })) {
          if (value === undefined) delete process.env[name];
          else process.env[name] = value;
        }
        fs.rmSync(home, { recursive: true, force: true });
      }
    },
  );

  console.log("All gyll tests passed.");
};

void run().catch((error) => {
  console.error(error);
  process.exit(1);
});
