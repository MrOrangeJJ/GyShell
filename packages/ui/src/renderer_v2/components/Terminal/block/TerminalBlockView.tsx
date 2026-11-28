import React from "react";
import {
  ArrowDown,
  Keyboard,
  SquareTerminal,
  Terminal as TerminalIcon,
} from "lucide-react";
import type { ITheme, Terminal } from "@xterm/xterm";
import type { TerminalViewMode } from "../../../lib/ipcTypes";
import {
  cleanTerminalSessionTitle,
  normalizeTerminalSessionTitle,
} from "../../../lib/sessionTitleDisplay";
import { copyTextToClipboard } from "../../Common/useCopyFeedback";
import { isLinux, isWindows } from "../../../platform/platform";
import { getNavigableTerminalAnnotations } from "../terminalCommandNavigation";
import {
  useTerminalRowHeight,
  type TerminalFontOptions,
} from "../terminalFontOptions";
import { resolveBlockRevealScrollTop } from "../terminalReveal";
import {
  TERMINAL_REVEAL_FLASH_MS,
  TERMINAL_VIEW_TRANSITION_MS,
} from "../terminalViewChrome";
import {
  TerminalViewSwitch,
  type TerminalViewModeLabels,
} from "../TerminalViewSwitch";
import type { TerminalBlockLabels } from "./blockLabels";
import { isBlockScrollKey, isBlockScrollUpKey } from "./blockFollow";
import {
  INITIAL_READ_ONLY_ANNOUNCEMENT,
  READ_ONLY_ANNOUNCEMENT_CLEAR_MS,
  headerFocusInspects,
  initialBlockKeyboardState,
  isEditableTarget,
  isTerminalInputKey,
  locateKeyboardFocus,
  type KeyboardPlatform,
  noteBlockKeyboardFocus,
  reduceReadOnlyAnnouncement,
  resolveBlockKeyboardHandoff,
  streamFocusReleasesBlock,
} from "./blockKeyboard";
import {
  moveRovingId,
  reduceBlockFocus,
  resolveBlockDetailsPlacement,
  resolveBlockDetailsWidth,
  resolveRovingId,
} from "./blockLayout";
import { resolveBlockRange, type BlockRange } from "./blockRange";
import { BlockDetails } from "./BlockDetails";
import { BlockItem } from "./BlockItem";
import { BlockLatestOutput } from "./BlockLatestOutput";
import { resolvePendingTail } from "./blockPendingTail";
import {
  getTerminalBlockLineCount,
  type TerminalCommandAnnotation,
} from "./terminalBlockModel";
import { useBlockStreamFollow } from "./useBlockStreamFollow";
import { useTerminalBlockRevision } from "./useTerminalBlockRevision";
import "./terminalBlock.scss";

/**
 * Block view: a read-only stream of command blocks, newest at the bottom.
 *
 * It is a reading surface over the one xterm runtime, which stays mounted
 * underneath at the same size but inert (XTermView). Input happens in the
 * Classic view: the footer says so next to the view switch, and typing here
 * draws attention to that hint instead of reaching a shell the user cannot
 * see.
 *
 * Output is plain text in the terminal's own font, row pitch and colours, so
 * a block reads exactly like the terminal. The newest (or a running) block
 * shows its live tail, and the stream follows it until the user looks
 * elsewhere (useBlockStreamFollow). Jumps between views land with context
 * and a one-off accent flash: Terminal -> Block selects the block, places it
 * a little below the top and flashes it; "View in Terminal" lands the
 * command row near the top (terminalReveal.ts). Alternate-screen apps show
 * through read-only, with a badge.
 */

interface Props {
  terminal: Terminal;
  annotations: readonly TerminalCommandAnnotation[];
  theme: ITheme;
  font: TerminalFontOptions;
  labels: TerminalBlockLabels;
  viewModeLabels: TerminalViewModeLabels;
  isActive: boolean;
  visible: boolean;
  focusRequest?: { activityId: string; revision: number };
  /**
   * Bumped when this panel's own control showed the view: it then takes the
   * keyboard. Other panels sharing the (global) view mode leave focus alone.
   */
  keyboardRequest: number;
  onNativeModeChange: (native: boolean) => void;
  onSelectionChange?: (text: string) => void;
  copyOnSelect?: boolean;
  onViewModeChange?: (mode: TerminalViewMode) => void;
  /** Replaces the command count while the session is connecting or has ended. */
  footerStatus?: React.ReactNode;
  /** Session not usable yet / any more; the empty state says so. */
  sessionState?: "connecting" | "disconnected";
  sessionTitleLookup?: (sessionId: string) => string | undefined;
  commandSessionTitleLookup?: (sessionId: string) => string | undefined;
  onRevealInTerminal?: (activityId: string) => void;
  onSelectActivity?: (activityId: string) => void;
}

