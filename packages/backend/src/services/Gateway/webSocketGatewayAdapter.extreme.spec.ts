import { WebSocketGatewayAdapter } from "./WebSocketGatewayAdapter";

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
    "models:setProfileEffort checks its parameters, defaults the role to main and reports bridge errors as bad requests",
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
          setActiveProfile: async () => summary,
          setProfileEffort: async (profileId, role, effort) => {
            calls.push([profileId, role, effort]);
            if (profileId === "p-plain") {
              throw new Error("Profile p-plain: the main model has no effort levels");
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
          caught = error;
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
};

void run()
  .then(() => {
    console.log("All WebSocketGatewayAdapter extreme tests passed.");
  })
  .catch((error) => {
    console.error(error);
    process.exit(1);
  });
