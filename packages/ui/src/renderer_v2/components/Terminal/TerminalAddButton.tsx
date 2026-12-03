import React from "react";
import { Laptop, Plus, Server, Settings2 } from "lucide-react";
import type { AppStore } from "../../stores/AppStore";
import {
  FloatingContextMenu,
  type FloatingContextMenuItem,
} from "../Common/FloatingContextMenu";

export interface TerminalAddButtonCreateContext {
  type: "local" | "ssh";
}

interface TerminalAddButtonProps {
  store: AppStore;
  targetPanelId?: string | null;
  className?: string;
  title: string;
  ariaLabel?: string;
  open?: boolean;
  ensurePanelOnCreate?: boolean;
  onOpenChange?: (open: boolean) => void;
  onTabCreated?: (
    tabId: string,
    context: TerminalAddButtonCreateContext,
  ) => void;
  createSshInBackground?: boolean;
}

/**
 * The "+" of a terminal tab bar: a menu of what a new tab can connect to (this computer, each saved SSH connection
 * with its address) and a way to manage the connections.
 */
export const TerminalAddButton: React.FC<TerminalAddButtonProps> = ({
  store,
  targetPanelId,
  className = "tab-add-btn",
  title,
  ariaLabel,
  open,
  ensurePanelOnCreate = true,
  onOpenChange,
  onTabCreated,
  createSshInBackground = false,
}) => {
  const [internalOpen, setInternalOpen] = React.useState(false);
  const isOpen = open ?? internalOpen;
  const buttonRef = React.useRef<HTMLButtonElement | null>(null);
  const t = store.i18n.t;

  const setOpen = React.useCallback(
    (nextOpen: boolean) => {
      if (open === undefined) {
        setInternalOpen(nextOpen);
      }
      onOpenChange?.(nextOpen);
    },
    [onOpenChange, open],
  );
  const close = React.useCallback(() => setOpen(false), [setOpen]);

  const resolvedTargetPanelId = targetPanelId || undefined;
  const sshConnections = store.settings?.connections?.ssh ?? [];

  const items: FloatingContextMenuItem[] = [
    {
      kind: "action",
      id: "local",
      label: t.terminal.local,
      icon: Laptop,
      onSelect: () => {
        const shouldStartLocalRuntime =
          ensurePanelOnCreate === false && !resolvedTargetPanelId;
        const tabId = store.createLocalTab(resolvedTargetPanelId, {
          ensurePanel: ensurePanelOnCreate,
          startRuntime: shouldStartLocalRuntime,
        });
        onTabCreated?.(tabId, { type: "local" });
      },
    },
    ...(sshConnections.length > 0
      ? [{ kind: "label" as const, id: "ssh-label", label: "SSH" }]
      : []),
    ...sshConnections.map((entry): FloatingContextMenuItem => {
      const address = `${entry.username}@${entry.host}`;
      return {
        kind: "action",
        id: `ssh:${entry.id}`,
        label: entry.name || address,
        icon: Server,
        // a named connection shows where it goes
        detail: entry.name ? address : undefined,
        onSelect: () => {
          const sshTargetPanelId = createSshInBackground
            ? undefined
            : resolvedTargetPanelId;
          const tabId = store.createSshTab(
            entry.id,
            sshTargetPanelId,
            createSshInBackground
              ? {
                  ensurePanel: false,
                  attachToPanel: false,
                  startRuntime: true,
                }
              : {
                  ensurePanel: ensurePanelOnCreate,
                },
          );
          if (tabId) {
            onTabCreated?.(tabId, { type: "ssh" });
          }
        },
      };
    }),
    { kind: "separator", id: "manage-separator" },
    {
      kind: "action",
      id: "manage-connections",
      label: t.connections.manage,
      icon: Settings2,
      onSelect: () => store.openConnections(),
    },
  ];

  return (
    <>
      <button
        ref={buttonRef}
        type="button"
        className={className}
        title={title}
        aria-label={ariaLabel || title}
        aria-haspopup="menu"
        aria-expanded={isOpen}
        onClick={() => setOpen(!isOpen)}
      >
        <Plus size={14} strokeWidth={2} />
      </button>
      {isOpen ? (
        <FloatingContextMenu
          anchor={{
            rect: buttonRef.current?.getBoundingClientRect() ?? {
              left: 0,
              top: 0,
              width: 0,
              height: 0,
            },
          }}
          items={items}
          triggerRef={buttonRef}
          ariaLabel={ariaLabel || title}
          onClose={close}
        />
      ) : null}
    </>
  );
};
