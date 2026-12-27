import React from "react";

/**
 * Keeps the tab a panel shows in sight in its tab bar: when another one is shown, and when the bar gets narrower. A bar
 * that the user has scrolled on to look for another tab stays where it is.
 */
export const useShownTabInView = (
  shownTabId: string | null,
): React.RefCallback<HTMLDivElement> => {
  const [bar, setBar] = React.useState<HTMLDivElement | null>(null);
  React.useLayoutEffect(() => {
    if (!bar || !shownTabId) return;
    /** How far the bar has to scroll for the tab; the start of one that is wider than the bar matters more. */
    const distance = (): number => {
      const tab = bar.querySelector(
        `[data-layout-tab-id="${CSS.escape(shownTabId)}"]`,
      );
      if (!tab) return 0;
      const barRect = bar.getBoundingClientRect();
      const tabRect = tab.getBoundingClientRect();
      if (tabRect.left < barRect.left || tabRect.width > barRect.width) {
        return tabRect.left - barRect.left;
      }
      return Math.max(0, tabRect.right - barRect.right);
    };
    const show = (): void => {
      bar.scrollLeft += distance();
    };
    show();
    let isInSight = true;
    let width = bar.clientWidth;
    const noteScroll = (): void => {
      // The event comes a frame late: while the bar is being resized, it tells of the scrolling above, not of the user.
      if (bar.clientWidth === width) isInSight = Math.abs(distance()) < 1;
    };
    const observer = new ResizeObserver(() => {
      width = bar.clientWidth;
      if (isInSight) show();
    });
    bar.addEventListener("scroll", noteScroll, { passive: true });
    observer.observe(bar);
    return () => {
      bar.removeEventListener("scroll", noteScroll);
      observer.disconnect();
    };
  }, [bar, shownTabId]);
  return setBar;
};
