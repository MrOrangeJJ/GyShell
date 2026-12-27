import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { WebSocketGatewayAdapter } from "./WebSocketGatewayAdapter";
import { filesystemOperations } from "./webSocket/filesystemOperations";
import {
  findWebSocketOperation,
  webSocketOperations,
} from "./webSocket/operations";
import { normalizeRpcError } from "./webSocket/rpcErrors";
import { remoteControlOperations } from "./webSocket/remoteControlOperations";
import { sessionOperations } from "./webSocket/sessionOperations";
import { settingsOperations } from "./webSocket/settingsOperations";
import { terminalOperations } from "./webSocket/terminalOperations";
import { toolingOperations } from "./webSocket/toolingOperations";

const runCase = async (
  name: string,
  fn: () => Promise<void> | void,
): Promise<void> => {
  await fn();
  console.log(`PASS ${name}`);
};

const here = path.dirname(fileURLToPath(import.meta.url));
const packages = path.resolve(here, "../../../..");

const filesUnder = (dir: string): string[] =>
  fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory())
      return entry.name === "node_modules" ? [] : filesUnder(full);
    return /\.tsx?$/.test(entry.name) && !entry.name.includes(".spec.")
      ? [full]
      : [];
  });

const errorOf = async (
  method: string,
  params: unknown,
): Promise<{ code: string; message: string }> => {
  // a gateway without any bridge
  const adapter = new WebSocketGatewayAdapter({} as any, {
    host: "127.0.0.1",
    port: 0,
  });
  try {
    await (adapter as any).executeRequest({ method, params }, {});
  } catch (error) {
    const { code, message } = normalizeRpcError(error);
    return { code, message };
  }
  throw new Error(`${method}: expected a failure`);
};

const run = async (): Promise<void> => {
  await runCase(
    "no method is defined by two domains: the later one would silently replace the other",
    () => {
      const domains = [
        sessionOperations,
        terminalOperations,
        filesystemOperations,
        settingsOperations,
        toolingOperations,
        remoteControlOperations,
      ];
      assert.equal(
        domains.reduce(
          (total, domain) => total + Object.keys(domain).length,
          0,
        ),
        Object.keys(webSocketOperations).length,
      );
    },
  );

  await runCase(
    "every method the CLI, the phone and the TUI call exists",
    () => {
      const called = new Set<string>();
      for (const client of ["cli/src", "mobile-web/src", "tui/src"]) {
        for (const file of filesUnder(path.join(packages, client))) {
          const source = fs.readFileSync(file, "utf8");
          for (const [, method] of source.matchAll(
            /\.?request(?:<[^()]*?>)?\(\s*["']([\w-]+:\w+)["']/g,
          ))
            called.add(method);
        }
      }
      assert.ok(
        called.size > 40,
        `the clients' calls are found (${called.size})`,
      );
      const missing = [...called].filter(
        (method) => !findWebSocketOperation(method),
      );
      assert.deepEqual(missing, []);
    },
  );

  await runCase("only the registry's own names are methods", async () => {
    for (const method of [
      "constructor",
      "__proto__",
      "toString",
      "hasOwnProperty",
      "terminal:List",
      "terminal:",
    ]) {
      assert.deepEqual(await errorOf(method, {}), {
        code: "UNKNOWN_METHOD",
        message: `Unsupported websocket method: ${method}`,
      });
    }
  });

  await runCase(
    "a gateway without the bridge says so before it looks at any parameter",
    async () => {
      const withoutBridge = Object.keys(webSocketOperations).filter(
        // these need the gateway itself, which every WebSocket gateway has
        (method) =>
          !/^(gateway|session):/.test(method) &&
          !/^agent:(startTask|startTaskAsync|stopTask|reply\w+|delete\w+|renameSession|branchFromMessage|rollbackToMessage)$/.test(
            method,
          ),
      );
      assert.ok(withoutBridge.length > 50);
      for (const method of withoutBridge) {
        for (const params of [
          undefined,
          null,
          {},
          { terminalId: 1, profileId: 2, sessionId: null },
        ]) {
          const { code, message } = await errorOf(method, params);
          assert.equal(code, "METHOD_NOT_FOUND", method);
          assert.match(
            message,
            / (?:is|are) not available on this websocket gateway\.$/,
            method,
          );
        }
      }
    },
  );
};

run()
  .then(() => console.log("All WebSocket operation extreme tests passed."))
  .catch((error) => {
    console.error(error);
    process.exit(1);
  });
