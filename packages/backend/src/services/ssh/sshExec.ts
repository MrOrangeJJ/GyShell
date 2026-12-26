import type * as ssh2 from "ssh2";
import { StringDecoder } from "node:string_decoder";
import type { TerminalExecOptions } from "../../types";

export interface SshExecResult {
  stdout: string;
  stderr: string;
}

/** Runs one command on a session's own SSH connection. */
export type SshExec = (
  command: string,
  timeoutMs?: number,
  options?: TerminalExecOptions,
) => Promise<SshExecResult>;

/** Runs one command on its own exec channel and collects its output. */
export async function execCollect(
  client: ssh2.Client,
  command: string,
  timeoutMs = 6000,
  options?: TerminalExecOptions,
): Promise<SshExecResult> {
  return await new Promise((resolve, reject) => {
    let stdout = "";
    let stderr = "";
    const stdoutDecoder = new StringDecoder("utf8");
    const stderrDecoder = new StringDecoder("utf8");
    let settled = false;

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      reject(new Error(`exec timeout: ${command}`));
    }, timeoutMs);

    client.exec(command, (err, stream) => {
      if (err) {
        clearTimeout(timer);
        reject(err);
        return;
      }

      stream.on("data", (d: Buffer) => {
        stdout += stdoutDecoder.write(d);
      });
      stream.stderr.on("data", (d: Buffer) => {
        stderr += stderrDecoder.write(d);
      });
      stream.on("close", () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        stdout += stdoutDecoder.end();
        stderr += stderrDecoder.end();
        resolve({ stdout, stderr });
      });
      if (options?.stdin !== undefined) {
        try {
          stream.end(options.stdin);
        } catch (error) {
          clearTimeout(timer);
          reject(error);
          return;
        }
      }
    });
  });
}

export const quotePosixShellLiteral = (value: string): string =>
  `'${value.replace(/'/g, `'"'"'`)}'`;
