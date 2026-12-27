import { STAGED_SCRIPT_START } from './commands/stagedScript'
import { BASH_PROMPT_MARKS, ZSH_PROMPT_MARKS } from './shell/promptMarks'
import { Buffer } from 'node:buffer'

const GYSHELL_OSC_INTRODUCER = '\x1b]1337;'
const GYSHELL_OSC_TERMINATOR = '\x07'
const LEGACY_GYSHELL_MARKER_PREFIX = 'gyshell_'
const COMMAND_PROTOCOL_TOKEN_PATTERN = /^[0-9a-f]{32}$/
const MAX_PROTOCOL_MARKER_LENGTH = 16 * 1024
const INITIALIZATION_READY_MARKER_PREFIX = '__GYSHELL_READY__'
const POWERSHELL_INITIALIZATION_READY_OSC = 'gyshell-init-ready'

/**
 * Builds a per-runtime marker used only while a backend is consuming shell
 * initialization output. Runtime scoping prevents an unrelated banner from
 * being mistaken for the completion of the current bootstrap.
 */
export const buildInitializationReadyMarker = (
  runtimeToken?: string,
  attempt?: number
): string => {
  if (runtimeToken === undefined) {
    if (attempt !== undefined) {
      throw new Error('Initialization attempt requires a runtime token')
    }
    return INITIALIZATION_READY_MARKER_PREFIX
  }
  if (!COMMAND_PROTOCOL_TOKEN_PATTERN.test(runtimeToken)) {
    throw new Error('Invalid command protocol runtime token')
  }
  const runtimeMarker = `${INITIALIZATION_READY_MARKER_PREFIX}:${runtimeToken}`
  if (attempt === undefined) return runtimeMarker
  if (!Number.isSafeInteger(attempt) || attempt < 1) {
    throw new Error('Invalid shell initialization attempt')
  }
  return `${runtimeMarker}:${attempt}`
}

/**
 * Builds the non-rendering readiness record used by PowerShell runtimes.
 * Unlike a printable line, an OSC record is not retained in the Windows
 * console screen and therefore cannot be replayed by a ConPTY resize.
 */
export const buildPowerShellInitializationReadySequence = (
  runtimeToken?: string,
  attempt?: number
): string => {
  if (runtimeToken === undefined) {
    if (attempt !== undefined) {
      throw new Error('Initialization attempt requires a runtime token')
    }
  } else if (!COMMAND_PROTOCOL_TOKEN_PATTERN.test(runtimeToken)) {
    throw new Error('Invalid command protocol runtime token')
  }
  if (attempt !== undefined && (!Number.isSafeInteger(attempt) || attempt < 1)) {
    throw new Error('Invalid shell initialization attempt')
  }

  const fields = [POWERSHELL_INITIALIZATION_READY_OSC]
  if (runtimeToken !== undefined) fields.push(`runtime=${runtimeToken}`)
  if (attempt !== undefined) fields.push(`attempt=${attempt}`)
  return `${GYSHELL_OSC_INTRODUCER}${fields.join(';')}${GYSHELL_OSC_TERMINATOR}`
}

/**
 * Builds the printable readiness record used by PowerShell when node-pty has
 * to fall back to winpty. winpty replays the console screen buffer and may
 * omit non-rendering OSC sequences, so this record must occupy a visible line.
 */
export const buildPowerShellInitializationReadyMarker = (
  runtimeToken?: string,
  attempt?: number
): string => buildInitializationReadyMarker(runtimeToken, attempt)

const LINE_ENDS: readonly string[] = ['\r', '\n']
/** winpty shows a line by its text and by clearing what is behind it; the line break comes with the next line only. */
export const WINPTY_LINE_ENDS: readonly string[] = [...LINE_ENDS, '\x1b[0K']

/**
 * Locates a ready marker only when it is framed as a complete terminal line.
 * Shell echo or tracing may contain the marker text, but not as the isolated
 * protocol record emitted by the bootstrap.
 */
