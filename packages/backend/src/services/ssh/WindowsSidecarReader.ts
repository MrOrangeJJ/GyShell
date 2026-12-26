import { StringDecoder } from "node:string_decoder";
import { COMMAND_CAPTURE_MAX_UTF8_BYTES } from "@gyshell/shared";
import type * as ssh2 from "ssh2";
import {
  buildWindowsPowerShellRequestMarkerPath,
  escapePowerShellSingleQuotedString,
  parseWindowsPowerShellRequestMarkerFile,
  parseWindowsPromptMarkerLine,
  WINDOWS_POWERSHELL_REQUEST_MARKER_MAX_UTF8_BYTES,
  type WindowsPromptMarkerState,
} from "../windowsPowerShellTracking";
import { normalizeDecodedRemotePath, normalizeRemotePath } from "./remotePath";
import type { RemoteShell } from "./RemoteShell";
import {
  isSftpNotFoundError,
  sftpClose,
  sftpOpen,
  sftpReadDirect,
  sftpReadRangeConcurrent,
  sftpStat,
} from "./sftpOperations";
import type { SshExec } from "./sshExec";
import type { SshSftpChannel } from "./SshSftpChannel";

const WINDOWS_PROMPT_MARKER_TAIL_BYTES = 8192;

interface BoundedWindowsCommandOutput {
  text: string;
  observedUtf8Bytes: number;
  truncated: boolean;
}

export const utf8Length = (value: string): number =>
  Buffer.byteLength(value, "utf8");

const takeUtf8Prefix = (value: string, byteLimit: number): string => {
  if (byteLimit <= 0) return "";
  let bytes = 0;
  let result = "";
  for (const scalar of value) {
    const scalarBytes = utf8Length(scalar);
    if (bytes + scalarBytes > byteLimit) break;
    result += scalar;
    bytes += scalarBytes;
  }
  return result;
};

const normalizeBoundedWindowsCommandOutput = (
  decoded: string,
  observedFileBytes: number,
): BoundedWindowsCommandOutput => {
  const text = takeUtf8Prefix(decoded, COMMAND_CAPTURE_MAX_UTF8_BYTES);
  const observedUtf8Bytes = Math.max(0, Math.floor(observedFileBytes));
  return {
    text,
    observedUtf8Bytes,
    truncated: observedUtf8Bytes > utf8Length(text),
  };
};

/**
 * Reads what the PowerShell sidecar wrote: prompt markers and command output.
 * SFTP is the normal way; a PowerShell exec is the way around a failing SFTP
 * channel. With a request id the exact commit file of that request is read and
 * anything malformed is an error; without one, the tail of the journal.
 */
export class WindowsSidecarReader {
  constructor(
    private readonly sidecar: { readonly promptMarkerPath?: string },
    private readonly remote: RemoteShell,
    private readonly sftp: SshSftpChannel,
    private readonly exec: SshExec,
  ) {}

