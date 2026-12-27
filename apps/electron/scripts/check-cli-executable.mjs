import { spawnSync } from "node:child_process";

/**
 * Runs a packaged gyll that was built for this machine: it starts, and is the version it should be. Nothing else of what
 * it prints is looked at, so its texts can change without breaking a build.
 */
export function checkCliExecutable(executablePath, expectedVersion) {
  const result = spawnSync(executablePath, ["--version"], {
    encoding: "utf8",
    timeout: 15_000,
    env: { ...process.env, NODE_OPTIONS: "" },
  });
  const printed = String(result.stdout ?? "").trim();
  if (result.error || result.status !== 0 || printed !== expectedVersion) {
    const outcome =
      result.error?.message ||
      `exit code ${result.status}, printed ${JSON.stringify(printed || result.stderr)}`;
    throw new Error(
      `gyll --version should print ${expectedVersion}: ${outcome} (${executablePath})`,
    );
  }
}
