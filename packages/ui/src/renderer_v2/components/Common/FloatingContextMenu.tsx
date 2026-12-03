import React from "react";
import { createPortal } from "react-dom";
import { Check, type LucideIcon } from "lucide-react";
import {
  MENU_MAX_WIDTH,
  resolveFloatingMenuPlacement,
} from "../../lib/menuPlacement";

export type FloatingContextMenuItem =
  | {
      kind: "action";
      id: string;
      label: string;
      onSelect: () => void;
      /** Not offered now: the row is not shown (a menu shows only what can be done). */
      disabled?: boolean;
      /** Leading icon (lucide). Rows of a menu with any icon all keep the icon column. */
      icon?: LucideIcon;
      /** Destructive: red label and icon, red wash when active. */
      danger?: boolean;
      /** What the row acts on (a command, a path): mono, truncated, after the label. */
      detail?: string;
      /** Keyboard shortcut shown at the row's end (display only). */
      hint?: string;
      /** A checkbox or radio row: checked rows show a check at their end (menuitemcheckbox). */
      checked?: boolean;
      /** With `checked`: one choice of several (menuitemradio). */
      radio?: boolean;
      /** Hover text; default: the detail, when the row has one. */
      title?: string;
    }
  | { kind: "separator"; id: string }
  /** A quiet section heading (mono uppercase) over the rows below it. */
  | { kind: "label"; id: string; label: string };

/** Where the menu opens: at a viewport point (a pointer), or along an element's rect (a button). */
export type FloatingContextMenuAnchor =
  | { x: number; y: number }
  | {
      rect: { left: number; top: number; width: number; height: number };
      /** Edge of the rect the menu lines up with (default start). */
      align?: "start" | "end";
    };

interface FloatingContextMenuProps {
  anchor: FloatingContextMenuAnchor;
  items: FloatingContextMenuItem[];
  onClose: () => void;
  ariaLabel?: string;
  /** Extra class of the menu (sizing of one menu). */
  className?: string;
  /** The button that toggles the menu: pressing it is not an outside press (its own click closes the menu). */
  triggerRef?: React.RefObject<HTMLElement | null>;
  /** Tallest the menu gets before it scrolls (default 360). */
  maxHeight?: number;
  /**
   * A left press outside only closes the menu: it does not also act where it lands (open a block, start a
   * selection). For menus over content that a click acts on.
   */
  outsidePressOnlyCloses?: boolean;
}

/**
 * Swallows the click a press produces (the press itself was stopped): installed past the menu, which is gone by the
 * time the click comes. A press released without a click (dragged away) leaves later clicks alone.
 */
const swallowClickOfPress = (): void => {
  const swallow = (event: Event) => {
    event.preventDefault();
    event.stopPropagation();
    done();
  };
  const releaseSoon = () => window.setTimeout(done, 0);
  const done = () => {
    window.removeEventListener("click", swallow, true);
    window.removeEventListener("pointerup", releaseSoon, true);
  };
  window.addEventListener("click", swallow, true);
  window.addEventListener("pointerup", releaseSoon, true);
};

const isActionItem = (
  item: FloatingContextMenuItem,
): item is Extract<FloatingContextMenuItem, { kind: "action" }> =>
  item.kind === "action";

/**
 * The rows a menu shows: rows not offered now (`disabled`) are left out, and so are the separators and headings they
 * leave with nothing to set apart (at either end, doubled, or a heading over no row).
 */
export const offeredMenuItems = (
  items: readonly FloatingContextMenuItem[],
): FloatingContextMenuItem[] => {
  const offered = items.filter((item) => !isActionItem(item) || !item.disabled);
  const shown: FloatingContextMenuItem[] = [];
  offered.forEach((item, index) => {
    if (item.kind === "action") {
      shown.push(item);
      return;
    }
    // a separator or heading stays only with a row after it (before the next separator) and, for a separator, one
    // before it
    const rest = offered.slice(index + 1);
    const nextBreak = rest.findIndex((next) => next.kind === "separator");
    const following = nextBreak < 0 ? rest : rest.slice(0, nextBreak);
    if (!following.some(isActionItem)) return;
    if (item.kind === "separator" && !shown.some(isActionItem)) return;
    if (item.kind === "separator" && shown[shown.length - 1]?.kind === "separator") return;
    shown.push(item);
  });
  return shown;
};