  async readPromptMarkerState(
    expectedRequestId?: string,
  ): Promise<WindowsPromptMarkerState | null> {
    if (!this.sidecar.promptMarkerPath) {
      return null;
    }
    const sftp = await this.sftp.open();
    const markerPath = expectedRequestId
      ? buildWindowsPowerShellRequestMarkerPath(
          this.sidecar.promptMarkerPath,
          expectedRequestId,
        )
      : this.sidecar.promptMarkerPath;
    const normalizedPath = normalizeRemotePath(markerPath);
    let stats: ssh2.Stats;
    try {
      stats = await sftpStat(sftp, normalizedPath);
    } catch (error) {
      if (isSftpNotFoundError(error)) {
        return null;
      }
      throw error;
    }

    const totalSize = Math.max(0, Number(stats.size) || 0);
    if (totalSize <= 0) {
      if (expectedRequestId) {
        throw new Error("Windows sidecar request marker is empty.");
      }
      return null;
    }

    if (
      expectedRequestId &&
      totalSize > WINDOWS_POWERSHELL_REQUEST_MARKER_MAX_UTF8_BYTES
    ) {
      throw new Error(
        "Windows sidecar request marker exceeds its protocol limit.",
      );
    }

    const readSize = expectedRequestId
      ? totalSize
      : Math.min(totalSize, WINDOWS_PROMPT_MARKER_TAIL_BYTES);
    const startOffset = expectedRequestId
      ? 0
      : Math.max(0, totalSize - readSize);
    const handle = await sftpOpen(sftp, normalizedPath, "r");
    try {
      const buffer = Buffer.allocUnsafe(readSize);
      const bytesRead = await sftpReadDirect(
        sftp,
        handle,
        buffer,
        0,
        readSize,
        startOffset,
      );
      if (bytesRead <= 0) {
        if (expectedRequestId) {
          throw new Error("Windows sidecar request marker could not be read.");
        }
        return null;
      }
      const text = buffer.subarray(0, bytesRead).toString("utf8");
      const exactRequestMarker = expectedRequestId
        ? parseWindowsPowerShellRequestMarkerFile(text, expectedRequestId)
        : undefined;
      if (expectedRequestId && !exactRequestMarker) {
        throw new Error("Windows sidecar request marker is malformed.");
      }
      const candidates: Array<string | WindowsPromptMarkerState> =
        exactRequestMarker ? [exactRequestMarker] : text.split(/\r?\n/);
      for (let index = candidates.length - 1; index >= 0; index -= 1) {
        const candidate = candidates[index];
        const parsed =
          typeof candidate === "string"
            ? parseWindowsPromptMarkerLine(candidate)
            : candidate;
        if (parsed) {
          if (expectedRequestId && parsed.requestId !== expectedRequestId) {
            continue;
          }
          return {
            sequence: parsed.sequence,
            exitCode: parsed.exitCode,
            outcomeKnown: parsed.outcomeKnown,
            requestId: parsed.requestId,
            outputObservedUtf8Bytes: parsed.outputObservedUtf8Bytes,
            outputRetainedUtf8Bytes: parsed.outputRetainedUtf8Bytes,
            outputTruncated: parsed.outputTruncated,
            outputCaptureFailed: parsed.outputCaptureFailed,
            cwd: parsed.cwd
              ? normalizeDecodedRemotePath(parsed.cwd) || undefined
              : undefined,
            homeDir: parsed.homeDir
              ? normalizeDecodedRemotePath(parsed.homeDir) || undefined
              : undefined,
            modifiedAtMs: Number.isFinite(Number((stats as any).mtime))
              ? Number((stats as any).mtime) * 1000
              : undefined,
          };
        }
      }
      return null;
    } finally {
      await sftpClose(sftp, handle).catch(() => {});
    }
  }

