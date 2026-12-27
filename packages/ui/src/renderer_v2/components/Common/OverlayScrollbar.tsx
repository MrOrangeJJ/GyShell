import React from "react";
import clsx from "clsx";
import "./overlayScrollbar.scss";

interface OverlayScrollbarProps {
  /** What it scrolls: an element beside it in an `overlay-scroll-host`, with its own scrollbar hidden. */
  scroller: HTMLElement | null;
  /** Down a list it is used as any scrollbar. Along tabs it lies on them, and only shows where they are scrolled to. */
  axis: "x" | "y";
}

const MIN_THUMB_PX = 24;
/** How long it stays after the last scrolling, when the pointer is elsewhere. */
const LINGER_MS = 900;
const WHEEL_LINE_PX = 24;

/** How far a turn of the wheel goes. A line is Chromium's; pages are what Windows can be set to. */
export const wheelDistance = (
  { deltaY, deltaMode }: Pick<WheelEvent, "deltaY" | "deltaMode">,
  pagePx: number,
): number => deltaY * ([1, WHEEL_LINE_PX, pagePx][deltaMode] ?? 1);

/**
 * A scrollbar over the content instead of beside it: rows and tabs keep the whole width, whatever the system's
 * scrollbars are set to. It shows while the pointer is over its host, and while it scrolls.
 */
export const OverlayScrollbar: React.FC<OverlayScrollbarProps> = ({
  scroller,
  axis,
}) => {
  const trackRef = React.useRef<HTMLDivElement | null>(null);
  const thumbRef = React.useRef<HTMLDivElement | null>(null);

  const place = React.useCallback(() => {
    const track = trackRef.current;
    const thumb = thumbRef.current;
    if (!scroller || !track || !thumb) return;
    const [size, content, position] =
      axis === "x"
        ? [scroller.clientWidth, scroller.scrollWidth, scroller.scrollLeft]
        : [scroller.clientHeight, scroller.scrollHeight, scroller.scrollTop];
    const isNeeded = content > size + 1;
    track.classList.toggle("is-needed", isNeeded);
    if (!isNeeded) return;
    const length = Math.max(MIN_THUMB_PX, (size * size) / content);
    const start = (position / (content - size)) * (size - length);
    thumb.style[axis === "x" ? "width" : "height"] = `${length}px`;
    thumb.style.transform = `translate${axis.toUpperCase()}(${start}px)`;
  }, [axis, scroller]);

  // what is scrolled is rendered with this: its size may be another one now
  React.useLayoutEffect(place);

  React.useEffect(() => {
    if (!scroller) return;
    let linger: ReturnType<typeof setTimeout> | undefined;
    const handleScroll = (): void => {
      place();
      trackRef.current?.classList.add("is-scrolling");
      clearTimeout(linger);
      linger = setTimeout(
        () => trackRef.current?.classList.remove("is-scrolling"),
        LINGER_MS,
      );
    };
    const observer = new ResizeObserver(place);
    observer.observe(scroller);
    scroller.addEventListener("scroll", handleScroll, { passive: true });
    return () => {
      clearTimeout(linger);
      observer.disconnect();
      scroller.removeEventListener("scroll", handleScroll);
    };
  }, [place, scroller]);

  const handlePointerDown = (event: React.PointerEvent): void => {
    const thumb = thumbRef.current;
    if (!scroller || !thumb || event.button !== 0) return;
    if (event.target !== thumb) {
      // beside the thumb: a page towards the pointer
      const isAbove = event.clientY < thumb.getBoundingClientRect().top;
      scroller.scrollTop += isAbove ? -scroller.clientHeight : scroller.clientHeight;
      return;
    }
    const from = event.clientY;
    const startedAt = scroller.scrollTop;
    const { clientHeight: size, scrollHeight: content } = scroller;
    const contentPerPixel =
      (content - size) / Math.max(1, size - thumb.offsetHeight);
    const move = (moved: PointerEvent): void => {
      scroller.scrollTop = startedAt + (moved.clientY - from) * contentPerPixel;
    };
    const end = (): void => {
      thumb.classList.remove("is-dragged");
      thumb.removeEventListener("pointermove", move);
      thumb.removeEventListener("pointerup", end);
      thumb.removeEventListener("pointercancel", end);
    };
    thumb.setPointerCapture(event.pointerId);
    thumb.classList.add("is-dragged");
    thumb.addEventListener("pointermove", move);
    thumb.addEventListener("pointerup", end);
    thumb.addEventListener("pointercancel", end);
  };

  return (
    <div
      ref={trackRef}
      className={clsx("overlay-scrollbar", `is-${axis}`)}
      aria-hidden="true"
      onPointerDown={handlePointerDown}
      // a press on it leaves the keyboard where it is
      onMouseDown={(event) => event.preventDefault()}
      // it is beside the scroller: a wheel over it would turn for nothing
      onWheel={(event) => {
        if (scroller && !event.ctrlKey)
          scroller.scrollTop += wheelDistance(event, scroller.clientHeight);
      }}
    >
      <div ref={thumbRef} className="overlay-scrollbar-thumb" />
    </div>
  );
};
