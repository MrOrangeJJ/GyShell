import assert from "node:assert/strict";
import * as nodeModule from "node:module";

// Sending an event to a window needs nothing of Electron, but its module imports it.
(nodeModule as any).registerHooks({
  resolve: (specifier: string, context: unknown, next: any) =>
    specifier === "electron"
      ? {
          url: "data:text/javascript,export const ipcMain = {};",
          shortCircuit: true,
        }
      : next(specifier, context),
});
const { DirectTransfers } = await import("./directTransfers");

const runCase = async (
  name: string,
  fn: () => Promise<void> | void,
): Promise<void> => {
  await fn();
  console.log(`PASS ${name}`);
};

/** Transfers that run until they are finished by the test or aborted. */
const createWorld = () => {
  const running: Array<{ id: string; finish: () => void }> = [];
  const transfers = new DirectTransfers(
    () =>
      ({
        transferEntries: (
          _source: string,
          _paths: string[],
          _target: string,
          _directory: string,
          options: { transferId: string; signal: AbortSignal },
        ) =>
          new Promise((resolve, reject) => {
            running.push({
              id: options.transferId,
              finish: () => resolve({ mode: "copy" }),
            });
            options.signal.addEventListener("abort", () =>
              reject(new Error("aborted")),
            );
          }),
      }) as any,
  );
  const start = (transferId?: string) => {
    const result = transfers
      .run({ send: () => {} } as any, "a", ["/f"], "b", "/", { transferId })
      .then(
        () => "finished",
        (error) => error.code as string,
      );
    return { result, transfer: running.at(-1)! };
  };
  return { transfers, start };
};

const CANCELLED = "GYSHELL_FS_TRANSFER_CANCELLED";

await runCase(
  "a transfer started again under the same id can still be cancelled",
  async () => {
    const { transfers, start } = createWorld();
    const first = start("same");
    const second = start("same");
    assert.equal(await first.result, CANCELLED, "the first one is replaced");

    assert.equal(transfers.cancel("same"), true);
    assert.equal(await second.result, CANCELLED);
    assert.equal(transfers.cancel("same"), false, "nothing is left to cancel");
  },
);

await runCase("a finished transfer cannot be cancelled any more", async () => {
  const { transfers, start } = createWorld();
  const { result, transfer } = start("one");
  transfer.finish();
  assert.equal(await result, "finished");
  assert.equal(transfers.cancel("one"), false);
});

await runCase("transfers without an id do not replace each other", async () => {
  const { transfers, start } = createWorld();
  const [first, second] = [start(), start()];
  assert.notEqual(first.transfer.id, second.transfer.id);
  assert.equal(transfers.cancel(second.transfer.id), true);
  assert.equal(await second.result, CANCELLED);
  first.transfer.finish();
  assert.equal(await first.result, "finished");
});
