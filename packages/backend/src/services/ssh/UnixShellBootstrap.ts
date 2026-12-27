import {
  buildCommandProtocolMarkerPrefix,
  buildInitializationReadyMarker,
  buildBashDebugTrapRecovery,
  buildUnixCommandDispatcherScript,
} from "../terminal/CommandStreamProtocol";
import {
  BASH_PROMPT_MARKS,
  ZSH_PROMPT_MARKS,
} from "../terminal/shell/promptMarks";
import { sftpChmod, sftpUnlink, sftpWriteFile } from "./sftpOperations";
import { quotePosixShellLiteral, type SshExec } from "./sshExec";
import type { SshSftpChannel } from "./SshSftpChannel";

const UNIX_SHELL_BOOTSTRAP_FILE_PREFIX = ".gyshell-bootstrap-";

export function buildUnixShellIntegrationScript(runtimeToken: string): string {
  // This script is staged outside the interactive PTY. Only a short source
  // command is typed into the shell, so line editing never has to echo it.
  const commandMarkerPrefix = buildCommandProtocolMarkerPrefix(runtimeToken);
  const privateIdentifierPrefix = `__gyshell_${runtimeToken}`;
  const initializationAttemptName = `${privateIdentifierPrefix}_initialization_attempt`;
  const protocolName = `${privateIdentifierPrefix}_command_protocol`;
  const inCommandName = `${privateIdentifierPrefix}_in_command`;
  const commandSequenceName = `${privateIdentifierPrefix}_command_seq`;
  const commandNonceName = `${privateIdentifierPrefix}_command_nonce`;
  const dispatchActiveName = `${privateIdentifierPrefix}_dispatch_active`;
  const dispatchInterruptedName = `${privateIdentifierPrefix}_dispatch_interrupted`;
  const dispatchCompletionReadyName = `${privateIdentifierPrefix}_dispatch_completion_ready`;
  const debugPriorName = `${privateIdentifierPrefix}_debug_prior`;
  const dispatcherName = `${privateIdentifierPrefix}_dispatch`;
  const completionName = `${dispatcherName}_complete`;
  const savedPromptEolName = `${privateIdentifierPrefix}_saved_prompt_eol_mark`;
  const preexecHookName = `${privateIdentifierPrefix}_preexec`;
  const precmdBeginHookName = `${privateIdentifierPrefix}_precmd_begin`;
  const precmdHookName = `${privateIdentifierPrefix}_precmd`;
  const savedExitName = `${privateIdentifierPrefix}_command_exit`;
  const cleanPromptCommandsName = `${privateIdentifierPrefix}_prompt_commands`;
  const promptCommandItemName = `${privateIdentifierPrefix}_prompt_command_item`;
  const script = `
if [ -n "$ZSH_VERSION" ]; then
  ${protocolName}=verified
  typeset -gi ${commandSequenceName}=0
  typeset -g ${commandNonceName}=
  typeset -gi ${inCommandName}=0
  typeset -gi ${dispatchActiveName}=0
  typeset -gi ${dispatchCompletionReadyName}=0
  typeset -g ${savedPromptEolName}=
  typeset -gi ${savedExitName}=0
  ${preexecHookName}() { ${ZSH_PROMPT_MARKS.unmark}; if [[ "\${1-}" == ${dispatcherName}\\ * ]]; then return 0; fi; (( ${commandSequenceName} += 1 )); ${inCommandName}=1; ${savedPromptEolName}=\${PROMPT_EOL_MARK-}; builtin printf -v ${commandNonceName} "%04x%04x%04x%04x%04x%04x%04x%04x" "$RANDOM" "$RANDOM" "$RANDOM" "$RANDOM" "$RANDOM" "$RANDOM" "$RANDOM" "$RANDOM"; PROMPT_EOL_MARK="$(builtin printf "\\033]1337;${commandMarkerPrefix}preend;seq=%s;nonce=%s\\007" "$${commandSequenceName}" "$${commandNonceName}")$${savedPromptEolName}"; builtin printf "\\033]1337;${commandMarkerPrefix}preexec;seq=%s;nonce=%s\\007" "$${commandSequenceName}" "$${commandNonceName}"; }
  ${precmdBeginHookName}() { local prior=$?; setopt local_options no_err_exit no_err_return; if [ "\${${dispatchCompletionReadyName}-0}" != 1 ]; then if [ "\${${dispatchInterruptedName}-0}" = 1 ]; then prior=130; fi; ${savedExitName}=$prior; fi; builtin printf "\\033]1337;${commandMarkerPrefix}preend;seq=%s;nonce=%s\\007" "$${commandSequenceName}" "$${commandNonceName}"; }
  ${precmdHookName}() { local ec=$${savedExitName} cwd_b64 home_b64; setopt local_options no_err_exit no_err_return; cwd_b64=$(printf "%s" "$PWD" | base64 | tr -d "\\n"); home_b64=$(printf "%s" "$HOME" | base64 | tr -d "\\n"); ${ZSH_PROMPT_MARKS.mark}; builtin printf "\\033]1337;${commandMarkerPrefix}precmd;seq=%s;nonce=%s;ec=%s;cwd_b64=%s;home_b64=%s\\007" "$${commandSequenceName}" "$${commandNonceName}" "$ec" "$cwd_b64" "$home_b64"; PROMPT_EOL_MARK=$${savedPromptEolName}; ${dispatchCompletionReadyName}=0; ${inCommandName}=0; ${dispatchActiveName}=0; return "$ec"; }
  ${buildUnixCommandDispatcherScript(runtimeToken)}
  autoload -Uz add-zsh-hook 2>/dev/null || true
  add-zsh-hook preexec ${preexecHookName}
  typeset -ga precmd_functions; precmd_functions=(${precmdBeginHookName} \${precmd_functions:#${precmdBeginHookName}})
  precmd_functions=(\${precmd_functions:#${precmdHookName}} ${precmdHookName})
elif [ -n "$BASH_VERSION" ]; then
  ${protocolName}=verified
  ${inCommandName}=0
  ${commandSequenceName}=0
  ${commandNonceName}=
  ${savedExitName}=0
  ${dispatchActiveName}=0
  ${dispatchCompletionReadyName}=0
  ${preexecHookName}() {
    local ${debugPriorName}=$?
    if shopt -q extdebug; then builtin trap - DEBUG; return 0; fi
    if [ "\${${dispatchActiveName}-0}" = 1 ]; then
      return 0
    fi
    case "$BASH_COMMAND" in
      ${dispatcherName}*|${completionName}*|${precmdBeginHookName}*|${precmdHookName}*|${preexecHookName}* ) return 0 ;;
    esac
    case "\${FUNCNAME[1]-}" in ${dispatcherName}|${completionName}) return 0 ;; esac
    if [ "$${inCommandName}" = "0" ]; then
      ${inCommandName}=1
      ${BASH_PROMPT_MARKS.unmark}
      ${commandSequenceName}=$(($${commandSequenceName} + 1))
      printf -v ${commandNonceName} "%04x%04x%04x%04x%04x%04x%04x%04x" "$RANDOM" "$RANDOM" "$RANDOM" "$RANDOM" "$RANDOM" "$RANDOM" "$RANDOM" "$RANDOM"
      builtin printf "\\033]1337;${commandMarkerPrefix}preexec;seq=%s;nonce=%s\\007" "$${commandSequenceName}" "$${commandNonceName}"
    fi
    return 0
  }
  ${buildUnixCommandDispatcherScript(runtimeToken)}
  if ! shopt -q extdebug; then trap '${preexecHookName}' DEBUG; fi
  ${precmdBeginHookName}() {
    local ${debugPriorName}=$?
    if [ "\${${dispatchCompletionReadyName}-0}" != 1 ]; then ${savedExitName}="$${debugPriorName}"; fi
    ${buildBashDebugTrapRecovery(privateIdentifierPrefix)}
    ${inCommandName}=1
    builtin printf "\\033]1337;${commandMarkerPrefix}preend;seq=%s;nonce=%s\\007" "$${commandSequenceName}" "$${commandNonceName}"
  }
  ${precmdHookName}() {
    local ec="$${savedExitName}"
    local cwd_b64 home_b64
    cwd_b64=$(printf "%s" "$PWD" | base64 | tr -d "\\n")
    home_b64=$(printf "%s" "$HOME" | base64 | tr -d "\\n")
    ${BASH_PROMPT_MARKS.mark}
    builtin printf "\\033]1337;${commandMarkerPrefix}precmd;seq=%s;nonce=%s;ec=%s;cwd_b64=%s;home_b64=%s\\007" "$${commandSequenceName}" "$${commandNonceName}" "$ec" "$cwd_b64" "$home_b64"
    ${dispatchCompletionReadyName}=0
    ${inCommandName}=0
    ${dispatchActiveName}=0
    return "$ec"
  }
  if [[ "$(declare -p PROMPT_COMMAND 2>/dev/null)" == "declare -a"* ]]; then
    ${cleanPromptCommandsName}=()
    for ${promptCommandItemName} in "\${PROMPT_COMMAND[@]}"; do
      case "$${promptCommandItemName}" in
        ${precmdBeginHookName}|${precmdHookName}) ;;
        *) ${cleanPromptCommandsName}+=("$${promptCommandItemName}") ;;
      esac
    done
    PROMPT_COMMAND=(${precmdBeginHookName} "\${${cleanPromptCommandsName}[@]}" ${precmdHookName})
    unset ${cleanPromptCommandsName} ${promptCommandItemName}
  else
    ${cleanPromptCommandsName}="\${PROMPT_COMMAND-}"
    while [[ "$${cleanPromptCommandsName}" == "${precmdBeginHookName}; "* ]]; do
      ${cleanPromptCommandsName}="\${${cleanPromptCommandsName}#${precmdBeginHookName}; }"
    done
    while [[ "$${cleanPromptCommandsName}" == *"; ${precmdHookName}" ]]; do
      ${cleanPromptCommandsName}="\${${cleanPromptCommandsName}%; ${precmdHookName}}"
    done
    [ "$${cleanPromptCommandsName}" = "${precmdBeginHookName}" ] && ${cleanPromptCommandsName}=
    [ "$${cleanPromptCommandsName}" = "${precmdHookName}" ] && ${cleanPromptCommandsName}=
    PROMPT_COMMAND="${precmdBeginHookName}\${${cleanPromptCommandsName}:+; $${cleanPromptCommandsName}}; ${precmdHookName}"
    unset ${cleanPromptCommandsName}
  fi
fi
command printf '%s\n' "__GYSHELL_COMMAND_PROTOCOL__=\${${protocolName}:-unsupported}"
command printf '%s:%s\n' '${buildInitializationReadyMarker(runtimeToken)}' "$${initializationAttemptName}"
`.trim();
  return script;
}