  async readPromptMarkerStateViaExec(
    expectedRequestId?: string,
  ): Promise<WindowsPromptMarkerState | null> {
    if (!this.sidecar.promptMarkerPath) {
      return null;
    }
    const sourceMarkerPath = expectedRequestId
      ? buildWindowsPowerShellRequestMarkerPath(
          this.sidecar.promptMarkerPath,
          expectedRequestId,
        )
      : this.sidecar.promptMarkerPath;
    const markerPath = this.remote.normalizePowerShellPath(sourceMarkerPath);
    const readMarkerBody = expectedRequestId
      ? `$__gyshell_length=(Get-Item -LiteralPath $__gyshell_marker_path).Length;if($__gyshell_length -gt ${WINDOWS_POWERSHELL_REQUEST_MARKER_MAX_UTF8_BYTES}){[Console]::Error.WriteLine('__GYSHELL_REQUEST_MARKER_OVERSIZE__='+$__gyshell_length)}else{$__gyshell_text=[IO.File]::ReadAllText($__gyshell_marker_path,$__gyshell_utf8)}`
      : "$__gyshell_lines=@(Get-Content -LiteralPath $__gyshell_marker_path -Tail 128 -ErrorAction SilentlyContinue);$__gyshell_text=[string]::Join([Environment]::NewLine,[string[]]$__gyshell_lines)";
    const script = [
      "$__gyshell_utf8=[Text.UTF8Encoding]::new($false)",
      "[Console]::OutputEncoding=$__gyshell_utf8",
      "$OutputEncoding=$__gyshell_utf8",
      `$__gyshell_marker_path='${escapePowerShellSingleQuotedString(markerPath)}'`,
      `if(Test-Path -LiteralPath $__gyshell_marker_path){${expectedRequestId ? "[Console]::Error.WriteLine('__GYSHELL_REQUEST_MARKER_EXISTS__=1');" : ""}${readMarkerBody};if(-not [string]::IsNullOrEmpty($__gyshell_text)){$__gyshell_bytes=$__gyshell_utf8.GetBytes($__gyshell_text);[Console]::OpenStandardOutput().Write($__gyshell_bytes,0,$__gyshell_bytes.Length)}}`,
    ].join(";");
    const encoded = Buffer.from(script, "utf16le").toString("base64");
    const result = await this.exec(
      this.remote.buildPowerShellEncodedInvocation(encoded),
      6000,
    );
    if (
      expectedRequestId &&
      /(?:^|\r?\n)__GYSHELL_REQUEST_MARKER_OVERSIZE__=\d+(?:\r?\n|$)/.test(
        String(result.stderr || ""),
      )
    ) {
      throw new Error(
        "Windows sidecar request marker exceeds its protocol limit.",
      );
    }
    const exactMarkerExists =
      expectedRequestId &&
      /(?:^|\r?\n)__GYSHELL_REQUEST_MARKER_EXISTS__=1(?:\r?\n|$)/.test(
        String(result.stderr || ""),
      );
    const text = String(result.stdout || "").trim();
    if (!text) {
      if (exactMarkerExists) {
        throw new Error("Windows sidecar request marker is empty.");
      }
      return null;
    }
    const parseLines = (
      source: string,
      modifiedAtMs?: number,
    ): WindowsPromptMarkerState | null => {
      const lines = source.split(/\r?\n/);
      for (let index = lines.length - 1; index >= 0; index -= 1) {
        const parsed = parseWindowsPromptMarkerLine(lines[index] || "");
        if (parsed) {
          if (expectedRequestId && parsed.requestId !== expectedRequestId) {
            continue;
          }
          return {
            sequence: parsed.sequence,
            exitCode: parsed.exitCode,
            outcomeKnown: parsed.outcomeKnown,
            requestId: parsed.requestId,
            outputObservedUtf8Bytes: parsed.outputObservedUtf8Bytes,
            outputRetainedUtf8Bytes: parsed.outputRetainedUtf8Bytes,
            outputTruncated: parsed.outputTruncated,
            outputCaptureFailed: parsed.outputCaptureFailed,
            cwd: parsed.cwd
              ? normalizeDecodedRemotePath(parsed.cwd) || undefined
              : undefined,
            homeDir: parsed.homeDir
              ? normalizeDecodedRemotePath(parsed.homeDir) || undefined
              : undefined,
            modifiedAtMs,
          };
        }
      }
      return null;
    };
    if (expectedRequestId) {
      const exact = parseWindowsPowerShellRequestMarkerFile(
        text,
        expectedRequestId,
      );
      if (!exact) {
        throw new Error("Windows sidecar request marker is malformed.");
      }
      return {
        ...exact,
        cwd: exact.cwd
          ? normalizeDecodedRemotePath(exact.cwd) || undefined
          : undefined,
        homeDir: exact.homeDir
          ? normalizeDecodedRemotePath(exact.homeDir) || undefined
          : undefined,
      };
    }
    return parseLines(text);
  }

  async readCommandOutput(
    outputPath: string,
  ): Promise<BoundedWindowsCommandOutput | undefined> {
    const sftp = await this.sftp.open();
    const normalizedPath = normalizeRemotePath(outputPath);
    let handle: Buffer | undefined;
    try {
      const stats = await sftpStat(sftp, normalizedPath);
      const fileBytes = Math.max(0, Number(stats.size) || 0);
      // Read a few look-ahead bytes so a scalar crossing the retention limit
      // can be decoded before the Unicode-safe prefix is selected.
      const bytesToRead = Math.min(
        fileBytes,
        COMMAND_CAPTURE_MAX_UTF8_BYTES + 6,
      );
      handle = await sftpOpen(sftp, normalizedPath, "r");
      const buffer = Buffer.allocUnsafe(bytesToRead);
      const bytesRead = await sftpReadRangeConcurrent(
        sftp,
        handle,
        buffer,
        0,
        bytesToRead,
        0,
      );
      if (bytesRead !== bytesToRead) {
        throw new Error("Windows sidecar output file changed during SFTP read");
      }
      const decoder = new StringDecoder("utf8");
      const decoded = decoder.end(buffer.subarray(0, bytesRead));
      return normalizeBoundedWindowsCommandOutput(decoded, fileBytes);
    } catch (error) {
      if (isSftpNotFoundError(error)) {
        return undefined;
      }
      throw error;
    } finally {
      if (handle) {
        await sftpClose(sftp, handle).catch(() => {});
      }
    }
  }

