import assert from "node:assert/strict";
import {
  createWebSocketGatewayBridges,
  type WebSocketGatewayBridgeServices,
} from "../../../backend/src/services/Gateway/webSocketBridges";
import { WebSocketGatewayAdapter } from "../../../backend/src/services/Gateway/WebSocketGatewayAdapter";
import { createTerminalIpcHandlers } from "./ipcHandlers/terminalIpcHandlers";
import type { ElectronGatewayIpcServices } from "./ipcHandlers/services";
import type { TerminalIpcRequests } from "./ipcContract/terminalIpc";

/** The same terminal service behind both surfaces: where they differ on purpose, and where they must not. */

const runCase = async (
  name: string,
  fn: () => Promise<void> | void,
): Promise<void> => {
  await fn();
  console.log(`PASS ${name}`);
};

const createSurfaces = (openTabs: string[]) => {
  const calls: unknown[][] = [];
  const tabs = new Map(
    openTabs.map((id) => [
      id,
      {
        id,
        title: id,
        type: "ssh",
        cols: 80,
        rows: 24,
        runtimeState: "ready",
        remoteOs: "unix",
        systemInfo: { hostname: "h" },
      },
    ]),
  );
  const record =
    (method: string, answer?: (...args: any[]) => unknown) =>
    (...args: unknown[]) => {
      calls.push([method, ...args]);
      return answer?.(...args);
    };
  const terminalService = {
    getDisplayTerminals: () => [...tabs.values()],
    getTerminalById: (id: string) => tabs.get(id),
    getMonitorIdentity: (id: string) => `ssh://${id}`,
    getBufferDelta: () => "delta",
    getCurrentOffset: () => 9,
    getRenderMetadata: () => ({ remoteOs: "unix" }),
    getTerminalActivities: () => [],
    createTerminal: record("createTerminal", async (config) => ({
      id: config.id,
    })),
    write: record("write"),
    resize: record("resize"),
    kill: record("kill"),
    setSelection: record("setSelection"),
  };
  const handlers = createTerminalIpcHandlers({
    terminalService,
    terminalCommandDraftService: {},
  } as unknown as ElectronGatewayIpcServices).requests;
  const adapter = new WebSocketGatewayAdapter({} as any, {
    host: "127.0.0.1",
    port: 0,
    ...createWebSocketGatewayBridges({
      terminalService,
    } as unknown as WebSocketGatewayBridgeServices),
  });
  return {
    calls,
    window: async <Channel extends keyof TerminalIpcRequests>(
      channel: Channel,
      ...args: Parameters<TerminalIpcRequests[Channel]>
    ): Promise<any> => await (handlers[channel] as any)({}, ...args),
    remote: async (
      method: string,
      params: Record<string, unknown> = {},
    ): Promise<any> =>
      await (adapter as any).executeRequest({ method, params }, {}),
  };
};

const run = async (): Promise<void> => {
  await runCase(
    "terminal:list: the same summary, and two fields more for a window",
    async () => {
      const { window, remote } = createSurfaces(["a", "b"]);
      const [windowTab] = (await window("terminal:list")).terminals;
      const [remoteTab] = (await remote("terminal:list")).terminals;
      const { remoteOs, systemInfo, ...shared } = windowTab;
      assert.deepEqual(remoteTab, shared);
      assert.equal(remoteTab.monitorIdentity, "ssh://a");
      assert.equal(remoteOs, "unix");
      assert.deepEqual(systemInfo, { hostname: "h" });
    },
  );

  await runCase(
    "closing the last tab: a window may, a remote client may not",
    async () => {
      const { calls, window, remote } = createSurfaces(["last"]);
      await assert.rejects(
        remote("terminal:kill", { terminalId: "last" }),
        /Cannot close the last terminal tab\./,
      );
      assert.deepEqual(calls, []);
      assert.equal(await window("terminal:kill", "last"), undefined);
      assert.deepEqual(calls, [["kill", "last"]]);
    },
  );

  await runCase(
    "a terminal that is not open: a window's request goes through, a remote client's is refused",
    async () => {
      const { calls, window, remote } = createSurfaces(["a", "b"]);
      await window("terminal:resize", "soon", 80, 24);
      assert.deepEqual(calls.splice(0), [["resize", "soon", 80, 24]]);
      await assert.rejects(
        remote("terminal:resize", { terminalId: "soon", cols: 80, rows: 24 }),
        /Terminal "soon" not found\./,
      );
      assert.deepEqual(calls, []);
    },
  );

  await runCase(
    "an operation without a result answers a window nothing and a remote client { ok: true }",
    async () => {
      const { calls, window, remote } = createSurfaces(["a", "b"]);
      assert.equal(await window("terminal:write", "a", "x"), undefined);
      assert.deepEqual(
        await remote("terminal:write", { terminalId: "a", data: "x" }),
        { ok: true },
      );
      assert.deepEqual(calls[0], calls[1], "the terminal gets the same");
    },
  );

  await runCase(
    "creating a tab: a window's config is used as it is, a remote client's is completed",
    async () => {
      const { calls, window, remote } = createSurfaces(["a"]);
      const config = {
        type: "local",
        id: "w",
        title: "W",
        cols: 1,
        rows: 1,
      } as const;
      assert.deepEqual(await window("terminal:createTab", config), { id: "w" });
      assert.equal(calls[0][1], config);
      const created = await remote("terminal:createTab", {
        config: { type: "local" },
      });
      const completed = calls[1][1] as Record<string, unknown>;
      assert.equal(created.id, completed.id);
      for (const field of ["id", "title", "cols", "rows"])
        assert.ok(completed[field], field);
    },
  );

  await runCase("reading output is the same on both", async () => {
    const { window, remote } = createSurfaces(["a"]);
    assert.deepEqual(
      await remote("terminal:getBufferDelta", {
        terminalId: "a",
        fromOffset: 0,
      }),
      await window("terminal:getBufferDelta", "a", 0),
    );
  });
};

run()
  .then(() => console.log("All gateway surface extreme tests passed."))
  .catch((error) => {
    console.error(error);
    process.exit(1);
  });
