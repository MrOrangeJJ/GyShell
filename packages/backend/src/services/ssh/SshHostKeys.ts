import { createHash, createHmac } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import type * as ssh2 from "ssh2";
import type { TerminalConnectionStatusFlags } from "@gyshell/shared";
import type {
  SSHConnectionConfig,
  TerminalConnectionStatusLevel,
} from "../../types";

/** In the data folder; OpenSSH's format, so that ssh-keygen can edit it. */
export const SSH_KNOWN_HOSTS_FILE_NAME = "ssh_known_hosts";

const FILE_HEADER = [
  "# Keys of the SSH servers GyShell has connected to: name, key type, key.",
  "# A server that shows another key is refused. Delete its line to trust it anew.",
  "# Patterns such as *.example and markers such as @revoked have no effect here.",
  "",
].join("\n");

/** What a key type can be negotiated as, in the order ssh2 prefers. */
const ALGORITHMS_BY_KEY_TYPE: Record<string, ssh2.ServerHostKeyAlgorithm[]> = {
  "ssh-ed25519": ["ssh-ed25519"],
  "ecdsa-sha2-nistp256": ["ecdsa-sha2-nistp256"],
  "ecdsa-sha2-nistp384": ["ecdsa-sha2-nistp384"],
  "ecdsa-sha2-nistp521": ["ecdsa-sha2-nistp521"],
  "ssh-rsa": ["rsa-sha2-512", "rsa-sha2-256", "ssh-rsa"],
};

type StatusReporter = (
  level: TerminalConnectionStatusLevel,
  text: string,
  flags?: TerminalConnectionStatusFlags,
) => void;

/** The type a public key blob starts with. */
function readKeyType(key: Buffer): string {
  if (key.length < 4) return "unknown";
  return key.toString("latin1", 4, 4 + key.readUInt32BE(0));
}

/** As `ssh-keygen -l` shows it. */
function describeKey(key: Buffer): string {
  const type = readKeyType(key).replace(/^ssh-|-sha2-.*$/g, "");
  const digest = createHash("sha256").update(key).digest("base64");
  return `${type.toUpperCase()} SHA256:${digest.replace(/=+$/, "")}`;
}

function endpointName(host: string, port: number): string {
  const name = host.trim().replace(/[\s,]/g, encodeURIComponent).toLowerCase();
  return port === 22 ? name : `[${name}]:${port}`;
}

/**
 * The name a host's key is stored under: as in OpenSSH's known_hosts, followed
 * by the route. The same private address behind another jump host or proxy is
 * another machine, and must not be refused for having another key.
 */
export function hostKeyName(config: SSHConnectionConfig): string {
  const name = endpointName(config.host, config.port);
  if (config.jumpHost) return `${name}/via/${hostKeyName(config.jumpHost)}`;
  if (!config.proxy) return name;
  const { type, host, port } = config.proxy;
  return `${name}/via/${type}:${endpointName(host, port)}`;
}

/**
 * Asks the server for a key of these types first. A server has several keys and
 * shows the one the client prefers, so without this a known server could answer
 * with a key it has not shown before.
 */
export function preferKeysLike(
  connectConfig: ssh2.ConnectConfig,
  keys: readonly Buffer[],
): void {
  const preferred = new Set(
    keys.flatMap((key) => ALGORITHMS_BY_KEY_TYPE[readKeyType(key)] ?? []),
  );
  if (preferred.size === 0) return;
  const others = Object.values(ALGORITHMS_BY_KEY_TYPE)
    .flat()
    .filter((algorithm) => !preferred.has(algorithm));
  // ssh2 does not move an algorithm it already has: take the others out, then
  // put them back at the end.
  connectConfig.algorithms = {
    ...connectConfig.algorithms,
    serverHostKey: { remove: others, append: others } as any,
  };
}

/** Lets the connection through only with this key, and without one not at all. */
export function requireHostKey(
  connectConfig: ssh2.ConnectConfig,
  key: Buffer | undefined,
): void {
  if (key) preferKeysLike(connectConfig, [key]);
  connectConfig.hostVerifier = (shown: Buffer): boolean =>
    key !== undefined && key.equals(shown);
}

/** Whether an entry's names, plain or hashed by `ssh-keygen -H`, include this one. */
function entryNames(names: string, name: string): boolean {
  const [, version, salt, hash] = names.split("|");
  if (version === "1" && salt && hash) {
    const key = Buffer.from(salt, "base64");
    return createHmac("sha1", key).update(name).digest("base64") === hash;
  }
  return names.toLowerCase().split(",").includes(name);
}

