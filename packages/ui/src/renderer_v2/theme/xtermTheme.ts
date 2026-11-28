import type { ITheme } from '@xterm/xterm'
import type { TerminalColorScheme } from './terminalColorSchemes'

// Copied from Tabby (`tabby-terminal/src/frontends/xtermFrontend.ts`)
export const COLOR_NAMES: Array<keyof ITheme> = [
  'black',
  'red',
  'green',
  'yellow',
  'blue',
  'magenta',
  'cyan',
  'white',
  'brightBlack',
  'brightRed',
  'brightGreen',
  'brightYellow',
  'brightBlue',
  'brightMagenta',
  'brightCyan',
  'brightWhite'
]

/**
 * The scrollbar is not themed here: its slider wears the app's scrollbar
 * tokens like every other scrollbar (Terminal/xtermView.scss).
 */
export function toXtermTheme(scheme: TerminalColorScheme, opts?: { transparentBackground?: boolean }): ITheme {
  const transparentBackground = opts?.transparentBackground ?? true

  const theme: ITheme = {
    foreground: scheme.foreground,
    selectionBackground: scheme.selection ?? '#88888888',
    selectionForeground: scheme.selectionForeground ?? undefined,
    background: transparentBackground ? '#00000000' : scheme.background,
    cursor: scheme.cursor,
    cursorAccent: scheme.cursorAccent
  }

  for (let i = 0; i < COLOR_NAMES.length; i++) {
    ;(theme as any)[COLOR_NAMES[i]] = scheme.colors[i]
  }

  return theme
}

