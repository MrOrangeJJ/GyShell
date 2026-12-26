import { ModelSettingsChangeRefusedError } from "@gyshell/shared";
import { SETTINGS_PATCH_MODELS_REFUSED } from "../AgentSettingProfileService";
import http from "node:http";
import net from "node:net";
import { WebSocket } from "ws";
import { WebSocketGatewayAdapter } from "./WebSocketGatewayAdapter";
import { normalizeRpcError } from "./webSocket/rpcErrors";

const assertEqual = <T>(actual: T, expected: T, message: string): void => {
  if (actual !== expected) {
    throw new Error(
      `${message}. expected=${String(expected)} actual=${String(actual)}`,
    );
  }
};

const assertDeepEqual = (
  actual: unknown,
  expected: unknown,
  message: string,
): void => {
  const actualJson = JSON.stringify(actual);
  const expectedJson = JSON.stringify(expected);
  if (actualJson !== expectedJson) {
    throw new Error(
      `${message}. expected=${expectedJson} actual=${actualJson}`,
    );
  }
};

const assertRejects = async (
  fn: () => Promise<unknown>,
  pattern: RegExp,
  message: string,
): Promise<void> => {
  try {
    await fn();
    throw new Error(`${message}: expected rejection`);
  } catch (error) {
    const actualMessage =
      error instanceof Error ? error.message : String(error);
    if (!pattern.test(actualMessage)) {
      throw new Error(
        `${message}: unexpected error message "${actualMessage}"`,
      );
    }
  }
};

const runCase = async (
  name: string,
  fn: () => Promise<void> | void,
): Promise<void> => {
  await fn();
  console.log(`PASS ${name}`);
};

const createAdapter = (
  transferEntries: NonNullable<
    NonNullable<
      ConstructorParameters<typeof WebSocketGatewayAdapter>[1]["filesystemBridge"]
    >["transferEntries"]
  >,
): WebSocketGatewayAdapter =>
  new WebSocketGatewayAdapter({} as any, {
    host: "127.0.0.1",
    port: 0,
    filesystemBridge: {
      transferEntries,
    },
    logger: {
      info: () => {},
      warn: () => {},
      error: () => {},
    },
  });

const executeTransferEntries = async (
  adapter: WebSocketGatewayAdapter,
  params: Record<string, unknown>,
): Promise<unknown> =>
  await (adapter as any).executeRequest(
    {
      method: "filesystem:transferEntries",
      params,
    },
    {},
  );

const createAdapterWithFilesystemBridge = (
  filesystemBridge: NonNullable<
    ConstructorParameters<typeof WebSocketGatewayAdapter>[1]["filesystemBridge"]
  >,
): WebSocketGatewayAdapter =>
  new WebSocketGatewayAdapter({} as any, {
    host: "127.0.0.1",
    port: 0,
    filesystemBridge,
    logger: {
      info: () => {},
      warn: () => {},
      error: () => {},
    },
  });

const executeFilesystemMethod = async (
  adapter: WebSocketGatewayAdapter,
  method: string,
  params: Record<string, unknown>,
): Promise<unknown> =>
  await (adapter as any).executeRequest(
    {
      method,
      params,
    },
    {},
  );

const freePort = (): Promise<number> =>
  new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const address = probe.address();
      probe.close(() =>
        typeof address === "object" && address
          ? resolve(address.port)
          : reject(new Error("no free port")),
      );
    });
  });

/** Settles with the work, or rejects with `failure` after `ms`. */
const withLimit = async <T>(work: Promise<T>, ms: number, failure: string): Promise<T> => {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error(failure)), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
};

const openClient = (port: number, headers?: Record<string, string>): Promise<WebSocket> =>
  withLimit(
    new Promise<WebSocket>((resolve, reject) => {
      const client = new WebSocket(`ws://127.0.0.1:${port}`, { headers });
      client.once("open", () => resolve(client));
      client.once("error", reject);
    }),
    3_000,
    "the client did not connect",
  );

