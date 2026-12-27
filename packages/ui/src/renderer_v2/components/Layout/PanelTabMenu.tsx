import React from "react";
import { createPortal } from "react-dom";
import clsx from "clsx";
import { X } from "lucide-react";
import type { PanelKind } from "../../layout";
import { useListCursor } from "../../lib/listCursor";
import { resolveFloatingMenuPlacement } from "../../lib/menuPlacement";
import {
  foldSearchText,
  highlightWords,
  matchesEveryWord,
  parseSearchWords,
  textColumns,
} from "../../lib/wordSearch";
import { OverlayScrollbar } from "../Common/OverlayScrollbar";
import { MarkedText, SearchField } from "../Common/SearchField";
import "./panelTabMenu.scss";

export interface PanelTabOption {
  value: string;
  label: string;
  /** The whole title, when the label cuts it short: the menu has room for it. */
  fullLabel?: string;
  /** Also found by the filter, and shown when only it says why (where a remote tab connects to). */
  detail?: string;
  measureKey?: string;
  leading?: React.ReactNode;
  leadingMeasureKey?: string;
  trailing?: React.ReactNode;
  trailingMeasureKey?: string;
  onClose?: () => void;
  closeTitle?: string;
}

export interface PanelTabMenuLabels {
  filterTabs: string;
  clear: string;
  noResults: (query: string) => string;
  stackedTabs: (count: number) => string;
}

interface PanelTabMenuProps {
  panelId: string;
  panelKind: PanelKind;
  /** The tab that is shown. */
  value: string;
  options: readonly PanelTabOption[];
  labels: PanelTabMenuLabels;
  /** What the menu lines up with. */
  anchor: HTMLElement;
  /** What opens and closes it: a press there is not one outside. */
  triggerHost: HTMLElement;
  onChoose: (value: string) => void;
  onClose: (options: { returnFocus: boolean }) => void;
}

/** From this many tabs on, reading through the menu takes longer than typing part of a name. */
const FILTER_FROM_TABS = 8;
/** Room for a name with an address beside it. */
const MIN_FILTERED_WIDTH_PX = 260;
const MAX_WIDTH_PX = 320;
const MAX_HEIGHT_PX = 420;
/** With this much room it opens below: that is where it is looked for, and worth more than further rows. */
const ENOUGH_HEIGHT_PX = 240;
const WINDOW_MARGIN_PX = 8;
const ANCHOR_GAP_PX = 1;
/** What a row has beside its title, and the width of a letter in it. */
const ROW_CHROME_PX = 66;
const TITLE_COLUMN_PX = 6.45;
/** What a found address leaves of the title, and the least that is shown of the address. */
const TITLE_COLUMNS_BESIDE_ADDRESS = 10;
const MIN_ADDRESS_COLUMNS = 12;
/** A press that turns into a drag ends with a click. */
const DRAG_CLICK_MS = 180;

const fullLabelOf = (option: PanelTabOption): string =>
  option.fullLabel ?? option.label;

