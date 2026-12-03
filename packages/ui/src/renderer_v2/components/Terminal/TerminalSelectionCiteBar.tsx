import React from "react";
import type { Terminal } from "@xterm/xterm";
import { Quote } from "lucide-react";
import "./terminalSelectionCiteBar.scss";

/** Gap between the selection and the bar, and the bar's margin from the terminal's edges (px). */
const BAR_GAP = 6;
const BAR_MARGIN = 8;

interface BarState {
  /** Top-left of the bar in the shell's coordinates; null until measured. */
  top: number;
  left: number;
  selectionText: string;
}

/**
 * Where the bar goes for the terminal's selection: centred under the row the selection ends on, or above the row it
 * starts on when there is no room below; null when the selection's end is not in view. Coordinates are relative to
 * `container`.
 */
const resolveBarPosition = (
  terminal: Terminal,
  container: HTMLElement,
  bar: { width: number; height: number },
  bottomInset: number,
): { top: number; left: number } | null => {
  const range = terminal.getSelectionPosition();
  const screen = terminal.element?.querySelector(".xterm-screen");
  if (!range || !screen || terminal.rows <= 0 || terminal.cols <= 0)
    return null;
  const screenRect = screen.getBoundingClientRect();
  const containerRect = container.getBoundingClientRect();
  const cellWidth = screenRect.width / terminal.cols;
  const cellHeight = screenRect.height / terminal.rows;
  const viewportY = terminal.buffer.active.viewportY;
  // a selection of whole lines ends at column 0 of the row below: its last cell is the end of the row above
  const endsAtRowStart = range.end.x === 0 && range.end.y > range.start.y;
  const end = endsAtRowStart
    ? { x: terminal.cols, y: range.end.y - 1 }
    : range.end;
  const endRow = end.y - viewportY;
  const startRow = range.start.y - viewportY;
  if (endRow < 0 || endRow >= terminal.rows) return null;
  // the selection's end column is exclusive: the bar is centred on the last selected cell
  const anchorX =
    screenRect.left + Math.max(0, end.x - 0.5) * cellWidth - containerRect.left;
  const below =
    screenRect.top + (endRow + 1) * cellHeight - containerRect.top + BAR_GAP;
  const above =
    screenRect.top +
    Math.max(0, startRow) * cellHeight -
    containerRect.top -
    BAR_GAP -
    bar.height;
  const maxTop = containerRect.height - bottomInset - bar.height - BAR_MARGIN;
  const top = below <= maxTop ? below : Math.max(BAR_MARGIN, above);
  const left = Math.min(
    Math.max(BAR_MARGIN, anchorX - bar.width / 2),
    Math.max(BAR_MARGIN, containerRect.width - bar.width - BAR_MARGIN),
  );
  return { top: Math.round(top), left: Math.round(left) };
};

/**
 * A small bar under a finished selection in the Classic view: cite the selected text into the chat (a selection may
 * run over several commands, so it offers the text only; a whole command is cited from its gutter mark). It appears once a selection is made with the mouse (when the button is released, not
 * while dragging), follows the selection as the terminal scrolls, and goes away when the selection changes or is
 * cleared, the user types, or a cite was made. Shown only when a chat can take the cite.
 */
