/**
 * Classifies Markdown link and image destinations written by the agent in chat
 * replies. Shared by the desktop renderer and mobile-web so both surfaces read
 * the same destination the same way.
 *
 * The agent is asked to link files as `[name](</abs/path#L42>)`, and files on a
 * non-local terminal as `[name](<@terminal(<terminalId>):/abs/path#L42>)`.
 * Web pages stay ordinary `https://` links. Anything else is not actionable.
 */

export type ChatLinkTarget =
  | { kind: 'web'; url: string }
  | {
      kind: 'file'
      /** Exact terminal id from an `@terminal(<id>):` scope, when present. */
      terminalId?: string
      /** Absolute, home-relative (`~`), or cwd-relative path; never URI-encoded. */
      path: string
      /** 1-based first line from `#L42`, `#L42-L50`, `#L42C5`, `:42`, `:42:5`, or `:42-50`. */
      line?: number
    }
  | { kind: 'other' }

const OTHER: ChatLinkTarget = { kind: 'other' }

const WEB_URL_PATTERN = /^https?:\/\/[^/\s]/i
const MAILTO_PATTERN = /^mailto:[^\s]/i
const TERMINAL_SCOPE_PATTERN = /^@terminal\(([^)]*)\):([\s\S]*)$/
const FILE_URL_PATTERN = /^file:\/\/(localhost)?(\/[\s\S]*)$/i
const WINDOWS_FILE_URL_PATH_PATTERN = /^\/[a-z]:[\\/]/i
const EXPLICIT_PATH_PATTERN = /^(?:[\\/]|\.{1,2}[\\/]|~(?:[\\/]|$)|[a-z]:[\\/])/i
const URI_SCHEME_PATTERN = /^([a-z][a-z0-9+.-]*):([\s\S]*)$/i
const COLON_LINE_SUFFIX_PATTERN = /:(\d+)(?::\d+|-\d+)?$/
const FRAGMENT_LINE_PATTERN = /^L(\d+)(?:C\d+)?(?:-L\d+(?:C\d+)?)?$/
const LINE_ONLY_REMAINDER_PATTERN = /^\d+(?::\d+|-\d+)?$/
const CONTROL_CHARACTER_PATTERN = /[\u0000-\u001f\u007f]/

const readLine = (value: string | undefined): number | undefined => {
  if (value === undefined) return undefined
  const line = Number(value)
  return Number.isSafeInteger(line) && line >= 1 ? line : undefined
}

/**
 * `name.ext:42` parses as a URI with the scheme `name.ext`; real schemes such as
 * `vscode:` or `localhost:3000` carry no dot, so a dotted "scheme" followed only
 * by a line suffix is a file name with a line number.
 */
const isFileNameWithLineSuffix = (path: string): boolean => {
  const scheme = URI_SCHEME_PATTERN.exec(path)
  return (
    scheme !== null &&
    scheme[1].includes('.') &&
    LINE_ONLY_REMAINDER_PATTERN.test(scheme[2])
  )
}

/**
 * Splits a destination into the path part and its `#` fragment. A trailing
 * `#L42…` is the line. Otherwise `#` is an anchor only after a document name
 * (`guide.md#install`); elsewhere it is part of the name: `/notes/C#`,
 * `/x/a#b`, `/C#/Program.cs`, `/notes/#1.md`.
 */
const splitFragment = (raw: string): { destination: string; fragment?: string } => {
  const lastHash = raw.lastIndexOf('#')
  if (lastHash >= 0 && FRAGMENT_LINE_PATTERN.test(raw.slice(lastHash + 1))) {
    return { destination: raw.slice(0, lastHash), fragment: raw.slice(lastHash + 1) }
  }
  const firstHash = raw.indexOf('#')
  if (firstHash < 0) return { destination: raw }
  const before = raw.slice(0, firstHash)
  const after = raw.slice(firstHash + 1)
  const isAnchor = after !== '' && !/[\\/.]/.test(after) && /\.[a-z0-9]+$/i.test(before)
  return isAnchor ? { destination: before, fragment: after } : { destination: raw }
}

/**
 * A network share (`//host/share`, `\\host\share`, `\\?\UNC\…`, `\\.\…`).
 * Windows connects to the host to read it, sending the user's credentials, so
 * such paths are not followed.
 */
const isNetworkPath = (path: string): boolean => /^(?:[\\/]{2})/.test(path)

/**
 * Returns what a chat Markdown destination points at.
 *
 * react-markdown percent-encodes destinations before components see them
 * (spaces, non-ASCII characters, and backslashes), so the destination is
 * decoded here, after the `#` fragment is split off (an encoded `%23` belongs
 * to the file name). `?` has no meaning in a path and stays part of it.
 */
export function parseChatLinkTarget(href: unknown): ChatLinkTarget {
  const raw = typeof href === 'string' ? href.trim() : ''
  // empty, or a jump within the reply (`#user-content-fn-v1.2`, a GFM footnote)
  if (!raw || raw.startsWith('#')) return OTHER
  if (WEB_URL_PATTERN.test(raw) || MAILTO_PATTERN.test(raw)) {
    return { kind: 'web', url: raw }
  }

  const { destination: encodedDestination, fragment } = splitFragment(raw)
  if (!encodedDestination) return OTHER

  let path: string
  try {
    path = decodeURIComponent(encodedDestination)
  } catch {
    return OTHER
  }
  if (CONTROL_CHARACTER_PATTERN.test(path)) return OTHER

  let terminalId: string | undefined
  const scope = TERMINAL_SCOPE_PATTERN.exec(path)
  if (scope) {
    if (!scope[1].trim()) return OTHER
    terminalId = scope[1]
    path = scope[2]
  }

  const fileUrl = FILE_URL_PATTERN.exec(path)
  if (fileUrl) {
    path = WINDOWS_FILE_URL_PATH_PATTERN.test(fileUrl[2])
      ? fileUrl[2].slice(1)
      : fileUrl[2]
  } else if (
    !terminalId &&
    !EXPLICIT_PATH_PATTERN.test(path) &&
    URI_SCHEME_PATTERN.test(path) &&
    !isFileNameWithLineSuffix(path)
  ) {
    return OTHER
  }

  let line: number | undefined
  if (fragment === undefined) {
    const suffix = COLON_LINE_SUFFIX_PATTERN.exec(path)
    if (suffix) {
      path = path.slice(0, -suffix[0].length)
      line = readLine(suffix[1])
    }
  } else {
    line = readLine(FRAGMENT_LINE_PATTERN.exec(fragment)?.[1])
  }

  if (!path.trim() || isNetworkPath(path)) return OTHER
  return {
    kind: 'file',
    ...(terminalId !== undefined ? { terminalId } : {}),
    path,
    ...(line !== undefined ? { line } : {}),
  }
}

/** Whether a parsed file path is relative to the terminal's current directory. */
export const isCwdRelativeChatFilePath = (path: string): boolean =>
  !EXPLICIT_PATH_PATTERN.test(path) || /^\.{1,2}[\\/]/.test(path)
