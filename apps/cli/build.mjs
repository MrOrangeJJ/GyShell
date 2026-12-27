import { build } from "esbuild";
import { readSkillFolder } from "../../packages/cli/readSkillFolder.mjs";

/** One file for Node and for the SEA of the desktop packages, with the skill in it. */
await build({
  absWorkingDir: import.meta.dirname,
  entryPoints: ["src/index.ts"],
  bundle: true,
  platform: "node",
  format: "cjs",
  target: "node18",
  minify: true,
  banner: { js: "#!/usr/bin/env node" },
  define: {
    GYLL_SKILL_FILES: JSON.stringify(await readSkillFolder()),
    // Only the reader of the skill folder uses it, which the line above replaces.
    "import.meta.url": '""',
  },
  outfile: "dist/gyll.cjs",
});
