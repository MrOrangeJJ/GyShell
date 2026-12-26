import type {
  TerminalCommandTrackingToken,
  TerminalCommandTrackingUpdate,
} from "../../types";
import {
  buildWindowsPowerShellDispatchInput,
  buildWindowsPowerShellRequestMarkerPath,
  type WindowsPromptMarkerState,
} from "../windowsPowerShellTracking";
import { normalizeRemotePath } from "./remotePath";
import type { RemoteShell } from "./RemoteShell";
import { sftpUnlink } from "./sftpOperations";
import type { SshSftpChannel } from "./SshSftpChannel";
import type { WindowsPowerShellSidecar } from "./WindowsPowerShellSidecar";
import { utf8Length, type WindowsSidecarReader } from "./WindowsSidecarReader";

interface PromptMarkerRefreshOptions {
  allowCachedFallback?: boolean;
  expectedRequestId?: string;
}

/**
 * Follows single commands through the PowerShell sidecar: a baseline before
 * dispatch, then polling until the marker and the complete output of that
 * command are both readable. Also keeps cwd and home of the remote shell
 * current from the same markers.
 */
export class WindowsCommandTracking {
  constructor(
    private readonly commandProtocolToken: string,
    private readonly remote: RemoteShell,
    private readonly sftp: SshSftpChannel,
    private readonly sidecar: WindowsPowerShellSidecar,
    private readonly reader: WindowsSidecarReader,
  ) {}

  /** Establishes a live baseline. A cached one must never authorize dispatch. */
  async prepare(): Promise<TerminalCommandTrackingToken> {
    let snapshot: WindowsPromptMarkerState | null = null;
    try {
      snapshot = await this.refreshPromptMarkerState({
        allowCachedFallback: false,
      });
    } catch {
      snapshot = null;
    }
    if (!snapshot) {
      const resetOk = await this.sidecar.resetPromptMarker();
      if (!resetOk) {
        throw new Error(
          "Unable to establish a live Windows prompt marker baseline",
        );
      }
      return this.buildTrackingToken(0);
    }
    if (!(await this.sidecar.resetPromptMarker())) {
      throw new Error("Unable to reset the live Windows prompt marker journal");
    }
    return this.buildTrackingToken(snapshot.sequence);
  }

