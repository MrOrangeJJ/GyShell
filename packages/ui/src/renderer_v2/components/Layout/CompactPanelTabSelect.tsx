import React from "react";
import clsx from "clsx";
import type { PanelKind } from "../../layout";
import { buildCompactPanelTabMeasureSignature } from "./compactPanelTabMeasure";
import {
  PanelTabMenu,
  type PanelTabMenuLabels,
  type PanelTabOption,
} from "./PanelTabMenu";
import {
  PanelTabStackToggle,
  STACK_TOGGLE_WIDTH_PX,
} from "./PanelTabStackToggle";
import "./compactPanelTabSelect.scss";

interface CompactPanelTabSelectProps {
  panelId: string;
  panelKind: PanelKind;
  value: string | null;
  options: readonly PanelTabOption[];
  onChange: (next: string) => void;
  className?: string;
  actions?: React.ReactNode;
  disabled?: boolean;
  labels: PanelTabMenuLabels;
}

export const CompactPanelTabSelect: React.FC<CompactPanelTabSelectProps> = ({
  panelId,
  panelKind,
  value,
  options,
  onChange,
  className,
  actions,
  disabled,
  labels,
}) => {
  const resolvedValue =
    value && options.some((option) => option.value === value)
      ? value
      : options[0]?.value || "";
  const activeOptionIndex = Math.max(
    0,
    options.findIndex((option) => option.value === resolvedValue),
  );
  const activeOption = options[activeOptionIndex] || null;
  const activeLeading = activeOption?.leading;
  const activeTrailing = activeOption?.trailing;
  const hasTrailingActionRail =
    Boolean(actions) || options.some((option) => !!option.onClose);
  const measureSignature = buildCompactPanelTabMeasureSignature({
    panelKind,
    resolvedValue,
    activeLabel: activeOption?.label || "",
    activeMeasureKey: activeOption?.measureKey,
    activeLeadingMeasureKey: activeOption?.leadingMeasureKey,
    activeTrailingMeasureKey: activeOption?.trailingMeasureKey,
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
  const rootRef = React.useRef<HTMLDivElement | null>(null);
  const shellWrapRef = React.useRef<HTMLDivElement | null>(null);
  const shellRef = React.useRef<HTMLDivElement | null>(null);
  const measureRef = React.useRef<HTMLDivElement | null>(null);
  const lastDragStartedAtRef = React.useRef(0);

  /** Closes the menu; its trigger takes the keyboard, if the menu had it. */
  const closeMenu = React.useCallback(
    ({ returnFocus }: { returnFocus: boolean }) => {
      if (returnFocus) shellRef.current?.focus({ preventScroll: true });
      setOpen(false);
    },
    [],
  );

  // one tab left: nothing to choose from
  const isMenuDue = open && options.length > 1;
  React.useEffect(() => {
    if (open && !isMenuDue) {
      setOpen(false);
      shellRef.current?.focus({ preventScroll: true });
    }
  }, [isMenuDue, open]);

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
    const observer = new ResizeObserver(measureShellWidth);
    observer.observe(rootRef.current);
    return () => {
      observer.disconnect();
    };
  }, [measureShellWidth]);

  const toggleMenu = (): void => {
    if (disabled || options.length <= 1) return;
    if (Date.now() - lastDragStartedAtRef.current < 180) return;
    setOpen((current) => !current);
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
      <PanelTabStackToggle
        count={options.length}
        label={labels.stackedTabs(options.length)}
        open={open}
        disabled={disabled}
        onToggle={toggleMenu}
      />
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
        {isMenuDue && shellWrapRef.current && rootRef.current ? (
          <PanelTabMenu
            panelId={panelId}
            panelKind={panelKind}
            value={resolvedValue}
            options={options}
            labels={labels}
            anchor={shellWrapRef.current}
            triggerHost={rootRef.current}
            onChoose={onChange}
            onClose={closeMenu}
          />
        ) : null}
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
