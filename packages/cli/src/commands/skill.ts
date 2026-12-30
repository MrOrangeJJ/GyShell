import { homedir } from "node:os";
import path from "node:path";
import type { Command } from "../frame/command";
import { GyllError, usageError } from "../frame/errors";
import { nearest } from "../frame/suggest";
import { skillFiles } from "../skill/skillFiles";
import {
  commonSkillsFolder,
  installSkill,
  MAIN_FILE,
  readSkillFacts,
  SkillFolderTakenError,
} from "../skill/skillInstaller";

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

/**
 * The folder that --dir names. Not every shell replaces the ~ (cmd.exe does not, and bash not in --dir=~/...). The folder
 * of the skill itself is taken for the one that holds it.
 */
const skillsFolderOf = (given: string): string => {
  const folder = path.resolve(given.replace(/^~(?=$|[\\/])/, () => homedir()));
  return path.basename(folder) === "gyll" ? path.dirname(folder) : folder;
};

export const skillInstall: Command = {
  name: "skill install",
  usage: "[--dir <skills-folder>]",
  about: "write the skill for agents, matching this gyll, into a skills folder",
  flags: [
    {
      name: "dir",
      value: "folder",
      about: "the folder that holds the skills (default ~/.agents/skills)",
    },
  ],
  details:
    "Writes gyll/ into the folder and removes the old gyll-gyshell-control there. Run it again after an update of GyShell; its settings can update the one in the default folder as well.",
  examples: ["gyll skill install", "gyll skill install --dir ~/.claude/skills"],
  async run(args) {
    args.positional();
    const dir = args.get("dir");
    if (dir === "") {
      throw usageError(
        "--dir is empty.",
        "Name the folder that holds the skills, or leave --dir out.",
      );
    }
    const files = await skillFiles();
    const { path: target, replaced, leftBehind } = await installSkill(
      files,
      dir === undefined ? commonSkillsFolder() : skillsFolderOf(dir),
    ).catch((error) => {
      throw error instanceof SkillFolderTakenError
        ? new GyllError(
            "NOT_OUR_SKILL",
            error.message,
            "Choose another folder with --dir, or move that one away.",
          )
        : error;
    });
    return {
      text: `${target}\n`,
      notes: [
        ...(replaced ? [`removed the old ${replaced}`] : []),
        ...(leftBehind
          ? [
              `the old ${leftBehind.path} could not be removed (${leftBehind.reason}). Delete it: its commands do not exist any more.`,
            ]
          : []),
      ],
      json: {
        path: target,
        replaced: replaced ?? null,
        leftBehind: leftBehind ?? null,
        version: readSkillFacts(files[MAIN_FILE]).version,
      },
    };
  },
};
