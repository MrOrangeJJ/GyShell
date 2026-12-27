import React from "react";
import {
  GripVertical,
  MoreVertical,
  Rows3,
  Search,
  SquareTerminal,
  WandSparkles,
  X,
} from "lucide-react";
import { observer } from "mobx-react-lite";
import type { AppStore, TerminalTabModel } from "../../stores/AppStore";
import type { TerminalViewMode } from "../../lib/ipcTypes";
import "./terminal.scss";
import { PanelFindBar } from "../Common/PanelFindBar";
import { XTermView, type XTermViewHandle } from "./XTermView";
import {
  FloatingContextMenu,
  type FloatingContextMenuItem,
} from "../Common/FloatingContextMenu";
import { formatMenuShortcut } from "../../lib/menuShortcuts";
import {
  describeTerminalAddress,
  getTerminalConnectionIconKind,
  canReconnectTerminalRuntime,
  resolveTerminalRuntimeIndicatorState,
} from "../../lib/terminalConnectionModel";
import { useTerminalSessionTitles } from "./useTerminalSessionTitles";
import { CompactPanelTabSelect } from "../Layout/CompactPanelTabSelect";
import { TerminalAddButton } from "./TerminalAddButton";
import { resolvePanelTabBarMode } from "../Layout/panelHeaderPresentation";
import { resolveTerminalTabIcon } from "./terminalTabIcons";
import {
  commandDraftShortcutKeys,
  formatCommandDraftShortcut,
  getDefaultCommandDraftShortcut,
  resolveCommandDraftShortcut,
} from "../../lib/commandDraftShortcut";
import { isFindShortcutEvent } from "../../lib/textSearch";

interface TerminalPanelProps {
  store: AppStore;
  panelId: string;
  tabs: TerminalTabModel[];
  activeTabId: string | null;
  onSelectTab: (tabId: string) => void;
  onRequestCloseTabs?: (tabIds: string[]) => void;
  onLayoutHeaderContextMenu?: (event: React.MouseEvent<HTMLElement>) => void;
}

