import assert from "node:assert/strict";
import { createQuitShutdown, type QuitStep } from "./quitShutdown";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

// A case that never settles must fail: otherwise the event loop drains and the process exits 0 mid-spec.
const CASE_TIMEOUT_MS = 10_000;

const runCase = async (name: string, body: () => Promise<void>) => {
  let timer: NodeJS.Timeout | undefined;
  const hang = new Promise<never>((_resolve, reject) => {
    const failure = new Error(`${name}: did not settle within ${CASE_TIMEOUT_MS} ms`);
    timer = setTimeout(() => reject(failure), CASE_TIMEOUT_MS);
  });
  try {
    await Promise.race([body(), hang]);
  } finally {
    clearTimeout(timer);
  }
  console.log(`PASS ${name}`);
};

const run = async () => {
  await runCase("the steps run once and in order, however many times quitting asks", async () => {
    const done: string[] = [];
    let listed = 0;
    const shutdown = createQuitShutdown(
      () => {
        listed += 1;
        return [
          { name: "first", run: () => void done.push("first") },
          { name: "second", run: async () => {
            await sleep(5);
            done.push("second");
          } },
        ];
      },
      { limitMs: 1_000, log: () => {} },
    );
    assert.equal(shutdown.finished, false);
    const a = shutdown.run();
    const b = shutdown.run();
    assert.equal(a, b, "one run");
    assert.equal(shutdown.finished, false, "not finished while a step runs");
    await a;
    await shutdown.run();
    assert.equal(shutdown.finished, true);
    assert.deepEqual(done, ["first", "second"]);
    assert.equal(listed, 1);
  });

  await runCase("a step that fails is logged and the next step still runs", async () => {
    const done: string[] = [];
    const logged: unknown[][] = [];
    const thrown = new Error("sync failure");
    const rejected = new Error("async failure");
    const steps: QuitStep[] = [
      { name: "throw at once", run: () => {
        throw thrown;
      } },
      { name: "reject later", run: async () => {
        await sleep(1);
        throw rejected;
      } },
      { name: "last", run: () => void done.push("last") },
    ];
    const shutdown = createQuitShutdown(() => steps, { limitMs: 1_000, log: (...args) => logged.push(args) });
    await shutdown.run();
    assert.deepEqual(done, ["last"]);
    assert.deepEqual(logged, [
      ["[Main] Failed to throw at once:", thrown],
      ["[Main] Failed to reject later:", rejected],
    ]);
  });

  await runCase("a step that never ends is left after the limit, and the next step still runs", async () => {
    const done: string[] = [];
    const logged: unknown[][] = [];
    const shutdown = createQuitShutdown(
      () => [
        { name: "stop a server that never closes", run: () => new Promise<void>(() => {}) },
        { name: "last", run: () => void done.push("last") },
      ],
      { limitMs: 50, log: (...args) => logged.push(args) },
    );
    const started = Date.now();
    await shutdown.run();
    const took = Date.now() - started;
    assert.ok(took >= 45 && took < 1_000, `took ${took} ms`);
    assert.deepEqual(done, ["last"]);
    assert.equal(logged.length, 1);
    assert.match(String(logged[0][0]), /stop a server that never closes \(still running after 50 ms\)/);
    assert.equal(shutdown.finished, true);
  });

  await runCase("steps that end in time leave no timer behind", async () => {
    const logged: unknown[][] = [];
    const shutdown = createQuitShutdown(
      () => [{ name: "quick", run: async () => {} }],
      { limitMs: 30, log: (...args) => logged.push(args) },
    );
    await shutdown.run();
    await sleep(60);
    assert.deepEqual(logged, [], "no late message once the step ended");
  });

  await runCase("steps that cannot be listed are logged, and the run still ends", async () => {
    const logged: unknown[][] = [];
    const broken = new Error("no services");
    const shutdown = createQuitShutdown(
      () => {
        throw broken;
      },
      { limitMs: 1_000, log: (...args) => logged.push(args) },
    );
    await shutdown.run();
    assert.equal(shutdown.finished, true);
    assert.deepEqual(logged, [["[Main] Failed to list the quit steps:", broken]]);
  });
};

void run()
  .then(() => {
    console.log("All quitShutdown extreme tests passed.");
  })
  .catch((error) => {
    console.error(error);
    process.exit(1);
  });
