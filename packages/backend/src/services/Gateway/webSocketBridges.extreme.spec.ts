import assert from "node:assert/strict";
import {
  createWebSocketGatewayBridges,
  type WebSocketGatewayBridgeServices,
} from "./webSocketBridges";

const runCase = async (
  name: string,
  fn: () => Promise<void> | void,
): Promise<void> => {
  await fn();
  console.log(`PASS ${name}`);
};

type Call = [method: string, ...args: unknown[]];

/** Services that record every call; `answers` overrides what a method returns. */
const recordingServices = (
  answers: Record<string, (...args: any[]) => unknown> = {},
) => {
  const calls: Call[] = [];
  const broadcasts: string[] = [];
  const service = (): any =>
    new Proxy(
      {},
      {
        get:
          (_target, method: string) =>
          (...args: unknown[]) => {
            if (method === "broadcastRaw") {
              broadcasts.push(String(args[0]));
              return undefined;
            }
            if (method === "getSettings") return {};
            calls.push([method, ...args]);
            return answers[method]?.(...args);
          },
      },
    );
  const services = new Proxy({} as WebSocketGatewayBridgeServices, {
    get: () => service(),
  });
  return {
    bridges: createWebSocketGatewayBridges(services),
    calls,
    broadcasts,
  };
};

const tab = (id: string) => ({
  id,
  ptyId: "pty",
  title: `Tab ${id}`,
  type: "ssh",
  cols: 80,
  rows: 24,
  runtimeState: "ready",
  remoteOs: "unix",
});

const agentSettingResult = {
  settings: {},
  commandPolicyLists: {},
  mcpTools: [],
  builtInTools: [],
  skills: [],
  memory: {},
};
const confirmation = {
  kind: "experimental_tool_confirmation_required",
  experimentalToolNames: ["x"],
};

const run = async (): Promise<void> => {
  await runCase(
    "terminal:list tells the monitor identity in both runtimes, and nothing private",
    () => {
      const { bridges } = recordingServices({
        getDisplayTerminals: () => [tab("a"), tab("b")],
        getMonitorIdentity: (id) => (id === "a" ? "ssh://me@host:22" : null),
      });
      const [first, second] = bridges.terminalBridge.listTerminals();
      assert.deepEqual(first, {
        id: "a",
        title: "Tab a",
        type: "ssh",
        cols: 80,
        rows: 24,
        runtimeState: "ready",
        lastExitCode: undefined,
        connectionStatus: undefined,
        monitorIdentity: "ssh://me@host:22",
      });
      assert.equal(
        (second as { monitorIdentity?: string }).monitorIdentity,
        undefined,
      );
    },
  );

  await runCase(
    "a remote client reaches only an open terminal, by its exact id",
    async () => {
      const { bridges, calls } = recordingServices({
        getTerminalById: (id) => (id === "open" ? tab("open") : undefined),
        getDisplayTerminals: () => [tab("open"), tab("other")],
        getRenderMetadata: () => ({}),
      });
      const terminal = bridges.terminalBridge;
      const operations: Array<[string, (id: string) => unknown]> = [
        ["write", (id) => terminal.write(id, "x")],
        ["writePaths", (id) => terminal.writePaths(id, ["/x"])],
        ["resize", (id) => terminal.resize(id, 80, 24)],
        ["kill", (id) => terminal.kill(id)],
        ["setSelection", (id) => terminal.setSelection(id, "x")],
        ["getBufferDelta", (id) => terminal.getBufferDelta(id, 0)],
        ["getTerminalActivities", (id) => terminal.getActivities(id)],
      ];
      for (const [method, call] of operations) {
        for (const id of ["gone", " open", "OPEN", "__proto__"]) {
          calls.length = 0;
          await assert.rejects(
            async () => await call(id),
            /^Error: Terminal ".*" not found\.$/,
            method,
          );
          assert.deepEqual(
            calls,
            [["getTerminalById", id]],
            `${method} ${id}: nothing else is called`,
          );
        }
        calls.length = 0;
        await call("open");
        assert.ok(
          calls.some(([called, id]) => called === method && id === "open"),
          `${method} reaches an open terminal`,
        );
      }
    },
  );

  await runCase("a remote client cannot close the last tab", async () => {
    const { bridges, calls } = recordingServices({
      getTerminalById: () => tab("last"),
      getDisplayTerminals: () => [tab("last")],
    });
    await assert.rejects(
      async () => await bridges.terminalBridge.kill("last"),
      /Cannot close the last terminal tab\./,
    );
    assert.equal(
      calls.some(([method]) => method === "kill"),
      false,
    );
  });

  await runCase(
    "a remote client's transfer is not given the windows' peer-direct route",
    async () => {
      const { bridges, calls } = recordingServices();
      const input = {
        origin: "user" as const,
        sourceTerminalId: "a",
        sourcePaths: ["/x"],
        targetTerminalId: "b",
        targetDirPath: "/",
      };
      await bridges.filesystemBridge.startTransfer(input);
      assert.deepEqual(
        calls,
        [["startTransfer", input]],
        "one argument: no transfer options",
      );
    },
  );

  await runCase(
    "a remote client cannot change the WebSocket gateway itself",
    async () => {
      const { bridges, calls } = recordingServices();
      await assert.rejects(
        async () =>
          await bridges.settingsBridge.setSettings({
            language: "en",
            gateway: { ws: { access: "internet" } },
          }),
        /settings\.gateway\.ws is not configurable via websocket RPC\./,
      );
      assert.deepEqual(
        calls,
        [],
        "the rest of the patch is not applied either",
      );
      await bridges.settingsBridge.setSettings({
        gateway: { mobileWeb: { port: 1 } },
      });
      assert.equal(calls[0][0], "applySettingsPatch");
    },
  );

  await runCase(
    "what a remote client changed is told to every window and client; what waits for a confirmation is not",
    async () => {
      const all = [
        "settings:updated",
        "settings:commandPolicyListsUpdated",
        "tools:mcpUpdated",
        "tools:builtInUpdated",
        "skills:updated",
        "memory:updated",
      ];
      for (const [answer, toldByApply, toldByTool] of [
        [agentSettingResult, all, ["tools:builtInUpdated"]],
        [confirmation, [], []],
      ] as const) {
        const { bridges, broadcasts } = recordingServices({
          apply: async () => answer,
          setBuiltInToolEnabled: async () => answer,
        });
        assert.equal(await bridges.agentSettingsBridge.apply("p", []), answer);
        assert.deepEqual(broadcasts.splice(0), toldByApply);
        assert.equal(
          await bridges.toolsBridge.setBuiltInEnabled("x", true, []),
          answer,
        );
        assert.deepEqual(broadcasts.splice(0), toldByTool);
      }
      const { bridges, broadcasts } = recordingServices({
        saveCurrent: async () => agentSettingResult,
        overwrite: async () => agentSettingResult,
        delete: async () => agentSettingResult,
      });
      for (const change of [
        () => bridges.agentSettingsBridge.saveCurrent(),
        () => bridges.agentSettingsBridge.overwrite("p"),
        () => bridges.agentSettingsBridge.delete("p"),
      ]) {
        await change();
        assert.deepEqual(broadcasts.splice(0), all);
      }
      await bridges.skillBridge.setSkillEnabled("s", false);
      await bridges.memoryBridge.setContent("m");
      assert.deepEqual(broadcasts, ["skills:updated", "memory:updated"]);
    },
  );
};

run()
  .then(() => console.log("All WebSocket gateway bridge extreme tests passed."))
  .catch((error) => {
    console.error(error);
    process.exit(1);
  });