export const findInitializationReadyMarkerLine = (
  buffer: string,
  marker: string,
  lineEnds = LINE_ENDS
): number => {
  if (!marker) return -1
  let searchOffset = 0
  while (searchOffset < buffer.length) {
    const markerOffset = buffer.indexOf(marker, searchOffset)
    if (markerOffset < 0) return -1
    const preceding = buffer[markerOffset - 1]
    const following = markerOffset + marker.length
    if (
      (markerOffset === 0 || preceding === '\r' || preceding === '\n') &&
      lineEnds.some((lineEnd) => buffer.startsWith(lineEnd, following))
    ) {
      return markerOffset
    }
    searchOffset = markerOffset + 1
  }
  return -1
}

/** Finds either a framed Unix marker line or an exact PowerShell OSC record. */
export const findInitializationReadyRecord = (
  buffer: string,
  record: string,
  lineEnds = LINE_ENDS
): number => {
  if (
    record.startsWith(GYSHELL_OSC_INTRODUCER) &&
    record.endsWith(GYSHELL_OSC_TERMINATOR)
  ) {
    return buffer.indexOf(record)
  }
  return findInitializationReadyMarkerLine(buffer, record, lineEnds)
}

/**
 * Consumes exactly the first complete expected marker line from an
 * initialization buffer. Bytes after it are ordinary terminal data,
 * including any later text that happens to contain the same marker literal.
 */
export const consumeInitializationReadyMarker = (
  buffer: string,
  marker: string
): string | undefined => {
  const markerOffset = findInitializationReadyMarkerLine(buffer, marker)
  return markerOffset === -1
    ? undefined
    : buffer.slice(markerOffset + marker.length)
}

/** Consumes one complete initialization record while preserving its suffix. */
export const consumeInitializationReadyRecord = (
  buffer: string,
  record: string,
  lineEnds = LINE_ENDS
): string | undefined => {
  const recordOffset = findInitializationReadyRecord(buffer, record, lineEnds)
  return recordOffset === -1
    ? undefined
    : buffer.slice(recordOffset + record.length)
}

/**
 * Returns the marker namespace shared by a runtime's shell hooks and parser.
 * Omitting the token intentionally preserves the legacy namespace for fake
 * backends and protocol tests that do not model a real shell runtime.
 */
export const buildCommandProtocolMarkerPrefix = (runtimeToken?: string): string => {
  if (runtimeToken === undefined) {
    return LEGACY_GYSHELL_MARKER_PREFIX
  }
  if (!COMMAND_PROTOCOL_TOKEN_PATTERN.test(runtimeToken)) {
    throw new Error('Invalid command protocol runtime token')
  }
  return `gyshell_${runtimeToken}_`
}

export const buildUnixCommandDispatcherName = (runtimeToken: string): string => {
  buildCommandProtocolMarkerPrefix(runtimeToken)
  return `__gyshell_${runtimeToken}_dispatch`
}

export const buildUnixCommandCompletionName = (runtimeToken: string): string =>
  `${buildUnixCommandDispatcherName(runtimeToken)}_complete`

const quotePosixShellLiteral = (value: string): string =>
  `'${value.replace(/'/g, `'"'"'`)}'`

/**
 * Only printable ASCII is typed as it is. Without a UTF-8 locale, as is common
 * over SSH, Readline takes the bytes of other characters for Meta keys.
 */
const encodePosixPrintfBPayload = (value: string): string =>
  Array.from(value, (scalar) => {
    const codePoint = scalar.codePointAt(0)!
    if (scalar === '\\') return '\\x5c'
    if (codePoint <= 0x1f || codePoint >= 0x7f) {
      return Buffer.from(scalar, 'utf8')
        .toString('hex')
        .replace(/../g, (byte) => `\\x${byte}`)
    }
    return scalar
  }).join('')

/**
 * Builds one interactive input unit without moving the user command into a
 * function scope. The dispatcher stores only the command text; `eval` itself
 * remains at the interactive shell's top level, so declarations, positional
 * parameters, `local`, and `return` keep their native shell semantics.
 */
