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
import type { BlockFocusRequest } from "../useTerminalActivities";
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
  focusRequest?: BlockFocusRequest;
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
  /** Cites a command with its output into the chat; absent when no chat can take it. */
  onCiteCommand?: (activityId: string) => void;
  /**
   * Right-click on what the view offers to act on: text selected in an open block (or the details pane), or blocks
   * (the selected ones when the click is on one of them, else the block clicked). Elsewhere there is no menu.
   */
  onContextMenu?: (
    request:
      | { anchor: { x: number; y: number }; kind: "text"; selectionText: string }
      | { anchor: { x: number; y: number }; kind: "blocks"; activityIds: string[] },
  ) => void;
  /** Copies blocks (their commands with their output): Cmd/Ctrl+C on selected blocks. */
  onCopyCommands?: (activityIds: string[]) => void;
}

/** Movement (px) after which a press on the stream is a drag selecting blocks, not a click. */
const BLOCK_DRAG_THRESHOLD_PX = 4;
/** Distance (px) from the stream's top or bottom edge within which a drag scrolls the stream. */
const BLOCK_DRAG_SCROLL_EDGE_PX = 24;

/** Text to read and select: an open block's output, the details pane, the latest output. */
const isTextRegion = (element: Element): boolean =>
  !!element.closest(
    ".terminal-block.is-open .terminal-block-output, .terminal-block-details, .terminal-block-latest",
  );