/** The tabs of a panel as a list, for more of them than its header has room for. It is there while it is open. */
export const PanelTabMenu: React.FC<PanelTabMenuProps> = ({
  panelId,
  panelKind,
  value,
  options,
  labels,
  anchor,
  triggerHost,
  onChoose,
  onClose,
}) => {
  const listId = React.useId();
  const menuRef = React.useRef<HTMLDivElement | null>(null);
  const filterRef = React.useRef<HTMLInputElement>(null);
  const [list, setList] = React.useState<HTMLDivElement | null>(null);
  const lastDragStartedAtRef = React.useRef(0);
  // decided when the menu opens: tabs that are closed meanwhile do not take the field, and the keyboard in it, away
  const [hasFilter] = React.useState(options.length >= FILTER_FROM_TABS);
  // as wide as its tabs when it opens: from then on it has the width it was given
  const widthRef = React.useRef<number | null>(null);
  const [placement, setPlacement] = React.useState<{
    top: number;
    left: number;
    width: number;
    maxHeight: number;
    minHeight?: number;
  } | null>(null);

  const [query, setQuery] = React.useState("");
  const words = parseSearchWords(query);
  const shownOptions = options.filter((option) =>
    matchesEveryWord(foldSearchText(fullLabelOf(option), option.detail), words),
  );
  const cursor = useListCursor(
    shownOptions.map((option) => option.value),
    words.join(" "),
  );
  // the pointer takes the cursor along, by moving and by its wheel; it is then in sight already
  const isCursorByPointerRef = React.useRef(false);
  const columns = Math.floor(
    ((placement?.width ?? MAX_WIDTH_PX) - ROW_CHROME_PX) / TITLE_COLUMN_PX,
  );
  const hasActions = options.some((option) => option.onClose);

  const place = React.useCallback(() => {
    const menu = menuRef.current;
    if (!menu) return;
    const { left, top, width, height } = anchor.getBoundingClientRect();
    const measured = menu.getBoundingClientRect();
    widthRef.current ??= Math.min(
      MAX_WIDTH_PX,
      Math.max(Math.ceil(measured.width), hasFilter ? MIN_FILTERED_WIDTH_PX : 0),
    );
    const desiredWidth = Math.max(widthRef.current, Math.ceil(width));
    const roomBelow =
      window.innerHeight - top - height - ANCHOR_GAP_PX - WINDOW_MARGIN_PX;
    // the window is moved by its top bar, which has the window's buttons
    const topBar = document.querySelector(".topbar");
    const next = resolveFloatingMenuPlacement({
      anchorRect: { left, top, width, height },
      menuWidth: desiredWidth,
      menuHeight: Math.ceil(measured.height),
      viewportWidth: window.innerWidth,
      viewportHeight: window.innerHeight,
      viewportTop: topBar?.getBoundingClientRect().bottom,
      margin: WINDOW_MARGIN_PX,
      gap: ANCHOR_GAP_PX,
      preferredMaxHeight:
        roomBelow >= ENOUGH_HEIGHT_PX
          ? Math.min(MAX_HEIGHT_PX, roomBelow)
          : MAX_HEIGHT_PX,
    });
    setPlacement((current) => {
      const placed = {
        top: next.top,
        left: next.left,
        width: Math.min(desiredWidth, next.maxWidth),
        maxHeight: next.maxHeight,
        // above what it lines up with it keeps its height: with fewer rows it would hang in the air
        minHeight:
          next.direction === "above"
            ? Math.min(Math.ceil(measured.height), next.maxHeight)
            : undefined,
      };
      return current &&
        (Object.keys(placed) as (keyof typeof placed)[]).every(
          (key) => current[key] === placed[key],
        )
        ? current
        : placed;
    });
  }, [anchor, hasFilter]);

  React.useLayoutEffect(() => {
    cursor.set(value);
    place();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once, as it opens
  }, []);

  /** Neither in the menu and what opens it, nor in the dialog that asks whether a tab may be closed. */
  const isOutside = React.useCallback(
    (target: EventTarget | null): boolean =>
      target instanceof Element &&
      !menuRef.current?.contains(target) &&
      !triggerHost.contains(target) &&
      !target.closest('[aria-modal="true"]'),
    [triggerHost],
  );

  React.useEffect(() => {
    const handlePress = (event: MouseEvent): void => {
      if (isOutside(event.target)) onClose({ returnFocus: false });
    };
    const handleScroll = (event: Event): void => {
      if (!menuRef.current?.contains(event.target as Node)) place();
    };
    const observer = new ResizeObserver(place);
    observer.observe(anchor);
    window.addEventListener("mousedown", handlePress);
    window.addEventListener("resize", place);
    window.addEventListener("scroll", handleScroll, true);
    return () => {
      observer.disconnect();
      window.removeEventListener("mousedown", handlePress);
      window.removeEventListener("resize", place);
      window.removeEventListener("scroll", handleScroll, true);
    };
  }, [anchor, isOutside, onClose, place]);

  // The open menu has the keyboard, with the cursor on the tab that is shown.
  const isPlaced = placement !== null;
  React.useEffect(() => {
    if (isPlaced) (filterRef.current ?? list)?.focus({ preventScroll: true });
  }, [isPlaced, list]);
  React.useLayoutEffect(() => {
    if (isCursorByPointerRef.current) return;
    list?.querySelector(".is-cursor")?.scrollIntoView({ block: "nearest" });
  }, [cursor.cursor?.key, isPlaced, list, query]);

  const close = (): void =>
    onClose({
      returnFocus: !!menuRef.current?.contains(document.activeElement),
    });
  const choose = (next: string): void => {
    close();
    // may give the tab the keyboard
    onChoose(next);
  };
  const changeQuery = (next: string): void => {
    isCursorByPointerRef.current = false;
    setQuery(next);
  };

  const handleKeyDown = (event: React.KeyboardEvent): void => {
    // the menu's keys are the menu's: React hands them on to the panel it is rendered from
    event.stopPropagation();
    if (event.shiftKey || event.metaKey || event.ctrlKey || event.altKey) return;
    const cursorKey = cursor.cursor?.key;
    isCursorByPointerRef.current = false;
    if (event.key === "ArrowDown") cursor.move(1);
    else if (event.key === "ArrowUp") cursor.move(-1);
    else if (event.key === "Enter" && cursorKey) choose(cursorKey);
    else if (event.key === "Escape" && query) changeQuery("");
    else if (event.key === "Escape" || event.key === "Tab") close();
    else return;
    event.preventDefault();
  };

  const optionId = (index: number): string => `${listId}-${index}`;
  const activeOptionId = cursor.cursor
    ? optionId(cursor.cursor.index)
    : undefined;

  return createPortal(
    <div
      ref={menuRef}
      className="gyshell-compact-tab-menu"
      data-layout-tab-kind={panelKind}
      style={
        placement ?? {
          top: 0,
          left: 0,
          width: "max-content",
          visibility: "hidden",
        }
      }
      onBlur={(event) => {
        if (isOutside(event.relatedTarget)) onClose({ returnFocus: false });
      }}
      onKeyDown={handleKeyDown}
    >
      {hasFilter ? (
        <SearchField
          className="gyshell-compact-tab-filter"
          inputRef={filterRef}
          value={query}
          onChange={changeQuery}
          label={labels.filterTabs}
          clearLabel={labels.clear}
          status={query ? `${shownOptions.length}/${options.length}` : undefined}
          list={{ id: listId, expanded: true, activeOptionId }}
        />
      ) : null}
      <div className="gyshell-compact-tab-list-host overlay-scroll-host">
        <div
          ref={setList}
          id={listId}
          className="gyshell-compact-tab-list overlay-scroll-area"
          role="listbox"
          aria-label={labels.stackedTabs(options.length)}
          tabIndex={-1}
          aria-activedescendant={hasFilter ? undefined : activeOptionId}
          onWheel={() => {
            isCursorByPointerRef.current = true;
          }}
        >
          {shownOptions.map((option, index) => {
            const isShown = option.value === value;
            const isCursor = cursor.cursor?.index === index;
            const label = fullLabelOf(option);
            const detail =
              option.detail && !matchesEveryWord(foldSearchText(label), words)
                ? option.detail
                : null;
            const titleColumns = detail
              ? Math.min(textColumns(label), TITLE_COLUMNS_BESIDE_ADDRESS)
              : columns;
            return (
              <div
                key={option.value}
                id={optionId(index)}
                className={clsx("gyshell-compact-tab-option", {
                  "is-active": isShown,
                  "is-cursor": isCursor,
                })}
                title={label}
                data-layout-tab-menu-item="true"
                role="option"
                aria-label={detail ? `${label}, ${detail}` : label}
                aria-selected={isCursor}
                aria-current={isShown ? "true" : undefined}
                draggable
                data-layout-tab-draggable="true"
                data-layout-tab-id={option.value}
                data-layout-tab-kind={panelKind}
                data-layout-tab-panel-id={panelId}
                data-layout-tab-index={String(options.indexOf(option))}
                onMouseMove={() => {
                  if (isCursor) return;
                  isCursorByPointerRef.current = true;
                  cursor.set(option.value);
                }}
                onMouseEnter={() => {
                  // also when the list scrolls under a pointer that rests: by keys, the cursor stays with them
                  if (isCursorByPointerRef.current) cursor.set(option.value);
                }}
                onClick={() => {
                  if (Date.now() - lastDragStartedAtRef.current < DRAG_CLICK_MS)
                    return;
                  choose(option.value);
                }}
                onDragStart={() => {
                  lastDragStartedAtRef.current = Date.now();
                }}
              >
                <div className="gyshell-compact-tab-option-main">
                  {option.leading ? (
                    <span className="gyshell-compact-tab-option-leading">
                      {option.leading}
                    </span>
                  ) : null}
                  <span
                    className="gyshell-compact-tab-option-label"
                    style={
                      detail
                        ? { minWidth: titleColumns * TITLE_COLUMN_PX }
                        : undefined
                    }
                  >
                    <MarkedText
                      segments={highlightWords(label, words, titleColumns)}
                    />
                  </span>
                  {detail ? (
                    <span className="gyshell-compact-tab-option-detail">
                      <MarkedText
                        segments={highlightWords(
                          detail,
                          words,
                          Math.max(
                            MIN_ADDRESS_COLUMNS,
                            columns - titleColumns - 2,
                          ),
                        )}
                      />
                    </span>
                  ) : null}
                  {option.trailing ? (
                    <span className="gyshell-compact-tab-option-trailing">
                      {option.trailing}
                    </span>
                  ) : null}
                </div>
                {hasActions ? (
                  <div className="gyshell-compact-tab-option-actions-rail">
                    {option.onClose ? (
                      // a pointer's way to close, as in the Tab List: an option has no controls inside
                      <span
                        className="gyshell-compact-tab-option-close"
                        title={option.closeTitle}
                        aria-hidden="true"
                        onMouseDown={(event) => event.preventDefault()}
                        onClick={(event) => {
                          event.stopPropagation();
                          option.onClose?.();
                        }}
                      >
                        <X size={12} strokeWidth={2.2} />
                      </span>
                    ) : null}
                  </div>
                ) : null}
              </div>
            );
          })}
          {shownOptions.length === 0 ? (
            <div className="gyshell-compact-tab-empty" role="status">
              {labels.noResults(query.trim())}
            </div>
          ) : null}
        </div>
        <OverlayScrollbar scroller={list} axis="y" />
      </div>
    </div>,
    document.body,
  );
};
