import React from "react";

/** Where tabs go on beyond an end they fade out (panelTabStrip.scss): the shown one keeps clear of that. */
const FADE_PX = 18;
/** Lengths are whole pixels, positions are not on a Retina display: at its end the bar can seem to have a bit to go. */
const ROUNDING_PX = 1.5;

const tabIn = (bar: HTMLElement, tabId: string): HTMLElement | null =>
  bar.querySelector(`[data-layout-tab-id="${CSS.escape(tabId)}"]`);

/** How far the bar has to scroll for the tab; the start of one that is wider than the bar matters more than its end. */
const distanceTo = (bar: HTMLElement, tabId: string): number => {
  const tab = tabIn(bar, tabId);
  if (!tab) return 0;
  const barRect = bar.getBoundingClientRect();
  const tabRect = tab.getBoundingClientRect();
  const before = tabRect.left - (barRect.left + FADE_PX);
  const after = tabRect.right - (barRect.right - FADE_PX);
  const distance = before < 0 || before < after ? before : Math.max(0, after);
  // at its ends it cannot scroll on, and nothing fades there
  const room = bar.scrollWidth - bar.clientWidth - bar.scrollLeft;
  return Math.max(-bar.scrollLeft, Math.min(room, distance));
};

/**
 * Keeps the tab a panel shows in sight in its tab bar: when another one is shown, when tabs before it come or go, and
 * when the bar gets narrower. A bar that the user has scrolled on to look for another tab stays where it is. Returns the
 * way to bring the tab back.
 */
export const useShownTabInView = (
  bar: HTMLElement | null,
  shownTabId: string | null,
): (() => void) => {
  const isInSightRef = React.useRef(true);
  const placeRef = React.useRef("");
  const show = React.useCallback(() => {
    if (bar && shownTabId) bar.scrollLeft += distanceTo(bar, shownTabId);
  }, [bar, shownTabId]);

  React.useLayoutEffect(() => {
    if (!bar || !shownTabId) return;
    show();
    isInSightRef.current = true;
    let width = bar.clientWidth;
    const noteScroll = (): void => {
      // The event comes a frame late: while the bar is being resized, it tells of the scrolling above, not of the user.
      if (bar.clientWidth === width) {
        isInSightRef.current =
          Math.abs(distanceTo(bar, shownTabId)) < ROUNDING_PX;
      }
    };
    const observer = new ResizeObserver(() => {
      width = bar.clientWidth;
      if (isInSightRef.current) show();
    });
    bar.addEventListener("scroll", noteScroll, { passive: true });
    observer.observe(bar);
    return () => {
      bar.removeEventListener("scroll", noteScroll);
      observer.disconnect();
    };
  }, [bar, show, shownTabId]);

  // The tabs are rendered with this. Where the shown one is among them, not in the bar: that changes by scrolling, too.
  // With further tabs behind it, the bar fades out at its end.
  React.useLayoutEffect(() => {
    const tab = bar && shownTabId ? tabIn(bar, shownTabId) : null;
    const place =
      bar && tab
        ? `${tab.offsetLeft} ${tab.offsetWidth} ${bar.scrollWidth}`
        : "";
    if (place !== placeRef.current && isInSightRef.current) show();
    placeRef.current = place;
  });
  return show;
};
