import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * The files of the skill by their path in packages/cli/skill, for the build and for running gyll from source.
 * @returns {Promise<Record<string, string>>}
 */
export async function readSkillFolder() {
  const folder = path.join(
    path.dirname(fileURLToPath(import.meta.url)),
    "skill",
  );
  const names = (await fs.readdir(folder, { recursive: true }))
    .map((name) => name.split(path.sep).join("/"))
    .filter((name) => name.endsWith(".md"))
    .sort();
  return Object.fromEntries(
    await Promise.all(
      names.map(async (name) => [
        name,
        await fs.readFile(path.join(folder, name), "utf8"),
      ]),
    ),
  );
}