export const TerminalSelectionCiteBar: React.FC<{
  terminal: Terminal;
  container: HTMLElement | null;
  enabled: boolean;
  /** Space at the bottom of the container covered by chrome (the footer). */
  bottomInset: number;
  label: string;
  onCite: (selectionText: string) => void;
}> = ({ terminal, container, enabled, bottomInset, label, onCite }) => {
  const [state, setState] = React.useState<BarState | null>(null);
  const barRef = React.useRef<HTMLDivElement | null>(null);
  const bottomInsetRef = React.useRef(bottomInset);
  bottomInsetRef.current = bottomInset;
  // the selection the bar is shown for (null: hidden)
  const shownTextRef = React.useRef<string | null>(null);

  React.useEffect(() => {
    const hide = () => {
      shownTextRef.current = null;
      setState(null);
    };
    if (!enabled || !container) {
      hide();
      return undefined;
    }
    let pointerDown = false;
    let frame = 0;

    const measure = (): { width: number; height: number } => ({
      width: barRef.current?.offsetWidth || 180,
      height: barRef.current?.offsetHeight || 28,
    });

    /** Shows the bar for the selection (after a selection gesture), or keeps it beside the one it is shown for. */
    const place = (show: boolean) => {
      frame = 0;
      const selectionText = terminal.hasSelection()
        ? terminal.getSelection()
        : "";
      const target = show ? selectionText : shownTextRef.current;
      if (pointerDown || !target?.trim() || selectionText !== target) {
        hide();
        return;
      }
      const position = resolveBarPosition(
        terminal,
        container,
        measure(),
        bottomInsetRef.current,
      );
      if (!position) {
        // scrolled out of view: hidden until it is back (it is still the selection shown)
        setState(null);
        return;
      }
      shownTextRef.current = selectionText;
      setState({ ...position, selectionText });
    };
    const schedule = (show: boolean) => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => place(show));
    };
    const follow = () => {
      if (shownTextRef.current !== null) schedule(false);
    };

    // Only a selection made with the left button brings the bar: not a right-click (which selects a word on macOS),
    // a menu's Select All, or the view showing again.
    const element = terminal.element;
    const onMouseDown = (event: MouseEvent) => {
      if (event.button !== 0) return;
      pointerDown = true;
      hide();
    };
    const onMouseUp = (event: MouseEvent) => {
      if (!pointerDown || event.button !== 0) return;
      pointerDown = false;
      schedule(true);
    };
    element?.addEventListener("mousedown", onMouseDown, true);
    window.addEventListener("mouseup", onMouseUp, true);
    const disposables = [
      // another selection (or none) ends the bar of the one shown
      terminal.onSelectionChange(follow),
      terminal.onScroll(follow),
      terminal.onResize(follow),
      // typing goes to the shell: the bar steps aside
      terminal.onData(hide),
    ];
    window.addEventListener("resize", follow);
    return () => {
      cancelAnimationFrame(frame);
      element?.removeEventListener("mousedown", onMouseDown, true);
      window.removeEventListener("mouseup", onMouseUp, true);
      window.removeEventListener("resize", follow);
      disposables.forEach((disposable) => disposable.dispose());
    };
  }, [container, enabled, terminal]);

  // placed with an estimated size first; once drawn, placed again with its real size (one extra step at most)
  React.useLayoutEffect(() => {
    const bar = barRef.current;
    if (!state || !bar || !container) return;
    const position = resolveBarPosition(
      terminal,
      container,
      { width: bar.offsetWidth, height: bar.offsetHeight },
      bottomInsetRef.current,
    );
    if (
      position &&
      (position.top !== state.top || position.left !== state.left)
    ) {
      setState({ ...state, ...position });
    }
  }, [container, state, terminal]);

  // gone in the same frame the bar stops applying (a menu opened, the view changed), not one frame later
  if (!state || !enabled) return null;
  // a cite made: the bar goes until the next selection
  const dismiss = () => {
    shownTextRef.current = null;
    setState(null);
  };
  // A pointer shortcut: the same cites are in the terminal's context menu, which the keyboard reaches.
  return (
    <div
      ref={barRef}
      className="terminal-selection-cite-bar"
      style={{ top: state.top, left: state.left }}
      // the terminal keeps its selection and focus while the bar is used
      onMouseDown={(event) => event.preventDefault()}
    >
      <button
        type="button"
        className="terminal-selection-cite-action"
        onClick={() => {
          dismiss();
          onCite(state.selectionText);
        }}
      >
        <Quote size={13} strokeWidth={1.9} aria-hidden="true" />
        <span>{label}</span>
      </button>
    </div>
  );
};
