import React, { forwardRef, useImperativeHandle, useLayoutEffect } from "react";
import { createPortal } from "react-dom";
import { Check, ChevronDown } from "lucide-react";
import {
  MENU_MAX_WIDTH,
  resolveFloatingMenuPlacement,
} from "../../lib/menuPlacement";

export interface SelectOption {
  value: string;
  label: string;
}

export interface SelectHandle {
  toggle: () => void;
  open: () => void;
  close: () => void;
}

interface WindowsSelectProps {
  value: string;
  options: SelectOption[];
  onChange: (next: string) => void;
  disabled?: boolean;
  widthCh?: number;
  className?: string;
  hideArrow?: boolean;
  menuClassName?: string;
  menuZIndex?: number;
  /** hover text of the trigger; default: the selected option's label */
  title?: string;
  /** what the select chooses; the trigger is then named "<ariaLabel>: <selected label>" */
  ariaLabel?: string;
  /**
   * An element around the trigger whose click toggles the select itself (the chat footer's pills): a mousedown
   * there is not an outside click, else the list would close on mousedown and open again on the click.
   */
  toggleArea?: React.RefObject<HTMLElement | null>;
}

export const WindowsSelect = forwardRef<SelectHandle, WindowsSelectProps>(
  (
    {
      value,
      options,
      onChange,
      disabled,
      widthCh,
      className,
      hideArrow,
      menuClassName,
      menuZIndex,
      title,
      ariaLabel,
      toggleArea,
    },
    ref,
  ) => {
    const [open, setOpen] = React.useState(false);
    const rootRef = React.useRef<HTMLDivElement>(null);
    const triggerRef = React.useRef<HTMLButtonElement>(null);
    const menuRef = React.useRef<HTMLDivElement>(null);
    const [menuStyle, setMenuStyle] = React.useState<
      React.CSSProperties | undefined
    >(undefined);
    const active = options.find((o) => o.value === value);
    const [placementDirection, setPlacementDirection] = React.useState<
      "above" | "below"
    >("below");

    useImperativeHandle(
      ref,
      () => ({
        toggle: () => {
          if (disabled) return;
          setOpen((v) => !v);
        },
        open: () => {
          if (disabled) return;
          setOpen(true);
        },
        close: () => setOpen(false),
      }),
      [disabled],
    );

    const recomputeMenuPosition = React.useCallback(() => {
      const trigger = triggerRef.current;
      const menu = menuRef.current;
      if (!trigger || !menu) return;

      const rect = trigger.getBoundingClientRect();
      const vw = window.innerWidth;
      const vh = window.innerHeight;
      const margin = 8;
      const gap = 4;

      // layout size: the opening animation scales the list, which a bounding rect would include
      const measured = { width: menu.offsetWidth, height: menu.offsetHeight };
      const placement = resolveFloatingMenuPlacement({
        anchorRect: {
          left: rect.left,
          top: rect.top,
          width: rect.width,
          height: rect.height,
        },
        menuWidth: Math.ceil(measured.width),
        menuHeight: Math.ceil(measured.height),
        viewportWidth: vw,
        viewportHeight: vh,
        margin,
        gap,
        preferredMaxHeight: 300,
      });

      setMenuStyle({
        position: "fixed",
        top: placement.top,
        left: placement.left,
        maxHeight: placement.maxHeight,
        // the stylesheet's cap, measured against (menu.scss)
        maxWidth: Math.min(placement.maxWidth, MENU_MAX_WIDTH),
      });
      setPlacementDirection(placement.direction);
    }, []);

    /** Options of the open list as rendered (keyboard navigation moves focus between them). */
    const optionButtons = (): HTMLButtonElement[] =>
      Array.from(
        menuRef.current?.querySelectorAll<HTMLButtonElement>(
          ".win-select-option:not(:disabled)",
        ) ?? [],
      );

    useLayoutEffect(() => {
      if (!open) return;
      const onDocMouseDown = (e: MouseEvent) => {
        const root = rootRef.current;
        const menu = menuRef.current;
        const target = e.target as Node;
        if (!root) return;
        if (
          !root.contains(target) &&
          !menu?.contains(target) &&
          !toggleArea?.current?.contains(target)
        ) {
          setOpen(false);
        }
      };
      const onKeyDown = (e: KeyboardEvent) => {
        // typing in a field elsewhere (a find box opened by a shortcut) is not for the list: it closes, and the key
        // (Escape too) goes to the field; from anywhere else (a pill that opened the list) the keys move through it
        const active = document.activeElement as HTMLElement | null;
        const typingElsewhere =
          !!active &&
          !rootRef.current?.contains(active) &&
          !menuRef.current?.contains(active) &&
          (active.isContentEditable ||
            active instanceof HTMLInputElement ||
            active instanceof HTMLTextAreaElement ||
            active instanceof HTMLSelectElement);
        if (typingElsewhere) {
          setOpen(false);
          return;
        }
        if (e.key === "Escape") {
          e.preventDefault();
          e.stopPropagation();
          setOpen(false);
          triggerRef.current?.focus();
          return;
        }
        // Tab leaves the list: it closes, and Tab goes on from the trigger
        if (e.key === "Tab") {
          if (menuRef.current?.contains(document.activeElement)) {
            triggerRef.current?.focus();
          }
          setOpen(false);
          return;
        }
        // Arrows, Home and End move through the options; from outside the list, the chosen one comes first.
        if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(e.key)) return;
        const buttons = optionButtons();
        if (buttons.length === 0) return;
        e.preventDefault();
        const current = buttons.indexOf(document.activeElement as HTMLButtonElement);
        const selected = buttons.findIndex((button) =>
          button.classList.contains("is-selected"),
        );
        const next =
          e.key === "Home"
            ? 0
            : e.key === "End"
              ? buttons.length - 1
              : current < 0
                ? selected >= 0
                  ? selected
                  : e.key === "ArrowDown"
                    ? 0
                    : buttons.length - 1
                : (current + (e.key === "ArrowDown" ? 1 : -1) + buttons.length) %
                  buttons.length;
        buttons[next]?.focus({ preventScroll: false });
      };
      document.addEventListener("mousedown", onDocMouseDown);
      document.addEventListener("keydown", onKeyDown);

      // Reposition on scroll/resize so we don't "pierce walls"
      const onReflow = () => recomputeMenuPosition();
      window.addEventListener("resize", onReflow);
      window.addEventListener("scroll", onReflow, true);

      // After mount, measure and position
      recomputeMenuPosition();

      return () => {
        document.removeEventListener("mousedown", onDocMouseDown);
        document.removeEventListener("keydown", onKeyDown);
        window.removeEventListener("resize", onReflow);
        window.removeEventListener("scroll", onReflow, true);
      };
    }, [open, recomputeMenuPosition, toggleArea]);

    return (
      <div
        ref={rootRef}
        className="win-select"
        style={widthCh ? { width: `${widthCh}ch` } : undefined}
      >
        <button
          type="button"
          className={
            className ? `${className} win-select-trigger` : "win-select-trigger"
          }
          disabled={disabled}
          onClick={(e) => {
            if (disabled) return;
            e.stopPropagation(); // Issue 1 fix: Prevent double-toggle when clicked via parent wrapper
            setOpen((v) => !v);
          }}
          aria-haspopup="listbox"
          aria-expanded={open}
          aria-label={
            ariaLabel ? `${ariaLabel}: ${active?.label || ""}` : undefined
          }
          ref={triggerRef}
          title={title ?? (active?.label || "")}
        >
          <span className="win-select-label">{active?.label || ""}</span>
          {!hideArrow && <ChevronDown size={12} />}
        </button>

        {open &&
          !disabled &&
          createPortal(
            <div
              ref={menuRef}
              className={`win-select-menu${menuClassName ? ` ${menuClassName}` : ""}`}
              data-placement={placementDirection}
              role="listbox"
              style={
                menuZIndex
                  ? { ...menuStyle, zIndex: menuZIndex }
                  : menuStyle
              }
            >
              {options.map((o) => (
                <button
                  key={o.value}
                  type="button"
                  className={`win-select-option ${o.value === value ? "is-selected" : ""}`}
                  onClick={(e) => {
                    // React carries this click through the portal to a parent wrapper that toggles the
                    // select (chat profile and effort, command draft); without this the list reopens.
                    e.stopPropagation();
                    onChange(o.value);
                    setOpen(false);
                    // the chosen option goes away with the list: the keyboard returns to the trigger
                    triggerRef.current?.focus({ preventScroll: true });
                  }}
                  role="option"
                  aria-selected={o.value === value}
                  title={o.label}
                >
                  <span className="win-select-option-label">{o.label}</span>
                  {o.value === value ? (
                    <span className="win-select-option-check" aria-hidden="true">
                      <Check size={13} strokeWidth={2.2} />
                    </span>
                  ) : null}
                </button>
              ))}
            </div>,
            document.body,
          )}
      </div>
    );
  },
);