const closedSignal = (emitter: { once(event: "close", listener: () => void): unknown }): Promise<void> =>
  new Promise((resolve) => emitter.once("close", () => resolve()));

const pingOnce = (client: WebSocket, id: string): Promise<unknown> =>
  withLimit(
    new Promise((resolve) => {
      client.on("message", (raw) => {
        const reply = JSON.parse(String(raw));
        if (reply?.type === "gateway:response" && reply.id === id) resolve(reply.result);
      });
      client.send(JSON.stringify({ id, method: "gateway:ping", params: {} }));
    }),
    3_000,
    `no reply to ${id}`,
  );

/** A gateway that only records which clients it was given and told about leaving. */
const recordingGateway = () => {
  const registered: string[] = [];
  const unregistered: string[] = [];
  const gateway = {
    registerTransport: (transport: { id: string }) => registered.push(transport.id),
    unregisterTransport: (transportId: string) => unregistered.push(transportId),
  };
  return { gateway: gateway as any, registered, unregistered };
};

const quietLogger = { info: () => {}, warn: () => {}, error: () => {} };

const run = async (): Promise<void> => {
  await runCase(
    "filesystem transfer forwards keep-both conflict strategy",
    async () => {
      let captured: unknown = null;
      const adapter = createAdapter(
        async (
          sourceTerminalId,
          sourcePaths,
          targetTerminalId,
          targetDirPath,
          options,
        ) => {
          captured = {
            sourceTerminalId,
            sourcePaths,
            targetTerminalId,
            targetDirPath,
            options,
          };
          return {
            mode: "copy",
            totalBytes: 0,
            transferredFiles: 0,
            totalFiles: 0,
          };
        },
      );

      const result = await executeTransferEntries(adapter, {
        sourceTerminalId: "source-terminal",
        sourcePaths: ["/src/report.txt"],
        targetTerminalId: "target-terminal",
        targetDirPath: "/dst",
        mode: "copy",
        transferId: "transfer-1",
        overwrite: false,
        conflictStrategy: "rename",
        chunkSize: 65536,
      });

      assertDeepEqual(
        captured,
        {
          sourceTerminalId: "source-terminal",
          sourcePaths: ["/src/report.txt"],
          targetTerminalId: "target-terminal",
          targetDirPath: "/dst",
          options: {
            mode: "copy",
            transferId: "transfer-1",
            overwrite: false,
            conflictStrategy: "rename",
            chunkSize: 65536,
          },
        },
        "websocket transfer should preserve conflictStrategy",
      );
      assertDeepEqual(
        result,
        {
          mode: "copy",
          totalBytes: 0,
          transferredFiles: 0,
          totalFiles: 0,
        },
        "websocket transfer should return bridge result",
      );
    },
  );

  await runCase(
    "filesystem transfer rejects invalid conflict strategies",
    async () => {
      let callCount = 0;
      const adapter = createAdapter(async () => {
        callCount += 1;
        return {
          mode: "copy",
          totalBytes: 0,
          transferredFiles: 0,
          totalFiles: 0,
        };
      });

      await assertRejects(
        async () => {
          await executeTransferEntries(adapter, {
            sourceTerminalId: "source-terminal",
            sourcePaths: ["/src/report.txt"],
            targetTerminalId: "target-terminal",
            targetDirPath: "/dst",
            conflictStrategy: "duplicate",
          });
        },
        /conflictStrategy must be "error", "overwrite", or "rename"/,
        "invalid conflictStrategy should be rejected",
      );
      assertEqual(callCount, 0, "invalid requests should not call the bridge");
    },
  );

  await runCase(
    "filesystem async transfer RPCs forward normalized task parameters",
    async () => {
      const calls: unknown[] = [];
      const adapter = createAdapterWithFilesystemBridge({
        startTransfer: async (input: any) => {
          calls.push({ method: "start", input });
          return {
            id: "transfer-123",
            origin: input.origin,
            mode: input.mode || "copy",
            sourceTerminalId: input.sourceTerminalId,
            sourceTerminalName: "Source",
            sourceMachineIdentity: "local://default",
            sourcePaths: input.sourcePaths,
            targetTerminalId: input.targetTerminalId,
            targetTerminalName: "Target",
            targetMachineIdentity: "ssh://target:22",
            targetDirPath: input.targetDirPath,
            itemNames: ["report.txt"],
            conflictStrategy: input.conflictStrategy || "rename",
            status: "queued",
            bytesDone: 0,
            totalBytes: 0,
            transferredFiles: 0,
            totalFiles: 0,
            percent: 0,
            message: "queued",
            errorMessage: null,
            cancelRequested: false,
            createdAt: 1,
            updatedAt: 1,
          };
        },
        listTransfers: async (options: any) => {
          calls.push({ method: "list", options });
          return [];
        },
        cancelTransfer: async (transferId) => {
          calls.push({ method: "cancel", transferId });
          return null;
        },
      });

      const started = await executeFilesystemMethod(
        adapter,
        "filesystem:startTransfer",
        {
          origin: "agent",
          mode: "copy",
          sourceTerminalId: "source-terminal",
          sourcePaths: ["/src/report.txt"],
          targetTerminalId: "target-terminal",
          targetDirPath: "/dst",
          conflictStrategy: "rename",
          requireDistinctMachine: true,
          sessionId: "session-a",
          agentRunId: "run-a",
        },
      );
      await executeFilesystemMethod(adapter, "filesystem:listTransfers", {
        includeCompleted: true,
        origin: "agent",
        sessionId: "session-a",
        agentRunId: "run-a",
      });
      await executeFilesystemMethod(adapter, "filesystem:cancelTransfer", {
        transferId: "transfer-123",
      });

      assertDeepEqual(
        calls,
        [
          {
            method: "start",
            input: {
              origin: "agent",
              sourceTerminalId: "source-terminal",
              sourcePaths: ["/src/report.txt"],
              targetTerminalId: "target-terminal",
              targetDirPath: "/dst",
              mode: "copy",
              requireDistinctMachine: true,
              conflictStrategy: "rename",
              sessionId: "session-a",
              agentRunId: "run-a",
            },
          },
          {
            method: "list",
            options: {
              includeCompleted: true,
              origin: "agent",
              sessionId: "session-a",
              agentRunId: "run-a",
            },
          },
          { method: "cancel", transferId: "transfer-123" },
        ],
        "async transfer websocket RPCs should forward normalized parameters",
      );
      assertEqual(
        (started as any).id,
        "transfer-123",
        "startTransfer should return the bridge snapshot",
      );
    },
  );

  await runCase(
    "filesystem async transfer session selectors fail closed before bridge calls",
    async () => {
      let startCalls = 0;
      let listCalls = 0;
      const adapter = createAdapterWithFilesystemBridge({
        startTransfer: async () => {
          startCalls += 1;
          throw new Error("unexpected start bridge call");
        },
        listTransfers: async () => {
          listCalls += 1;
          return [];
        },
      });
      const baseStart = {
        sourceTerminalId: "source-terminal",
        sourcePaths: ["/src/report.txt"],
        targetTerminalId: "target-terminal",
        targetDirPath: "/dst",
      };

      for (const sessionId of [null, 7, "   ", "\ud800"]) {
        await assertRejects(
          async () => {
            await executeFilesystemMethod(
              adapter,
              "filesystem:startTransfer",
              { ...baseStart, sessionId },
            );
          },
          /sessionId must be a non-blank, well-formed string/,
          "malformed startTransfer session selector should be rejected",
        );
        await assertRejects(
          async () => {
            await executeFilesystemMethod(
              adapter,
              "filesystem:listTransfers",
              { sessionId },
            );
          },
          /sessionId must be a non-blank, well-formed string/,
          "malformed listTransfers session selector should be rejected",
        );
      }
      assertEqual(startCalls, 0, "invalid start selectors must not call bridge");
      assertEqual(listCalls, 0, "invalid list selectors must not call bridge");
    },
  );

  await runCase(
    "filesystem async transfer preserves exact optional session selectors",
    async () => {
      const calls: unknown[] = [];
      const exactSessionId = "  会话::Case  ";
      const adapter = createAdapterWithFilesystemBridge({
        startTransfer: async (input: any) => {
          calls.push(input.sessionId);
          return {
            id: "transfer-exact-session",
            origin: input.origin,
            mode: "copy",
            sourceTerminalId: input.sourceTerminalId,
            sourceTerminalName: "Source",
            sourceMachineIdentity: "local://default",
            sourcePaths: input.sourcePaths,
            targetTerminalId: input.targetTerminalId,
            targetTerminalName: "Target",
            targetMachineIdentity: "ssh://target:22",
            targetDirPath: input.targetDirPath,
            itemNames: ["report.txt"],
            conflictStrategy: "error",
            status: "queued",
            bytesDone: 0,
            totalBytes: 0,
            transferredFiles: 0,
            totalFiles: 0,
            percent: 0,
            message: "queued",
            errorMessage: null,
            cancelRequested: false,
            createdAt: 1,
            updatedAt: 1,
          };
        },
        listTransfers: async (options: any) => {
          calls.push(options.sessionId);
          return [];
        },
      });

      await executeFilesystemMethod(adapter, "filesystem:startTransfer", {
        sourceTerminalId: "source-terminal",
        sourcePaths: ["/src/report.txt"],
        targetTerminalId: "target-terminal",
        targetDirPath: "/dst",
        sessionId: exactSessionId,
      });
      await executeFilesystemMethod(adapter, "filesystem:listTransfers", {
        sessionId: exactSessionId,
      });

      assertDeepEqual(
        calls,
        [exactSessionId, exactSessionId],
        "websocket adapter must preserve opaque session bytes",
      );
    },
  );

  await runCase(
    "filesystem cancelTransferTask RPC cancels async transfer tasks",
    async () => {
      const calls: unknown[] = [];
      const adapter = createAdapterWithFilesystemBridge({
        cancelTransferTask: async (transferId) => {
          calls.push({ method: "cancelTask", transferId });
          return null;
        },
      });

      await executeFilesystemMethod(adapter, "filesystem:cancelTransferTask", {
        transferId: "transfer-123",
      });

      assertDeepEqual(
        calls,
        [{ method: "cancelTask", transferId: "transfer-123" }],
        "cancelTransferTask websocket RPC should call the async task cancel bridge",
      );
    },
  );

  await runCase("empty session lists retain the UI revision boundary", async () => {
    const adapter = new WebSocketGatewayAdapter(
      {
        listSessionSummaries: () => [],
        getUiRevision: () => 42,
      } as any,
      {
        host: "127.0.0.1",
        port: 0,
        logger: {
          info: () => {},
          warn: () => {},
          error: () => {},
        },
      },
    );

    const result = await (adapter as any).executeRequest(
      { method: "session:list", params: {} },
      {},
    );
    assertDeepEqual(
      result,
      { sessions: [], uiRevision: 42 },
      "an empty list response still needs an authoritative replay boundary",
    );
  });

  await runCase(
    "models:setProfileEffort and models:setActiveProfile check their parameters (no role means main), " +
      "report a refused change as a bad request and any other bridge failure as an internal error",
    async () => {
      const logger = { info: () => {}, warn: () => {}, error: () => {} };
      const summary = {
        activeProfileId: "p",
        profiles: [
          {
            id: "p",
            name: "P",
            globalModelId: "m",
            kind: "global" as const,
            effort: "high" as const,
            effortOptions: ["low", "high"] as const,
          },
        ],
      };
      const calls: unknown[] = [];
      const adapter = new WebSocketGatewayAdapter({} as any, {
        host: "127.0.0.1",
        port: 0,
        logger,
        profileBridge: {
          getProfiles: () => summary,
          setActiveProfile: async (profileId) => {
            if (profileId === "gone") {
              throw new ModelSettingsChangeRefusedError("Unknown model profile: gone");
            }
            if (profileId === "p-broken") {
              throw new Error("The settings could not be written.");
            }
            return summary;
          },
          setProfileEffort: async (profileId, role, effort) => {
            calls.push([profileId, role, effort]);
            if (profileId === "p-plain") {
              throw new ModelSettingsChangeRefusedError(
                "Profile p-plain: the main model has no effort levels",
              );
            }
            if (profileId === "p-broken") {
              throw new Error("The settings could not be written.");
            }
            return summary;
          },
        },
      });
      const call = async (
        target: WebSocketGatewayAdapter,
        method: string,
        params: Record<string, unknown>,
      ): Promise<unknown> =>
        await (target as any).executeRequest({ method, params }, {});
      // what the client is sent: the request's error, as the adapter reports it
      const rpcError = async (
        fn: () => Promise<unknown>,
        code: string,
        message: string,
        label: string,
      ): Promise<void> => {
        let caught: any;
        try {
          await fn();
        } catch (error) {
          caught = normalizeRpcError(error);
        }
        assertEqual(caught?.code, code, `${label}: code`);
        assertEqual(caught?.message, message, `${label}: message`);
      };

      assertDeepEqual(
        await call(adapter, "models:setProfileEffort", { profileId: "p", effort: "high" }),
        summary,
        "the reply is the bridge's summary",
      );
      await call(adapter, "models:setProfileEffort", { profileId: "p", role: "action", effort: "off" });
      await call(adapter, "models:setProfileEffort", { profileId: "p", role: null, effort: "max" });
      assertDeepEqual(
        calls,
        [
          ["p", "main", "high"],
          ["p", "action", "off"],
          ["p", "main", "max"],
        ],
        "one bridge call each; no role means main",
      );

      const invalid: Array<[Record<string, unknown>, string]> = [
        [{ effort: "high" }, "profileId"],
        [{ profileId: "", effort: "high" }, "profileId"],
        [{ profileId: 7, effort: "high" }, "profileId"],
        [{ profileId: "p" }, "effort"],
        [{ profileId: "p", effort: "High" }, "effort"],
        [{ profileId: "p", effort: "bogus" }, "effort"],
        [{ profileId: "p", effort: 3 }, "effort"],
        [{ profileId: "p", effort: null }, "effort"],
        [{ profileId: "p", role: "Main", effort: "high" }, "role"],
        [{ profileId: "p", role: "global", effort: "high" }, "role"],
        [{ profileId: "p", role: 0, effort: "high" }, "role"],
        [{ profileId: "p", role: "", effort: "high" }, "role"],
      ];
      for (const [params, name] of invalid) {
        await rpcError(
          () => call(adapter, "models:setProfileEffort", params),
          "BAD_REQUEST",
          `Missing or invalid parameter: ${name}`,
          JSON.stringify(params),
        );
      }
      assertEqual(calls.length, 3, "no bridge call for invalid parameters");

      await rpcError(
        () => call(adapter, "models:setProfileEffort", { profileId: "p-plain", effort: "high" }),
        "BAD_REQUEST",
        "Profile p-plain: the main model has no effort levels",
        "a bridge refusal",
      );
      await rpcError(
        () => call(adapter, "models:setProfileEffort", { profileId: "p-broken", effort: "high" }),
        "INTERNAL_ERROR",
        "The settings could not be written.",
        "a bridge failure that is no refusal",
      );
      assertDeepEqual(
        await call(adapter, "models:setActiveProfile", { profileId: "p" }),
        summary,
        "a profile choice answers with the bridge's summary",
      );
      await rpcError(
        () => call(adapter, "models:setActiveProfile", { profileId: "gone" }),
        "BAD_REQUEST",
        "Unknown model profile: gone",
        "a refused profile choice",
      );
      await rpcError(
        () => call(adapter, "models:setActiveProfile", { profileId: "p-broken" }),
        "INTERNAL_ERROR",
        "The settings could not be written.",
        "a profile choice that failed otherwise",
      );

      const bare = new WebSocketGatewayAdapter({} as any, { host: "127.0.0.1", port: 0, logger });
      await rpcError(
        () => call(bare, "models:setProfileEffort", { profileId: "p", effort: "high" }),
        "METHOD_NOT_FOUND",
        "Model profile APIs are not available on this websocket gateway.",
        "no profile bridge",
      );
      // what a backend without the method (2.0.0) answers; the CLI turns it into its own message
      await rpcError(
        () => call(adapter, "models:probe", {}),
        "UNKNOWN_METHOD",
        "Unsupported websocket method: models:probe",
        "an unknown method",
      );
    },
  );

  await runCase(
    "settings:changeModels takes one parsed change, answers with what the bridge returns, " +
      "reports a refused change as a bad request and any other failure as an internal error",
    async () => {
      const logger = { info: () => {}, warn: () => {}, error: () => {} };
      const changes: unknown[] = [];
      const adapter = new WebSocketGatewayAdapter({} as any, {
        host: "127.0.0.1",
        port: 0,
        logger,
        settingsBridge: {
          changeModels: async (change) => {
            changes.push(change);
            if (change.type === "setActiveProfile" && change.id === "gone") {
              throw new ModelSettingsChangeRefusedError("Unknown model profile: gone");
            }
            if (change.type === "removeModel" && change.id === "broken") {
              throw new Error("The settings could not be written.");
            }
            return { stored: changes.length };
          },
        },
      });
      const call = async (
        target: WebSocketGatewayAdapter,
        params: Record<string, unknown>,
      ): Promise<unknown> =>
        await (target as any).executeRequest(
          { method: "settings:changeModels", params },
          {},
        );
      const rpcError = async (
        target: WebSocketGatewayAdapter,
        params: Record<string, unknown>,
        code: string,
        message: string,
        label: string,
      ): Promise<void> => {
        let caught: any;
        try {
          await call(target, params);
        } catch (error) {
          caught = normalizeRpcError(error);
        }
        assertEqual(caught?.code, code, `${label}: code`);
        assertEqual(caught?.message, message, `${label}: message`);
      };

      const model = { id: "m", name: "M", apiKey: "k" };
      assertDeepEqual(
        await call(adapter, { change: { type: "upsertModel", model, extra: 1 } }),
        { stored: 1 },
        "the reply is the bridge's answer",
      );
      await call(adapter, {
        change: { type: "setProfileEffort", profileId: "p", role: "thinking", effort: "low" },
      });
      assertDeepEqual(
        changes,
        [
          { type: "upsertModel", model },
          { type: "setProfileEffort", profileId: "p", role: "thinking", effort: "low" },
        ],
        "the bridge gets the parsed change only",
      );

      for (const params of [
        {},
        { change: null },
        { change: "upsertModel" },
        { change: { type: "replaceAll", models: {} } },
        { change: { type: "upsertProfile", profile: { id: "p" } } },
        { change: { type: "setProfileEffort", profileId: "p", role: "main", effort: "maximum" } },
      ]) {
        await rpcError(
          adapter,
          params,
          "BAD_REQUEST",
          "Missing or invalid parameter: change",
          JSON.stringify(params),
        );
      }
      assertEqual(changes.length, 2, "no bridge call for an invalid change");

      await rpcError(
        adapter,
        { change: { type: "setActiveProfile", id: "gone" } },
        "BAD_REQUEST",
        "Unknown model profile: gone",
        "a refused change",
      );
      await rpcError(
        adapter,
        { change: { type: "removeModel", id: "broken" } },
        "INTERNAL_ERROR",
        "The settings could not be written.",
        "a change that failed otherwise",
      );
      const bare = new WebSocketGatewayAdapter({} as any, { host: "127.0.0.1", port: 0, logger });
      await rpcError(
        bare,
        { change: { type: "setActiveProfile", id: "p" } },
        "METHOD_NOT_FOUND",
        "settings:changeModels is not available on this websocket gateway.",
        "no settings bridge",
      );
    },
  );

  await runCase(
    "settings:set answers with what the bridge returns, reports a patch with models as a bad request " +
      "and any other failure as an internal error",
    async () => {
      const logger = { info: () => {}, warn: () => {}, error: () => {} };
      const patches: unknown[] = [];
      const adapter = new WebSocketGatewayAdapter({} as any, {
        host: "127.0.0.1",
        port: 0,
        logger,
        settingsBridge: {
          setSettings: async (settings) => {
            patches.push(settings);
            // as AgentSettingProfileService.applySettingsPatch refuses it
            if (Object.prototype.hasOwnProperty.call(settings, "models")) {
              throw new ModelSettingsChangeRefusedError(SETTINGS_PATCH_MODELS_REFUSED);
            }
            if ((settings as { language?: unknown }).language === "broken") {
              throw new Error("The settings could not be written.");
            }
            return { stored: patches.length };
          },
        },
      });
      const failure = async (settings: Record<string, unknown>): Promise<any> => {
        try {
          await (adapter as any).executeRequest({ method: "settings:set", params: { settings } }, {});
        } catch (error) {
          return normalizeRpcError(error);
        }
        throw new Error(`settings:set ${JSON.stringify(settings)}: expected a failure`);
      };

      assertDeepEqual(
        await (adapter as any).executeRequest({ method: "settings:set", params: { settings: { language: "en" } } }, {}),
        { stored: 1 },
        "the reply is the bridge's answer",
      );
      const refused = await failure({ models: { items: [] } });
      assertEqual(refused.code, "BAD_REQUEST", "a patch with models: code");
      assertEqual(refused.message, SETTINGS_PATCH_MODELS_REFUSED, "a patch with models: message");
      const broken = await failure({ language: "broken" });
      assertEqual(broken.code, "INTERNAL_ERROR", "a failed write: code");
      assertEqual(broken.message, "The settings could not be written.", "a failed write: message");
    },
  );

  await runCase("a plain HTTP request is answered 426 Upgrade Required", async () => {
    const port = await freePort();
    const adapter = new WebSocketGatewayAdapter(recordingGateway().gateway, {
      host: "127.0.0.1",
      port,
      logger: quietLogger,
    });
    adapter.start();
    try {
      const answer = await withLimit(
        new Promise<{ status?: number; body: string }>((resolve, reject) => {
          const request = http.get({ host: "127.0.0.1", port, path: "/", agent: false }, (response) => {
            let body = "";
            response.setEncoding("utf8");
            response.on("data", (chunk) => (body += chunk));
            response.on("end", () => resolve({ status: response.statusCode, body }));
          });
          request.on("error", reject);
        }),
        3_000,
        "a plain HTTP request got no answer",
      );
      assertDeepEqual(answer, { status: 426, body: "Upgrade Required" }, "the answer");
    } finally {
      await adapter.stop();
    }
  });

  // Quitting the app waits on stop(), and a later launch waits for the quit: no connection may hold it.
  await runCase("stop() ends signed-in clients at once and tells the gateway they left", async () => {
    const port = await freePort();
    const { gateway, registered, unregistered } = recordingGateway();
    const adapter = new WebSocketGatewayAdapter(gateway, { host: "127.0.0.1", port, logger: quietLogger });
    adapter.start();
    const clients = [await openClient(port), await openClient(port)];
    try {
      for (const [index, client] of clients.entries()) {
        const reply = (await pingOnce(client, `stay-${index}`)) as { pong?: unknown };
        assertEqual(reply.pong, true, "the client is attached");
      }
      const clientsClosed = Promise.all(clients.map(closedSignal));
      await withLimit(adapter.stop(), 3_000, "stop() waited for the connected clients to leave");
      await withLimit(clientsClosed, 3_000, "the clients were not ended");
      assertDeepEqual([...unregistered].sort(), [...registered].sort(), "each ended client is unregistered");
      assertEqual(unregistered.length, 2, "both clients were unregistered");
      await assertRejects(() => openClient(port), /./, "the port is closed");
    } finally {
      for (const client of clients) client.terminate();
      await adapter.stop();
    }
  });

  await runCase("stop() ends a connection that never finishes its request", async () => {
    const port = await freePort();
    const adapter = new WebSocketGatewayAdapter(recordingGateway().gateway, {
      host: "127.0.0.1",
      port,
      logger: quietLogger,
    });
    adapter.start();
    const socket = net.connect(port, "127.0.0.1");
    socket.on("error", () => {});
    try {
      await withLimit(
        new Promise<void>((resolve) => socket.once("connect", () => resolve())),
        3_000,
        "no connection",
      );
      const socketClosed = closedSignal(socket);
      socket.write("GET / HTTP/1.1\r\nHost: gyshell\r\nUpgrade: websocket\r\n");
      await new Promise((resolve) => setTimeout(resolve, 100));
      await withLimit(adapter.stop(), 3_000, "stop() waited for a request that never ends");
      await withLimit(socketClosed, 3_000, "the connection was not ended");
    } finally {
      socket.destroy();
      await adapter.stop();
    }
  });

  await runCase("stop() ends a client still signing in, and that client is never attached", async () => {
    const port = await freePort();
    const { gateway, registered } = recordingGateway();
    let checkStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      checkStarted = resolve;
    });
    let finishCheck!: (valid: boolean) => void;
    const adapter = new WebSocketGatewayAdapter(gateway, {
      host: "127.0.0.1",
      port,
      logger: quietLogger,
      accessTokenAuth: {
        allowLocalhostWithoutToken: false,
        verifyToken: () =>
          new Promise<boolean>((resolve) => {
            finishCheck = resolve;
            checkStarted();
          }),
      },
    });
    adapter.start();
    const client = await openClient(port, { "x-access-token": "lab-token" });
    try {
      await withLimit(started, 3_000, "the token check did not start");
      const clientClosed = closedSignal(client);
      await withLimit(adapter.stop(), 3_000, "stop() waited for a client that is still signing in");
      await withLimit(clientClosed, 3_000, "the client was not ended");
      finishCheck(true);
      await new Promise((resolve) => setTimeout(resolve, 50));
      assertEqual(registered.length, 0, "a client whose check returns after the stop is not attached");
    } finally {
      client.terminate();
      await adapter.stop();
    }
  });

  await runCase("a sign-in check that returns after the stop ends its client, even one left open", async () => {
    const onConnection: Array<(...args: any[]) => void> = [];
    const server = {
      on: (event: string, listener: (...args: any[]) => void) => {
        if (event === "connection") onConnection.push(listener);
      },
      close: (callback?: (error?: Error) => void) => callback?.(),
    };
    const { gateway, registered } = recordingGateway();
    let finishCheck!: (valid: boolean) => void;
    const adapter = new WebSocketGatewayAdapter(gateway, {
      host: "127.0.0.1",
      port: 0,
      logger: quietLogger,
      serverFactory: () => server,
      accessTokenAuth: {
        allowLocalhostWithoutToken: false,
        verifyToken: () =>
          new Promise<boolean>((resolve) => {
            finishCheck = resolve;
          }),
      },
    });
    adapter.start();
    let ended = 0;
    const socket = { on: () => {}, send: () => {}, terminate: () => (ended += 1) };
    onConnection[0](socket, { socket: { remoteAddress: "127.0.0.1" }, headers: { "x-access-token": "lab-token" } });
    await adapter.stop();
    finishCheck(true);
    await new Promise((resolve) => setTimeout(resolve, 0));
    assertEqual(registered.length, 0, "not attached");
    assertEqual(ended, 1, "ended once its check returned");
  });
};

void run()
  .then(() => {
    console.log("All WebSocketGatewayAdapter extreme tests passed.");
  })
  .catch((error) => {
    console.error(error);
    process.exit(1);
  });
