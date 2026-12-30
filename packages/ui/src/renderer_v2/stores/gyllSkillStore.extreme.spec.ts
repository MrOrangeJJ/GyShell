import assert from "node:assert/strict";
import { GyllSkillStore, type GyllSkillState } from "./GyllSkillStore";

const runCase = async (name: string, fn: () => Promise<void>): Promise<void> => {
  await fn();
  console.log(`PASS ${name}`);
};
const stateOf = (status: GyllSkillState["status"], shouldOffer: boolean): GyllSkillState => ({
  status,
  version: "3.2.0",
  path: "/home/me/.agents/skills/gyll",
  isCommandMissing: false,
  shouldOffer,
});

/** How often the skills of GyShell's own agent were read again. */
let reloads = 0;

/** The main process: what it answers next, and what it was asked. */
const createMain = (state: GyllSkillState) => {
  const main = {
    state,
    installFails: "",
    hold: undefined as Promise<void> | undefined,
    calls: [] as string[],
  };
  (globalThis as any).window = {
    gyshell: {
      gyllSkill: {
        getState: async () => main.state,
        install: async () => {
          main.calls.push("install");
          await main.hold;
          if (main.installFails) return { state: main.state, error: main.installFails };
          main.state = stateOf("current", false);
          return { state: main.state };
        },
        declineOffer: async () => {
          main.calls.push("decline");
        },
      },
    },
  };
  return main;
};

await runCase("it asks only when there is something to ask", async () => {
  for (const shouldOffer of [true, false]) {
    createMain(stateOf("outdated", shouldOffer));
    const store = new GyllSkillStore(() => (reloads += 1));
    await store.offer();
    assert.equal(store.isOffered, shouldOffer);
    assert.equal(store.state?.status, "outdated", "the settings show it either way");
  }
});

await runCase("installing ends the question, and one press is one installation", async () => {
  const main = createMain(stateOf("missing", true));
  const store = new GyllSkillStore(() => (reloads += 1));
  await store.offer();
  let release = (): void => undefined;
  main.hold = new Promise((resolve) => (release = resolve));
  const installing = [store.install(), store.install()];
  assert.equal(store.isInstalling, true);
  assert.equal(store.isOffered, true, "until it is done");
  release();
  await Promise.all(installing);
  assert.deepEqual(main.calls, ["install"]);
  assert.equal(reloads, 1);
  assert.deepEqual([store.isInstalling, store.isOffered, store.state?.status], [false, false, "current"]);
});

await runCase("a failure is said, can be tried again, and is gone with the answer", async () => {
  const main = createMain(stateOf("missing", true));
  const store = new GyllSkillStore(() => (reloads += 1));
  await store.offer();
  main.installFails = "no space left";
  await store.install();
  assert.deepEqual([store.error, store.isOffered, store.isInstalling], ["no space left", true, false]);
  await store.decline();
  assert.deepEqual([store.error, store.isOffered, main.calls.at(-1)], ["", false, "decline"]);
  assert.equal(reloads, 2, "some of it may have been written");
  await store.install();
  await store.load();
  assert.equal(store.error, "", "it is about the last attempt, not about what is there now");
  main.installFails = "";
  await store.install();
  assert.deepEqual([store.error, store.state?.status], ["", "current"]);
});

await runCase("the question ends when the skill is there, whatever else went wrong", async () => {
  const main = createMain(stateOf("outdated", true));
  const store = new GyllSkillStore(() => (reloads += 1));
  await store.offer();
  main.state = stateOf("current", false);
  main.installFails = "the old skill could not be removed";
  await store.install();
  assert.deepEqual([store.isOffered, store.error], [false, "the old skill could not be removed"]);
});

await runCase("closed without an answer it is not remembered", async () => {
  const main = createMain(stateOf("missing", true));
  const store = new GyllSkillStore(() => (reloads += 1));
  await store.offer();
  store.close();
  assert.equal(store.isOffered, false);
  assert.deepEqual(main.calls, []);
});

await runCase("a main process that does not answer leaves the window alone", async () => {
  (globalThis as any).window = {
    gyshell: {
      gyllSkill: {
        getState: async () => {
          throw new Error("gone");
        },
        install: async () => {
          throw new Error("gone");
        },
      },
    },
  };
  const { error: log } = console;
  console.error = () => undefined;
  try {
    const store = new GyllSkillStore(() => (reloads += 1));
    await store.offer();
    assert.deepEqual([store.state, store.isOffered], [null, false]);
    await store.install();
    assert.match(store.error, /gone/);
    assert.equal(store.isInstalling, false);
  } finally {
    console.error = log;
  }
});

console.log("All gyll skill store tests passed.");
