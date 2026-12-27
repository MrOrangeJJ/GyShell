import React from "react";
import clsx from "clsx";
import "./panelTabStackToggle.scss";

/** What the toggle is as wide as; its style has the same number. */
export const STACK_TOGGLE_WIDTH_PX = 24;

interface PanelTabStackToggleProps {
  count: number;
  label: string;
  open: boolean;
  disabled?: boolean;
  onToggle: () => void;
}

/** A stack of tabs with their number: opens the list of all of them (PanelTabMenu). */
export const PanelTabStackToggle = React.forwardRef<
  HTMLButtonElement,
  PanelTabStackToggleProps
>(({ count, label, open, disabled, onToggle }, ref) => {
  const hasMenu = count > 1;
  return (
    <button
      ref={ref}
      type="button"
      className={clsx("gyshell-compact-tab-stack-toggle", {
        "is-open": open,
        "is-disabled": disabled || !hasMenu,
      })}
      tabIndex={disabled ? -1 : 0}
      aria-haspopup={hasMenu ? "listbox" : undefined}
      aria-expanded={hasMenu ? open : undefined}
      aria-label={label}
      title={label}
      onClick={onToggle}
    >
      <span className="gyshell-compact-tab-stack-deck" aria-hidden="true">
        <span className="gyshell-compact-tab-stack-card is-back" />
        <span className="gyshell-compact-tab-stack-card is-mid" />
        <span className="gyshell-compact-tab-stack-card is-front" />
      </span>
      <span className="gyshell-compact-tab-stack-toggle-count" aria-hidden="true">
        {count}
      </span>
    </button>
  );
});
