import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

/**
 * The skill of gyll in a folder agents read their skills from. `gyll skill install` and the desktop app both write it
 * with this module, so it must not depend on anything of either.
 */

const SKILL_NAME = "gyll";
/** The skill of gyll before 3.2, whose commands do not exist any more. */
const REPLACED_SKILL_NAME = "gyll-gyshell-control";
export const MAIN_FILE = "SKILL.md";

/** The files of the skill by their path in its folder. */
export type SkillFiles = Readonly<Record<string, string>>;

interface InstalledSkill {
  /** Where the skill is, or would be written. */
  path: string;
  isInstalled: boolean;
  /** Missing also for a skill from before it had versions. */
  version?: string;
  /** The skill of the previous gyll is there, alone or beside this one. */
  hasReplaced: boolean;
}

/** What became of the skill of the previous gyll; neither when it was not there. */
interface Replacement {
  /** Where it was. */
  replaced?: string;
  /** Why it is still there: agents go on reading commands in it that do not exist any more. */
  leftBehind?: { path: string; reason: string };
}

/** A folder with the name of the skill holds something else. */
export class SkillFolderTakenError extends Error {
  constructor(folder: string) {
    super(`${folder} exists and is not the skill of gyll; nothing was written.`);
    this.name = "SkillFolderTakenError";
  }
}

/** What the skill says about itself in front of its text. */
export const readSkillFacts = (
  text: string,
): { name?: string; version?: string } => {
  const head = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text)?.[1] ?? "";
  return {
    name: /^name:\s*(\S+)\s*$/m.exec(head)?.[1],
    version: /^metadata:\s*\r?\n(?:[ \t]+.*\r?\n)*?[ \t]+version:\s*["']?([^"'\s]+)/m.exec(
      head,
    )?.[1],
  };
};

const readInstalledFacts = async (folder: string) =>
  readSkillFacts(
    await fs.readFile(path.join(folder, MAIN_FILE), "utf8").catch(() => ""),
  );

/** Whether something is there. A link that leads nowhere is not. */
const exists = (target: string): Promise<boolean> =>
  fs.stat(target).then(
    () => true,
    () => false,
  );

/** Removes a skill folder, or only the link to one. */
const removeSkill = async (folder: string): Promise<void> => {
  const info = await fs.lstat(folder).catch(() => undefined);
  if (info?.isSymbolicLink()) await fs.unlink(folder);
  else if (info) await fs.rm(folder, { recursive: true });
};

/** The skills folder agents have in common. Claude Code does not read it, only its own (~/.claude/skills). */
export const commonSkillsFolder = (): string =>
  path.join(os.homedir(), ".agents", "skills");

export const inspectSkill = async (
  skillsFolder: string,
): Promise<InstalledSkill> => {
  const target = path.join(skillsFolder, SKILL_NAME);
  const [{ name, version }, old] = await Promise.all([
    readInstalledFacts(target),
    readInstalledFacts(path.join(skillsFolder, REPLACED_SKILL_NAME)),
  ]);
  const hasReplaced = old.name === REPLACED_SKILL_NAME;
  return {
    path: target,
    isInstalled: name === SKILL_NAME || hasReplaced,
    ...(name === SKILL_NAME && version ? { version } : {}),
    hasReplaced,
  };
};

/**
 * Puts the files where the skill was. The old one is only moved aside until they are there: a skill that is half written
 * or half removed would not be known as ours, and never be replaced again.
 */
const writeSkill = async (target: string, files: SkillFiles): Promise<void> => {
  const folder = path.dirname(target);
  await fs.mkdir(folder, { recursive: true });
  // hidden, so that no agent takes them for skills
  const scratch = await fs.mkdtemp(path.join(folder, `.${SKILL_NAME}-`));
  const fresh = path.join(scratch, "new");
  const old = path.join(scratch, "old");
  try {
    for (const [name, text] of Object.entries(files)) {
      const file = path.join(fresh, name);
      await fs.mkdir(path.dirname(file), { recursive: true });
      await fs.writeFile(file, text);
    }
    const hadOne = await fs.rename(target, old).then(
      () => true,
      (error) => {
        if (error.code === "ENOENT") return false;
        throw error;
      },
    );
    await fs.rename(fresh, target).catch(async (error) => {
      if (hadOne) await fs.rename(old, target);
      throw error;
    });
  } finally {
    // the skill is in place, or back in it: what cannot be removed of the rest is no reason to fail
    await removeSkill(old).catch(() => undefined);
    await removeSkill(scratch).catch(() => undefined);
  }
};

/** Removes the skill of the previous gyll. */
export const removeReplacedSkill = async (
  skillsFolder: string,
): Promise<Replacement> => {
  const old = path.join(skillsFolder, REPLACED_SKILL_NAME);
  if ((await readInstalledFacts(old)).name !== REPLACED_SKILL_NAME) return {};
  try {
    await removeSkill(old);
    return { replaced: old };
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return { leftBehind: { path: old, reason } };
  }
};

/**
 * Writes the skill into a skills folder, and removes the one it replaces. A link to a skill elsewhere is replaced, and
 * what it leads to is left as it is.
 */
export const installSkill = async (
  files: SkillFiles,
  skillsFolder: string,
): Promise<Replacement & { path: string }> => {
  const target = path.join(skillsFolder, SKILL_NAME);
  if (
    (await exists(target)) &&
    (await readInstalledFacts(target)).name !== SKILL_NAME
  ) {
    throw new SkillFolderTakenError(target);
  }
  await writeSkill(target, files);
  return { path: target, ...(await removeReplacedSkill(skillsFolder)) };
};