export const buildUnixDispatchedCommand = (
  runtimeToken: string,
  expectedSequence: number,
  requestNonce: string,
  command: string
): string => {
  if (!Number.isSafeInteger(expectedSequence) || expectedSequence < 1) {
    throw new Error('Invalid command protocol sequence')
  }
  if (!/^[A-Za-z0-9_-]{8,128}$/.test(requestNonce)) {
    throw new Error('Invalid command protocol request nonce')
  }
  const privatePrefix = `__gyshell_${runtimeToken}`
  const dispatcherName = buildUnixCommandDispatcherName(runtimeToken)
  const completionName = buildUnixCommandCompletionName(runtimeToken)
  const restoreName = `${dispatcherName}_restore`
  const startName = `${dispatcherName}_start`
  const debugPrepareName = `${dispatcherName}_prepare_debug`
  const evaluatedName = `${privatePrefix}_dispatch_evaluated`
  const savedExitName = `${privatePrefix}_command_exit`
  const debugTrapFileName = `${privatePrefix}_dispatch_debug_trap_file`
  const debugFilterName = `${privatePrefix}_dispatch_debug_filter`
  const debugRestoringName = `${privatePrefix}_dispatch_debug_restoring`
  const debugRestoreCommandName = `${privatePrefix}_dispatch_debug_restore_command`
  const debugFilteredName = `${privatePrefix}_dispatch_debug_filtered`
  const debugRemovedName = `${privatePrefix}_dispatch_debug_removed`
  const initialize = `${dispatcherName} "$?" ${expectedSequence} ${requestNonce} ${quotePosixShellLiteral(encodePosixPrintfBPayload(command))}`
  // A human draft may consume or skip the dispatcher while leaving its tail
  // syntactically valid. Only the initializer installs this request's nonce;
  // without it, neither evaluate a payload nor emit request-owned bookends.
  const body = [
    `[ -z "\${BASH_VERSION-}" ] || builtin trap -p DEBUG > "$${debugTrapFileName}"`,
    '[ -z "${BASH_VERSION-}" ] || builtin trap - DEBUG',
    `[ -z "\${BASH_VERSION-}" ] || ${debugPrepareName}`,
    // Bash 3.2 undoes a DEBUG trap that a function sets: it is set from here.
    `[ -z "\${BASH_VERSION-}" ] || [ "$${debugFilteredName}" != 1 ] || builtin trap '${debugFilterName} "$?" || builtin eval -- "$${debugRestoreCommandName}"' DEBUG`,
    `${startName} ${expectedSequence} ${requestNonce}`,
    restoreName,
    `builtin eval -- "$${evaluatedName}"`,
    `${completionName} "$?" ${expectedSequence} ${requestNonce}`,
    `[ -z "\${BASH_VERSION-}" ] || ${debugRestoringName}=1`,
    `[ -z "\${BASH_VERSION-}" ] || builtin eval -- "$${debugRestoreCommandName}"`,
    `${debugRemovedName}=0`,
    `${restoreName} "$${savedExitName}"`,
  ].join('; ')
  return `${initialize}; if [[ "\${${privatePrefix}_command_nonce-}" == ${requestNonce} ]]; then ${body}; fi`
}

/**
 * For the first prompt hook of Bash: Ctrl+C has ended a command before its end
 * could put the DEBUG trap back that reports what is typed by hand.
 */
export const buildBashDebugTrapRecovery = (privatePrefix: string): string =>
  `if [ "\${${privatePrefix}_dispatch_debug_removed-0}" = 1 ]; then ${privatePrefix}_dispatch_debug_removed=0; builtin eval -- "$${privatePrefix}_dispatch_debug_restore_command"; fi`

/**
 * Installs the runtime-private bookends used by exec_command. The command is
 * deliberately evaluated by the top-level input unit built above, not by
 * either function. The completion bookend restores only GyShell's hidden
 * prompt hooks around the user's current hook state; the final hidden prompt
 * hook therefore remains the authoritative ready boundary even when the
 * command replaces PROMPT_COMMAND/precmd_functions.
 *
 * There is no INT trap: with one, a shell does not drop the rest of a line on
 * Ctrl+C but goes on with its next command or the next round of a loop. The
 * prompt hooks report the end of an interrupted command instead.
 */
