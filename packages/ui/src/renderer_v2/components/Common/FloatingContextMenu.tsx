import React from "react";
import { createPortal } from "react-dom";
import { resolveFloatingMenuPlacement } from "../../lib/menuPlacement";
import "./floatingContextMenu.scss";

export type FloatingContextMenuItem =
  | { kind: "action"; id: string; label: string; onSelect: () => void; disabled?: boolean }
  | { kind: "separator"; id: string };

interface FloatingContextMenuProps {
  /** Viewport point the menu opens at (the pointer of the context-menu event). */
  anchor: { x: number; y: number };
  items: FloatingContextMenuItem[];
  onClose: () => void;
  ariaLabel?: string;
}

/**
 * A context menu rendered into document.body at a viewport point, styled like
 * the file panel's menus. Closes on an outside press, Escape, resize, or once
 * an item is chosen. It stays put while content scrolls (a streaming reply
 * scrolls the chat continuously).
 */
export const FloatingContextMenu: React.FC<FloatingContextMenuProps> = ({
  anchor,
  items,
  onClose,
  ariaLabel,
}) => {
  const menuRef = React.useRef<HTMLDivElement | null>(null);
  // what had focus when the menu opened (the link), read before the menu takes focus
  const [opener] = React.useState<HTMLElement | null>(() =>
    document.activeElement instanceof HTMLElement ? document.activeElement : null,
  );
  const [style, setStyle] = React.useState<React.CSSProperties>({
    position: "fixed",
    top: anchor.y,
    left: anchor.x,
    visibility: "hidden",
  });

  React.useLayoutEffect(() => {
    const menu = menuRef.current;
    if (!menu) return;
    const measured = menu.getBoundingClientRect();
    const placement = resolveFloatingMenuPlacement({
      anchorRect: { left: anchor.x, top: anchor.y, width: 0, height: 0 },
      menuWidth: Math.ceil(measured.width),
      menuHeight: Math.ceil(measured.height),
      viewportWidth: window.innerWidth,
      viewportHeight: window.innerHeight,
      margin: 8,
      gap: 4,
      preferredMaxHeight: 320,
    });
    setStyle({
      position: "fixed",
      top: placement.top,
      left: placement.left,
      maxHeight: placement.maxHeight,
      maxWidth: placement.maxWidth,
    });
  }, [anchor.x, anchor.y, items]);

  // Focus moves to the first item once the menu is visible (a hidden element
  // cannot take it), and again when items are filled in later, until the user
  // has moved through the menu: then their place is kept.
  const userNavigatedRef = React.useRef(false);
  React.useLayoutEffect(() => {
    const menu = menuRef.current;
    if (!menu || style.visibility === "hidden") return;
    if (userNavigatedRef.current && menu.contains(document.activeElement)) return;
    menu.querySelector<HTMLButtonElement>("button:not(:disabled)")?.focus({
      preventScroll: true,
    });
  }, [style]);

  // focus goes back to the opener when the menu closes, unless it moved elsewhere
  React.useEffect(
    () => () => {
      const active = document.activeElement;
      if (!active || active === document.body || menuRef.current?.contains(active)) {
        opener?.focus({ preventScroll: true });
      }
    },
    [opener],
  );

  React.useEffect(() => {
    const onMouseDown = (event: MouseEvent) => {
      const target = event.target as Node | null;
      if (target && menuRef.current?.contains(target)) return;
      onClose();
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        onClose();
        return;
      }
      const menu = menuRef.current;
      if (!menu || !["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
      const buttons = Array.from(
        menu.querySelectorAll<HTMLButtonElement>("button:not(:disabled)"),
      );
      if (buttons.length === 0) return;
      event.preventDefault();
      userNavigatedRef.current = true;
      const current = buttons.indexOf(document.activeElement as HTMLButtonElement);
      const next =
        event.key === "Home"
          ? 0
          : event.key === "End"
            ? buttons.length - 1
            : (current + (event.key === "ArrowDown" ? 1 : -1) + buttons.length) %
              buttons.length;
      buttons[next].focus({ preventScroll: true });
    };
    window.addEventListener("mousedown", onMouseDown);
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("resize", onClose);
    return () => {
      window.removeEventListener("mousedown", onMouseDown);
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("resize", onClose);
    };
  }, [onClose]);

  return createPortal(
    <div
      className="win-select-menu floating-context-menu"
      role="menu"
      aria-label={ariaLabel}
      ref={menuRef}
      style={style}
      onContextMenu={(event) => event.preventDefault()}
    >
      {items.map((item) =>
        item.kind === "separator" ? (
          <div key={item.id} className="floating-context-menu-separator" />
        ) : (
          <button
            key={item.id}
            className="win-select-option floating-context-menu-item"
            type="button"
            role="menuitem"
            disabled={item.disabled}
            onClick={() => {
              onClose();
              item.onSelect();
            }}
          >
            {item.label}
          </button>
        ),
      )}
    </div>,
    document.body,
  );
};
