import { readSkillFolder } from "../../readSkillFolder.mjs";
import type { SkillFiles } from "./skillInstaller";

/** Put in by the builds of gyll and of the desktop app, which read packages/cli/skill. */
declare const GYLL_SKILL_FILES: SkillFiles | undefined;

/** The files of the skill that belongs to this gyll or app. Run from source, they are read from their folder. */
export const skillFiles = async (): Promise<SkillFiles> =>
  typeof GYLL_SKILL_FILES === "undefined"
    ? await readSkillFolder()
    : GYLL_SKILL_FILES;
