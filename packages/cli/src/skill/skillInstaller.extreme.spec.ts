import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import fsPromises from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { skillFiles } from "./skillFiles";
import {
  inspectSkill,
  installSkill,
  MAIN_FILE,
  readSkillFacts,
  removeReplacedSkill,
  SkillFolderTakenError,
} from "./skillInstaller";

const runCase = async (
  name: string,
  fn: (home: string) => Promise<void>,
): Promise<void> => {
  const home = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), "gyll-skill-")),
  );
  try {
    await fn(home);
    console.log(`PASS ${name}`);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
};

const write = (file: string, text: string): void => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
};
const skillText = (name: string, version?: string): string =>
  `---\nname: ${name}\n${version ? `metadata:\n  version: "${version}"\n` : ""}---\n\n# Text\n`;
const FILES = {
  [MAIN_FILE]: skillText("gyll", "2.0.0"),
  "references/files.md": "files",
};

await runCase("a change of the skill gets a version of its own", async () => {
  const files = await skillFiles();
  const { name, version } = readSkillFacts(files[MAIN_FILE]);
  const digest = createHash("sha256")
    .update(JSON.stringify(Object.entries(files).sort()).replace(/\\r/g, ""))
    .digest("hex")
    .slice(0, 16);
  assert.deepEqual(
    { name, version, digest },
    { name: "gyll", version: "3.2.0", digest: "95c8bf36134b4640" },
    "The text of the skill has changed. If the version in its SKILL.md is released already, set it to the version of GyShell the change comes with: it is what makes GyShell offer the update. Then put the new version and digest here.",
  );
});

await runCase("the version is read from the metadata alone", async () => {
  const read = (head: string) =>
    readSkillFacts(`---\n${head}\n---\nversion: 9\n`).version;
  assert.equal(read('name: gyll\nmetadata:\n  version: "1.2.3"'), "1.2.3");
  assert.equal(read("metadata:\n  author: x\n  version: 1.2.3"), "1.2.3");
  assert.equal(
    readSkillFacts('---\r\nmetadata:\r\n  version: "1.2.3"\r\n---\r\n').version,
    "1.2.3",
  );
  assert.equal(read("name: gyll\nversion: 1.2.3"), undefined);
  assert.equal(read("metadata:\n  author: x\nother:\n  version: 1"), undefined);
  assert.equal(readSkillFacts("no front matter").version, undefined);
});

await runCase("what is installed, with and without a version", async (home) => {
  const target = path.join(home, "gyll");
  const old = path.join(home, "gyll-gyshell-control");
  const nothing = { path: target, isInstalled: false, hasReplaced: false };
  assert.deepEqual(await inspectSkill(home), nothing);
  write(path.join(old, MAIN_FILE), skillText("gyll-gyshell-control"));
  assert.deepEqual(await inspectSkill(home), { ...nothing, isInstalled: true, hasReplaced: true });
  write(path.join(target, MAIN_FILE), skillText("gyll", "1.0.0"));
  assert.deepEqual(await inspectSkill(home), { ...nothing, isInstalled: true, hasReplaced: true, version: "1.0.0" });
  fs.rmSync(old, { recursive: true });
  write(path.join(target, MAIN_FILE), skillText("something-else"));
  assert.deepEqual(await inspectSkill(home), nothing, "not ours");
  write(path.join(target, MAIN_FILE), skillText("gyll"));
  assert.deepEqual(await inspectSkill(home), { ...nothing, isInstalled: true });
});

await runCase("it is written whole, and replaces older ones", async (home) => {
  const folder = path.join(home, "not", "there", "yet");
  const old = path.join(folder, "gyll-gyshell-control");
  assert.deepEqual(await installSkill(FILES, folder), { path: path.join(folder, "gyll") });
  write(path.join(folder, "gyll", MAIN_FILE), skillText("gyll", "1.0.0"));
  write(path.join(folder, "gyll", "references", "gone.md"), "old");
  write(path.join(old, MAIN_FILE), skillText("gyll-gyshell-control"));
  write(path.join(folder, "other", MAIN_FILE), skillText("other"));
  assert.deepEqual(await installSkill(FILES, folder), { path: path.join(folder, "gyll"), replaced: old });
  assert.equal((await inspectSkill(folder)).version, "2.0.0");
  assert.equal(fs.readFileSync(path.join(folder, "gyll", "references", "files.md"), "utf8"), "files");
  assert.ok(!fs.existsSync(path.join(folder, "gyll", "references", "gone.md")));
  assert.deepEqual(fs.readdirSync(folder).sort(), ["gyll", "other"], "nothing is left beside it");
});

await runCase("a link to a skill elsewhere is replaced, and the skill there is left alone", async (home) => {
  const folder = path.join(home, "skills");
  fs.mkdirSync(folder);
  for (const name of ["gyll", "gyll-gyshell-control"]) {
    write(path.join(home, "dotfiles", name, MAIN_FILE), skillText(name, "1.0.0"));
    fs.symlinkSync(path.join(home, "dotfiles", name), path.join(folder, name), "junction");
  }
  await installSkill(FILES, folder);
  assert.deepEqual(fs.readdirSync(folder), ["gyll"]);
  assert.ok(!fs.lstatSync(path.join(folder, "gyll")).isSymbolicLink());
  for (const name of ["gyll", "gyll-gyshell-control"]) {
    assert.match(fs.readFileSync(path.join(home, "dotfiles", name, MAIN_FILE), "utf8"), /1\.0\.0/);
  }
});

