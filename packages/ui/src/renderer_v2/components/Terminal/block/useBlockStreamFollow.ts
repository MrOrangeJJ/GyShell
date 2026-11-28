import React from "react";
import type { Terminal } from "@xterm/xterm";
import {
  INITIAL_BLOCK_FOLLOW_STATE,
  classifyBlockScroll,
  hasBlockOverflow,
  isBlockScrolledToBottom,
  reduceBlockFollow,
  unseenBlockLineCount,
  type BlockFollowEvent,
} from "./blockFollow";

/**
 * Stick-to-bottom following for the Block stream (rules in blockFollow.ts).
 * Owns the DOM side: counting line feeds, telling programmatic scrolls from
 * user scrolls, and re-pinning the stream to the bottom after every render.
 */
export const useBlockStreamFollow = ({
  terminal,
  streamRef,
  enabled,
  visible,
}: {
  terminal: Terminal;
  streamRef: React.RefObject<HTMLElement>;
  /** Count terminal output (view shown in the active panel). */
  enabled: boolean;
  /** Stream shown: it opens at the latest output and watches text selection. */
  visible: boolean;
}) => {
  const [follow, setFollow] = React.useState(INITIAL_BLOCK_FOLLOW_STATE);
  // Whether anything is below the viewport; the "N new" pill needs both
  // unseen rows and somewhere to jump to (fully visible output is seen).
  const [contentBelow, setContentBelow] = React.useState(false);
  const lineFeeds = React.useRef(0);
  const programmaticScrollTop = React.useRef<number>();
  const lastUserIntentAt = React.useRef(-Infinity);
  const pointerHeld = React.useRef(false);
  const followingRef = React.useRef(follow.following);
  followingRef.current = follow.following;

  const dispatchFollow = React.useCallback((event: BlockFollowEvent) => {
    setFollow((state) => reduceBlockFollow(state, event, lineFeeds.current));
  }, []);

  React.useEffect(() => {
    if (!enabled) return undefined;
    const listener = terminal.onLineFeed(() => {
      lineFeeds.current += 1;
    });
    return () => listener.dispose();
  }, [enabled, terminal]);

  /** Marks the stream's current position as set by us, not the user. */
  const recordProgrammaticScroll = React.useCallback(() => {
    const stream = streamRef.current;
    if (stream) programmaticScrollTop.current = stream.scrollTop;
  }, [streamRef]);

  const scrollStreamTo = React.useCallback(
    (top: number) => {
      const stream = streamRef.current;
      if (!stream) return;
      stream.scrollTop = top;
      programmaticScrollTop.current = stream.scrollTop;
    },
    [streamRef],
  );

  const stickToBottom = React.useCallback(() => {
    const stream = streamRef.current;
    if (!stream || !followingRef.current) return;
    const bottom = stream.scrollHeight - stream.clientHeight;
    if (Math.abs(stream.scrollTop - bottom) > 1) scrollStreamTo(bottom);
  }, [scrollStreamTo, streamRef]);

  // Measured after every render, so it only sets state on a real change: an
  // unconditional set of an equal value still schedules a sync re-render
  // whenever a lower-priority update is pending on this component, and that
  // re-render would measure and set again, forever (React's "Maximum update
  // depth exceeded").
  const contentBelowRef = React.useRef(contentBelow);
  const measureContentBelow = () => {
    const stream = streamRef.current;
    const next = !!stream && !isBlockScrolledToBottom(stream);
    if (next === contentBelowRef.current) return;
    contentBelowRef.current = next;
    setContentBelow(next);
  };

  // Follow after every render; output and layout changes all land here.
  React.useLayoutEffect(() => {
    stickToBottom();
    measureContentBelow();
  });

  // The stream is rebuilt whenever it is shown again (its scroll position is
  // gone): open at the latest output, before the first paint.
  React.useLayoutEffect(() => {
    if (visible) dispatchFollow({ type: "show" });
  }, [dispatchFollow, visible]);

  // Pause following while the user selects text in the stream.
  React.useEffect(() => {
    if (!visible) return undefined;
    const handleSelection = () => {
      const selection = document.getSelection();
      const stream = streamRef.current;
      if (
        selection &&
        !selection.isCollapsed &&
        stream &&
        selection.anchorNode &&
        stream.contains(selection.anchorNode)
      ) {
        dispatchFollow({ type: "select-text" });
      }
    };
    document.addEventListener("selectionchange", handleSelection);
    return () =>
      document.removeEventListener("selectionchange", handleSelection);
  }, [dispatchFollow, streamRef, visible]);

  const noteUserIntent = () => {
    lastUserIntentAt.current = performance.now();
    programmaticScrollTop.current = undefined;
  };

  /** Pause only when there is older content to scroll toward. */
  const noteScrollUpIntent = () => {
    const stream = streamRef.current;
    if (stream && hasBlockOverflow(stream))
      dispatchFollow({ type: "scroll-up-intent" });
  };

  const setPointerHeld = (held: boolean) => {
    pointerHeld.current = held;
  };

  const handleStreamScroll = () => {
    const stream = streamRef.current;
    if (!stream) return;
    measureContentBelow();
    const now = performance.now();
    const source = classifyBlockScroll({
      scrollTop: stream.scrollTop,
      programmaticScrollTop: programmaticScrollTop.current,
      lastUserIntentAt: pointerHeld.current ? now : lastUserIntentAt.current,
      now,
    });
    if (source === "programmatic") {
      programmaticScrollTop.current = undefined;
      return;
    }
    if (source === "user") {
      dispatchFollow({
        type: "user-scroll",
        atBottom: isBlockScrolledToBottom(stream),
      });
    }
  };

  return {
    follow,
    unseen: unseenBlockLineCount(follow, lineFeeds.current),
    contentBelow,
    dispatchFollow,
    scrollStreamTo,
    stickToBottom,
    recordProgrammaticScroll,
    noteUserIntent,
    noteScrollUpIntent,
    setPointerHeld,
    handleStreamScroll,
  };
};