/**
 * Makes sure a server is the one it was before. The key a host shows on the
 * first connection is stored; from then on any other key ends the connection
 * before anything secret is sent. The file is read on every connection, so an
 * entry removed with ssh-keygen or an editor counts at once. One GyShell process
 * owns the data folder it lies in.
 */
export class SshHostKeys {
  /** Entries that are not in the file, because there is none or it cannot be written. */
  private unsavedText = "";

  constructor(private readonly filePath?: string) {}

  /** Lets the connection through only with the key known for this host. */
  guard(
    connectConfig: ssh2.ConnectConfig,
    sshConfig: SSHConnectionConfig,
    report: StatusReporter,
    onAccepted?: (key: Buffer) => void,
  ): void {
    const name = hostKeyName(sshConfig);
    try {
      preferKeysLike(connectConfig, this.findKeys(name));
    } catch {
      // The verifier below reads the file again, and refuses and reports it.
    }
    let accepted: Buffer | undefined;
    connectConfig.hostVerifier = (shown: Buffer): boolean => {
      // The key is shown again when a long connection renews its session keys.
      if (accepted) return accepted.equals(shown);
      const key = Buffer.from(shown);
      if (!this.accept(name, key, report)) return false;
      accepted = key;
      onAccepted?.(key);
      return true;
    };
  }

  private accept(name: string, key: Buffer, report: StatusReporter): boolean {
    let known: Buffer[];
    try {
      known = this.findKeys(name);
    } catch (error) {
      report(
        "error",
        `Cannot check the host key of ${name}: ${(error as Error).message}`,
      );
      return false;
    }
    if (known.some((candidate) => candidate.equals(key))) return true;
    if (known.length > 0) {
      this.reportChangedKey(name, known, key, report);
      return false;
    }
    try {
      this.save(name, key);
      report(
        "info",
        `First connection to ${name}. Its host key is trusted from now on: ${describeKey(key)}`,
        { keep: true },
      );
    } catch (error) {
      report(
        "warning",
        `First connection to ${name}: ${describeKey(key)}. This host key could not be saved, so it is only checked until GyShell quits: ${(error as Error).message}`,
        { keep: true },
      );
    }
    return true;
  }

  private reportChangedKey(
    name: string,
    known: Buffer[],
    shown: Buffer,
    report: StatusReporter,
  ): void {
    if (known.some((key) => key.length === 0)) {
      report(
        "error",
        `Cannot check the host key of ${name}: its entry is damaged. Delete its line in ${this.filePath} and reconnect.`,
        { userOnly: true },
      );
      return;
    }
    report(
      "error",
      `The host key of ${name} has changed. Known: ${known.map(describeKey).join(", ")}. Shown now: ${describeKey(shown)}`,
    );
    report(
      "error",
      "Someone may be intercepting the connection, or the server was set up anew. GyShell stopped before sending any password.",
    );
    if (!this.filePath) return;
    if (this.findKeys(name, this.unsavedText).length > 0) {
      report(
        "error",
        "The old key could not be saved and is only remembered until GyShell quits. If you know why the key changed, restart GyShell and reconnect.",
        { userOnly: true },
      );
      return;
    }
    report(
      "error",
      `If you know why the key changed, forget the old one in a local terminal and reconnect: ssh-keygen -R "${name}" -f "${this.filePath}"`,
      { userOnly: true },
    );
  }

  /** Every key stored for the name. A damaged line counts as a key nothing matches. */
  private findKeys(
    name: string,
    text = [this.read(), this.unsavedText].join("\n"),
  ): Buffer[] {
    const keys: Buffer[] = [];
    for (const line of text.split(/\r?\n/)) {
      if (/^\s*([#@]|$)/.test(line)) continue;
      const [names, , key] = line.trim().split(/\s+/);
      if (entryNames(names, name)) {
        keys.push(Buffer.from(key ?? "", "base64"));
      }
    }
    return keys;
  }

  private read(): string {
    if (!this.filePath) return "";
    try {
      return fs.readFileSync(this.filePath, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return "";
      throw error;
    }
  }

  private save(name: string, key: Buffer): void {
    const line = `${name} ${readKeyType(key)} ${key.toString("base64")}\n`;
    if (!this.filePath) {
      this.unsavedText += line;
      return;
    }
    try {
      const text = this.read();
      const lead = text === "" ? FILE_HEADER : text.endsWith("\n") ? "" : "\n";
      fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
      fs.appendFileSync(this.filePath, lead + line, { mode: 0o600 });
    } catch (error) {
      this.unsavedText += line;
      throw error;
    }
  }
}
