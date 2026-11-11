import assert from "node:assert/strict";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { MobileWebServerService } from "./MobileWebServerService";

const runtime = fs.mkdtempSync(path.join(os.tmpdir(), "gyshell-mobile-web-"));
fs.writeFileSync(path.join(runtime, "index.html"), "<html></html>");

const withLimit = async <T>(work: Promise<T>, ms: number, failure: string): Promise<T> => {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error(failure)), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
};

/** A port free on every address, as the service listens on all of them. */
const freePort = (): Promise<number> =>
  new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once("error", reject);
    probe.listen(0, "0.0.0.0", () => {
      const address = probe.address();
      probe.close(() =>
        typeof address === "object" && address
          ? resolve(address.port)
          : reject(new Error("no free port")),
      );
    });
  });

const main = async (): Promise<void> => {
  // GyShell quits only once stop() returns: a connection that never finishes its request must not hold it
  const service = new MobileWebServerService(runtime);
  const status = await service.start(await freePort());
  assert.equal(status.running, true);
  const socket = net.connect(status.port!, "127.0.0.1");
  socket.on("error", () => {});
  await withLimit(
    new Promise<void>((resolve) => socket.once("connect", () => resolve())),
    5_000,
    "the connection was not accepted",
  );
  const socketClosed = new Promise<void>((resolve) =>
    socket.once("close", () => resolve()),
  );
  try {
    socket.write("GET / HTTP/1.1\r\nHost: gyshell\r\n");
    await new Promise((resolve) => setTimeout(resolve, 100));
    await withLimit(
      service.stop(),
      5_000,
      "stop() waited for a connection that never finished its request",
    );
    await withLimit(socketClosed, 5_000, "the open connection was not ended");
    assert.equal(service.getStatus().running, false);
  } finally {
    socket.destroy();
  }
  console.log("ok - stop() ends a connection that never finishes its request");
};

main()
  .finally(() => fs.rmSync(runtime, { recursive: true, force: true }))
  .catch((error: unknown) => {
    console.error(error);
    process.exitCode = 1;
  });
