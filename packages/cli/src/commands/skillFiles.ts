import { readSkillFolder } from "../../readSkillFolder.mjs";

/** Put in by apps/cli/build.mjs, which reads packages/cli/skill. */
declare const GYLL_SKILL_FILES: Record<string, string> | undefined;

/** The files of the skill that belongs to this gyll. Run from source, they are read from their folder. */
export const skillFiles = async (): Promise<Record<string, string>> =>
  typeof GYLL_SKILL_FILES === "undefined"
    ? await readSkillFolder()
    : GYLL_SKILL_FILES;
