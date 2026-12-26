import assert from "node:assert/strict";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import type * as ssh2 from "ssh2";
import type { SSHConnectionConfig } from "../../types";
import { hostKeyName, requireHostKey, SshHostKeys } from "./SshHostKeys";

const directory = fs.mkdtempSync(path.join(tmpdir(), "gyshell-host-keys-"));
const runCase = (name: string, fn: () => void): void => {
  fn();
  console.log(`PASS ${name}`);
};

const createKey = (content: string, type = "ssh-ed25519"): Buffer => {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(type.length);
  return Buffer.concat([length, Buffer.from(type + content)]);
};
const createConfig = (
  host: string,
  port = 22,
  route: Partial<SSHConnectionConfig> = {},
) => ({ host, port, ...route }) as SSHConnectionConfig;

/** One connection: shows the keys in turn, as key renewal does. */
const connect = (
  hostKeys: SshHostKeys,
  config: SSHConnectionConfig,
  ...keys: Buffer[]
) => {
  const connectConfig: ssh2.ConnectConfig = {};
  const told: string[] = [];
  hostKeys.guard(connectConfig, config, (_level, text) => told.push(text));
  const verify = connectConfig.hostVerifier as (key: Buffer) => boolean;
  return { accepted: keys.map((key) => verify(key)), told: told.join("\n") };
};

runCase("a name says which machine is meant, however it was typed", () => {
  const jumpHost = createConfig("Bastion.example", 2222);
  const proxy = {
    id: "p",
    name: "p",
    type: "socks5",
    host: "::1",
    port: 1080,
  } as const;
  for (const [config, expected] of [
    [createConfig(" DB.Example "), "db.example"],
    [createConfig("db.example", 2200), "[db.example]:2200"],
    [createConfig("FE80::1%en0", 2200), "[fe80::1%en0]:2200"],
    [createConfig("a,B c"), "a%2cb%20c"],
    [
      createConfig("10.0.0.5", 22, { jumpHost }),
      "10.0.0.5/via/[bastion.example]:2222",
    ],
    [createConfig("10.0.0.5", 22, { proxy }), "10.0.0.5/via/socks5:[::1]:1080"],
    // The proxy of the target is not used when there is a jump host.
    [
      createConfig("10.0.0.5", 22, {
        proxy,
        jumpHost: createConfig("j", 22, { proxy }),
      }),
      "10.0.0.5/via/j/via/socks5:[::1]:1080",
    ],
  ] as const)
    assert.equal(hostKeyName(config), expected);
});

runCase("a host is found again under every spelling of its name", () => {
  const filePath = path.join(directory, "spelling");
  const key = createKey("one");
  for (const host of ["a,B c", "A,b C", "DB.example", "db.EXAMPLE"])
    assert.deepEqual(
      connect(new SshHostKeys(filePath), createConfig(host), key).accepted,
      [true],
    );
  const entries = fs.readFileSync(filePath, "utf8").match(/^[^#\n]+$/gm);
  assert.equal(entries?.length, 2);
});

runCase("renewed session keys need the same host key, not the file", () => {
  const filePath = path.join(directory, "renewal");
  const hostKeys = new SshHostKeys(filePath);
  const connectConfig: ssh2.ConnectConfig = {};
  hostKeys.guard(connectConfig, createConfig("h"), () => {});
  const verify = connectConfig.hostVerifier as (key: Buffer) => boolean;
  assert.equal(verify(createKey("one")), true);
  fs.rmSync(filePath);
  assert.equal(verify(createKey("one")), true);
  assert.equal(fs.existsSync(filePath), false, "it is not stored once more");
  assert.equal(verify(createKey("two")), false);
});

runCase("an entry is added on a line of its own", () => {
  const filePath = path.join(directory, "no_newline");
  const first = createKey("one");
  fs.writeFileSync(filePath, `first ssh-ed25519 ${first.toString("base64")}`);
  const hostKeys = new SshHostKeys(filePath);
  connect(hostKeys, createConfig("second"), createKey("two"));
  assert.deepEqual(connect(hostKeys, createConfig("first"), first), {
    accepted: [true],
    told: "",
  });
  assert.deepEqual(
    connect(hostKeys, createConfig("second"), createKey("three")).accepted,
    [false],
  );
});

runCase("the advice for a changed key fits where the old one is kept", () => {
  if (process.getuid?.() === 0) return; // Nothing is read-only for root.
  const filePath = path.join(directory, "advice");
  fs.writeFileSync(filePath, "");
  fs.chmodSync(filePath, 0o400);
  const hostKeys = new SshHostKeys(filePath);
  assert.match(
    connect(hostKeys, createConfig("h"), createKey("one")).told,
    /could not be saved/,
  );
  const unsaved = connect(hostKeys, createConfig("h"), createKey("two"));
  assert.deepEqual(unsaved.accepted, [false]);
  assert.match(unsaved.told, /restart GyShell and reconnect/);
  assert.ok(!unsaved.told.includes("ssh-keygen"));

  fs.chmodSync(filePath, 0o600);
  const saving = new SshHostKeys(filePath);
  connect(saving, createConfig("h"), createKey("one"));
  assert.match(
    connect(saving, createConfig("h"), createKey("two")).told,
    /ssh-keygen -R "h" -f/,
  );
});

runCase("a required key is the only one, and none lets nothing through", () => {
  for (const [required, shown, expected] of [
    [createKey("one"), createKey("one"), true],
    [createKey("one"), createKey("two"), false],
    [undefined, createKey("one"), false],
  ] as const) {
    const connectConfig: ssh2.ConnectConfig = {};
    requireHostKey(connectConfig, required);
    const verify = connectConfig.hostVerifier as (key: Buffer) => boolean;
    assert.equal(verify(shown), expected);
  }
});

fs.rmSync(directory, { recursive: true, force: true });