  async readCommandOutputViaExec(
    outputPath: string,
  ): Promise<BoundedWindowsCommandOutput | undefined> {
    const normalizedPath = this.remote.normalizePowerShellPath(outputPath);
    const readLimit = COMMAND_CAPTURE_MAX_UTF8_BYTES + 6;
    const script = [
      `$__gyshell_output_path='${escapePowerShellSingleQuotedString(normalizedPath)}'`,
      `if(Test-Path -LiteralPath $__gyshell_output_path){$__gyshell_file=[IO.File]::Open($__gyshell_output_path,[IO.FileMode]::Open,[IO.FileAccess]::Read,[IO.FileShare]::ReadWrite);try{$__gyshell_length=$__gyshell_file.Length;[Console]::Error.WriteLine('__GYSHELL_OUTPUT_BYTES__='+$__gyshell_length);$__gyshell_limit=[int][Math]::Min($__gyshell_length,${readLimit});$__gyshell_bytes=New-Object byte[] $__gyshell_limit;$__gyshell_read=0;while($__gyshell_read -lt $__gyshell_limit){$__gyshell_part=$__gyshell_file.Read($__gyshell_bytes,$__gyshell_read,$__gyshell_limit-$__gyshell_read);if($__gyshell_part -le 0){break};$__gyshell_read+=$__gyshell_part};[Console]::OpenStandardOutput().Write($__gyshell_bytes,0,$__gyshell_read);[Console]::Error.WriteLine('__GYSHELL_OUTPUT_READ__='+$__gyshell_read)}finally{$__gyshell_file.Dispose()}}`,
    ].join(";");
    const encoded = Buffer.from(script, "utf16le").toString("base64");
    const result = await this.exec(
      this.remote.buildPowerShellEncodedInvocation(encoded),
      6000,
    );
    const marker = String(result.stderr || "").match(
      /(?:^|\r?\n)__GYSHELL_OUTPUT_BYTES__=(\d+)(?:\r?\n|$)/,
    );
    const readMarker = String(result.stderr || "").match(
      /(?:^|\r?\n)__GYSHELL_OUTPUT_READ__=(\d+)(?:\r?\n|$)/,
    );
    if (!marker || !readMarker) return undefined;
    const observedFileBytes = Number.parseInt(marker[1], 10);
    const actualReadBytes = Number.parseInt(readMarker[1], 10);
    const expectedReadBytes = Math.min(observedFileBytes, readLimit);
    if (
      !Number.isFinite(observedFileBytes) ||
      !Number.isFinite(actualReadBytes) ||
      actualReadBytes !== expectedReadBytes ||
      utf8Length(String(result.stdout || "")) !== actualReadBytes
    ) {
      return undefined;
    }
    return normalizeBoundedWindowsCommandOutput(
      String(result.stdout || ""),
      observedFileBytes,
    );
  }

  async readCommandOutputBestEffort(
    outputPath: string | undefined,
    options?: { preferExec?: boolean },
  ): Promise<BoundedWindowsCommandOutput | undefined> {
    if (!outputPath) {
      return undefined;
    }
    if (options?.preferExec) {
      try {
        return await this.readCommandOutputViaExec(outputPath);
      } catch {
        return undefined;
      }
    }
    try {
      return await this.readCommandOutput(outputPath);
    } catch {
      try {
        return await this.readCommandOutputViaExec(outputPath);
      } catch {
        return undefined;
      }
    }
  }
}