await runCase("a link that leads nowhere is not in the way", async (home) => {
  fs.symlinkSync(path.join(home, "gone"), path.join(home, "gyll"), "junction");
  await installSkill(FILES, home);
  assert.ok(!fs.lstatSync(path.join(home, "gyll")).isSymbolicLink());
  assert.equal((await inspectSkill(home)).version, "2.0.0");
});

await runCase("an old skill that stays behind is named", async (home) => {
  if (process.platform === "win32" || process.getuid?.() === 0) return;
  const old = path.join(home, "gyll-gyshell-control");
  write(path.join(old, MAIN_FILE), skillText("gyll-gyshell-control"));
  fs.chmodSync(old, 0o500);
  const { replaced, leftBehind } = await installSkill(FILES, home);
  fs.chmodSync(old, 0o700);
  assert.deepEqual([replaced, leftBehind?.path], [undefined, old]);
  const { version, hasReplaced } = await inspectSkill(home);
  assert.deepEqual([version, hasReplaced], ["2.0.0", true]);
  assert.equal((await installSkill(FILES, home)).replaced, old, "the next time");
});

await runCase("the old skill can go without a new one", async (home) => {
  write(path.join(home, "gyll", MAIN_FILE), skillText("gyll", "9.0.0"));
  assert.deepEqual(await removeReplacedSkill(home), {});
  const old = path.join(home, "gyll-gyshell-control");
  write(path.join(old, "mine.txt"), "mine");
  assert.deepEqual(await removeReplacedSkill(home), {}, "not ours");
  write(path.join(old, MAIN_FILE), skillText("gyll-gyshell-control"));
  assert.deepEqual(await removeReplacedSkill(home), { replaced: old });
  assert.deepEqual(fs.readdirSync(home), ["gyll"]);
  assert.equal((await inspectSkill(home)).version, "9.0.0");
});

await runCase("a skill that cannot be removed whole is replaced all the same", async (home) => {
  if (process.platform === "win32" || process.getuid?.() === 0) return;
  write(path.join(home, "gyll", MAIN_FILE), skillText("gyll", "1.0.0"));
  write(path.join(home, "gyll", "references", "old.md"), "old");
  fs.chmodSync(path.join(home, "gyll", "references"), 0o500);
  await installSkill(FILES, home);
  assert.equal((await inspectSkill(home)).version, "2.0.0");
  assert.ok(!fs.existsSync(path.join(home, "gyll", "references", "old.md")));
  await installSkill(FILES, home);
  for (const name of fs.readdirSync(home)) {
    if (name !== "gyll") fs.chmodSync(path.join(home, name, "old", "references"), 0o700);
  }
});

await runCase("with something else in the way nothing is written or removed", async (home) => {
  write(path.join(home, "gyll", "mine.txt"), "mine");
  write(path.join(home, "gyll-gyshell-control", MAIN_FILE), skillText("gyll-gyshell-control"));
  await assert.rejects(
    installSkill(FILES, home),
    (error) => error instanceof SkillFolderTakenError && error.message.includes(path.join(home, "gyll")),
  );
  assert.deepEqual(fs.readdirSync(home).sort(), ["gyll", "gyll-gyshell-control"]);
  assert.deepEqual(fs.readdirSync(path.join(home, "gyll")), ["mine.txt"]);
});

await runCase("when the new skill cannot take its place the old one is put back", async (home) => {
  await installSkill({ ...FILES, "references/only-old.md": "old" }, home);
  const { rename } = fsPromises;
  fsPromises.rename = async (from, to) => {
    if (path.basename(String(from)) === "new") throw new Error("the disk is gone");
    await rename(from, to);
  };
  try {
    await assert.rejects(installSkill(FILES, home), /the disk is gone/);
  } finally {
    fsPromises.rename = rename;
  }
  assert.ok(fs.existsSync(path.join(home, "gyll", "references", "only-old.md")));
  assert.deepEqual(fs.readdirSync(home), ["gyll"]);
});

await runCase("when writing fails the skills that were there stay", async (home) => {
  await installSkill(FILES, home);
  write(path.join(home, "gyll-gyshell-control", MAIN_FILE), skillText("gyll-gyshell-control"));
  // a file and a folder of one name cannot both be written
  await assert.rejects(installSkill({ ...FILES, "references/files.md/x.md": "x" }, home));
  const { version, hasReplaced } = await inspectSkill(home);
  assert.deepEqual([version, hasReplaced], ["2.0.0", true]);
  assert.deepEqual(fs.readdirSync(home).sort(), ["gyll", "gyll-gyshell-control"]);
});

console.log("All gyll skill installer tests passed.");