const isControl = (element: Element): boolean =>
  !!element.closest("button, a[href], input, textarea");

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
  onCiteCommand,
  onContextMenu,
  onCopyCommands,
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

  // Blocks picked by dragging over the stream (or the one right-clicked), in stream order.
  const [selectedIds, setSelectedIds] = React.useState<readonly string[]>([]);
  React.useEffect(() => {
    setSelectedIds((ids) => {
      const kept = ids.filter((id) => blockIds.includes(id));
      return kept.length === ids.length ? ids : kept;
    });
  }, [blockIds]);
  React.useEffect(() => {
    if (!visible) setSelectedIds([]);
  }, [visible]);
  /** A press that may become a drag selecting blocks (until the button is released). */
  const blockDrag = React.useRef<{
    pointerId: number;
    x: number;
    y: number;
    anchorId: string;
    lastY: number;
    dragging: boolean;
  } | null>(null);
  /** Set by a drag: the click its release produces is not a click on a block. */
  const suppressClick = React.useRef(false);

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
    // A jump that starts in this panel's terminal gives the block's header the
    // keyboard (arrows move between blocks, Enter or Escape closes it).
    if (focusRequest.takesKeyboard) {
      focusByCode(headerElements.current.get(activityId));
    }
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

  /** The block at a height of the stream: the one there, else the nearest. */
  const blockIdAtY = React.useCallback(
    (clientY: number): string | undefined => {
      let nearest: string | undefined;
      let nearestDistance = Number.POSITIVE_INFINITY;
      for (const id of blockIds) {
        const rect = blockElements.current.get(id)?.getBoundingClientRect();
        if (!rect) continue;
        if (clientY >= rect.top && clientY < rect.bottom) return id;
        const distance = clientY < rect.top ? rect.top - clientY : clientY - rect.bottom;
        if (distance < nearestDistance) {
          nearestDistance = distance;
          nearest = id;
        }
      }
      return nearest;
    },
    [blockIds],
  );

  // A drag that started on blocks (not on text of an open one) selects the blocks from where it started to the one
  // under the pointer, scrolling the stream at its edges; a press released without moving stays a click.
  React.useEffect(() => {
    if (!visible) return undefined;
    let frame = 0;
    const select = (clientY: number) => {
      const drag = blockDrag.current;
      const current = blockIdAtY(clientY);
      if (!drag || !current) return;
      const from = blockIds.indexOf(drag.anchorId);
      const to = blockIds.indexOf(current);
      if (from < 0 || to < 0) return;
      setSelectedIds(blockIds.slice(Math.min(from, to), Math.max(from, to) + 1));
    };
    const scrollAtEdges = () => {
      frame = 0;
      const drag = blockDrag.current;
      const stream = streamRef.current;
      if (!drag?.dragging || !stream) return;
      const rect = stream.getBoundingClientRect();
      const above = rect.top + BLOCK_DRAG_SCROLL_EDGE_PX - drag.lastY;
      const below = drag.lastY - (rect.bottom - BLOCK_DRAG_SCROLL_EDGE_PX);
      const step = above > 0 ? -Math.min(above, 48) / 3 : below > 0 ? Math.min(below, 48) / 3 : 0;
      if (step === 0) return;
      noteUserIntent();
      if (step < 0) noteScrollUpIntent();
      stream.scrollTop += step;
      select(drag.lastY);
      frame = requestAnimationFrame(scrollAtEdges);
    };
    const onMove = (event: PointerEvent) => {
      const drag = blockDrag.current;
      if (!drag || event.pointerId !== drag.pointerId) return;
      if (!drag.dragging) {
        if (Math.hypot(event.clientX - drag.x, event.clientY - drag.y) < BLOCK_DRAG_THRESHOLD_PX) return;
        drag.dragging = true;
        // the keyboard follows (Escape clears the selection, Cmd/Ctrl+C copies it)
        if (!boardRef.current?.contains(document.activeElement)) focusStream();
      }
      drag.lastY = event.clientY;
      select(event.clientY);
      if (!frame) frame = requestAnimationFrame(scrollAtEdges);
    };
    const onUp = (event: PointerEvent) => {
      const drag = blockDrag.current;
      if (!drag || event.pointerId !== drag.pointerId) return;
      blockDrag.current = null;
      setPointerHeld(false);
      cancelAnimationFrame(frame);
      frame = 0;
      if (drag.dragging) {
        suppressClick.current = true;
        window.setTimeout(() => {
          suppressClick.current = false;
        }, 0);
      }
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onUp);
    return () => {
      cancelAnimationFrame(frame);
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onUp);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- focusStream and the follow notes act on refs
  }, [blockIdAtY, blockIds, visible]);

  const handleBoardKeyDown = (event: React.KeyboardEvent) => {
    if (event.defaultPrevented || isEditableTarget(event.target)) return;
    // selected blocks: Escape lets them go, Cmd/Ctrl+C copies them (text selected in an open block copies itself)
    if (selectedIds.length > 0) {
      if (event.key === "Escape") {
        event.preventDefault();
        setSelectedIds([]);
        return;
      }
      const platform = resolveKeyboardPlatform();
      const mod = platform === "macos" ? event.metaKey : event.ctrlKey;
      // text selected where text is read (an open block, the details pane) copies itself; anything else copies the
      // selected blocks, as the menu's Copy does
      const selection = window.getSelection();
      const range =
        selection && selection.rangeCount > 0 && !selection.isCollapsed
          ? selection.getRangeAt(0)
          : null;
      const ancestor = range?.commonAncestorContainer;
      const ancestorElement =
        ancestor instanceof Element ? ancestor : ancestor?.parentElement;
      const copiesText =
        !!range?.toString().trim() &&
        !!ancestorElement &&
        isTextRegion(ancestorElement);
      if (mod && !event.altKey && event.key.toLowerCase() === "c" && !copiesText) {
        event.preventDefault();
        onCopyCommands?.([...selectedIds]);
        return;
      }
    }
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
        onCite={onCiteCommand}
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
      onContextMenu={(event) => {
        if (!onContextMenu) return;
        const target = event.target as HTMLElement;
        // the footer's own controls keep the default (none)
        if (target.closest(".terminal-block-footer")) return;
        event.preventDefault();
        const anchor = { x: event.clientX, y: event.clientY };
        // text selected in this view, right-clicked where text is read: the text
        const selection = window.getSelection();
        const selectedText =
          selection &&
          selection.rangeCount > 0 &&
          !selection.isCollapsed &&
          event.currentTarget.contains(
            selection.getRangeAt(0).commonAncestorContainer,
          )
            ? selection.toString()
            : "";
        if (selectedText.trim() && isTextRegion(target)) {
          onContextMenu({ anchor, kind: "text", selectionText: selectedText });
          return;
        }
        // a block: the selected ones when it is one of them, else that block (selected, so it shows what the menu
        // acts on); anywhere else nothing is offered
        const blockId =
          target.closest("[data-activity-id]")?.getAttribute("data-activity-id") ??
          undefined;
        if (!blockId || !blockIds.includes(blockId)) return;
        const activityIds = selectedIds.includes(blockId)
          ? [...selectedIds]
          : [blockId];
        if (!selectedIds.includes(blockId)) setSelectedIds([blockId]);
        onContextMenu({ anchor, kind: "blocks", activityIds });
      }}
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
              const target = event.target as HTMLElement;
              // Reading or selecting rows (a block's or the latest output)
              // is not a press on empty stream space.
              pressInBlock.current = !!target.closest(
                ".terminal-block, .terminal-block-latest",
              );
              noteUserIntent();
              if (event.button !== 0 || !event.isPrimary) return;
              // A left press lets selected blocks go; on blocks (not on an
              // open block's text, nor a control) it may become a drag that
              // selects blocks, and any text selection goes.
              if (selectedIds.length > 0) setSelectedIds([]);
              if (isControl(target) || isTextRegion(target)) return;
              window.getSelection()?.removeAllRanges();
              const anchorId = blockIdAtY(event.clientY);
              if (!anchorId) return;
              blockDrag.current = {
                pointerId: event.pointerId,
                x: event.clientX,
                y: event.clientY,
                anchorId,
                lastY: event.clientY,
                dragging: false,
              };
            }}
            onMouseDown={(event) => {
              // A header opens on a left click, never on a press (focus
              // would open it): a left press may start a drag that selects
              // blocks, and a right press only brings the menu.
              if (
                (event.target as HTMLElement).closest(".terminal-block-header") &&
                !isControl(event.target as HTMLElement)
              ) {
                event.preventDefault();
              }
            }}
            onClickCapture={(event) => {
              // the release of a drag is not a click on a block
              if (!suppressClick.current) return;
              suppressClick.current = false;
              event.preventDefault();
              event.stopPropagation();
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
                      selected={selectedIds.includes(annotation.id)}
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
                      onCite={onCiteCommand}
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
