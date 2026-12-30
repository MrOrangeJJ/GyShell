import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { GyllSkillService } from "./GyllSkillService";

const skillText = (name: string, version?: string): string =>
  `---\nname: ${name}\n${version ? `metadata:\n  version: "${version}"\n` : ""}---\n`;

const runCase = async (
  name: string,
  fn: (at: {
    folder: string;
    put: (version?: string, name?: string) => void;
    start: (appVersion: string, skillVersion: string) => GyllSkillService;
  }) => Promise<void>,
): Promise<void> => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "gyll-skill-service-"));
  const folder = path.join(home, "skills");
  // what a user setting is kept in: one start of the app after another
  let settings: ReturnType<
    ConstructorParameters<typeof GyllSkillService>[0]["getSettings"]
  > = {};
  try {
    await fn({
      folder,
      put: (version, skillName = "gyll") => {
        fs.mkdirSync(path.join(folder, skillName), { recursive: true });
        fs.writeFileSync(
          path.join(folder, skillName, "SKILL.md"),
          skillText(skillName, version),
        );
      },
      start: (appVersion, skillVersion) =>
        new GyllSkillService(
          {
            getSettings: () => settings,
            setSettings: (patch) => {
              settings = { ...settings, ...patch };
            },
          },
          appVersion,
          async () => ({ "SKILL.md": skillText("gyll", skillVersion) }),
          {
            ready: Promise.resolve(),
            isCommandMissing: () => appVersion === "3.2.0",
            installCommand: async () => undefined,
          },
          folder,
        ),
    });
    console.log(`PASS ${name}`);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
};

await runCase("without the skill it is offered with every version until it is there", async ({ folder, start }) => {
  const first = start("3.2.0", "3.2.0");
  assert.deepEqual(await first.getState(), {
    status: "missing",
    version: "3.2.0",
    installedVersion: undefined,
    path: path.join(folder, "gyll"),
    isCommandMissing: true,
    shouldOffer: true,
  });
  assert.equal((await start("3.2.0", "3.2.0").getState()).shouldOffer, true, "closed without an answer");
  await first.declineOffer();
  assert.equal((await start("3.2.0", "3.2.0").getState()).shouldOffer, false);
  assert.equal((await start("3.3.0", "3.2.0").getState()).shouldOffer, true, "the next GyShell");

  const installed = await start("3.3.0", "3.2.0").install();
  assert.equal(installed.error, undefined);
  assert.deepEqual(
    [installed.state.status, installed.state.installedVersion, installed.state.shouldOffer],
    ["current", "3.2.0", false],
  );
  assert.equal((await start("3.4.0", "3.2.0").getState()).shouldOffer, false, "a GyShell with the same skill");
});

await runCase("an older skill is offered once with each new one", async ({ put, start }) => {
  put("3.9.0");
  const state = await start("3.10.0", "3.10.0").getState();
  assert.deepEqual([state.status, state.installedVersion, state.shouldOffer], ["outdated", "3.9.0", true]);
  await start("3.10.0", "3.10.0").declineOffer();
  assert.equal((await start("3.11.0", "3.10.0").getState()).shouldOffer, false, "this GyShell brings no other skill");
  assert.equal((await start("3.12.0", "3.12.0").getState()).shouldOffer, true);
  assert.equal((await start("3.12.0", "3.12.0").install()).state.installedVersion, "3.12.0");
});

await runCase("one from before there were versions is an older one", async ({ put, start }) => {
  put();
  const state = await start("3.2.0", "3.2.0").getState();
  assert.deepEqual([state.status, state.installedVersion, state.shouldOffer], ["outdated", undefined, true]);
});

await runCase("so is the skill of the gyll before 3.2, also beside a new one", async ({ folder, put, start }) => {
  for (const beside of [false, true]) {
    if (beside) put("3.2.0");
    put(undefined, "gyll-gyshell-control");
    const state = await start("3.2.0", "3.2.0").getState();
    assert.deepEqual([state.status, state.installedVersion, state.shouldOffer], ["outdated", undefined, true]);
    const installed = await start("3.2.0", "3.2.0").install();
    assert.deepEqual([installed.error, installed.state.status], [undefined, "current"]);
    assert.deepEqual(fs.readdirSync(folder), ["gyll"]);
  }
});

