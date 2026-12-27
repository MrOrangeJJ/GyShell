import React from "react";
import { observer } from "mobx-react-lite";
import { ChevronDown, LocateFixed } from "lucide-react";
import type { AppStore } from "../../stores/AppStore";
import { describeTerminalAddress } from "../../lib/terminalConnectionModel";
import { FloatingContextMenu } from "../Common/FloatingContextMenu";
import {
  resolvePanelTabSyncTargets,
  type PanelTabSyncTarget,
} from "./panelTabSync";
import "./panelTabSyncButton.scss";

interface PanelTabSyncButtonProps {
  store: AppStore;
  kind: "filesystem" | "monitor";
  panelId: string;
}

/** Up to this panel width the target is named by the tooltip only. */
const ICON_ONLY_UP_TO_PX = 340;

/**
 * Brings the server of the terminal used last into a file or monitor panel that shows another one; it is there only
 * then, and says where it leads. Terminal panels that show further servers are in the menu beside it.
 */
export const PanelTabSyncButton: React.FC<PanelTabSyncButtonProps> = observer(
  ({ store, kind, panelId }) => {
    const [menuOpen, setMenuOpen] = React.useState(false);
    const menuButtonRef = React.useRef<HTMLButtonElement | null>(null);
    const { layout } = store;
    const labels = store.i18n.t.layout.tabSync;

    const tabsOf = (id: string) => ({
      tabIds: layout.getPanelTabIds(id),
      shownTabId: layout.getPanelActiveTabId(id),
    });
    const targets = resolvePanelTabSyncTargets({
      panel: tabsOf(panelId),
      siblings: layout
        .getPanelIdsByKind(kind)
        .filter((id) => id !== panelId)
        .map(tabsOf),
      terminalTabIds: layout.shownTerminalIds,
      serverKeyOf: (tabId) => store.getTerminalServerKey(tabId),
    });
    const hasMenu = targets.length > 1;
    React.useEffect(() => {
      // a menu whose choices are gone does not come back with the next ones
      if (!hasMenu) setMenuOpen(false);
    }, [hasMenu]);
    if (targets.length === 0) return null;

    const terminalOf = ({ terminalTabId }: PanelTabSyncTarget) =>
      store.terminalTabs.find((tab) => tab.id === terminalTabId);
    const titleOf = (target: PanelTabSyncTarget): string =>
      terminalOf(target)?.title ?? target.terminalTabId;
    const show = (
      { tabId }: PanelTabSyncTarget,
      panel: Element | null | undefined,
    ): void => {
      layout.showTabInPanel(kind, tabId, panelId);
      requestAnimationFrame(() => {
        // By mouse the keyboard stayed where it was, mostly in the terminal. It is nowhere when it was on the button,
        // which is gone now.
        if (document.activeElement !== document.body) return;
        panel
          ?.querySelector<HTMLElement>(
            `[data-layout-tab-id="${CSS.escape(tabId)}"], .gyshell-compact-tab-trigger`,
          )
          ?.focus();
      });
    };

    const [first] = targets;
    const label = labels.show(titleOf(first));
    const isIconOnly =
      (layout.getPanelRect(panelId)?.width ?? 0) <= ICON_ONLY_UP_TO_PX;
    return (
      <div
        className="panel-tab-sync"
        // neither moves the keyboard out of a terminal nor starts dragging the panel
        onMouseDown={(event) => event.preventDefault()}
      >
        <button
          type="button"
          className="panel-tab-sync-button"
          title={label}
          aria-label={label}
          onClick={(event) =>
            show(first, event.currentTarget.closest(".panel"))
          }
        >
          <LocateFixed size={13} strokeWidth={2} aria-hidden="true" />
          {isIconOnly ? null : <span>{titleOf(first)}</span>}
        </button>
        {hasMenu ? (
          <button
            ref={menuButtonRef}
            type="button"
            className="panel-tab-sync-button is-menu"
            title={labels.others}
            aria-label={labels.others}
            aria-haspopup="menu"
            aria-expanded={menuOpen}
            onClick={() => setMenuOpen((open) => !open)}
          >
            <ChevronDown size={12} strokeWidth={2.2} aria-hidden="true" />
          </button>
        ) : null}
        {menuOpen && hasMenu && menuButtonRef.current ? (
          <FloatingContextMenu
            anchor={{
              rect: menuButtonRef.current.getBoundingClientRect(),
              align: "end",
            }}
            items={targets.map((target) => {
              const terminal = terminalOf(target);
              return {
                kind: "action" as const,
                id: target.terminalTabId,
                label: titleOf(target),
                detail:
                  (terminal && describeTerminalAddress(terminal)) ?? undefined,
                onSelect: () =>
                  show(target, menuButtonRef.current?.closest(".panel")),
              };
            })}
            triggerRef={menuButtonRef}
            ariaLabel={labels.others}
            onClose={() => setMenuOpen(false)}
          />
        ) : null}
      </div>
    );
  },
);