export const TerminalPanel: React.FC<TerminalPanelProps> = observer(
  ({
    store,
    panelId,
    tabs,
    activeTabId,
    onSelectTab,
    onRequestCloseTabs,
    onLayoutHeaderContextMenu,
  }) => {
    const [openMenu, setOpenMenu] = React.useState<"add" | "more" | null>(null);
    const [commandDraftOpenRequest, setCommandDraftOpenRequest] =
      React.useState<{
        id: number;
        placement: "center" | "pointer";
        terminalId: string;
      } | null>(null);
    const commandDraftRequestSeqRef = React.useRef(0);
    const [findOpen, setFindOpen] = React.useState(false);
    const [searchQuery, setSearchQuery] = React.useState("");
    const [searchResultCount, setSearchResultCount] = React.useState(0);
    const [searchResultIndex, setSearchResultIndex] = React.useState(-1);
    const rootRef = React.useRef<HTMLDivElement | null>(null);
    const searchInputRef = React.useRef<HTMLInputElement | null>(null);
    const terminalViewRefs = React.useRef<
      Record<string, XTermViewHandle | null>
    >({});
    const moreMenuButtonRef = React.useRef<HTMLButtonElement | null>(null);
    const t = store.i18n.t;
    const { all: sessionTitleMap, active: activeSessionTitleMap } =
      useTerminalSessionTitles(store.chat?.sessions || []);
    const sessionTitleLookup = React.useCallback(
      (id: string): string | undefined => sessionTitleMap.get(id),
      [sessionTitleMap],
    );
    const commandSessionTitleLookup = React.useCallback(
      (id: string): string | undefined => activeSessionTitleMap.get(id),
      [activeSessionTitleMap],
    );
    const isLayoutDragSource =
      store.layout.isDragging && store.layout.draggingPanelId === panelId;
    const panelRect = store.layout.getPanelRect(panelId);
    const layoutSignature = `${Math.round(panelRect?.width || 0)}x${Math.round(panelRect?.height || 0)}`;
    const tabBarMode = resolvePanelTabBarMode(
      "terminal",
      panelRect?.width || 0,
      tabs.length,
      store.panelTabDisplayMode,
    );
    const activeTab =
      tabs.find((tab) => tab.id === activeTabId) || tabs[0] || null;
    const activeIconKind = activeTab
      ? getTerminalConnectionIconKind(activeTab.config.type)
      : "generic";
    const ActiveIcon = resolveTerminalTabIcon(activeIconKind);
    const activeRuntimeIndicatorState = activeTab
      ? resolveTerminalRuntimeIndicatorState(
          activeTab.config.type,
          activeTab.runtimeState || "initializing",
        )
      : "inactive";
    const resolvedCommandDraftShortcut = resolveCommandDraftShortcut(
      store.settings?.terminal?.commandDraftShortcut ??
        getDefaultCommandDraftShortcut(),
    );
    const commandDraftShortcutLabel = formatCommandDraftShortcut(
      resolvedCommandDraftShortcut,
      t.settings.shortcutDisabled,
    );
    const commandDraftShortcutHint = resolvedCommandDraftShortcut
      ? t.terminal.commandDraftShortcutHint(commandDraftShortcutLabel)
      : t.terminal.commandDraftShortcutDisabledHint;
    const noteUse = () => store.layout.noteTerminalPanelUse(panelId);
    const terminalViewMode = store.terminalViewMode;
    const setTerminalViewMode = React.useCallback(
      (mode: TerminalViewMode) => store.setTerminalViewMode(mode),
      [store],
    );
    const normalizedSearchQuery = React.useMemo(
      () => searchQuery.trim(),
      [searchQuery],
    );

    const focusSearchInput = React.useCallback(() => {
      requestAnimationFrame(() => {
        searchInputRef.current?.focus();
        searchInputRef.current?.select();
      });
    }, []);

    const openFind = React.useCallback(() => {
      // Find searches the xterm buffer, which the Classic view shows.
      setTerminalViewMode("classic");
      setFindOpen(true);
      focusSearchInput();
    }, [focusSearchInput, setTerminalViewMode]);

    const clearAllTerminalSearches = React.useCallback(() => {
      Object.values(terminalViewRefs.current).forEach((handle) => {
        handle?.clearSearch();
      });
    }, []);

    const closeFind = React.useCallback(() => {
      setFindOpen(false);
      setSearchQuery("");
      setSearchResultCount(0);
      setSearchResultIndex(-1);
      clearAllTerminalSearches();
    }, [clearAllTerminalSearches]);

    const moveSearchResult = React.useCallback(
      (direction: "next" | "previous") => {
        const activeSearchHandle = activeTab
          ? terminalViewRefs.current[activeTab.id] || null
          : null;
        if (!activeSearchHandle || !normalizedSearchQuery) {
          return;
        }
        if (direction === "previous") {
          activeSearchHandle.findPrevious(normalizedSearchQuery);
          return;
        }
        activeSearchHandle.findNext(normalizedSearchQuery);
      },
      [activeTab?.id, normalizedSearchQuery],
    );

    const closeMenu = React.useCallback(() => setOpenMenu(null), []);
    const commandDraftKeys = commandDraftShortcutKeys(resolvedCommandDraftShortcut);
    const openCommandDraft = () => {
      if (!activeTab) return;
      // Ids only grow: a handled request is cleared, and the view ignores an
      // id it has already handled.
      commandDraftRequestSeqRef.current += 1;
      setCommandDraftOpenRequest({
        id: commandDraftRequestSeqRef.current,
        placement: "center",
        terminalId: activeTab.id,
      });
    };
    // The panel's ⋮ menu: the active tab's tools, then how terminals are shown.
    const moreMenuItems: FloatingContextMenuItem[] = [
      {
        kind: "action",
        id: "command-draft",
        label: t.terminal.commandDraftTitle,
        icon: WandSparkles,
        hint: commandDraftKeys ? formatMenuShortcut(...commandDraftKeys) : undefined,
        disabled: !activeTab,
        onSelect: openCommandDraft,
      },
      {
        kind: "action",
        id: "find",
        label: t.terminal.find,
        icon: Search,
        hint: formatMenuShortcut("mod", "F"),
        disabled: !activeTab,
        onSelect: () => openFind(),
      },
      { kind: "separator", id: "view-separator" },
      { kind: "label", id: "view-label", label: t.terminal.viewModes.label },
      {
        kind: "action",
        id: "view-classic",
        label: t.terminal.viewModes.classic,
        icon: SquareTerminal,
        checked: terminalViewMode === "classic",
        radio: true,
        // Find works in the Classic view: an open search stays
        onSelect: () => setTerminalViewMode("classic"),
      },
      {
        kind: "action",
        id: "view-block",
        label: t.terminal.viewModes.block,
        icon: Rows3,
        checked: terminalViewMode === "block",
        radio: true,
        onSelect: () => {
          closeFind();
          setTerminalViewMode("block");
        },
      },
    ];

    const handlePanelKeyDownCapture = React.useCallback(
      (event: React.KeyboardEvent<HTMLElement>) => {
        if (!isFindShortcutEvent(event)) {
          return;
        }
        event.preventDefault();
        event.stopPropagation();
        openFind();
      },
      [openFind],
    );

    React.useEffect(() => {
      if (!findOpen) {
        return;
      }
      const activeSearchHandle = activeTab
        ? terminalViewRefs.current[activeTab.id] || null
        : null;
      if (!activeSearchHandle) {
        setSearchResultCount(0);
        setSearchResultIndex(-1);
        return;
      }
      activeSearchHandle.setSearchQuery(normalizedSearchQuery);
    }, [activeTab?.id, findOpen, normalizedSearchQuery]);

    const commandRequest = store.terminalCommandRequest;

    // A tab opened by name (the Tab List, another window) takes the keyboard once it is the one shown here.
    const focusRequest = store.tabFocusRequest;
    React.useEffect(() => {
      if (
        focusRequest?.kind !== "terminal" ||
        focusRequest.tabId !== activeTabId
      ) {
        return;
      }
      store.consumeTabFocusRequest(focusRequest.nonce);
      terminalViewRefs.current[focusRequest.tabId]?.focusInput();
    }, [activeTabId, focusRequest, store]);

    return (
      <div
        className={`panel panel-terminal${isLayoutDragSource ? " is-dragging-source" : ""}`}
        ref={rootRef}
        onKeyDownCapture={handlePanelKeyDownCapture}
        onMouseDownCapture={noteUse}
        onFocusCapture={noteUse}
      >
        <div
          className="terminal-tabs-container is-draggable"
          draggable
          data-layout-panel-draggable="true"
          data-layout-panel-id={panelId}
          data-layout-panel-kind="terminal"
          onContextMenu={onLayoutHeaderContextMenu}
        >
          <div className="panel-tab-drag-handle" aria-hidden="true">
            <GripVertical size={12} strokeWidth={2.4} />
          </div>
          {tabBarMode === "select" ? (
            <CompactPanelTabSelect
              className="terminal-tabs-select"
              panelId={panelId}
              panelKind="terminal"
              value={activeTab?.id || null}
              options={tabs.map((tab) => {
                const iconKind = getTerminalConnectionIconKind(tab.config.type);
                const Icon = resolveTerminalTabIcon(iconKind);
                const runtimeIndicatorState =
                  resolveTerminalRuntimeIndicatorState(
                    tab.config.type,
                    tab.runtimeState || "initializing",
                  );
                return {
                  value: tab.id,
                  label: tab.title,
                  detail: describeTerminalAddress(tab) ?? undefined,
                  measureKey: tab.title,
                  leading: (
                    <span className="tab-icon">
                      <Icon size={14} strokeWidth={2} />
                    </span>
                  ),
                  leadingMeasureKey: iconKind,
                  trailing: (
                    <span
                      className={`tab-runtime-state tab-runtime-state-${runtimeIndicatorState}`}
                      title={tab.runtimeState || "initializing"}
                    />
                  ),
                  trailingMeasureKey: runtimeIndicatorState,
                  onClose: () => {
                    if (onRequestCloseTabs) {
                      onRequestCloseTabs([tab.id]);
                      return;
                    }
                    void store.closeTab(tab.id);
                  },
                  closeTitle: t.common.close,
                };
              })}
              onChange={(tabId) => void store.openTab("terminal", tabId)}
              labels={t.layout.tabSearch}
              leading={
                activeTab ? (
                  <span className="tab-icon">
                    <ActiveIcon size={14} strokeWidth={2} />
                  </span>
                ) : null
              }
              leadingMeasureKey={activeIconKind}
              trailing={
                activeTab ? (
                  <span
                    className={`tab-runtime-state tab-runtime-state-${activeRuntimeIndicatorState}`}
                    title={activeTab.runtimeState || "initializing"}
                  />
                ) : null
              }
              trailingMeasureKey={activeRuntimeIndicatorState}
              actions={
                activeTab ? (
                  <button
                    className="gyshell-compact-tab-select-action"
                    title={t.common.close}
                    onClick={(event) => {
                      event.stopPropagation();
                      if (onRequestCloseTabs) {
                        onRequestCloseTabs([activeTab.id]);
                        return;
                      }
                      void store.closeTab(activeTab.id);
                    }}
                  >
                    <X size={12} strokeWidth={2.2} />
                  </button>
                ) : null
              }
            />
          ) : (
            <div
              className="terminal-tabs-bar"
              data-layout-tab-bar="true"
              data-layout-tab-panel-id={panelId}
              data-layout-tab-kind="terminal"
            >
              {tabs.map((tab, index) => {
                const isActive = tab.id === activeTabId;
                const runtimeState = tab.runtimeState || "initializing";
                const iconKind = getTerminalConnectionIconKind(tab.config.type);
                const Icon = resolveTerminalTabIcon(iconKind);
                const runtimeIndicatorState =
                  resolveTerminalRuntimeIndicatorState(
                    tab.config.type,
                    runtimeState,
                  );

                return (
                  <div
                    key={tab.id}
                    className={isActive ? "tab is-active" : "tab"}
                    onClick={() => onSelectTab(tab.id)}
                    role="button"
                    tabIndex={0}
                    draggable
                    data-layout-tab-draggable="true"
                    data-layout-tab-id={tab.id}
                    data-layout-tab-kind="terminal"
                    data-layout-tab-panel-id={panelId}
                    data-layout-tab-index={index}
                  >
                    <span className="tab-icon">
                      <Icon size={14} strokeWidth={2} />
                    </span>
                    <span className="tab-title">{tab.title}</span>
                    <span
                      className={`tab-runtime-state tab-runtime-state-${runtimeIndicatorState}`}
                      title={runtimeState}
                    />
                    <button
                      className="tab-close"
                      title={t.common.close}
                      onClick={(event) => {
                        event.stopPropagation();
                        if (onRequestCloseTabs) {
                          onRequestCloseTabs([tab.id]);
                          return;
                        }
                        void store.closeTab(tab.id);
                      }}
                    >
                      <X size={12} strokeWidth={2.2} />
                    </button>
                  </div>
                );
              })}
            </div>
          )}

          <div className="terminal-tabs-actions">
            <TerminalAddButton
              store={store}
              targetPanelId={panelId}
              className="tab-add-btn"
              title={t.terminal.newTab}
              ariaLabel={t.terminal.newTab}
              open={openMenu === "add"}
              onOpenChange={(nextOpen) => setOpenMenu(nextOpen ? "add" : null)}
            />
            <button
              ref={moreMenuButtonRef}
              className="tab-more-btn"
              title={t.common.showMore}
              aria-label={t.common.showMore}
              aria-haspopup="menu"
              aria-expanded={openMenu === "more"}
              onClick={() =>
                setOpenMenu((current) => (current === "more" ? null : "more"))
              }
            >
              <MoreVertical size={14} strokeWidth={2} />
            </button>
          </div>
          {openMenu === "more" ? (
            <FloatingContextMenu
              anchor={{
                rect: moreMenuButtonRef.current?.getBoundingClientRect() ?? {
                  left: 0,
                  top: 0,
                  width: 0,
                  height: 0,
                },
                align: "end",
              }}
              items={moreMenuItems}
              triggerRef={moreMenuButtonRef}
              ariaLabel={t.common.showMore}
              onClose={closeMenu}
            />
          ) : null}
        </div>

        {findOpen ? (
          <PanelFindBar
            inputRef={searchInputRef}
            value={searchQuery}
            placeholder={t.terminal.searchPlaceholder}
            resultLabel={
              normalizedSearchQuery
                ? searchResultCount > 0
                  ? t.common.findResults(
                      Math.max(0, searchResultIndex + 1),
                      searchResultCount,
                    )
                  : t.common.findNoResults
                : ""
            }
            onChange={setSearchQuery}
            onPrevious={() => moveSearchResult("previous")}
            onNext={() => moveSearchResult("next")}
            onClose={closeFind}
            disableNavigation={searchResultCount <= 0}
          />
        ) : null}

        <div className="panel-body">
          {tabs.length ? (
            <div className="terminal-stack">
              {tabs.map((tab) => {
                const isActive = tab.id === activeTabId;
                return (
                  <div
                    key={tab.id}
                    className={
                      isActive ? "terminal-layer is-active" : "terminal-layer"
                    }
                  >
                    <XTermView
                      ref={(handle) => {
                        terminalViewRefs.current[tab.id] = handle;
                      }}
                      config={tab.config}
                      runtimeState={tab.runtimeState || "initializing"}
                      connectionStatusLabel={t.terminal.connecting}
                      connectionStatus={tab.connectionStatus}
                      hiddenConnectionCardAt={tab.hiddenConnectionCardAt}
                      onHiddenConnectionCardChange={(updatedAt) =>
                        store.setHiddenConnectionCardAt(tab.id, updatedAt)
                      }
                      disconnectedStatusLabel={t.terminal.disconnected}
                      connectionCardLabels={{
                        connecting: t.terminal.connecting,
                        notice: t.terminal.connectionNotice,
                        failed: t.terminal.connectionFailed,
                        reconnect: t.layout.reconnectTab,
                        hide: t.terminal.connectionHide,
                      }}
                      onReconnect={
                        canReconnectTerminalRuntime(
                          tab.config,
                          tab.runtimeState,
                        )
                          ? () => void store.reconnectTerminal(tab.id)
                          : undefined
                      }
                      theme={store.xtermTheme}
                      terminalSettings={store.settings?.terminal}
                      commandDraftLabels={{
                        title: t.terminal.commandDraftTitle,
                        placeholder: t.terminal.commandDraftPlaceholder,
                        send: t.terminal.commandDraftSend,
                        shortcutHint: commandDraftShortcutHint,
                        pending: t.terminal.commandDraftPending,
                        failed: t.terminal.commandDraftFailed,
                        noProfile: t.terminal.commandDraftNoProfile,
                      }}
                      commandDraftShortcut={resolvedCommandDraftShortcut}
                      commandDraftProfileId={store.commandDraftProfileId}
                      commandDraftProfileOptions={(
                        store.settings?.models.profiles || []
                      ).map((profile) => ({
                        id: profile.id,
                        name: profile.name,
                      }))}
                      onCommandDraftProfileChange={(profileId) => {
                        void store.setCommandDraftProfileId(profileId);
                      }}
                      commandDraftOpenRequest={commandDraftOpenRequest}
                      onCommandDraftOpenRequestHandled={(
                        requestId,
                        terminalId,
                      ) => {
                        setCommandDraftOpenRequest((current) => {
                          if (
                            !current ||
                            current.id !== requestId ||
                            current.terminalId !== terminalId
                          ) {
                            return current;
                          }
                          return null;
                        });
                      }}
                      remoteOs={tab.remoteOs}
                      systemInfo={tab.systemInfo}
                      isOwnedByUi={() =>
                        store.terminalTabs.some(
                          (candidate) => candidate.id === tab.id,
                        )
                      }
                      supportsFilesystem={
                        tab.capabilities.supportsFilesystem === true
                      }
                      isActive={isActive}
                      layoutSignature={layoutSignature}
                      onSelectionChange={(text) =>
                        store.setTerminalSelection(tab.id, text)
                      }
                      onSearchResultsChange={(payload) => {
                        if (tab.id !== activeTab?.id) {
                          return;
                        }
                        setSearchResultCount(payload.resultCount);
                        setSearchResultIndex(payload.resultIndex);
                      }}
                      commandRequest={
                        commandRequest?.terminalId === tab.id
                          ? commandRequest
                          : null
                      }
                      onCommandRequestTaken={(nonce) =>
                        store.consumeTerminalCommandRequest(nonce)
                      }
                      revealNoteLabels={t.terminal.revealNotes}
                      terminalViewMode={terminalViewMode}
                      terminalTitle={tab.title}
                      contextMenuLabels={t.terminal.contextMenu}
                      blockLabels={t.terminal.block}
                      commandNavigatorLabels={t.terminal.commandNavigator}
                      viewModeLabels={t.terminal.viewModes}
                      dividerLabels={t.terminal.divider}
                      locale={store.i18n.locale}
                      sessionTitleLookup={sessionTitleLookup}
                      commandSessionTitleLookup={commandSessionTitleLookup}
                      onTerminalViewModeChange={(mode) => {
                        closeFind();
                        setTerminalViewMode(mode);
                      }}
                    />
                  </div>
                );
              })}
            </div>
          ) : (
            <div className="placeholder">No Terminal</div>
          )}
        </div>
      </div>
    );
  },
);
