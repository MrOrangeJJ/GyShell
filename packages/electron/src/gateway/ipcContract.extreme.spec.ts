import assert from "node:assert/strict";
import fs from "node:fs";
import Module, { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import type { GyShellAPI } from "./ipcContract/gyshellApi";
import type { WindowControlIpcRequests } from "./ipcContract/desktopIpc";
import type { SettingsIpcSyncRequests } from "./ipcContract/settingsIpc";
import type { TerminalIpcMessages } from "./ipcContract/terminalIpc";
import type {
  IpcMessageHandlers,
  IpcRequestHandlers,
  IpcSyncRequestHandlers,
} from "./ipcRegistration";

/** Checked by the typecheck, never run: what must not compile. An unused `@ts-expect-error` is an error itself. */
export const mustNotCompile = (api: GyShellAPI): unknown[] => {
  // @ts-expect-error a channel without a handler
  const missing: IpcRequestHandlers<WindowControlIpcRequests> = {
    "window:minimize": () => {},
    "window:maximize": () => {},
  };
  const misspelled: IpcRequestHandlers<WindowControlIpcRequests> = {
    "window:minimize": () => {},
    "window:maximize": () => {},
    // @ts-expect-error a handler for a channel that does not exist
    "window:closed": () => {},
  };
  const wrongAnswer: IpcSyncRequestHandlers<SettingsIpcSyncRequests> = {
    // @ts-expect-error an answer the contract does not have
    "settings:setSync": () => ({ ok: "yes" }),
  };
  const wrongArgument: IpcMessageHandlers<
    Pick<TerminalIpcMessages, "terminal:detachOutputConsumer">
  > = {
    // @ts-expect-error an argument of another type
    "terminal:detachOutputConsumer": (_event, terminalId: number) => {
      void terminalId;
    },
  };
  return [
    missing,
    misspelled,
    wrongAnswer,
    wrongArgument,
    // @ts-expect-error window.gyshell takes what the contract says
    api.terminal.resize("t", "80", 24),
    // @ts-expect-error a channel without a method of its own is not one
    api.memory.setRule("x"),
  ];
};

const runCase = async (
  name: string,
  fn: () => Promise<void> | void,
): Promise<void> => {
  await fn();
  console.log(`PASS ${name}`);
};

const here = path.dirname(fileURLToPath(import.meta.url));
const contractPath = path.join(here, "ipcContract/index.ts");

const program = ts.createProgram([contractPath], {
  module: ts.ModuleKind.ESNext,
  moduleResolution: ts.ModuleResolutionKind.Bundler,
  allowImportingTsExtensions: true,
  noEmit: true,
  skipLibCheck: true,
  strict: true,
});
const checker = program.getTypeChecker();
const contractExports = checker.getExportsOfModule(
  checker.getSymbolAtLocation(program.getSourceFile(contractPath)!)!,
);

const groupOf = (name: string): ts.Type => {
  const symbol = contractExports.find((candidate) => candidate.name === name);
  assert.ok(symbol, `the contract has ${name}`);
  return checker.getDeclaredTypeOfSymbol(symbol);
};
const channelsOf = (name: string): string[] =>
  groupOf(name)
    .getProperties()
    .map((property) => property.name);

const sourcesUnder = (dir: string): string =>
  fs
    .readdirSync(dir, { withFileTypes: true })
    .map((entry) => {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory())
        return entry.name === "ipcContract" ? "" : sourcesUnder(full);
      return /\.ts$/.test(entry.name) && !entry.name.includes(".spec.")
        ? fs.readFileSync(full, "utf8")
        : "";
    })
    .join("\n");

type Sent = {
  kind: "invoke" | "send" | "sendSync" | "on";
  channel: string;
  args: unknown[];
};

/** Runs the preload with a recording ipcRenderer. */
const loadPreload = (): {
  api: Record<string, Record<string, unknown>>;
  sent: Sent[];
} => {
  const sent: Sent[] = [];
  let api: Record<string, Record<string, unknown>> = {};
  const record =
    (kind: Sent["kind"], answer: unknown) =>
    (channel: string, ...args: unknown[]) => {
      sent.push({ kind, channel, args });
      return answer;
    };
  const electron = {
    contextBridge: {
      exposeInMainWorld: (_name: string, exposed: typeof api) => {
        api = exposed;
      },
    },
    ipcRenderer: {
      invoke: record("invoke", Promise.resolve(undefined)),
      send: record("send", undefined),
      sendSync: record("sendSync", { ok: true }),
      on: record("on", undefined),
      off: () => undefined,
    },
    webUtils: { getPathForFile: () => "" },
  };
  const loader = Module as unknown as {
    _load: (request: string, ...rest: unknown[]) => unknown;
  };
  const originalLoad = loader._load;
  loader._load = function (request, ...rest) {
    return request === "electron"
      ? electron
      : originalLoad.call(this, request, ...rest);
  };
  try {
    createRequire(import.meta.url)(
      "../../../../apps/electron/src/preload/index.ts",
    );
  } finally {
    loader._load = originalLoad;
  }
  return { api, sent };
};

