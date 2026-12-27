import React from "react";
import clsx from "clsx";
import type { PanelKind } from "../../layout";
import { OverlayScrollbar, wheelDistance } from "../Common/OverlayScrollbar";
import {
  PanelTabMenu,
  type PanelTabMenuLabels,
  type PanelTabOption,
} from "./PanelTabMenu";
import { PanelTabStackToggle } from "./PanelTabStackToggle";
import { useShownTabInView } from "./useShownTabInView";
import "./panelTabStrip.scss";

interface PanelTabStripProps {
  panelId: string;
  panelKind: PanelKind;
  shownTabId: string | null;
  /** The same tabs, for the list of all of them. */
  options: readonly PanelTabOption[];
  labels: PanelTabMenuLabels;
  onChange: (tabId: string) => void;
  /** The tabs: elements with `data-layout-tab-id`. */
  children: React.ReactNode;
}

const readOverflow = (strip: HTMLElement, bar: HTMLElement) => {
  const [first, last] = [bar.firstElementChild, bar.lastElementChild];
  const tabsWidth =
    first && last
      ? last.getBoundingClientRect().right - first.getBoundingClientRect().left
      : 0;
  return {
    // Measured against the whole strip: the stack toggle takes room of its own, and must not cause itself. One tab
    // alone is no stack, however wide it is.
    hasStack: first !== last && tabsWidth > strip.clientWidth + 1,
    before: bar.scrollLeft > 1,
    after: bar.scrollLeft + bar.clientWidth < bar.scrollWidth - 1,
  };
};

/**
 * The tabs of a panel side by side. More than there is room for can be scrolled, by a wheel as well, fade out where they
 * go on, and are all in the list behind the stack at their start.
 */
export const PanelTabStrip: React.FC<PanelTabStripProps> = ({
  panelId,
  panelKind,
  shownTabId,
  options,
  labels,
  onChange,
  children,
}) => {
  const stripRef = React.useRef<HTMLDivElement | null>(null);
  const toggleRef = React.useRef<HTMLButtonElement | null>(null);
  const [bar, setBar] = React.useState<HTMLDivElement | null>(null);
  const [overflow, setOverflow] = React.useState({
    hasStack: false,
    before: false,
    after: false,
  });
  const [open, setOpen] = React.useState(false);
  const bringShownTabInView = useShownTabInView(bar, shownTabId);

  /** Gives the keyboard to a tab; those of chats do not take it, their panel does. */
  const focusTab = React.useCallback(
    (tabId: string | null) =>
      bar
        ?.querySelector(`[data-layout-tab-id="${CSS.escape(tabId ?? "")}"]`)
        ?.closest<HTMLElement>("[tabindex]")
        ?.focus({ preventScroll: true }),
    [bar],
  );

  const measure = React.useCallback(() => {
    if (!bar || !stripRef.current) return;
    const next = readOverflow(stripRef.current, bar);
    const toggle = toggleRef.current;
    if (!next.hasStack && toggle && (open || document.activeElement === toggle)) {
      // with room for all tabs again the stack and its list go, and the keyboard is in one of them
      focusTab(shownTabId);
      setOpen(false);
    }
    setOverflow((current) =>
      current.hasStack === next.hasStack &&
      current.before === next.before &&
      current.after === next.after
        ? current
        : next,
    );
  }, [bar, focusTab, open, shownTabId]);
  // the tabs are rendered with this: there may be others now
  React.useLayoutEffect(measure);

  React.useEffect(() => {
    if (!bar) return;
    // a trackpad may move by parts of a pixel, which the bar does not keep
    let rest = 0;
    const handleWheel = (event: WheelEvent): void => {
      // sideways, by a trackpad or with Shift, it scrolls already; with Ctrl it zooms
      if (Math.abs(event.deltaY) <= Math.abs(event.deltaX) || event.ctrlKey)
        return;
      if (bar.scrollWidth <= bar.clientWidth) return;
      event.preventDefault();
      const target =
        bar.scrollLeft + rest + wheelDistance(event, bar.clientWidth);
      bar.scrollLeft = target;
      rest = (target - bar.scrollLeft) % 1;
    };
    const observer = new ResizeObserver(measure);
    observer.observe(bar);
    bar.addEventListener("scroll", measure, { passive: true });
    bar.addEventListener("wheel", handleWheel, { passive: false });
    return () => {
      observer.disconnect();
      bar.removeEventListener("scroll", measure);
      bar.removeEventListener("wheel", handleWheel);
    };
  }, [bar, measure]);

  const closeMenu = React.useCallback(
    ({ returnFocus }: { returnFocus: boolean }) => {
      if (returnFocus) toggleRef.current?.focus({ preventScroll: true });
      setOpen(false);
    },
    [],
  );

  return (
    <div
      ref={stripRef}
      className="panel-tab-strip"
      // a tab that is dropped on the stack is dropped on the bar as well
      data-layout-tab-bar="true"
      data-layout-tab-panel-id={panelId}
      data-layout-tab-kind={panelKind}
    >
      {overflow.hasStack ? (
        <PanelTabStackToggle
          ref={toggleRef}
          count={options.length}
          label={labels.stackedTabs(options.length)}
          open={open}
          onToggle={() => setOpen((current) => !current)}
        />
      ) : null}
      <div className="panel-tab-strip-host overlay-scroll-host">
        <div
          ref={setBar}
          className={clsx("panel-tab-strip-bar overlay-scroll-area", {
            "has-more-before": overflow.before,
            "has-more-after": overflow.after,
          })}
        >
          {children}
        </div>
        <OverlayScrollbar scroller={bar} axis="x" />
      </div>
      {open && toggleRef.current ? (
        <PanelTabMenu
          panelId={panelId}
          panelKind={panelKind}
          value={shownTabId ?? ""}
          options={options}
          labels={labels}
          anchor={toggleRef.current}
          triggerHost={toggleRef.current}
          onChoose={(tabId) => {
            // also when it is the shown one, which may be scrolled away
            if (tabId === shownTabId) bringShownTabInView();
            focusTab(tabId);
            onChange(tabId);
          }}
          onClose={closeMenu}
        />
      ) : null}
    </div>
  );
};