await runCase("an old skill that cannot be removed is said, and still counts", async ({ folder, put, start }) => {
  if (process.platform === "win32" || process.getuid?.() === 0) return;
  put(undefined, "gyll-gyshell-control");
  const old = path.join(folder, "gyll-gyshell-control");
  fs.chmodSync(old, 0o500);
  const { state, error } = await start("3.2.0", "3.2.0").install();
  fs.chmodSync(old, 0o700);
  assert.match(error!, /old skill could not be removed.*gyll-gyshell-control/);
  assert.deepEqual([state.status, state.shouldOffer], ["outdated", true]);
});

await runCase("a newer skill than this GyShell's is left as it is", async ({ folder, put, start }) => {
  put("4.0.0");
  const state = await start("3.2.0", "3.2.0").getState();
  assert.deepEqual([state.status, state.installedVersion, state.shouldOffer], ["current", "4.0.0", false]);
  // with the skill of the previous gyll beside it, there is something to do, but nothing to write
  put(undefined, "gyll-gyshell-control");
  assert.equal((await start("3.2.0", "3.2.0").getState()).status, "outdated");
  const installed = await start("3.2.0", "3.2.0").install();
  assert.deepEqual([installed.error, installed.state.status, installed.state.installedVersion], [undefined, "current", "4.0.0"]);
  assert.deepEqual(fs.readdirSync(folder), ["gyll"]);
});

await runCase("with nothing due it is a repair", async ({ folder, put, start }) => {
  put("3.2.0");
  fs.writeFileSync(path.join(folder, "gyll", "stray.md"), "");
  assert.equal((await start("3.2.0", "3.2.0").install()).state.status, "current");
  assert.deepEqual(fs.readdirSync(path.join(folder, "gyll")), ["SKILL.md"]);
});

await runCase("what is in the way is said, and the offer stays open", async ({ folder, start }) => {
  fs.mkdirSync(path.join(folder, "gyll"), { recursive: true });
  const { state, error } = await start("3.2.0", "3.2.0").install();
  assert.match(error!, /is not the skill of gyll; nothing was written/);
  assert.deepEqual([state.status, state.shouldOffer], ["missing", true]);
});

await runCase("the app writes to the common folder alone, also where Claude Code is used", async ({ folder }) => {
  const home = path.dirname(folder);
  fs.mkdirSync(path.join(home, ".claude", "skills"), { recursive: true });
  const { HOME, USERPROFILE } = process.env;
  Object.assign(process.env, { HOME: home, USERPROFILE: home });
  try {
    const { state, error } = await new GyllSkillService(
      { getSettings: () => ({}), setSettings: () => undefined },
      "3.2.0",
      async () => ({ "SKILL.md": skillText("gyll", "3.2.0") }),
      { ready: Promise.resolve(), isCommandMissing: () => false, installCommand: async () => undefined },
    ).install();
    assert.deepEqual([error, state.status, state.path], [undefined, "current", path.join(home, ".agents", "skills", "gyll")]);
  } finally {
    for (const [name, value] of Object.entries({ HOME, USERPROFILE })) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
  assert.ok(fs.existsSync(path.join(home, ".agents", "skills", "gyll", "SKILL.md")));
  assert.deepEqual(fs.readdirSync(path.join(home, ".claude", "skills")), []);
});

await runCase("nothing is said while the user is being asked about the command", async ({ folder }) => {
  let answer = (): void => undefined;
  const service = new GyllSkillService(
    { getSettings: () => ({}), setSettings: () => undefined },
    "3.2.0",
    async () => ({ "SKILL.md": skillText("gyll", "3.2.0") }),
    { ready: new Promise((resolve) => (answer = resolve)), isCommandMissing: () => false, installCommand: async () => undefined },
    folder,
  );
  let isKnown = false;
  const state = service.getState().then(() => (isKnown = true));
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(isKnown, false);
  answer();
  await state;
});

console.log("All gyll skill service tests passed.");