/**
 * The private startup file of a Unix shell: staged on the host before the
 * interactive shell opens, sourced by one short line, deleted once the shell is
 * ready or the session ends.
 */
export class UnixShellBootstrap {
  private remotePath: string | undefined;
  private staging: Promise<void> | undefined;
  private cleanupPromise: Promise<void> | undefined;
  /** The session is done with the file, or over: nothing may be written any more. */
  private released = false;

  constructor(
    private readonly commandProtocolToken: string,
    private readonly sftp: SshSftpChannel,
    private readonly exec: SshExec,
  ) {}

  /** True while the file may exist on the host: being written, there, or being deleted. */
  get needsCleanup(): boolean {
    return Boolean(this.staging || this.remotePath || this.cleanupPromise);
  }

  async stage(): Promise<void> {
    const staging = this.writeFile();
    this.staging = staging;
    try {
      await staging;
    } finally {
      this.staging = undefined;
    }
  }

  private async writeFile(): Promise<void> {
    const bootstrapPath = `/tmp/${UNIX_SHELL_BOOTSTRAP_FILE_PREFIX}${this.commandProtocolToken}.sh`;
    const script = buildUnixShellIntegrationScript(this.commandProtocolToken);
    const content = Buffer.from(`${script}\n`, "utf8");

    const sftp = this.sftp.current;
    if (sftp) {
      try {
        await sftpWriteFile(sftp, bootstrapPath, content, {
          mode: 0o600,
        });
        await sftpChmod(sftp, bootstrapPath, 0o600);
        this.remotePath = bootstrapPath;
        return;
      } catch {
        try {
          await sftpUnlink(sftp, bootstrapPath);
        } catch {}
        // Some SFTP servers restrict /tmp even when an exec channel can use it.
      }
    }

    if (this.released) {
      throw new Error("The session ended while its bootstrap was being staged");
    }
    const stagedMarker = `__GYSHELL_BOOTSTRAP_STAGED__:${this.commandProtocolToken}`;
    const result = await this.exec(
      [
        "umask 077",
        `command cat > ${quotePosixShellLiteral(bootstrapPath)}`,
        `command chmod 600 ${quotePosixShellLiteral(bootstrapPath)}`,
        `command printf '%s' ${quotePosixShellLiteral(stagedMarker)}`,
      ].join(" && "),
      15_000,
      { stdin: `${script}\n` },
    );
    if (!String(result.stdout || "").includes(stagedMarker)) {
      throw new Error("Remote Unix shell bootstrap could not be staged");
    }
    this.remotePath = bootstrapPath;
  }

