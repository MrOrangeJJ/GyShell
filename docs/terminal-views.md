# Terminal Views and History

GyShell offers two desktop terminal views. **Classic is the default**; **Block** is an opt-in view selected in Settings → General → Terminal View or the terminal footer. The `terminal.viewMode` setting is shared by every terminal panel and persists across restarts.

## One terminal, two views

Both views share the same xterm runtime, PTY stream, selection settings, font size, line height, theme, and scrollback configuration. Block output is a projection of xterm's parsed normal buffer, anchored by terminal Activities. It does not run a second terminal or parse a separate command stream.

- Classic displays the native terminal with command marks, a command navigator, and session dividers. It is the only view that takes input.
- Block is a read-only reading surface: command/output blocks, newest at the bottom, above the shared footer. Selecting a block expands it in place in narrow panels or opens a details pane in wide panels. The command navigator is hidden.
- In the Block view a closed block is picked whole. A left click (press and release without moving) opens or closes it; a press on a header never opens it by itself. A drag of more than a few pixels from a closed block (header or output) selects the blocks from the one it started on to the one under the pointer, scrolling the stream at its edges, and selects no text: the stream is `user-select: none`, and only text to read opts back in (an open block's output and command, the details pane, the latest output). Selected blocks show an accent wash; Escape lets them go, and Cmd/Ctrl+C copies them (each command after `$ `, then its output) unless the text selection is in an open block or the details pane, which copies that text.
- The xterm stays mounted under the Block view at the same size, so switching views never changes the PTY dimensions, but it is inert there: it cannot hold or take focus and receives no keyboard, paste, or mouse input, so nothing typed reaches a shell the user cannot see. The view mode is shared by every terminal panel, but only the panel whose own control switched views takes the keyboard: its block stream, or for a jump from a command mark or the footer, that block's header. Focus elsewhere, such as Settings or another panel, is left alone. The footer hint “Read-only · type in Classic” sits next to the view switch; typing in the Block view, or pressing Enter, Backspace or Ctrl+C (the keys that answer a prompt or stop a program; Ctrl+C only when it does not copy a selection, and Enter not on a button), highlights it (and announces it to screen readers, at most every few seconds) instead of switching views or forwarding keys. Switching to Classic from the Block view's own controls (the footer switch or “View in Terminal”) focuses the prompt. Find and Command Draft (from the menu or its shortcut, in either view; the shortcut is ignored while typing in a text field such as the command navigator's search) also open Classic. A drafted command is pasted at its terminal's prompt as returned. The prompt takes the keyboard, showing Classic again if the user went back to Block meanwhile, only while the user is still with that terminal (focus inside its shell, or nowhere); if they moved on, for example to the chat, or the tab is in the background, the command is pasted without taking focus and the shared view does not change.
- **Show in terminal** on a command in the chat (both chat modes) brings up the command's tab, in whichever panel or window it is, and lands on the command in the view that is on: Classic scrolls to it and marks it briefly, Block opens its block. It never changes the view, never sends anything to the shell, and leaves the keyboard in the chat: another window that has the tab is raised without being focused, and so is the window opened for it when this one has no room for a terminal panel. The command is found by its Activity, or by the tool call that ran it while it has no result yet. If its rows have left the scrollback, or a full-screen program covers them, the terminal says so for a few seconds. The button is not offered when the tab is closed or the command never ran.
- The newest block, or a running one, shows its live tail (latest rows) in the stream itself. Block follows new output until the user scrolls back, navigates to an older block, or selects text. “Jump to latest” or showing the view again resumes following.
- Rows that belong to no block are shown read-only (`block/blockPendingTail.ts`), so a waiting question is never invisible: before the first command, the empty state shows the visible screen's latest rows (an SSH password or host-key question, an rc-file “[Y/n]”, the first prompt); after the last finished command, the stream ends with the latest rows when they are more than the bare prompt (a background job printing, a question asked outside shell integration). An empty Enter or Ctrl+C at the prompt runs no command, so prompts that only repeat (with or without abandoned text or `^C`) are not output; a repeat is recognized by the prompt's text up to its delimiter (`$ # % > ❯ ›`), so a prompt without one, or one that changes every time, still shows its repeats. The prompt's height is taken from the prompt before the last block: its input row and the lines right above it, up to a blank row or the block before it (the top of the buffer before the first block), at most three lines, and those lines only if the live prompt repeats them, so two-line prompts such as Starship's or Powerlevel10k's do not count as output while untracked output or a banner right above a prompt does; with their transient prompts, which leave earlier prompts a single line, the live prompt is also measured on itself (its prompt line and the lines above it up to a blank row, at most three). A running block already shows its own live tail. Both offer “Switch to Classic to answer”, the footer's switch with the prompt focused (not for a disconnected session).
- Alternate-screen applications show through the Block view read-only, with a badge and the footer; interact with them in Classic.

## Context menu and cites

Both views share one context menu (`terminalContextMenu.ts`, rendered by `Common/FloatingContextMenu.tsx`), which shows only the rows that apply and the one cite that fits what was right-clicked; while it is open, a left press anywhere only closes it.

| Right-click on | Rows |
| --- | --- |
| Classic text (Shift+right-click while **Right Click to Paste** is on) | Copy (with a selection), Paste, Select All, then **Cite** for the selection |
| A command mark in the Classic gutter | **Cite Command** |
| Text selected in an open block or the details pane | Copy, **Cite** |
| One block (it becomes the selection) | Copy, **Cite Command** |
| One of several selected blocks | Copy, **Cite All Commands** |

A mouse selection in Classic also brings a small **Cite** bar under it (`TerminalSelectionCiteBar.tsx`); it does not offer the command, because a selection may run over several. Open blocks and the details pane keep their **Cite command in chat** button. Cite rows appear only while a chat composer of the window can take a cite; a cite goes to the one used last (`lib/chatComposerTargets.ts`). A command cite holds the command and its output as the Block view draws them (`terminalCommandCite.ts`): the block's range from the end of the echo to the next command, unshortened for copying and bounded for the cite (its start and, larger, its end). The model-facing format is described in [Monorepo Architecture](./monorepo-architecture.md).

The desktop implementation is in `packages/ui/src/renderer_v2/components/Terminal/`:

| Module | Responsibility |
| --- | --- |
| `XTermView.tsx` and `terminalWriteCoordinator.ts` | Own the retained xterm runtime and ordered output replay/live writes. |
| `terminalActivityRuntime.ts` | Keep Activity updates and recovered metadata current, including while the React host is detached. |
| `useTerminalActivities.ts` and `terminalMarkerRegistry.ts` | Project Activities into buffer ranges and own/dispose Activity, session-boundary, and offset-anchor markers. |
| `block/` | Render the read-only block stream: blocks, output cells, details, follow behavior, and block selection. `blockKeyboard.ts` holds the keyboard handoff rules between the views (inert xterm, per-panel focus requests, alternate screen, typing hint). |
| `terminalContextMenu.ts`, `terminalCommandCite.ts`, `TerminalSelectionCiteBar.tsx` | The terminal's context menu rows per target, command text and cites from a block's range, and the Classic selection's Cite bar. |
| `terminalFontOptions.ts` | Resolve shared terminal font settings and measure xterm row height. |
| `TerminalSessionDividerOverlay.tsx` | Render localized session boundaries on reserved blank rows without covering terminal text. |

Presentation uses the application's theme tokens and xterm's active ANSI palette. Shared Activity, session-boundary, and connection-status models live in `packages/shared`; backend services do not depend on renderer code.

## Scrollbars

The app's scrollbars share one compact design, defined by the `--scrollbar-*` tokens in `packages/ui/src/renderer_v2/styles/global.scss` (a 6px slot with a 1px inset) and the rules in `styles/components/scrollbar.scss`: a transparent slot with a rounded thumb inset on every side, coloured from the theme's foreground. Windows and Linux draw native scrollbars in this design (`::-webkit-scrollbar`) on every element. macOS keeps its native scrollbars, overlay or classic per the system setting, in their thin variant with the token colours (`scrollbar-width: thin` and `scrollbar-color`), so classic scrollbars no longer draw a light track over a dark theme. The rules apply only to fine pointers outside forced-colors mode, and they have zero specificity (`:where`), so strips that hide their scrollbar keep `scrollbar-width: none`. `App.tsx` sets the platform class (`platform-windows`, `platform-linux` or `platform-darwin`) on the document root, so surfaces portaled to `<body>` (menus, dialogs, popovers) get the same scrollbars as everything else. Components should not set `scrollbar-width` or `scrollbar-color` for Windows or Linux: in Chromium either one disables the `::-webkit-scrollbar` design there.

The Classic terminal's scrollbar is xterm's own, because xterm 6 scrolls a virtual viewport. `Terminal/xtermView.scss` gives its slider the same tokens on every platform; slider colours are not part of the xterm theme. The slot sits at the panel edge (the host has no right padding; FitAddon reserves xterm's slot beside the text, so column counts stay exact) and remains the hit target. xterm reveals the scrollbar while the pointer is over the terminal and while scrolling or dragging, then fades it out; there is none while there is nothing to scroll. `xterm.css` still declares `overflow-y: scroll` on the unused `.xterm-viewport`, which would paint an empty native track wherever scrollbars are not overlays, so GyShell sets it to `hidden`.

## Activities and connection state

`TerminalService` records manual shell commands and Agent commands as Activities with stable IDs, revisions, actors, execution status, timestamps, and absolute visible-stream offsets. Agent commands carry a concise `intent` label; older persisted tool calls without a label remain executable. Command transcripts retain their separate execution/capture contract for `read_command_output`.

Connection progress and failure are transient terminal metadata. Desktop connection cards and mobile monitoring show that state without inserting it into terminal output or saving it as history.

Desktop IPC exposes Activities and session boundaries for exact xterm marker placement. WebSocket clients can read Activities; mobile's read-only terminal monitor continues to use `terminal:getBufferDelta` and transient connection status. It does not implement desktop block layout or marker placement.

## Durable history and session resumption

`TerminalStateStore` saves tab configurations in `terminal-tabs-state.json`. `TerminalPersistenceStore` separately saves visible output, Activities, session boundaries, and Agent command records in `terminal-persistence.sqlite`. Electron and the standalone backend compose these stores in their respective startup code.

`terminal.saveHistory` defaults to `true`. Disabling it clears durable terminal history and stops new history writes; tab configuration persistence remains separate. Existing live terminal buffers are not cleared by the setting.

Persistence has distinct ownership and retention rules:

- Visible output is retained per terminal, bounded by UTF-8 bytes and segment count (defaults: 4 MiB and 4,096 segments). Restore loads a tail that fits the in-memory visible buffer. Offsets count JavaScript string units; storage budgets count UTF-8 bytes.
- Activities are retained per terminal with a target of 300 records; running Activities are protected from ordinary retention eviction.
- Closing a tab deletes its visible output, Activities, and session boundaries. Startup removes durable visible history for tabs absent from the saved tab list.
- Agent command records may outlive a tab because chat messages still reference their output. They have independent global capture and tombstone limits defined in `agentCommandRecord.ts`.

Visible output and command metadata are buffered and committed together in SQLite transactions. `TerminalPersistenceCoordinator` flushes after a 120 ms quiet period, at a 1,000 ms maximum wait, or when queued output reaches 1 MiB. A failed transaction leaves its batch queued for retry, including metadata-only batches. Shutdown attempts a final flush and closes the store even if saving tab configuration fails.

Restoration replays retained output before admitting the new runtime's stream. Activities left running by an earlier process become `outcome-unknown`. `sessionResumePlan.ts` records a structured boundary and reserves blank rows for the desktop divider; the text “Session Resumed” is never injected into terminal bytes. Resuming again without intervening visible output reuses the previous boundary.

Lifecycle epochs fence asynchronous replay so a closed or replaced terminal cannot receive a stale restore. A stream rewind or gap rebases its durable visible history and removes offset-based metadata from the abandoned stream. A corrupt retained segment chain is discarded for that terminal; transient storage/replay failures preserve durable history and suspend persistence of the replacement stream. Startup quarantines a corrupt database and disables history for that launch; an unsupported newer schema is left untouched.

## Verification

Run from the repository root:

```sh
npm run typecheck:all
npm run test:terminal-block
npm run test:terminal-render-extreme
npm run test:backend-unit-extreme
npm run build:electron
npm run build:backend
npm run build:mobile-web
```

Focused standalone specs cover persistence rollback/retry, stream discontinuities, zero-length restores, retained Activity updates, marker ownership, session spacing, runtime replacement, and completed-command retention. `localShellEnvironment.real.extreme.spec.ts --run-real-pty` additionally exercises inherited and nested shell hooks using a real local PTY.

Use `npm run dev` for visual verification of both views, narrow/wide details, font settings, streaming output, reconnection, and restart persistence. Main-process changes require a full application restart. Native Windows ConPTY behavior requires verification on Windows in addition to the platform-independent renderer and protocol regressions.
