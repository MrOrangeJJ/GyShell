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
} from "../../lib/wordSearch";
import { MarkedText, SearchField } from "../Common/SearchField";
import {
  buildCompactPanelTabMeasureSignature,
  resolveCompactPanelTabMenuScrollbarCompensation,
} from "./compactPanelTabMeasure";
import "./compactPanelTabSelect.scss";

export interface CompactPanelTabOption {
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

interface CompactPanelTabSelectProps {
  panelId: string;
  panelKind: PanelKind;
  value: string | null;
  options: CompactPanelTabOption[];
  onChange: (next: string) => void;
  className?: string;
  leading?: React.ReactNode;
  leadingMeasureKey?: string;
  trailing?: React.ReactNode;
  trailingMeasureKey?: string;
  actions?: React.ReactNode;
  disabled?: boolean;
  labels: {
    filterTabs: string;
    clear: string;
    noResults: (query: string) => string;
    stackedTabs: (count: number) => string;
  };
}

/** From this many tabs on, reading through the menu takes longer than typing part of a name. */
const FILTER_FROM_TABS = 8;
/** Room for a filter, and for titles the panel's header has to cut short. */
const WIDE_MENU_PX = 300;
/** Letters a row of the wide menu has room for, beside its icon, state and close button. */
const WIDE_MENU_COLUMNS = 34;

const fullLabelOf = (option: CompactPanelTabOption): string =>
  option.fullLabel ?? option.label;

export const CompactPanelTabSelect: React.FC<CompactPanelTabSelectProps> = ({
  panelId,
  panelKind,
  value,
  options,
  onChange,
  className,
  leading,
  leadingMeasureKey,
  trailing,
  trailingMeasureKey,
  actions,
  disabled,
  labels,
}) => {
  const STACK_TOGGLE_WIDTH_PX = 24;
  const resolvedValue =
    value && options.some((option) => option.value === value)
      ? value
      : options[0]?.value || "";
  const activeOptionIndex = Math.max(
    0,
    options.findIndex((option) => option.value === resolvedValue),
  );
  const activeOption = options[activeOptionIndex] || null;
  const activeLeading = activeOption?.leading ?? leading;
  const activeTrailing = activeOption?.trailing ?? trailing;
  const hasTrailingActionRail =
    Boolean(actions) || options.some((option) => !!option.onClose);
  const measureSignature = buildCompactPanelTabMeasureSignature({
    panelKind,
    resolvedValue,
    activeLabel: activeOption?.label || "",
    activeMeasureKey: activeOption?.measureKey,
    activeLeadingMeasureKey:
      activeOption?.leadingMeasureKey ?? leadingMeasureKey,
    activeTrailingMeasureKey:
      activeOption?.trailingMeasureKey ?? trailingMeasureKey,
    hasActiveLeading: Boolean(activeLeading),
    hasActiveTrailing: Boolean(activeTrailing),
    hasTrailingActionRail,
    entries: options.map((option) => ({
      value: option.value,
      label: option.label,
      measureKey: option.measureKey,
      leadingMeasureKey: option.leadingMeasureKey,
      trailingMeasureKey: option.trailingMeasureKey,
      hasLeading: Boolean(option.leading),
      hasTrailing: Boolean(option.trailing),
      hasClose: Boolean(option.onClose),
    })),
  });
  const [open, setOpen] = React.useState(false);
  const [shellWidthPx, setShellWidthPx] = React.useState<number | null>(null);
  const [menuPlacementStyle, setMenuPlacementStyle] = React.useState<
    React.CSSProperties | undefined
  >(undefined);
  const [menuScrollbarCompensationPx, setMenuScrollbarCompensationPx] =
    React.useState(0);
  const rootRef = React.useRef<HTMLDivElement | null>(null);
  const shellWrapRef = React.useRef<HTMLDivElement | null>(null);
  const shellRef = React.useRef<HTMLDivElement | null>(null);
  const menuRef = React.useRef<HTMLDivElement | null>(null);
  const listRef = React.useRef<HTMLDivElement | null>(null);
  const filterRef = React.useRef<HTMLInputElement>(null);
  const measureRef = React.useRef<HTMLDivElement | null>(null);
  const lastDragStartedAtRef = React.useRef(0);
  const pendingMenuMeasureFrameRef = React.useRef<number | null>(null);

  const [query, setQuery] = React.useState("");
  const listId = React.useId();
  // decided when the menu opens: tabs that are closed meanwhile do not take the field, and the keyboard in it, away
  const [hasFilter, setHasFilter] = React.useState(false);
  const isWideMenu = hasFilter || options.some((option) => option.fullLabel);
  const words = parseSearchWords(query);
  const shownOptions = options.filter((option) =>
    matchesEveryWord(foldSearchText(fullLabelOf(option), option.detail), words),
  );
  const cursor = useListCursor(
    shownOptions.map((option) => option.value),
    words.join(" "),
  );

  const cancelPendingMenuMeasurement = React.useCallback(() => {
    if (pendingMenuMeasureFrameRef.current === null) return;
    window.cancelAnimationFrame(pendingMenuMeasureFrameRef.current);
    pendingMenuMeasureFrameRef.current = null;
  }, []);

  const recomputeMenuPlacement = React.useCallback(() => {
    const anchor = shellWrapRef.current;
    const menu = menuRef.current;
    if (!anchor || !menu) return;

    const rect = anchor.getBoundingClientRect();
    const measured = menu.getBoundingClientRect();
    const desiredWidth = Math.max(
      isWideMenu ? WIDE_MENU_PX : 0,
      Math.ceil(rect.width) + menuScrollbarCompensationPx,
    );
    const placement = resolveFloatingMenuPlacement({
      anchorRect: {
        left: rect.left,
        top: rect.top,
        width: rect.width,
        height: rect.height,
      },
      menuWidth: Math.max(desiredWidth, Math.ceil(measured.width)),
      menuHeight: Math.ceil(measured.height),
      viewportWidth: window.innerWidth,
      viewportHeight: window.innerHeight,
      margin: 8,
      gap: 1,
      preferredMaxHeight: 320,
    });
    const renderedWidth = Math.min(
      desiredWidth || placement.maxWidth,
      placement.maxWidth || desiredWidth,
    );

    setMenuPlacementStyle((current) => {
      if (
        current?.top === placement.top &&
        current?.left === placement.left &&
        current?.width === renderedWidth &&
        current?.minWidth === renderedWidth &&
        current?.maxWidth === renderedWidth &&
        current?.maxHeight === placement.maxHeight
      ) {
        return current;
      }
      return {
        position: "fixed",
        top: placement.top,
        left: placement.left,
        width: renderedWidth,
        minWidth: renderedWidth,
        maxWidth: renderedWidth,
        maxHeight: placement.maxHeight,
      };
    });
  }, [isWideMenu, menuScrollbarCompensationPx]);

  const recomputeMenuScrollbarCompensation = React.useCallback(() => {
    const list = listRef.current;
    if (!list) return;

    const nextCompensation = resolveCompactPanelTabMenuScrollbarCompensation({
      clientWidth: list.clientWidth,
      offsetWidth: list.offsetWidth,
      clientHeight: list.clientHeight,
      scrollHeight: list.scrollHeight,
      borderLeftWidth: 0,
      borderRightWidth: 0,
    });

    setMenuScrollbarCompensationPx((current) =>
      current === nextCompensation ? current : nextCompensation,
    );
  }, []);

  const scheduleMenuScrollbarCompensation = React.useCallback(() => {
    cancelPendingMenuMeasurement();
    pendingMenuMeasureFrameRef.current = window.requestAnimationFrame(() => {
      pendingMenuMeasureFrameRef.current = null;
      recomputeMenuScrollbarCompensation();
    });
  }, [cancelPendingMenuMeasurement, recomputeMenuScrollbarCompensation]);

  const recomputeOpenMenuLayout = React.useCallback(() => {
    recomputeMenuPlacement();
    scheduleMenuScrollbarCompensation();
  }, [recomputeMenuPlacement, scheduleMenuScrollbarCompensation]);

  /** Closes the menu; its trigger takes the keyboard, which the menu had. */
  const closeMenu = React.useCallback(() => {
    if (menuRef.current?.contains(document.activeElement)) {
      shellRef.current?.focus({ preventScroll: true });
    }
    setOpen(false);
  }, []);

  React.useEffect(() => {
    if (!open) return;

    const handlePointerDown = (event: MouseEvent) => {
      const target = event.target as Node | null;
      if (target && rootRef.current?.contains(target)) return;
      if (target && menuRef.current?.contains(target)) return;
      setOpen(false);
    };

    const handleReflow = () => {
      recomputeOpenMenuLayout();
    };

    window.addEventListener("mousedown", handlePointerDown);
    window.addEventListener("resize", handleReflow);
    window.addEventListener("scroll", handleReflow, true);
    recomputeOpenMenuLayout();
    return () => {
      window.removeEventListener("mousedown", handlePointerDown);
      window.removeEventListener("resize", handleReflow);
      window.removeEventListener("scroll", handleReflow, true);
    };
  }, [open, recomputeOpenMenuLayout]);

  React.useLayoutEffect(() => {
    if (!open) return;
    recomputeOpenMenuLayout();
  }, [open, recomputeOpenMenuLayout]);

  // The open menu has the keyboard, with the cursor on the tab that is shown.
  const isPlaced = menuPlacementStyle !== undefined;
  React.useEffect(() => {
    if (!open || !isPlaced) return;
    (filterRef.current ?? listRef.current)?.focus({ preventScroll: true });
  }, [isPlaced, open]);
  React.useLayoutEffect(() => {
    listRef.current
      ?.querySelector(".is-cursor")
      ?.scrollIntoView({ block: "nearest" });
  }, [cursor.cursor?.key, isPlaced]);

  // one tab left: nothing to choose from
  const isMenuDue = open && options.length > 1;
  React.useEffect(() => {
    if (open && !isMenuDue) {
      setOpen(false);
      shellRef.current?.focus({ preventScroll: true });
    }
  }, [isMenuDue, open]);

  React.useEffect(() => {
    if (open) return;
    setQuery("");
    cancelPendingMenuMeasurement();
    setMenuScrollbarCompensationPx(0);
    setMenuPlacementStyle(undefined);
  }, [open, cancelPendingMenuMeasurement]);

  React.useEffect(
    () => cancelPendingMenuMeasurement,
    [cancelPendingMenuMeasurement],
  );

  const measureShellWidth = React.useCallback(() => {
    const shell = shellRef.current;
    const shellStyles = shell ? window.getComputedStyle(shell) : null;
    const shellBorderWidth = shellStyles
      ? Math.ceil(parseFloat(shellStyles.borderLeftWidth || "0")) +
        Math.ceil(parseFloat(shellStyles.borderRightWidth || "0"))
      : 0;
    let nextWidth = Math.ceil((shell?.scrollWidth ?? 0) + shellBorderWidth);
    const measureRows = measureRef.current?.querySelectorAll<HTMLElement>(
      '[data-compact-tab-measure-row="true"]',
    );
    measureRows?.forEach((row) => {
      nextWidth = Math.max(
        nextWidth,
        Math.ceil(row.getBoundingClientRect().width + shellBorderWidth),
      );
    });
    const normalizedWidth = nextWidth > 0 ? nextWidth : null;
    setShellWidthPx((current) =>
      current === normalizedWidth ? current : normalizedWidth,
    );
  }, []);

  React.useLayoutEffect(() => {
    measureShellWidth();
  }, [measureShellWidth, measureSignature]);

  React.useEffect(() => {
    if (typeof ResizeObserver === "undefined" || !rootRef.current) return;
    const observer = new ResizeObserver(() => {
      measureShellWidth();
      if (open) {
        recomputeOpenMenuLayout();
      }
    });
    observer.observe(rootRef.current);
    return () => {
      observer.disconnect();
    };
  }, [measureShellWidth, open, recomputeOpenMenuLayout]);

  const toggleMenu = React.useCallback(() => {
    if (disabled || options.length <= 1) return;
    if (Date.now() - lastDragStartedAtRef.current < 180) {
      return;
    }
    if (open) {
      closeMenu();
      return;
    }
    cursor.set(resolvedValue);
    setHasFilter(options.length >= FILTER_FROM_TABS);
    setOpen(true);
  }, [closeMenu, cursor, disabled, open, options.length, resolvedValue]);

  const chooseOption = (next: string) => {
    closeMenu();
    // may give the tab the keyboard
    onChange(next);
  };

  const handleMenuKeyDown = (event: React.KeyboardEvent) => {
    // the menu's keys are the menu's: React hands them on to the panel it is rendered from
    event.stopPropagation();
    if (event.shiftKey || event.metaKey || event.ctrlKey || event.altKey) return;
    const cursorKey = cursor.cursor?.key;
    if (event.key === "ArrowDown") cursor.move(1);
    else if (event.key === "ArrowUp") cursor.move(-1);
    else if (event.key === "Enter" && cursorKey) chooseOption(cursorKey);
    else if (event.key === "Escape" && query) setQuery("");
    else if (event.key === "Escape" || event.key === "Tab") closeMenu();
    else return;
    event.preventDefault();
  };

  const shellWrapStyle = React.useMemo<React.CSSProperties | undefined>(() => {
    if (!shellWidthPx || shellWidthPx <= 0) return undefined;
    return {
      width: `${shellWidthPx}px`,
    };
  }, [shellWidthPx]);

  const rootStyle = React.useMemo<React.CSSProperties | undefined>(() => {
    if (!shellWidthPx || shellWidthPx <= 0) return undefined;
    return {
      "--compact-tab-cluster-width": `${STACK_TOGGLE_WIDTH_PX + shellWidthPx}px`,
    } as React.CSSProperties;
  }, [shellWidthPx]);

  const menuStyle = React.useMemo<React.CSSProperties | undefined>(() => {
    if (menuPlacementStyle) {
      return menuPlacementStyle;
    }

    return {
      position: "fixed",
      top: 0,
      left: 0,
      width: shellWidthPx ?? undefined,
      minWidth: shellWidthPx ?? undefined,
      maxWidth: shellWidthPx ?? undefined,
      visibility: "hidden",
    };
  }, [menuPlacementStyle, shellWidthPx]);

  return (
    <div
      ref={rootRef}
      style={rootStyle}
      className={clsx("gyshell-compact-tab-select", className, {
        "is-open": open,
        "is-disabled": disabled || options.length <= 0,
      })}
      data-layout-tab-bar="true"
      data-layout-tab-panel-id={panelId}
      data-layout-tab-kind={panelKind}
    >
      <button
        type="button"
        className={clsx("gyshell-compact-tab-stack-toggle", {
          "is-open": open,
          "is-disabled": disabled || options.length <= 1,
        })}
        tabIndex={disabled ? -1 : 0}
        aria-haspopup={options.length > 1 ? "listbox" : undefined}
        aria-expanded={options.length > 1 ? open : undefined}
        aria-label={labels.stackedTabs(options.length)}
        title={labels.stackedTabs(options.length)}
        onClick={toggleMenu}
        onKeyDown={(event) => {
          if (event.key === "Enter" || event.key === " ") {
            event.preventDefault();
            toggleMenu();
          }
        }}
      >
        <span className="gyshell-compact-tab-stack-deck" aria-hidden="true">
          <span className="gyshell-compact-tab-stack-card is-back" />
          <span className="gyshell-compact-tab-stack-card is-mid" />
          <span className="gyshell-compact-tab-stack-card is-front" />
        </span>
        <span
          className="gyshell-compact-tab-stack-toggle-count"
          aria-hidden="true"
        >
          {options.length}
        </span>
      </button>
      <div
        ref={shellWrapRef}
        className="gyshell-compact-tab-shell-wrap"
        style={shellWrapStyle}
      >
        <div
          ref={shellRef}
          className={clsx("gyshell-compact-tab-select-shell", {
            "is-open": open,
            "is-disabled": disabled || options.length <= 0,
            "has-trailing-actions": hasTrailingActionRail,
          })}
          role="button"
          tabIndex={disabled ? -1 : 0}
          aria-haspopup={options.length > 1 ? "listbox" : undefined}
          aria-expanded={options.length > 1 ? open : undefined}
          draggable={options.length > 0}
          data-layout-tab-draggable={options.length > 0 ? "true" : undefined}
          data-layout-tab-id={resolvedValue || undefined}
          data-layout-tab-kind={panelKind}
          data-layout-tab-panel-id={panelId}
          data-layout-tab-index={String(activeOptionIndex)}
          onClick={toggleMenu}
          onKeyDown={(event) => {
            if (event.key === "Enter" || event.key === " ") {
              event.preventDefault();
              toggleMenu();
            }
          }}
          onDragStart={() => {
            lastDragStartedAtRef.current = Date.now();
            if (open) {
              setOpen(false);
            }
          }}
        >
          <div
            className={clsx("gyshell-compact-tab-trigger", {
              "is-open": open,
              "is-disabled": disabled || options.length <= 0,
            })}
          >
            {activeLeading ? (
              <span className="gyshell-compact-tab-leading">
                {activeLeading}
              </span>
            ) : null}
            <span className="gyshell-compact-tab-label">
              {activeOption?.label || ""}
            </span>
            {activeTrailing ? (
              <span className="gyshell-compact-tab-trailing">
                {activeTrailing}
              </span>
            ) : null}
          </div>
          {hasTrailingActionRail ? (
            <div className="gyshell-compact-tab-select-actions-rail">
              {actions ? (
                actions
              ) : (
                <span
                  className="gyshell-compact-tab-action-rail-placeholder"
                  aria-hidden="true"
                />
              )}
            </div>
          ) : null}
        </div>
        {isMenuDue
          ? createPortal(
              <div
                ref={menuRef}
                className="gyshell-compact-tab-menu"
                data-layout-tab-kind={panelKind}
                style={menuStyle}
                onBlur={(event) => {
                  const next = event.relatedTarget as Node | null;
                  if (
                    next &&
                    !event.currentTarget.contains(next) &&
                    !rootRef.current?.contains(next)
                  ) {
                    setOpen(false);
                  }
                }}
                onKeyDown={handleMenuKeyDown}
              >
                {hasFilter ? (
                  <div className="gyshell-compact-tab-filter">
                    <SearchField
                      inputRef={filterRef}
                      value={query}
                      onChange={setQuery}
                      label={labels.filterTabs}
                      clearLabel={labels.clear}
                      list={{
                        id: listId,
                        expanded: true,
                        activeOptionId: cursor.cursor
                          ? `${listId}-${cursor.cursor.index}`
                          : undefined,
                      }}
                    />
                  </div>
                ) : null}
                <div
                  ref={listRef}
                  id={listId}
                  className="gyshell-compact-tab-list"
                  role="listbox"
                  aria-label={labels.stackedTabs(options.length)}
                  tabIndex={-1}
                  aria-activedescendant={
                    !hasFilter && cursor.cursor
                      ? `${listId}-${cursor.cursor.index}`
                      : undefined
                  }
                >
                  {shownOptions.map((option, index) => {
                    const isActive = option.value === resolvedValue;
                    const isCursor = cursor.cursor?.index === index;
                    const label = fullLabelOf(option);
                    const foundByDetail =
                      !!option.detail &&
                      !matchesEveryWord(foldSearchText(label), words);
                    return (
                      <div
                        key={option.value}
                        id={`${listId}-${index}`}
                        className={clsx("gyshell-compact-tab-option", {
                          "is-active": isActive,
                          "is-cursor": isCursor,
                          "is-closable": !!option.onClose,
                          "has-trailing-actions": hasTrailingActionRail,
                        })}
                        title={label}
                        data-layout-tab-menu-item="true"
                        role="option"
                        aria-label={
                          foundByDetail ? `${label}, ${option.detail}` : label
                        }
                        aria-selected={isCursor}
                        aria-current={isActive ? "true" : undefined}
                        draggable
                        data-layout-tab-draggable="true"
                        data-layout-tab-id={option.value}
                        data-layout-tab-kind={panelKind}
                        data-layout-tab-panel-id={panelId}
                        data-layout-tab-index={String(options.indexOf(option))}
                        onClick={() => {
                          if (
                            Date.now() - lastDragStartedAtRef.current <
                            180
                          ) {
                            return;
                          }
                          chooseOption(option.value);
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
                          <span className="gyshell-compact-tab-option-label">
                            <MarkedText
                              segments={highlightWords(
                                label,
                                words,
                                WIDE_MENU_COLUMNS,
                              )}
                            />
                            {foundByDetail ? (
                              <span className="gyshell-compact-tab-option-detail">
                                <MarkedText
                                  segments={highlightWords(
                                    option.detail ?? "",
                                    words,
                                    Math.max(
                                      12,
                                      WIDE_MENU_COLUMNS - label.length - 2,
                                    ),
                                  )}
                                />
                              </span>
                            ) : null}
                          </span>
                          {option.trailing ? (
                            <span className="gyshell-compact-tab-option-trailing">
                              {option.trailing}
                            </span>
                          ) : null}
                        </div>
                        {hasTrailingActionRail ? (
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
                            ) : (
                              <span
                                className="gyshell-compact-tab-action-rail-placeholder"
                                aria-hidden="true"
                              />
                            )}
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
              </div>,
              document.body,
            )
          : null}
        <div
          ref={measureRef}
          className="gyshell-compact-tab-measure"
          aria-hidden="true"
        >
          {options.map((option) => (
            <div
              key={`measure-${option.value}`}
              className="gyshell-compact-tab-measure-row"
              data-compact-tab-measure-row="true"
            >
              <span className="gyshell-compact-tab-measure-main">
                {option.leading ? (
                  <span className="gyshell-compact-tab-option-leading">
                    {option.leading}
                  </span>
                ) : null}
                <span className="gyshell-compact-tab-measure-label">
                  {option.label}
                </span>
                {option.trailing ? (
                  <span className="gyshell-compact-tab-option-trailing">
                    {option.trailing}
                  </span>
                ) : null}
              </span>
              {hasTrailingActionRail ? (
                <span className="gyshell-compact-tab-measure-actions-rail">
                  <span className="gyshell-compact-tab-action-rail-placeholder" />
                </span>
              ) : null}
            </div>
          ))}
        </div>
      </div>
    </div>
  );
};
