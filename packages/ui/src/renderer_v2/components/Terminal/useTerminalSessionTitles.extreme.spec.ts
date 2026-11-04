import assert from "node:assert/strict";
import { loadHistoricalSessionTitles } from "./useTerminalSessionTitles";

type StartupState = { status: "idle" | "running" | "done" | "error" };

const NO_HANDLER =
  "Error invoking remote method 'session:list': Error: No handler registered for 'session:list'";

/**
 * Stand-in for the main process: like startElectronMain, `session:list` is registered by the
 * history startup task, and `historyMigration:waitUntilSettled` resolves when that task ends.
 */
const createMainProcess = (sessions: unknown = [
  { id: "s1", title: "First" },
  { id: "s2", title: "Second" },
  { id: "s3" },
  { title: "no id" },
  null,
]) => {
  let handlersRegistered = false;
  let settle!: (state: StartupState) => void;
  const settled = new Promise<StartupState>((resolve) => {
    settle = resolve;
  });
  const calls: string[] = [];
  const gyshell = {
    historyMigration: {
      waitUntilSettled: () => {
        calls.push("waitUntilSettled");
        return settled;
      },
    },
    agent: {
      listSessionSummaries: async () => {
        calls.push("session:list");
        if (!handlersRegistered) throw new Error(NO_HANDLER);
        return sessions;
      },
    } as { listSessionSummaries?: () => Promise<unknown> },
  };
  return {
    gyshell,
    calls,
    finishStartup: (state: StartupState = { status: "done" }) => {
      handlersRegistered = state.status !== "error";
      settle(state);
    },
  };
};

const install = (gyshell: unknown): void => {
  (globalThis as unknown as { window: unknown }).window = { gyshell };
};

const flush = () => new Promise<void>((resolve) => setImmediate(resolve));

const test = async (name: string, run: () => Promise<void>): Promise<void> => {
  await run();
  console.log(`PASS ${name}`);
};

const main = async (): Promise<void> => {
  await test("the stand-in reproduces the startup race: session:list before the startup task fails", async () => {
    const main = createMainProcess();
    install(main.gyshell);
    await assert.rejects(main.gyshell.agent.listSessionSummaries!(), { message: NO_HANDLER });
  });

  await test("titles load once the startup task has registered session:list, not before", async () => {
    const main = createMainProcess();
    install(main.gyshell);
    const pending = loadHistoricalSessionTitles();
    await flush();
    assert.deepEqual(main.calls, ["waitUntilSettled"]);
    main.finishStartup();
    assert.deepEqual(await pending, { s1: "First", s2: "Second" });
    assert.deepEqual(main.calls, ["waitUntilSettled", "session:list"]);
  });

  await test("a panel mounted after startup (a later mount or a detached window) loads at once", async () => {
    const main = createMainProcess();
    install(main.gyshell);
    main.finishStartup();
    assert.deepEqual(await loadHistoricalSessionTitles(), { s1: "First", s2: "Second" });
  });

  await test("a failed startup loads nothing and does not call session:list", async () => {
    const main = createMainProcess();
    install(main.gyshell);
    const pending = loadHistoricalSessionTitles();
    main.finishStartup({ status: "error" });
    assert.equal(await pending, null);
    assert.deepEqual(main.calls, ["waitUntilSettled"]);
  });

  await test("without listSessionSummaries nothing is awaited or loaded", async () => {
    const main = createMainProcess();
    delete main.gyshell.agent.listSessionSummaries;
    install(main.gyshell);
    assert.equal(await loadHistoricalSessionTitles(), null);
    assert.deepEqual(main.calls, []);
  });

  await test("a reply that is not a list loads nothing", async () => {
    const main = createMainProcess({ sessions: [] });
    install(main.gyshell);
    main.finishStartup();
    assert.equal(await loadHistoricalSessionTitles(), null);
  });
};

main().then(
  () => {
    console.log("All terminal session title loading tests passed.");
  },
  (error) => {
    console.error(error);
    process.exit(1);
  },
);