const run = async (): Promise<void> => {
  const { api, sent } = loadPreload();
  // each method called once: what it sends, by the name of the method
  const sentBy = new Map<string, Sent>();
  for (const [section, methods] of Object.entries(api)) {
    for (const [name, method] of Object.entries(methods)) {
      if (typeof method !== "function") continue;
      sent.length = 0;
      const args = /^on[A-Z]/.test(name)
        ? [() => {}]
        : name === "startFileDrag"
          ? [["/a"]]
          : Array.from(
              { length: method.length },
              (_, index) => `argument ${index}`,
            );
      await method(...args);
      if (name === "getPathForFile") continue;
      assert.equal(sent.length, 1, `${section}.${name} sends one message`);
      sentBy.set(`${section}.${name}`, sent[0]);
      if (sent[0].kind !== "on") {
        assert.deepEqual(
          sent[0].args,
          args,
          `${section}.${name} passes its arguments on, in order`,
        );
      }
    }
  }

  await runCase(
    "every window.gyshell method speaks on the channel of its own name",
    () => {
      const renamed: Record<string, string> = {
        "agent.listSessionSummaries": "session:list",
        "agent.getSessionMetadata": "session:metadata",
        "agent.getSessionSnapshot": "session:get",
        "agent.onEvent": "gateway:event",
        "agent.onUiUpdate": "agent:ui-update",
        "terminal.onTabsUpdated": "terminal:tabs",
        "historyMigration.onStateChanged": "historyMigration:state",
      };
      const prefixes: Record<string, string> = {
        accessTokens: "access-tokens",
        uiSettings: "ui-settings",
        windowControls: "window",
      };
      for (const [method, { channel }] of sentBy) {
        const [section, name] = method.split(".");
        const event = /^on([A-Z])(.*)$/.exec(name);
        const own = event ? event[1].toLowerCase() + event[2] : name;
        assert.equal(
          channel,
          renamed[method] ?? `${prefixes[section] ?? section}:${own}`,
          method,
        );
      }
    },
  );

  await runCase(
    "the preload reaches every channel of the contract, each the way the contract has it",
    () => {
      const reached = (kind: Sent["kind"]): string[] =>
        [...sentBy.values()]
          .filter((entry) => entry.kind === kind)
          .map((entry) => entry.channel)
          .sort();
      // nothing calls these two (ipcContract/toolingIpc.ts)
      const uncalled = ["memory:list", "memory:setRule"];
      assert.deepEqual(
        reached("invoke"),
        channelsOf("IpcRequests")
          .filter((channel) => !uncalled.includes(channel))
          .sort(),
      );
      assert.deepEqual(reached("send"), channelsOf("IpcMessages").sort());
      assert.deepEqual(
        reached("sendSync"),
        channelsOf("IpcSyncRequests").sort(),
      );
      // gateway:event is admitted by electronGatewayEventAdmission.ts, which owns its shape
      assert.deepEqual(
        reached("on"),
        [...channelsOf("IpcEvents"), "gateway:event"].sort(),
      );
    },
  );

  const mainSource = sourcesUnder(path.join(here, "../main"));
  await runCase(
    "the main process registers each group it answers itself exactly once",
    () => {
      const partsOf = (name: string): string[] =>
        groupOf(name).symbol.declarations!.flatMap((declaration) =>
          ts.isInterfaceDeclaration(declaration)
            ? (declaration.heritageClauses ?? []).flatMap((clause) =>
                clause.types.map((type) => type.expression.getText()),
              )
            : [],
        );
      const groups = partsOf("MainProcessIpcRequests");
      assert.ok(groups.length >= 6, "the groups are found");
      const syncGroups = partsOf("MainProcessIpcSyncRequests");
      assert.ok(syncGroups.length >= 1, "the synchronous groups are found");
      for (const registration of [
        ...groups.map((group) => `registerIpcRequests<${group}>(`),
        ...syncGroups.map((group) => `registerIpcSyncRequests<${group}>(`),
      ]) {
        assert.equal(mainSource.split(registration).length - 1, 1, registration);
      }
      assert.equal(
        mainSource.includes("ipcMain.handle("),
        false,
        "nothing is registered past the contract",
      );
    },
  );

  await runCase("every event of the contract is sent by someone", () => {
    const senders = [
      mainSource,
      sourcesUnder(here),
      sourcesUnder(path.join(here, "../../../backend/src")),
    ].join("\n");
    for (const channel of channelsOf("IpcEvents")) {
      assert.ok(new RegExp(`["'\`]${channel}["'\`]`).test(senders), channel);
    }
  });

  await runCase(
    "the contract stays types only: a window's preload and the web project import it",
    () => {
      for (const file of fs.readdirSync(path.dirname(contractPath))) {
        const source = fs.readFileSync(
          path.join(path.dirname(contractPath), file),
          "utf8",
        );
        const { outputText } = ts.transpileModule(source, {
          compilerOptions: {
            module: ts.ModuleKind.ESNext,
            target: ts.ScriptTarget.ESNext,
            removeComments: true,
          },
        });
        assert.equal(
          outputText.replace(/export \{\};?/g, "").trim(),
          "",
          `${file} has no runtime code`,
        );
        for (const [, imported] of source.matchAll(/from "([^"]+)"/g)) {
          assert.ok(
            imported === "@gyshell/shared" || /^\.\/\w+$/.test(imported),
            `${file} imports ${imported}`,
          );
        }
      }
    },
  );
};

run()
  .then(() => console.log("All IPC contract extreme tests passed."))
  .catch((error) => {
    console.error(error);
    process.exit(1);
  });