  /** The one line typed into the interactive shell for an attempt. */
  buildLaunchCommand(attempt: number): string {
    const attemptVariable = `__gyshell_${this.commandProtocolToken}_initialization_attempt`;
    const assignment = `${attemptVariable}=${attempt};`;
    if (this.remotePath) {
      return `  ${assignment} . ${quotePosixShellLiteral(this.remotePath)}\n`;
    }

    const script = buildUnixShellIntegrationScript(this.commandProtocolToken);
    const encodedScript = Buffer.from(script).toString("base64");
    return `  ${assignment} eval "$(printf '%s' '${encodedScript}' | base64 -d 2>/dev/null || printf '%s' '${encodedScript}' | base64 --decode 2>/dev/null)"\n`;
  }

  /**
   * Deletes the staged file, once it is written if that is still going on. Needs
   * the SSH connection, so it runs before the transport closes.
   */
  release(): Promise<void> {
    if (this.cleanupPromise) {
      return this.cleanupPromise;
    }
    this.released = true;
    if (!this.needsCleanup) return Promise.resolve();

    const cleanup = (async (): Promise<void> => {
      if (this.staging) await this.staging.catch(() => {});
      const bootstrapPath = this.remotePath;
      this.remotePath = undefined;
      if (!bootstrapPath) return;
      const sftp = this.sftp.current;
      if (sftp) {
        try {
          await sftpUnlink(sftp, bootstrapPath);
          return;
        } catch {
          // Fall through to the exec channel while the SSH client is still live.
        }
      }
      await this.exec(
        `command rm -f ${quotePosixShellLiteral(bootstrapPath)}`,
        3000,
      );
    })();
    this.cleanupPromise = cleanup;
    void cleanup.then(
      () => {
        if (this.cleanupPromise === cleanup) {
          this.cleanupPromise = undefined;
        }
      },
      () => {
        if (this.cleanupPromise === cleanup) {
          this.cleanupPromise = undefined;
        }
      },
    );
    return cleanup;
  }
}