/**
 * Every context menu and button menu of the app: rendered into document.body at a pointer or beside a button, in the
 * shared menu style (styles/components/menu.scss). One row is active at a time, by pointer or keyboard: arrows,
 * Home/End and the first letter of a label move it, Enter or Space chooses it. The menu closes on an outside press,
 * Escape, Tab, a window resize or blur, or once a row is chosen, and gives focus back to what had it. It stays put
 * while content scrolls (a streaming reply scrolls the chat continuously). Only the rows offered now are shown
 * (offeredMenuItems); with none, there is no menu.
 */
export const FloatingContextMenu: React.FC<FloatingContextMenuProps> = ({
  anchor,
  items: allItems,
  onClose,
  ariaLabel,
  className,
  triggerRef,
  maxHeight = 360,
  outsidePressOnlyCloses = false,
}) => {
  const items = React.useMemo(() => offeredMenuItems(allItems), [allItems]);
  const menuRef = React.useRef<HTMLDivElement | null>(null);
  // what had focus when the menu opened (the link, the button), read before the menu takes focus
  const [opener] = React.useState<HTMLElement | null>(() =>
    document.activeElement instanceof HTMLElement
      ? document.activeElement
      : null,
  );
  const [style, setStyle] = React.useState<React.CSSProperties>(() => ({
    position: "fixed",
    top: "y" in anchor ? anchor.y : anchor.rect.top,
    left: "x" in anchor ? anchor.x : anchor.rect.left,
    visibility: "hidden",
  }));
  const [placement, setPlacement] = React.useState<"above" | "below">("below");
  const [activeId, setActiveId] = React.useState<string | null>(null);
  const actions = items.filter(isActionItem);
  const enabledIds = actions
    .filter((item) => !item.disabled)
    .map((item) => item.id);
  const hasLeadingColumn = actions.some((item) => item.icon);

  const anchorKey =
    "x" in anchor
      ? `${anchor.x}:${anchor.y}`
      : `${anchor.rect.left}:${anchor.rect.top}:${anchor.rect.width}:${anchor.rect.height}:${anchor.align ?? "start"}`;

  React.useLayoutEffect(() => {
    const menu = menuRef.current;
    if (!menu) return;
    // layout size: the opening animation scales the menu, which a bounding rect would include
    const menuWidth = menu.offsetWidth;
    const menuHeight = menu.offsetHeight;
    // read field by field: a DOMRect's fields are getters, which spreading would not copy
    const rect =
      "x" in anchor
        ? { left: anchor.x, top: anchor.y, width: 0, height: 0 }
        : {
            left:
              anchor.align === "end"
                ? anchor.rect.left + anchor.rect.width - menuWidth
                : anchor.rect.left,
            top: anchor.rect.top,
            width: anchor.rect.width,
            height: anchor.rect.height,
          };
    const resolved = resolveFloatingMenuPlacement({
      anchorRect: rect,
      menuWidth,
      menuHeight,
      viewportWidth: window.innerWidth,
      viewportHeight: window.innerHeight,
      margin: 8,
      gap: "x" in anchor ? 2 : 4,
      preferredMaxHeight: maxHeight,
    });
    setPlacement(resolved.direction);
    setStyle({
      position: "fixed",
      top: resolved.top,
      left: resolved.left,
      maxHeight: resolved.maxHeight,
      // never wider than measured against the stylesheet's cap (a wider menu would grow past where it was placed)
      maxWidth: Math.min(resolved.maxWidth, MENU_MAX_WIDTH),
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps -- the anchor's position, not its object identity
  }, [anchorKey, items, maxHeight]);

  const focusItem = React.useCallback((id: string | null) => {
    setActiveId(id);
    if (!id) return;
    menuRef.current
      ?.querySelector<HTMLButtonElement>(
        `[data-menu-item-id="${CSS.escape(id)}"]`,
      )
      ?.focus({ preventScroll: false });
  }, []);

  // The menu takes the keyboard once visible: its first enabled row becomes active, and again when rows are filled
  // in later (async items), until the user has moved through the menu.
  const userNavigatedRef = React.useRef(false);
  // what moved the active row last: a pointer leaving the menu then leaves no row active, the keyboard keeps its row
  const lastInputRef = React.useRef<"pointer" | "keyboard">("keyboard");
  const firstEnabledId = enabledIds[0] ?? null;
  React.useLayoutEffect(() => {
    const menu = menuRef.current;
    if (!menu || style.visibility === "hidden") return;
    if (userNavigatedRef.current && menu.contains(document.activeElement))
      return;
    if (firstEnabledId) focusItem(firstEnabledId);
    else menu.focus({ preventScroll: true });
  }, [style, firstEnabledId, focusItem]);

  // focus goes back to the opener when the menu closes, unless it moved elsewhere
  React.useEffect(
    () => () => {
      const active = document.activeElement;
      if (
        !active ||
        active === document.body ||
        menuRef.current?.contains(active)
      ) {
        opener?.focus({ preventScroll: true });
      }
    },
    [opener],
  );

  const enabledIdsKey = enabledIds.join("\u0000");
  React.useEffect(() => {
    const ids = enabledIdsKey ? enabledIdsKey.split("\u0000") : [];
    const labelOf = (id: string) =>
      actions
        .find((item) => item.id === id)
        ?.label.trim()
        .toLowerCase() ?? "";
    const isOutside = (target: Node | null) =>
      !(target && menuRef.current?.contains(target)) &&
      !(target && triggerRef?.current?.contains(target));
    const onMouseDown = (event: MouseEvent) => {
      if (isOutside(event.target as Node | null)) onClose();
    };
    // (with outsidePressOnlyCloses) a left press outside is the menu's: it closes it and goes no further
    const onPointerDown = (event: PointerEvent) => {
      if (event.button !== 0 || !isOutside(event.target as Node | null)) return;
      event.preventDefault();
      event.stopPropagation();
      swallowClickOfPress();
      onClose();
    };
    const onKeyDown = (event: KeyboardEvent) => {
      // the keyboard is the menu's only while it has the focus: a key elsewhere (a find box opened by a shortcut)
      // closes it and goes where it was typed
      if (!menuRef.current?.contains(document.activeElement)) {
        onClose();
        return;
      }
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        onClose();
        return;
      }
      if (event.key === "Tab") {
        onClose();
        return;
      }
      if (ids.length === 0) return;
      const current = ids.indexOf(
        (document.activeElement as HTMLElement | null)?.dataset?.menuItemId ??
          "",
      );
      let next = -1;
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        const step = event.key === "ArrowDown" ? 1 : -1;
        next =
          current < 0
            ? step > 0
              ? 0
              : ids.length - 1
            : (current + step + ids.length) % ids.length;
      } else if (event.key === "Home") {
        next = 0;
      } else if (event.key === "End") {
        next = ids.length - 1;
      } else if (
        event.key.length === 1 &&
        /\S/.test(event.key) &&
        !event.metaKey &&
        !event.ctrlKey &&
        !event.altKey
      ) {
        // type-ahead: the next row whose label starts with the letter
        const letter = event.key.toLowerCase();
        for (let offset = 1; offset <= ids.length; offset += 1) {
          const index = (Math.max(current, 0) + offset) % ids.length;
          if (labelOf(ids[index]).startsWith(letter)) {
            next = index;
            break;
          }
        }
      } else {
        return;
      }
      event.preventDefault();
      if (next < 0) return;
      userNavigatedRef.current = true;
      lastInputRef.current = "keyboard";
      focusItem(ids[next]);
    };
    if (outsidePressOnlyCloses) window.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("mousedown", onMouseDown, true);
    window.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("resize", onClose);
    window.addEventListener("blur", onClose);
    return () => {
      window.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("mousedown", onMouseDown, true);
      window.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("resize", onClose);
      window.removeEventListener("blur", onClose);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- labels are read through `actions` of this render
  }, [enabledIdsKey, focusItem, onClose, outsidePressOnlyCloses, triggerRef]);

  // nothing to offer here: no menu at all
  const empty = actions.length === 0;
  React.useEffect(() => {
    if (empty) onClose();
  }, [empty, onClose]);
  if (empty) return null;

  return createPortal(
    <div
      className={`win-select-menu gy-menu floating-context-menu${className ? ` ${className}` : ""}`}
      role="menu"
      aria-label={ariaLabel}
      tabIndex={-1}
      ref={menuRef}
      style={style}
      data-placement={placement}
      // React events bubble from a portal to the component tree it is rendered in (a tab bar, a panel header): the
      // menu's own presses and right-clicks stop here
      onContextMenu={(event) => {
        event.preventDefault();
        event.stopPropagation();
      }}
      onMouseDown={(event) => event.stopPropagation()}
      // focus moved to something outside the menu: it is done
      // (its own button is not elsewhere: a press on it toggles the menu closed)
      onBlur={(event) => {
        const next = event.relatedTarget as Node | null;
        if (
          next &&
          !menuRef.current?.contains(next) &&
          !triggerRef?.current?.contains(next)
        ) {
          onClose();
        }
      }}
      // keys pressed in the menu are the menu's (the panel it was opened from would act on them too)
      onKeyDown={(event) => event.stopPropagation()}
      onClick={(event) => event.stopPropagation()}
      onDoubleClick={(event) => event.stopPropagation()}
      onMouseLeave={() => {
        if (lastInputRef.current !== "pointer") return;
        setActiveId(null);
        // the menu keeps the keyboard (arrows start again from the first row)
        menuRef.current?.focus({ preventScroll: true });
      }}
    >
      {items.map((item) => {
        if (item.kind === "separator") {
          return (
            <div key={item.id} className="gy-menu-separator" role="separator" />
          );
        }
        if (item.kind === "label") {
          return (
            <div key={item.id} className="gy-menu-label" role="presentation">
              {item.label}
            </div>
          );
        }
        const Icon = item.icon;
        const checkable = item.checked !== undefined;
        return (
          <button
            key={item.id}
            className={
              "gy-menu-item floating-context-menu-item" +
              (item.id === activeId ? " is-active" : "") +
              (item.danger ? " is-danger" : "") +
              (item.checked ? " is-checked" : "")
            }
            type="button"
            role={
              checkable
                ? item.radio
                  ? "menuitemradio"
                  : "menuitemcheckbox"
                : "menuitem"
            }
            aria-checked={checkable ? item.checked : undefined}
            data-menu-item-id={item.id}
            disabled={item.disabled}
            title={item.title ?? item.detail}
            onMouseMove={() => {
              if (item.disabled || activeId === item.id) return;
              userNavigatedRef.current = true;
              lastInputRef.current = "pointer";
              focusItem(item.id);
            }}
            onFocus={() => setActiveId(item.id)}
            onClick={() => {
              onClose();
              item.onSelect();
            }}
          >
            {hasLeadingColumn ? (
              <span className="gy-menu-item-icon" aria-hidden="true">
                {Icon ? <Icon size={14} strokeWidth={1.8} /> : null}
              </span>
            ) : null}
            <span className="gy-menu-item-label">{item.label}</span>
            {item.detail ? (
              <span className="gy-menu-item-detail">{item.detail}</span>
            ) : null}
            {item.hint ? (
              <span className="gy-menu-item-hint">{item.hint}</span>
            ) : null}
            {checkable ? (
              <span className="gy-menu-item-check" aria-hidden="true">
                {item.checked ? <Check size={13} strokeWidth={2.2} /> : null}
              </span>
            ) : null}
          </button>
        );
      })}
    </div>,
    document.body,
  );
};