export const buildUnixCommandDispatcherScript = (
  runtimeToken: string
): string => {
  const markerPrefix = buildCommandProtocolMarkerPrefix(runtimeToken)
  const privatePrefix = `__gyshell_${runtimeToken}`
  const dispatcherName = buildUnixCommandDispatcherName(runtimeToken)
  const completionName = buildUnixCommandCompletionName(runtimeToken)
  const restoreName = `${dispatcherName}_restore`
  const startName = `${dispatcherName}_start`
  const attachHooksName = `${dispatcherName}_attach_hooks`
  const debugPrepareName = `${dispatcherName}_prepare_debug`
  const precmdBeginHookName = `${privatePrefix}_precmd_begin`
  const precmdHookName = `${privatePrefix}_precmd`
  const historyHookName = `${privatePrefix}_history`
  const sequenceName = `${privatePrefix}_command_seq`
  const nonceName = `${privatePrefix}_command_nonce`
  const inCommandName = `${privatePrefix}_in_command`
  const savedPromptEolName = `${privatePrefix}_saved_prompt_eol_mark`
  const savedExitName = `${privatePrefix}_command_exit`
  const expectedName = `${privatePrefix}_dispatch_expected`
  const fallbackName = `${privatePrefix}_dispatch_fallback`
  const priorInputName = `${privatePrefix}_dispatch_prior_input`
  const priorExitName = `${privatePrefix}_dispatch_prior_exit`
  const parseExitName = `${privatePrefix}_dispatch_parse_exit`
  const parseArgumentName = `${privatePrefix}_dispatch_parse_argument`
  const inputName = `${privatePrefix}_dispatch_input`
  const payloadName = `${privatePrefix}_dispatch_payload`
  const evaluatedName = `${privatePrefix}_dispatch_evaluated`
  const roundName = `${privatePrefix}_dispatch_round`
  const dispatchExitName = `${privatePrefix}_dispatch_exit`
  const dispatchActiveName = `${privatePrefix}_dispatch_active`
  const interruptedName = `${privatePrefix}_dispatch_interrupted`
  const completionReadyName = `${privatePrefix}_dispatch_completion_ready`
  const savedDebugTrapName = `${privatePrefix}_dispatch_saved_debug_trap`
  const savedDebugBodyName = `${privatePrefix}_dispatch_saved_debug_body`
  const quotedDebugTrapName = `${privatePrefix}_dispatch_quoted_debug_trap`
  const debugTrapFileName = `${privatePrefix}_dispatch_debug_trap_file`
  const debugFilterName = `${privatePrefix}_dispatch_debug_filter`
  const debugPriorName = `${privatePrefix}_dispatch_debug_prior`
  const debugRestoringName = `${privatePrefix}_dispatch_debug_restoring`
  const debugRestoreCommandName = `${privatePrefix}_dispatch_debug_restore_command`
  const debugFilteredName = `${privatePrefix}_dispatch_debug_filtered`
  const debugRemovedName = `${privatePrefix}_dispatch_debug_removed`
  const cleanPromptCommandsName = `${privatePrefix}_dispatch_prompt_commands`
  const promptCommandItemName = `${privatePrefix}_dispatch_prompt_command_item`
  const historyPattern = `*${dispatcherName} *`
  // Also inside the subshell that a script with `exit` gets.
  const stagedScripts = `*${quotePosixShellLiteral(STAGED_SCRIPT_START)}*`
  return [
    `${historyHookName}() {`,
    `  if [ -n "\${ZSH_VERSION-}" ] && [[ "\${1-}" == *"${dispatcherName} "* ]]; then setopt local_options no_err_exit no_err_return; return 1; fi`,
    '  return 0',
    '}',
    `${debugTrapFileName}="\${TMPDIR:-/tmp}/${privatePrefix}-debug-trap-$$"`,
    `${debugPrepareName}() {`,
    `  ${savedDebugTrapName}="$(<"$${debugTrapFileName}")"`,
    `  command rm -f -- "$${debugTrapFileName}" 2>/dev/null || true`,
    `  ${savedDebugBodyName}=`,
    `  ${debugRestoreCommandName}=`,
    `  case "$${savedDebugTrapName}" in`,
    `    trap\\ --\\ *\\ DEBUG)`,
    `      ${quotedDebugTrapName}="\${${savedDebugTrapName}#trap -- }"`,
    `      ${quotedDebugTrapName}="\${${quotedDebugTrapName}% DEBUG}"`,
    `      builtin eval -- "${savedDebugBodyName}=$${quotedDebugTrapName}"`,
    `      ${debugRestoreCommandName}="$${savedDebugTrapName}"`,
    `      ;;`,
    `  esac`,
    `  if [ "$${savedDebugBodyName}" = "${privatePrefix}_preexec" ]; then ${savedDebugBodyName}=; fi`,
    `  if [ -z "$${debugRestoreCommandName}" ]; then`,
    `    if shopt -q extdebug; then ${debugRestoreCommandName}='builtin trap - DEBUG'; else ${debugRestoreCommandName}="builtin trap '${privatePrefix}_preexec' DEBUG"; fi`,
    `  fi`,
    `  ${debugRestoringName}=0`,
    // Bash loses a Ctrl+C that arrives while a DEBUG trap runs, and it runs
    // before every command: in a loop of builtins, version 3.2 lost every
    // second one. So there is none, unless the user has set one, or the
    // command may take our prompt hooks away. Not covered: a sourced file does
    // that and is interrupted; the tab then stays busy until the next Enter.
    `  if [ -n "$${savedDebugBodyName}" ] || [[ "$${payloadName}" == *PROMPT_COMMAND* ]]; then ${debugFilteredName}=1; ${debugRemovedName}=0; else ${debugFilteredName}=0; ${debugRemovedName}=1; fi`,
    '}',
    `${debugFilterName}() {`,
    `  local ${debugPriorName}="$1"`,
    `  if [ "\${${debugRestoringName}-0}" = 1 ]; then return 0; fi`,
    // This trap still at the prompt: Ctrl+C has ended the input unit before the
    // completion bookend. The caller then puts the user's trap back in place.
    `  if [ "\${BASH_COMMAND-}" = ${precmdBeginHookName} ]; then ${savedExitName}="$${debugPriorName}"; ${completionReadyName}=1; return 1; fi`,
    `  case "\${FUNCNAME[1]-}" in ${dispatcherName}|${startName}|${restoreName}|${completionName}|${attachHooksName}|${precmdBeginHookName}|${precmdHookName}) return 0 ;; esac`,
    `  case "\${BASH_COMMAND-}" in *${privatePrefix}_dispatch*) return 0 ;; esac`,
    // The command has taken our prompt hooks away. Interrupted now, it would
    // leave a prompt that tells nobody. An exported value is for child shells.
    `  case "\${PROMPT_COMMAND[*]-}" in *${precmdBeginHookName}*${precmdHookName}*) ;; *) case "$(declare -p PROMPT_COMMAND 2>/dev/null)" in "declare -"*x*" PROMPT_COMMAND"*) ;; *) ${attachHooksName} ;; esac ;; esac`,
    `  [ -n "\${${savedDebugBodyName}-}" ] || return 0`,
    `  ${restoreName} "$${debugPriorName}"`,
    `  builtin eval -- "$${savedDebugBodyName}"`,
    '}',
    `${dispatcherName}() {`,
    `  local ${priorInputName}="$1" ${expectedName}="$2" ${fallbackName}="$3" ${inputName}="$4"`,
    `  case "$${priorInputName}" in ''|*[!0-9]*) ${priorInputName}=0 ;; esac`,
    `  ${priorInputName}=$(( $${priorInputName} & 255 ))`,
    `  ${dispatchActiveName}=1`,
    `  ${completionReadyName}=0`,
    `  ${interruptedName}=0`,
    `  builtin printf -v ${payloadName} '%b' "$${inputName}"`,
    `  ${evaluatedName}="$${payloadName}"`,
    // Up to bash 3.2, eval goes on with the next line after Ctrl+C, as no
    // script does. Out of a loop it does not. Two things differ from lines
    // typed one by one, and cannot be had together with that: a stray break or
    // continue ends the script, and so does, in any version, a program that
    // ends itself by SIGINT, since for bash that is a Ctrl+C.
    `  if [ -n "\${BASH_VERSION-}" ] && [ "\${BASH_VERSION%%.*}" -lt 4 ] && [[ "$${payloadName}" == *$'\\n'* ]]; then ${evaluatedName}='for ${roundName} in 1; do builtin eval -- "$${payloadName}"; done'; fi`,
    // For the same reason. Zsh runs this block after Ctrl+C as well. The last
    // semicolons are for ignore_braces and `emulate sh`.
    `  if [ -n "\${ZSH_VERSION-}" ]; then ${evaluatedName}='{ builtin eval -- "$${payloadName}"; } always { [ "\${TRY_BLOCK_INTERRUPT:-0}" -lt 1 ] || ${interruptedName}=1; ${attachHooksName}; }'; fi`,
    `  ${priorExitName}="$${priorInputName}"`,
    `  ${parseExitName}=0`,
    `  ${sequenceName}="$${expectedName}"`,
    `  ${nonceName}="$${fallbackName}"`,
    `  ${inCommandName}=1`,
    '  if [ -n "${ZSH_VERSION-}" ]; then',
    `    ${ZSH_PROMPT_MARKS.unmark}`,
    `    ${savedPromptEolName}=\${PROMPT_EOL_MARK-}`,
    `    PROMPT_EOL_MARK="$(builtin printf "\\033]1337;${markerPrefix}preend;seq=%s;nonce=%s\\007" "$${expectedName}" "$${fallbackName}")$${savedPromptEolName}"`,
    `    case "$${payloadName}" in ${stagedScripts}) ;; *) builtin print -s -- "$${payloadName}" 2>/dev/null || true ;; esac`,
    '  elif [ -n "${BASH_VERSION-}" ]; then',
    `    ${BASH_PROMPT_MARKS.unmark}`,
    `    case "$${payloadName}" in ${stagedScripts}) ;; *) builtin history -s "$${payloadName}" 2>/dev/null || true ;; esac`,
    `    if shopt -q extglob; then BASH_ENV= "$BASH" --noprofile --norc -O extglob -n <<< "$${payloadName}" 2>/dev/null || ${parseExitName}=$?; else BASH_ENV= "$BASH" --noprofile --norc -n <<< "$${payloadName}" 2>/dev/null || ${parseExitName}=$?; fi`,
    '  fi',
    '}',
    `${startName}() {`,
    `  local ${expectedName}="$1" ${fallbackName}="$2"`,
    `  builtin printf "\\033]1337;${markerPrefix}preexec;seq=%s;nonce=%s\\007" "$${expectedName}" "$${fallbackName}"`,
    '}',
    `${restoreName}() {`,
    // $? of the command before; under these options it would end this line, or the shell.
    '  if [ -n "${ZSH_VERSION-}" ] && [[ -o err_exit || -o err_return ]]; then return 0; fi',
    `  return "\${1-\${${priorExitName}-0}}"`,
    '}',
    `${attachHooksName}() {`,
    '  if [ -n "${ZSH_VERSION-}" ]; then',
    `    autoload -Uz add-zsh-hook 2>/dev/null || true`,
    `    add-zsh-hook zshaddhistory ${historyHookName} 2>/dev/null || true`,
    `    typeset -ga precmd_functions`,
    `    precmd_functions=(${precmdBeginHookName} \${precmd_functions:#${precmdBeginHookName}})`,
    `    precmd_functions=(\${precmd_functions:#${precmdHookName}} ${precmdHookName})`,
    '  elif [ -n "${BASH_VERSION-}" ]; then',
    `    case ":\${HISTIGNORE-}:" in *":${historyPattern}:"*) ;; *) HISTIGNORE="\${HISTIGNORE:+$HISTIGNORE:}${historyPattern}" ;; esac`,
    `    if [[ "$(declare -p PROMPT_COMMAND 2>/dev/null)" == "declare -a"* ]]; then`,
    `      ${cleanPromptCommandsName}=()`,
    `      for ${promptCommandItemName} in "\${PROMPT_COMMAND[@]}"; do`,
    `        case "$${promptCommandItemName}" in ${precmdBeginHookName}|${precmdHookName}) ;; *) ${cleanPromptCommandsName}+=("$${promptCommandItemName}") ;; esac`,
    '      done',
    `      PROMPT_COMMAND=(${precmdBeginHookName} "\${${cleanPromptCommandsName}[@]}" ${precmdHookName})`,
    `      unset ${cleanPromptCommandsName} ${promptCommandItemName}`,
    '    else',
    `      ${cleanPromptCommandsName}="\${PROMPT_COMMAND-}"`,
    `      ${cleanPromptCommandsName}="\${${cleanPromptCommandsName}//${precmdBeginHookName}; /}"`,
    `      ${cleanPromptCommandsName}="\${${cleanPromptCommandsName}//; ${precmdBeginHookName}/}"`,
    `      ${cleanPromptCommandsName}="\${${cleanPromptCommandsName}//${precmdHookName}; /}"`,
    `      ${cleanPromptCommandsName}="\${${cleanPromptCommandsName}//; ${precmdHookName}/}"`,
    `      while [[ "$${cleanPromptCommandsName}" == "${precmdBeginHookName}; "* ]]; do ${cleanPromptCommandsName}="\${${cleanPromptCommandsName}#${precmdBeginHookName}; }"; done`,
    `      while [[ "$${cleanPromptCommandsName}" == *"; ${precmdHookName}" ]]; do ${cleanPromptCommandsName}="\${${cleanPromptCommandsName}%; ${precmdHookName}}"; done`,
    `      [ "$${cleanPromptCommandsName}" = "${precmdBeginHookName}" ] && ${cleanPromptCommandsName}=`,
    `      [ "$${cleanPromptCommandsName}" = "${precmdHookName}" ] && ${cleanPromptCommandsName}=`,
    `      PROMPT_COMMAND="${precmdBeginHookName}\${${cleanPromptCommandsName}:+; $${cleanPromptCommandsName}}; ${precmdHookName}"`,
    `      unset ${cleanPromptCommandsName}`,
    '    fi',
    // Reattaching runtime-local hooks must not export them to child shells.
    '    export -n PROMPT_COMMAND',
    '  fi',
    '}',
    `${completionName}() {`,
    `  local ${dispatchExitName}="$1" ${expectedName}="$2" ${fallbackName}="$3" ${parseArgumentName}="\${${parseExitName}-0}"`,
    `  if [ "$${dispatchExitName}" = 0 ] && [ "$${parseArgumentName}" != 0 ]; then ${dispatchExitName}="$${parseArgumentName}"; fi`,
    `  ${savedExitName}="$${dispatchExitName}"`,
    `  ${completionReadyName}=1`,
    // The shell may still execute a human-written suffix on this input unit.
    // Close request output here, not when the next prompt is rendered.
    `  builtin printf "\\033]1337;${markerPrefix}preend;seq=%s;nonce=%s\\007" "$${expectedName}" "$${fallbackName}"`,
    `  unset ${payloadName} ${evaluatedName} ${privatePrefix}_dispatch_prior_exit ${parseExitName}`,
    `  ${sequenceName}="$${expectedName}"`,
    `  ${nonceName}="$${fallbackName}"`,
    `  ${inCommandName}=1`,
    `  ${attachHooksName}`,
    `  return "$${dispatchExitName}"`,
    '}',
    'if [ -n "${ZSH_VERSION-}" ]; then',
    '  autoload -Uz add-zsh-hook 2>/dev/null || true',
    `  add-zsh-hook zshaddhistory ${historyHookName} 2>/dev/null || true`,
    'elif [ -n "${BASH_VERSION-}" ]; then',
    `  case ":\${HISTIGNORE-}:" in *":${historyPattern}:"*) ;; *) HISTIGNORE="\${HISTIGNORE:+$HISTIGNORE:}${historyPattern}" ;; esac`,
    'fi',
  ].join('\n')
}

