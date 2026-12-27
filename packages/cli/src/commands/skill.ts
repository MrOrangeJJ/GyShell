import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { Command } from "../frame/command";
import { GyllError, usageError } from "../frame/errors";
import { nearest } from "../frame/suggest";
import { skillFiles } from "./skillFiles";

const SKILL_NAME = "gyll";
/** The skill of gyll before 3.2, whose commands do not exist any more. */
const REPLACED_SKILL_NAME = "gyll-gyshell-control";
const MAIN_FILE = "SKILL.md";
const TOPIC_FILE = /^references\/(.+)\.md$/;

const withoutFrontMatter = (text: string): string =>
  text.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n+/, "");

export const guide: Command = {
  name: "guide",
  usage: "[<topic>]",
  about: "how to work with gyll: the skill for agents, topic by topic",
  details:
    "Without a topic: the main text, which lists the topics. Needs no running GyShell.",
  examples: ["gyll guide", "gyll guide files"],
  async run(args) {
    const [topic] = args.positional("topic?");
    const files = await skillFiles();
    const topics = Object.keys(files).flatMap(
      (name) => TOPIC_FILE.exec(name)?.[1] ?? [],
    );
    const text =
      topic === undefined ? files[MAIN_FILE] : files[`references/${topic}.md`];
    if (text === undefined) {
      const guess = nearest(topic!, topics);
      throw usageError(
        `The guide has no topic ${JSON.stringify(topic)}.`,
        `${guess ? `Did you mean ${guess}? ` : ""}Topics: ${topics.join(", ")}.`,
      );
    }
    const shown = withoutFrontMatter(text);
    return { text: shown, json: { topic: topic ?? null, topics, text: shown } };
  },
};

const readSkillName = async (folder: string): Promise<string | undefined> => {
  const text = await fs
    .readFile(path.join(folder, MAIN_FILE), "utf8")
    .catch(() => "");
  return /^name:\s*(\S+)\s*$/m.exec(text)?.[1];
};

/** Removes a skill folder, or only the link to one. */
const removeSkill = async (folder: string): Promise<void> => {
  const info = await fs.lstat(folder).catch(() => undefined);
  if (info?.isSymbolicLink()) await fs.unlink(folder);
  else if (info) await fs.rm(folder, { recursive: true });
};

export const installSkill: Command = {
  name: "skill install",
  usage: "[--dir <skills-folder>]",
  about: "write the skill for agents, matching this gyll, into a skills folder",
  flags: [
    {
      name: "dir",
      value: "folder",
      about: `the folder that holds the skills (default ~/.agents/skills)`,
    },
  ],
  details: `Writes <folder>/${SKILL_NAME} and removes the old ${REPLACED_SKILL_NAME} there. Run it again after an update of GyShell.`,
  examples: ["gyll skill install", "gyll skill install --dir ~/.claude/skills"],
  async run(args) {
    args.positional();
    const given = path.resolve(
      args.get("dir") ?? path.join(os.homedir(), ".agents", "skills"),
    );
    const root =
      path.basename(given) === SKILL_NAME ? path.dirname(given) : given;
    const target = path.join(root, SKILL_NAME);
    const exists = await fs.lstat(target).then(
      () => true,
      () => false,
    );
    if (exists && (await readSkillName(target)) !== SKILL_NAME) {
      throw new GyllError(
        "NOT_OUR_SKILL",
        `${target} exists and is not the skill of gyll; nothing was written.`,
        "Choose another folder with --dir, or move that one away.",
      );
    }
    await removeSkill(target);
    for (const [name, text] of Object.entries(await skillFiles())) {
      const file = path.join(target, name);
      await fs.mkdir(path.dirname(file), { recursive: true });
      await fs.writeFile(file, text);
    }
    const replaced = path.join(root, REPLACED_SKILL_NAME);
    const removesOld = (await readSkillName(replaced)) === REPLACED_SKILL_NAME;
    if (removesOld) await removeSkill(replaced);
    return {
      text: `${target}\n`,
      notes: removesOld ? [`removed the old ${REPLACED_SKILL_NAME}`] : [],
      json: { path: target, replaced: removesOld ? replaced : null },
    };
  },
};
