import React from "react";
import clsx from "clsx";
import { observer } from "mobx-react-lite";
import { GripVertical } from "lucide-react";
import type { AppStore } from "../../stores/AppStore";
import { TabList } from "./TabList";

interface ListPanelProps
  extends Pick<
    React.ComponentProps<typeof TabList>,
    "onRequestCloseTabsByKind" | "onRequestOpenTabInDetachedWindow"
  > {
  store: AppStore;
  panelId: string;
  onLayoutHeaderContextMenu?: (event: React.MouseEvent<HTMLElement>) => void;
}

export const ListPanel: React.FC<ListPanelProps> = observer(
  ({
    store,
    panelId,
    onRequestCloseTabsByKind,
    onRequestOpenTabInDetachedWindow,
    onLayoutHeaderContextMenu,
  }) => {
    const isLayoutDragSource =
      store.layout.isDragging && store.layout.draggingPanelId === panelId;

    const handlePanelMouseDownCapture = React.useCallback(() => {
      if (store.layout.tree.focusedPanelId !== panelId) {
        store.layout.setFocusedPanel(panelId);
      }
    }, [panelId, store.layout]);

    return (
      <div
        className={clsx("panel panel-list-panel", {
          "is-dragging-source": isLayoutDragSource,
        })}
        onMouseDownCapture={handlePanelMouseDownCapture}
      >
        <div
          className="list-panel-header is-draggable"
          draggable
          data-layout-panel-draggable="true"
          data-layout-panel-id={panelId}
          data-layout-panel-kind="listPanel"
          onContextMenu={onLayoutHeaderContextMenu}
        >
          <div className="panel-tab-drag-handle" aria-hidden="true">
            <GripVertical size={12} strokeWidth={2.4} />
          </div>
          <span className="list-panel-header-title">
            {store.i18n.t.layout.listPanelKind}
          </span>
        </div>
        <TabList
          store={store}
          panelId={panelId}
          onRequestCloseTabsByKind={onRequestCloseTabsByKind}
          onRequestOpenTabInDetachedWindow={onRequestOpenTabInDetachedWindow}
        />
      </div>
    );
  },
);