export interface GyShellBoundaryMarker {
  kind: 'preexec' | 'preend' | 'precmd' | 'inputidle'
  sequence?: number
  nonce?: string
  inputRevision?: number
  exitCode?: number
  cwdBase64?: string
  homeBase64?: string
  legacy: boolean
}

export type CommandStreamProtocolEvent =
  | { type: 'text'; text: string }
  | { type: 'marker'; marker: GyShellBoundaryMarker }
  | { type: 'malformed-marker' }

const parseInteger = (value: string | undefined): number | undefined => {
  if (value === undefined || !/^-?\d+$/.test(value)) {
    return undefined
  }
  const parsed = Number(value)
  return Number.isSafeInteger(parsed) ? parsed : undefined
}

const parseMarker = (body: string): GyShellBoundaryMarker | null => {
  const [kind, ...parts] = body.split(';')
  if (
    kind !== 'preexec' &&
    kind !== 'preend' &&
    kind !== 'precmd' &&
    kind !== 'inputidle'
  ) {
    return null
  }

  const fields = new Map<string, string>()
  for (const part of parts) {
    const separator = part.indexOf('=')
    if (separator <= 0) {
      continue
    }
    fields.set(part.slice(0, separator), part.slice(separator + 1))
  }

  const sequence = parseInteger(fields.get('seq'))
  const nonce = fields.get('nonce')
  // The initial prompt has seq=0 but no command nonce yet. Treat its explicit
  // empty field as a legacy/idle marker; only non-empty nonces must satisfy
  // the modern boundary format.
  if (nonce !== undefined && nonce !== '' && !/^[A-Za-z0-9_-]{8,128}$/.test(nonce)) {
    return null
  }
  const exitCode = parseInteger(fields.get('ec'))
  const inputRevision = parseInteger(fields.get('rev'))
  return {
    kind,
    ...(sequence !== undefined ? { sequence } : {}),
    ...(nonce ? { nonce } : {}),
    ...(inputRevision !== undefined ? { inputRevision } : {}),
    ...(exitCode !== undefined ? { exitCode } : {}),
    ...(fields.has('cwd_b64') ? { cwdBase64: fields.get('cwd_b64') } : {}),
    ...(fields.has('home_b64') ? { homeBase64: fields.get('home_b64') } : {}),
    legacy: sequence === undefined || !nonce,
  }
}