  /** `isCurrentRuntime` is rechecked after every wait: the terminal may have reconnected. */
  async poll(
    token: TerminalCommandTrackingToken,
    isCurrentRuntime: () => boolean,
  ): Promise<TerminalCommandTrackingUpdate | undefined> {
    if (
      token.trackingScopeId &&
      this.commandProtocolToken !== token.trackingScopeId
    ) {
      return undefined;
    }
    const snapshot = token.awaitingInitialFreshMarker
      ? await this.refreshPromptMarkerStateViaExec({
          allowCachedFallback: false,
          expectedRequestId: token.expectedRequestId,
        })
      : await this.refreshPromptMarkerState({
          expectedRequestId: token.expectedRequestId,
        });
    if (!snapshot || snapshot.sequence <= token.baselineSequence) {
      return undefined;
    }
    if (!isCurrentRuntime()) {
      return undefined;
    }
    if (
      token.expectedRequestId &&
      snapshot.requestId !== token.expectedRequestId
    ) {
      return undefined;
    }
    const preferExecOutputRead = Boolean(token.awaitingInitialFreshMarker);
    if (token.awaitingInitialFreshMarker) {
      token.awaitingInitialFreshMarker = false;
    }
    let output = await this.reader.readCommandOutputBestEffort(
      token.commandOutputPath || this.sidecar.commandOutputPath,
      { preferExec: preferExecOutputRead },
    );
    if (!isCurrentRuntime()) {
      return undefined;
    }
    if (
      snapshot.outputCaptureFailed === true &&
      output &&
      snapshot.outputRetainedUtf8Bytes !== output.observedUtf8Bytes
    ) {
      // A failed open can leave the previous request's file in place. Never
      // attach stale bytes to the completed request.
      output = undefined;
    }
    if (
      token.expectCommandOutput &&
      token.commandOutputPath &&
      !output &&
      !(
        snapshot.outputCaptureFailed === true &&
        snapshot.outputRetainedUtf8Bytes === 0
      )
    ) {
      throw new Error("Windows sidecar output file is not readable yet");
    }
    if (token.expectCommandOutput && output) {
      if (snapshot.outputRetainedUtf8Bytes === undefined) {
        throw new Error(
          "Windows sidecar completion marker has no retained output length",
        );
      }
      if (output.observedUtf8Bytes !== snapshot.outputRetainedUtf8Bytes) {
        throw new Error(
          "Windows sidecar output file length does not match its completion marker",
        );
      }
      if (utf8Length(output.text) !== output.observedUtf8Bytes) {
        throw new Error(
          "Windows sidecar output file was not read as one complete UTF-8 transcript",
        );
      }
    }
    if (token.expectedRequestId && this.sidecar.promptMarkerPath) {
      const completedMarkerPath = buildWindowsPowerShellRequestMarkerPath(
        this.sidecar.promptMarkerPath,
        token.expectedRequestId,
      );
      try {
        const sftp = await this.sftp.open();
        await sftpUnlink(sftp, normalizeRemotePath(completedMarkerPath));
      } catch {
        // The runtime-scoped marker is also removed on terminal cleanup and by
        // stale-sidecar retention. A transient unlink failure cannot revoke a
        // completion whose marker and output were already fully validated.
      }
    }
    return {
      mode: "windows-powershell-sidecar",
      sequence: snapshot.sequence,
      exitCode: snapshot.exitCode,
      outcomeKnown: snapshot.outcomeKnown,
      requestId: snapshot.requestId,
      cwd: snapshot.cwd,
      homeDir: snapshot.homeDir,
      output: output?.text,
      outputObservedUtf8Bytes:
        snapshot.outputObservedUtf8Bytes ?? output?.observedUtf8Bytes,
      outputRetainedUtf8Bytes:
        snapshot.outputRetainedUtf8Bytes ?? output?.observedUtf8Bytes,
      outputTruncated: snapshot.outputTruncated ?? output?.truncated,
      outputCaptureFailed: snapshot.outputCaptureFailed,
    };
  }

  async refreshPromptMarkerState(
    options?: PromptMarkerRefreshOptions,
  ): Promise<WindowsPromptMarkerState | null> {
    let next: WindowsPromptMarkerState | null = null;
    try {
      next = await this.reader.readPromptMarkerState(
        options?.expectedRequestId,
      );
    } catch (error) {
      next = await this.reader
        .readPromptMarkerStateViaExec(options?.expectedRequestId)
        .catch(() => {
          throw error;
        });
    }
    return this.applyPromptMarkerState(next, options);
  }

  private async refreshPromptMarkerStateViaExec(
    options?: PromptMarkerRefreshOptions,
  ): Promise<WindowsPromptMarkerState | null> {
    const next = await this.reader.readPromptMarkerStateViaExec(
      options?.expectedRequestId,
    );
    return this.applyPromptMarkerState(next, options);
  }

  private applyPromptMarkerState(
    next: WindowsPromptMarkerState | null,
    options?: PromptMarkerRefreshOptions,
  ): WindowsPromptMarkerState | null {
    if (!next) {
      if (options?.expectedRequestId) {
        return null;
      }
      if (options?.allowCachedFallback === false) {
        return null;
      }
      return this.sidecar.lastPromptMarker || null;
    }
    if (options?.expectedRequestId) {
      return next;
    }
    this.sidecar.rememberPromptMarker(next);
    this.remote.updateLocation(next);
    return next;
  }

  private buildTrackingToken(
    baselineSequence: number,
  ): TerminalCommandTrackingToken {
    return {
      mode: "windows-powershell-sidecar",
      trackingScopeId: this.commandProtocolToken,
      baselineSequence,
      dispatchMode: this.sidecar.commandRequestPath ? "prompt-file" : undefined,
      dispatchInput: this.sidecar.commandRequestPath
        ? buildWindowsPowerShellDispatchInput(this.commandProtocolToken)
        : undefined,
      displayMode: this.sidecar.commandRequestPath
        ? "synthetic-transcript"
        : undefined,
      commandRequestPath: this.sidecar.commandRequestPath,
      commandOutputPath: this.sidecar.commandOutputPath,
    };
  }
}