const prefersReducedMotion = (): boolean =>
  typeof window !== "undefined" &&
  window.matchMedia?.("(prefers-reduced-motion: reduce)").matches === true;

/** Delay until a layout transition has finished (0 with reduced motion). */
const transitionDelay = (extra: number): number =>
  prefersReducedMotion() ? 0 : TERMINAL_VIEW_TRANSITION_MS + extra;

/** Modifier conventions for typing keys, from the app's platform detection
 *  (platform/platform.ts); macOS unless Windows or Linux is detected. */
const resolveKeyboardPlatform = (): KeyboardPlatform =>
  isWindows() ? "windows" : isLinux() ? "linux" : "macos";

/** Scrolls `element` into the stream viewport without touching ancestors. */
const revealInScroller = (
  scroller: HTMLElement,
  element: HTMLElement,
): void => {
  const outer = scroller.getBoundingClientRect();
  const inner = element.getBoundingClientRect();
  const margin = 4;
  if (inner.top < outer.top) {
    scroller.scrollTop += inner.top - outer.top - margin;
  } else if (inner.bottom > outer.bottom) {
    scroller.scrollTop += Math.min(
      inner.bottom - outer.bottom + margin,
      inner.top - outer.top - margin,
    );
  }
};

export const TerminalBlockView: React.FC<Props> = ({
  terminal,
  annotations,
  theme,
  font,
  labels,
  viewModeLabels,
  isActive,
  visible,
  focusRequest,
  keyboardRequest,
  onNativeModeChange,
  onSelectionChange,
  copyOnSelect = false,
  onViewModeChange,
  sessionTitleLookup,
  commandSessionTitleLookup,
  onRevealInTerminal,
  onSelectActivity,
  footerStatus,
  sessionState,
}) => {
  const native = terminal.buffer.active.type === "alternate";
  const listening = isActive && visible;
  const revision = useTerminalBlockRevision(terminal, listening);
  const rowHeight = useTerminalRowHeight(terminal);
  const [focus, dispatchFocus] = React.useReducer(reduceBlockFocus, {});
  const [size, setSize] = React.useState({ width: 0, streamHeight: 0 });
  const boardRef = React.useRef<HTMLDivElement>(null);
  const streamRef = React.useRef<HTMLDivElement>(null);
  const listRef = React.useRef<HTMLOListElement>(null);
  const detailsPaneRef = React.useRef<HTMLElement>(null);
  const blockElements = React.useRef(new Map<string, HTMLLIElement>());
  const headerElements = React.useRef(new Map<string, HTMLDivElement>());
  const lastHandledFocusRevision = React.useRef<number>(-1);
  const pressInBlock = React.useRef(false);
  /** Set while code moves focus: not a press on the stream or a header. */
  const focusingByCode = React.useRef(false);
  /** Keyboard handoff state (blockKeyboard.ts). */
  const keyboard = React.useRef(
    initialBlockKeyboardState(keyboardRequest, native),
  );
  const [targetedId, setTargetedId] = React.useState<string>();
  /** Bumped by typing here: the read-only hint draws attention to itself. */
  const [typingNudge, setTypingNudge] = React.useState(0);
  /** Screen-reader copy of the hint, throttled (blockKeyboard.ts). */
  const [announcement, dispatchAnnouncement] = React.useReducer(
    reduceReadOnlyAnnouncement,
    INITIAL_READ_ONLY_ANNOUNCEMENT,
  );
  // A nudge cut short by leaving the view is not replayed on return.
  React.useEffect(() => {
    if (!visible) setTypingNudge(0);
  }, [visible]);
  // Each announcement is cleared again by its own timer, so the next one is
  // a fresh addition to the live region.
  React.useEffect(() => {
    if (!announcement.shown) return undefined;
    const { id } = announcement;
    const timer = window.setTimeout(
      () => dispatchAnnouncement({ type: "cleared", id }),
      READ_ONLY_ANNOUNCEMENT_CLEAR_MS,
    );
    return () => window.clearTimeout(timer);
  }, [announcement]);
  // Read at request time; parents may pass a new callback every render.
  const onSelectActivityRef = React.useRef(onSelectActivity);
  onSelectActivityRef.current = onSelectActivity;
  const latestIdRef = React.useRef<string>();
  const {
    follow,
    unseen,
    contentBelow,
    dispatchFollow,
    scrollStreamTo,
    stickToBottom,
    recordProgrammaticScroll,
    noteUserIntent,
    noteScrollUpIntent,
    setPointerHeld,
    handleStreamScroll,
  } = useBlockStreamFollow({
    terminal,
    streamRef,
    enabled: listening,
    // The stream is rebuilt when the view or the normal screen comes back.
    visible: visible && !native,
  });

  React.useEffect(
    () => onNativeModeChange(native),
    [native, onNativeModeChange],
  );

  const blocks = React.useMemo(
    () => getNavigableTerminalAnnotations(annotations),
    [annotations],
  );
  const blockIds = React.useMemo(() => blocks.map(({ id }) => id), [blocks]);
  const latestId = blockIds[blockIds.length - 1];
  latestIdRef.current = latestId;
  const rovingId = resolveRovingId(blockIds, focus.activeId);

  React.useEffect(() => {
    dispatchFocus({ type: "prune", ids: blockIds });
  }, [blockIds]);

  // The side pane keeps showing the last inspected block while it slides closed.
  const [shownDetailsId, setShownDetailsId] = React.useState<string>();
  React.useEffect(() => {
    if (focus.inspectedId) {
      setShownDetailsId(focus.inspectedId);
      return undefined;
    }
    const timer = window.setTimeout(
      () => setShownDetailsId(undefined),
      transitionDelay(20),
    );
    return () => window.clearTimeout(timer);
  }, [focus.inspectedId]);

  const revealBlock = React.useCallback(
    (id: string) => {
      const stream = streamRef.current;
      const element = blockElements.current.get(id);
      if (!stream || !element) return;
      revealInScroller(stream, element);
      recordProgrammaticScroll();
    },
    [recordProgrammaticScroll],
  );

  // Size changes between renders (expand/details transitions, panel resizes).
  // Measured once before the first paint as well: the layout (split pane or
  // in place) must be right as soon as the view is shown.
  React.useLayoutEffect(() => {
    const board = boardRef.current;
    const stream = streamRef.current;
    if (!board || !stream) return undefined;
    const measure = () =>
      setSize((current) => {
        const next = {
          width: board.clientWidth,
          streamHeight: stream.clientHeight,
        };
        return current.width === next.width &&
          current.streamHeight === next.streamHeight
          ? current
          : next;
      });
    measure();
    const observer = new ResizeObserver(() => {
      measure();
      stickToBottom();
    });
    observer.observe(board);
    observer.observe(stream);
    if (listRef.current) observer.observe(listRef.current);
    return () => observer.disconnect();
  }, [native, visible, blocks.length > 0, stickToBottom]);

  React.useEffect(() => {
    if (detailsPaneRef.current)
      detailsPaneRef.current.inert = !focus.inspectedId;
  });

  const placement = resolveBlockDetailsPlacement(size.width);
  // Split views show full output in the side pane only: a block opened in
  // place before the view widened folds back into the list.
  React.useEffect(() => {
    if (placement === "side" && focus.expandedId) {
      dispatchFocus({ type: "collapse-output", id: focus.expandedId });
    }
  }, [focus.expandedId, placement]);
  const detailsWidth = resolveBlockDetailsWidth(size.width);

  const afterTransition = (callback: () => void) =>
    window.setTimeout(callback, transitionDelay(20));

  /** Moves focus by code; the element's own focus handling stays out. */
  const focusByCode = (element: HTMLElement | null | undefined) => {
    focusingByCode.current = true;
    element?.focus({ preventScroll: true });
    focusingByCode.current = false;
  };

  /** Keeps an open block open (not a press on empty stream space). */
  const focusStream = () => focusByCode(streamRef.current);

  // Keys, Tab and the read-only hint work as soon as this panel's own
  // control shows the view, and the keyboard follows the alternate screen in
  // and out; focus elsewhere is never taken (resolveBlockKeyboardHandoff).
  React.useLayoutEffect(() => {
    const { state, target } = resolveBlockKeyboardHandoff(keyboard.current, {
      listening,
      keyboardRequest,
      native,
      focus: locateKeyboardFocus<Node>(
        document.activeElement,
        document.body,
        boardRef.current,
      ),
    });
    keyboard.current = state;
    if (target === "view") focusByCode(boardRef.current);
    else if (target === "stream") focusStream();
  }, [keyboardRequest, listening, native]);

  const trackKeyboard = {
    onFocus: () => {
      keyboard.current = noteBlockKeyboardFocus(keyboard.current, true);
    },
    onBlur: (event: React.FocusEvent) => {
      keyboard.current = noteBlockKeyboardFocus(
        keyboard.current,
        event.currentTarget.contains(event.relatedTarget as Node | null),
      );
    },
  };

  const releaseFocus = () => {
    dispatchFocus({ type: "release" });
    focusStream();
  };

  const handleHeaderFocus = (id: string) => {
    if (!headerFocusInspects({ byCode: focusingByCode.current })) return;
    // No room for the split pane: the block opens in place instead.
    dispatchFocus({ type: "focus-header", id, expand: placement === "inline" });
    dispatchFollow({ type: "navigate", toLatest: id === latestId });
    onSelectActivity?.(id);
    revealBlock(id);
    if (placement === "inline") afterTransition(() => revealBlock(id));
  };

  const closeBlock = (id: string) => {
    if (focus.inspectedId !== id) return;
    // Closed from its header: keep focus there so Enter reopens it.
    if (document.activeElement === headerElements.current.get(id)) {
      dispatchFocus({ type: "release" });
    } else {
      releaseFocus();
    }
    // Keep the closed block's header where the reader is.
    requestAnimationFrame(() => revealBlock(id));
  };

  const focusHeader = (id: string) => {
    headerElements.current.get(id)?.focus({ preventScroll: true });
  };

  /** One action for the whole block: focus drives inspection. */
  const activateBlock = (id: string) => {
    const header = headerElements.current.get(id);
    if (header && document.activeElement !== header) focusHeader(id);
    else handleHeaderFocus(id);
  };

  /** Only for an opened block whose output exceeds the in-flow cap. */
  const expandBlock = (id: string) => {
    dispatchFocus({ type: "expand-output", id });
    afterTransition(() => revealBlock(id));
  };

  const handleHeaderKeyDown = (id: string, event: React.KeyboardEvent) => {
    if (event.key === "ArrowUp" || event.key === "ArrowDown") {
      event.preventDefault();
      const next = moveRovingId(blockIds, id, event.key === "ArrowUp" ? -1 : 1);
      if (next && next !== id) focusHeader(next);
    } else if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      if (focus.inspectedId === id) closeBlock(id);
      else activateBlock(id);
    }
  };

  /** Puts a block's top a little below the stream's top edge. */
  const anchorBlock = React.useCallback(
    (id: string) => {
      const stream = streamRef.current;
      const element = blockElements.current.get(id);
      if (!stream || !element) return;
      const blockTop =
        element.getBoundingClientRect().top -
        stream.getBoundingClientRect().top +
        stream.scrollTop;
      scrollStreamTo(
        resolveBlockRevealScrollTop({
          blockTop,
          viewportHeight: stream.clientHeight,
          maxScrollTop: stream.scrollHeight - stream.clientHeight,
          rowHeight,
        }),
      );
    },
    [rowHeight, scrollStreamTo],
  );

  // A jump from the terminal selects the block, lands it near the top and
  // flashes it once.
  React.useEffect(() => {
    if (
      !visible ||
      !focusRequest?.activityId ||
      focusRequest.revision === lastHandledFocusRevision.current
    ) {
      return undefined;
    }
    lastHandledFocusRevision.current = focusRequest.revision;
    const { activityId } = focusRequest;
    const inline =
      resolveBlockDetailsPlacement(boardRef.current?.clientWidth ?? 0) ===
      "inline";
    dispatchFocus({ type: "focus-header", id: activityId, expand: inline });
    dispatchFollow({
      type: "navigate",
      toLatest: activityId === latestIdRef.current,
    });
    onSelectActivityRef.current?.(activityId);
    // Jumps start in this panel's terminal: the block's header takes the
    // keyboard (arrows move between blocks, Enter or Escape closes it).
    focusByCode(headerElements.current.get(activityId));
    setTargetedId(undefined);
    let inner = 0;
    const outer = requestAnimationFrame(() => {
      setTargetedId(activityId);
      anchorBlock(activityId);
      inner = requestAnimationFrame(() => anchorBlock(activityId));
    });
    // The details pane / in-place expansion finishes its transition.
    const settle = window.setTimeout(
      () => anchorBlock(activityId),
      transitionDelay(40),
    );
    const clear = window.setTimeout(
      () => setTargetedId(undefined),
      TERMINAL_REVEAL_FLASH_MS,
    );
    return () => {
      cancelAnimationFrame(outer);
      cancelAnimationFrame(inner);
      window.clearTimeout(settle);
      window.clearTimeout(clear);
    };
  }, [anchorBlock, dispatchFollow, focusRequest, visible]);

  const handleBoardKeyDown = (event: React.KeyboardEvent) => {
    if (event.defaultPrevented || isEditableTarget(event.target)) return;
    if (event.key === "Escape") {
      if (focus.expandedId || focus.inspectedId) {
        event.preventDefault();
        releaseFocus();
      }
      return;
    }
    if (isBlockScrollKey(event.key)) {
      noteUserIntent();
      if (isBlockScrollUpKey(event.key)) noteScrollUpIntent();
      return;
    }
    // Nothing here takes input. Instead of switching views under the user
    // (or forwarding keys to a shell they cannot see), point at the hint
    // next to the view switch, and say it to screen readers (throttled).
    // The key is not consumed: Ctrl+C on a selection still copies.
    const target = event.target as HTMLElement | null;
    if (
      !isTerminalInputKey(event.nativeEvent, resolveKeyboardPlatform(), {
        hasSelection: Boolean(window.getSelection()?.toString()),
        onControl: Boolean(target?.closest?.("button, a[href], [role='button']")),
      })
    )
      return;
    setTypingNudge((count) => count + 1);
    dispatchAnnouncement({ type: "typed", now: performance.now() });
  };

  const handleStreamMouseUp = () => {
    const text = window.getSelection()?.toString() || "";
    if (!text) return;
    onSelectionChange?.(text);
    if (copyOnSelect) void copyTextToClipboard(text);
  };

  // The pill goes away once following resumes; the stream keeps the keyboard.
  const jumpToLatest = () => {
    dispatchFollow({ type: "jump-to-latest" });
    releaseFocus();
  };

  if (!visible) return null;

  const footer = (
    <footer className="terminal-view-toolbar terminal-block-footer">
      {footerStatus ?? (
        <span className="terminal-block-footer-count">
          <span className="terminal-block-footer-dot" aria-hidden="true" />
          <span>
            {labels.title} · {blocks.length}
          </span>
        </span>
      )}
      <span
        // Remounted per nudge so its highlight replays; settles afterwards,
        // so showing the footer again does not replay it.
        key={typingNudge}
        className={`terminal-block-footer-hint${typingNudge > 0 ? " is-nudged" : ""}`}
        title={labels.readOnlyHint}
        onAnimationEnd={() => setTypingNudge(0)}
      >
        <Keyboard size={12} aria-hidden="true" />
        <span>{labels.readOnlyHint}</span>
      </span>
      {/* Present before it is filled, so assistive tech reads the change;
          keyed per announcement, so a repeat is a new addition. */}
      <span className="terminal-block-announcer" role="status" aria-live="polite">
        {announcement.shown ? (
          <span key={announcement.id}>{labels.readOnlyHint}</span>
        ) : null}
      </span>
      {onViewModeChange ? (
        <TerminalViewSwitch
          value="block"
          labels={viewModeLabels}
          onChange={onViewModeChange}
        />
      ) : null}
    </footer>
  );

  // Alternate screen: the full-screen app shows through (read-only). The
  // view itself holds the keyboard here, so typing still meets the hint.
  if (native)
    return (
      <div
        ref={boardRef}
        className="terminal-block-view is-native"
        tabIndex={-1}
        role="group"
        aria-label={labels.alternate}
        onKeyDown={handleBoardKeyDown}
        {...trackKeyboard}
      >
        <div className="terminal-block-native" aria-live="polite">
          <span>
            <SquareTerminal size={13} aria-hidden="true" />
            {labels.alternate}
          </span>
        </div>
        {footer}
      </div>
    );

  const findBlock = (id?: string) =>
    id ? blocks.find((annotation) => annotation.id === id) : undefined;
  const detailsAnnotation = findBlock(shownDetailsId);
  const detailsSessionTitle =
    detailsAnnotation?.activity.actor === "agent" &&
    detailsAnnotation.activity.sessionId &&
    sessionTitleLookup
      ? normalizeTerminalSessionTitle(
          sessionTitleLookup(detailsAnnotation.activity.sessionId),
        ) || undefined
      : undefined;
  const lineCount = getTerminalBlockLineCount(
    terminal.buffer.normal,
    terminal.cols,
  );
  const ranges = new Map<string, BlockRange>();
  blocks.forEach((annotation, index) => {
    ranges.set(
      annotation.id,
      resolveBlockRange(
        terminal,
        annotation,
        blocks[index + 1]?.startLine ?? lineCount,
        lineCount,
      ),
    );
  });
  const detailsRange = detailsAnnotation
    ? ranges.get(detailsAnnotation.id)
    : undefined;

  // Rows outside any block: before the first command, or output besides the
  // bare prompt after the last finished one (blockPendingTail.ts).
  const lastBlock = blocks[blocks.length - 1];
  const lastRange = lastBlock ? ranges.get(lastBlock.id) : undefined;
  const previousBlock = blocks[blocks.length - 2];
  const pendingTail = resolvePendingTail({
    readRow: (line) => {
      const row = terminal.buffer.normal.getLine(line);
      if (!row) return undefined;
      const text = row.translateToString(true);
      return { blank: !text.trim(), wrapped: row.isWrapped, text };
    },
    lineCount,
    viewportTop: terminal.buffer.normal.baseY,
    cursorLine: terminal.buffer.normal.baseY + terminal.buffer.normal.cursorY,
    last:
      lastBlock && lastRange
        ? {
            startLine: lastBlock.startLine,
            end: lastRange.end,
            running: lastBlock.activity.status === "running",
            endSharesNextRow: lastBlock.endSharesNextRow === true,
          }
        : undefined,
    previousEnd: previousBlock ? ranges.get(previousBlock.id)?.end : undefined,
  });
  // The same switch as the footer's: this panel's prompt takes the keyboard.
  const answerInClassic =
    onViewModeChange && sessionState !== "disconnected"
      ? () => onViewModeChange("classic")
      : undefined;

  const details =
    detailsAnnotation && detailsRange && placement === "side" ? (
      <BlockDetails
        terminal={terminal}
        annotation={detailsAnnotation}
        range={detailsRange}
        theme={theme}
        labels={labels}
        sessionTitle={detailsSessionTitle}
        revision={revision}
        onClose={releaseFocus}
        onRevealInTerminal={onRevealInTerminal}
      />
    ) : null;

  const sideDetailsOpen = placement === "side" && Boolean(focus.inspectedId);

  return (
    <div
      ref={boardRef}
      className={`terminal-block-view${sideDetailsOpen ? " is-split" : ""}`}
      style={
        {
          "--terminal-block-fg": theme.foreground || "var(--fg)",
          "--terminal-block-font-family": font.fontFamily,
          "--terminal-block-font-size": `${font.fontSize}px`,
          "--terminal-block-font-weight": String(font.fontWeight),
          "--terminal-block-font-weight-bold": String(font.fontWeightBold),
          "--terminal-block-row-height": `${rowHeight}px`,
          "--terminal-block-details-width": `${detailsWidth}px`,
        } as React.CSSProperties
      }
      onKeyDown={handleBoardKeyDown}
      {...trackKeyboard}
    >
      <div className="terminal-block-main">
        <div className="terminal-block-stream-column">
          <div
            ref={streamRef}
            className="terminal-block-stream"
            tabIndex={-1}
            aria-label={labels.title}
            onFocus={(event) => {
              // Pressing empty stream space closes details; a press inside
              // a block (reading or selecting its output) does not.
              if (
                streamFocusReleasesBlock({
                  onStreamItself: event.target === event.currentTarget,
                  pressInBlock: pressInBlock.current,
                  byCode: focusingByCode.current,
                })
              )
                dispatchFocus({ type: "release" });
            }}
            onScroll={handleStreamScroll}
            onWheel={(event) => {
              noteUserIntent();
              if (event.deltaY < 0) noteScrollUpIntent();
            }}
            onTouchStart={noteUserIntent}
            onTouchMove={noteUserIntent}
            onPointerDown={(event) => {
              setPointerHeld(true);
              // Reading or selecting rows (a block's or the latest output)
              // is not a press on empty stream space.
              pressInBlock.current = !!(event.target as HTMLElement).closest(
                ".terminal-block, .terminal-block-latest",
              );
              noteUserIntent();
            }}
            onPointerUp={() => {
              setPointerHeld(false);
              pressInBlock.current = false;
            }}
            onPointerCancel={() => setPointerHeld(false)}
            onMouseUp={handleStreamMouseUp}
          >
            {blocks.length > 0 ? (
              <ol ref={listRef} className="terminal-block-list">
                {blocks.map((annotation) => {
                  const range = ranges.get(annotation.id)!;
                  const running = annotation.activity.status === "running";
                  const live = annotation.id === latestId || running;
                  const sessionTitle =
                    annotation.activity.sessionId && commandSessionTitleLookup
                      ? cleanTerminalSessionTitle(
                          commandSessionTitleLookup(
                            annotation.activity.sessionId,
                          ),
                        ) || undefined
                      : undefined;
                  return (
                    <BlockItem
                      key={annotation.id}
                      terminal={terminal}
                      annotation={annotation}
                      range={range}
                      theme={theme}
                      labels={labels}
                      sessionTitle={sessionTitle}
                      roving={annotation.id === rovingId}
                      live={live}
                      version={live ? revision : 0}
                      expanded={annotation.id === focus.expandedId}
                      inspected={annotation.id === focus.inspectedId}
                      targeted={annotation.id === targetedId}
                      placement={placement}
                      registerBlock={(id, element) => {
                        if (element) blockElements.current.set(id, element);
                        else blockElements.current.delete(id);
                      }}
                      registerHeader={(id, element) => {
                        if (element) headerElements.current.set(id, element);
                        else headerElements.current.delete(id);
                      }}
                      onHeaderFocus={handleHeaderFocus}
                      onActivate={activateBlock}
                      onClose={closeBlock}
                      onHeaderKeyDown={handleHeaderKeyDown}
                      onExpand={expandBlock}
                      onRevealInTerminal={onRevealInTerminal}
                    />
                  );
                })}
              </ol>
            ) : (
              <div className="terminal-block-empty">
                <TerminalIcon size={20} strokeWidth={1.5} aria-hidden="true" />
                <span className="terminal-block-empty-title">
                  {labels.emptyTitle}
                </span>
                <span className="terminal-block-empty-desc">
                  {sessionState === "disconnected"
                    ? labels.emptyDisconnected
                    : sessionState === "connecting"
                      ? labels.emptyConnecting
                      : labels.emptyDescription}
                </span>
                <BlockLatestOutput
                  terminal={terminal}
                  tail={pendingTail}
                  theme={theme}
                  version={revision}
                  labels={labels}
                  onAnswer={answerInClassic}
                />
              </div>
            )}
            {blocks.length > 0 && pendingTail ? (
              <BlockLatestOutput
                terminal={terminal}
                tail={pendingTail}
                theme={theme}
                version={revision}
                labels={labels}
                onAnswer={answerInClassic}
              />
            ) : null}
          </div>
          {!follow.following && unseen > 0 && contentBelow ? (
            <button
              type="button"
              className="terminal-block-jump"
              onClick={jumpToLatest}
            >
              <ArrowDown size={12} aria-hidden="true" />
              <span>
                {labels.newOutput(unseen)} · {labels.follow}
              </span>
            </button>
          ) : null}
        </div>
        {placement === "side" ? (
          <aside
            ref={detailsPaneRef}
            className={`terminal-block-details-pane${sideDetailsOpen ? " is-open" : ""}`}
            aria-label={labels.details}
            aria-hidden={!sideDetailsOpen}
          >
            <div className="terminal-block-details-pane-inner">{details}</div>
          </aside>
        ) : null}
      </div>
      {footer}
    </div>
  );
};