/** Removes GyShell OSC protocol frames while preserving event ordering. */
export class CommandStreamProtocol {
  private buffer = ''
  private readonly oscPrefix: string

  constructor(runtimeToken?: string) {
    this.oscPrefix = GYSHELL_OSC_INTRODUCER + buildCommandProtocolMarkerPrefix(runtimeToken)
  }

  feed(chunk: string): CommandStreamProtocolEvent[] {
    if (chunk) {
      this.buffer += chunk
    }
    const events: CommandStreamProtocolEvent[] = []

    while (this.buffer) {
      const markerStart = this.buffer.indexOf(this.oscPrefix)
      if (markerStart === -1) {
        const trailingPrefixLength = this.getTrailingPrefixLength(this.buffer)
        const flushLength = this.buffer.length - trailingPrefixLength
        if (flushLength > 0) {
          events.push({ type: 'text', text: this.buffer.slice(0, flushLength) })
          this.buffer = this.buffer.slice(flushLength)
        }
        break
      }

      if (markerStart > 0) {
        events.push({ type: 'text', text: this.buffer.slice(0, markerStart) })
        this.buffer = this.buffer.slice(markerStart)
        continue
      }

      const belIndex = this.buffer.indexOf('\x07', this.oscPrefix.length)
      const stIndex = this.buffer.indexOf('\x1b\\', this.oscPrefix.length)
      const markerEnd =
        belIndex === -1
          ? stIndex
          : stIndex === -1
            ? belIndex
            : Math.min(belIndex, stIndex)
      if (markerEnd === -1) {
        if (this.buffer.length > MAX_PROTOCOL_MARKER_LENGTH) {
          this.buffer = ''
          events.push({ type: 'malformed-marker' })
        }
        break
      }

      const terminatorLength = markerEnd === stIndex ? 2 : 1
      if (markerEnd > MAX_PROTOCOL_MARKER_LENGTH) {
        events.push({ type: 'malformed-marker' })
        this.buffer = this.buffer.slice(markerEnd + terminatorLength)
        continue
      }
      const body = this.buffer.slice(this.oscPrefix.length, markerEnd)
      const marker = parseMarker(body)
      events.push(marker ? { type: 'marker', marker } : { type: 'malformed-marker' })
      this.buffer = this.buffer.slice(markerEnd + terminatorLength)
    }

    return events
  }

  end(): CommandStreamProtocolEvent[] {
    if (!this.buffer) {
      return []
    }
    const pending = this.buffer
    this.buffer = ''
    if (pending.startsWith(this.oscPrefix)) {
      return [{ type: 'malformed-marker' }]
    }
    return [{ type: 'text', text: pending }]
  }

  private getTrailingPrefixLength(value: string): number {
    const upperBound = Math.min(value.length, this.oscPrefix.length - 1)
    for (let length = upperBound; length > 0; length -= 1) {
      if (value.endsWith(this.oscPrefix.slice(0, length))) {
        return length
      }
    }
    return 0
  }
}
