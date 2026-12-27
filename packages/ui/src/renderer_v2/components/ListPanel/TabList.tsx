import React from "react";
import clsx from "clsx";
import { observer } from "mobx-react-lite";
import {
  AppWindow,
  Check,
  ChevronDown,
  History,
  LoaderCircle,
  MessageSquare,
  PencilLine,
  Plus,
  RotateCw,
  SquareTerminal,
  X,
} from "lucide-react";
import type {
  AppStore,
  OpenTabOutcome,
  TerminalTabModel,
} from "../../stores/AppStore";
import {
  highlightChatPreview,
  type StoredChat,
} from "../../stores/ChatHistoryStore";
import type { TabRef } from "../../layout";
import {
  describeTerminalAddress,
  getTerminalConnectionIconKind,
  resolveTerminalRuntimeIndicatorState,
} from "../../lib/terminalConnectionModel";
import { isNativeImeKeyEvent } from "../../lib/imeComposition";
import { useListCursor } from "../../lib/listCursor";
import { formatRelativeTime } from "../../lib/relativeTime";
import { normalizeSessionTitleText } from "../../lib/sessionTitleDisplay";
import { highlightWords, parseSearchWords } from "../../lib/wordSearch";
import {
  FloatingContextMenu,
  type FloatingContextMenuAnchor,
  type FloatingContextMenuItem,
} from "../Common/FloatingContextMenu";
import { OverlayScrollbar } from "../Common/OverlayScrollbar";
import { MarkedText, SearchField } from "../Common/SearchField";
import type { HighlightSegment } from "../../lib/textSearch";
import { ChatHistoryPanel } from "../Chat/ChatHistoryPanel";
import { TerminalAddButton } from "../Terminal/TerminalAddButton";
import { resolveTerminalTabIcon } from "../Terminal/terminalTabIcons";
import {
  buildListPanelChatSources,
  buildListPanelRows,
  buildListPanelTerminalSources,
  resolveListPanelRowContextAction,
  type ListPanelRow,
  type ListPanelRowContextAction,
  type ListPanelTabKind,
} from "./listPanelModel";
import {
  buildListPanelSearchGroups,
  highlightRowDetail,
  listPanelTabKey,
  type ListPanelEntry,
  type ListPanelGroupId,
} from "./listPanelSearch";
import "./listPanel.scss";

interface TabListProps {
  store: AppStore;
  panelId: string;
  onRequestCloseTabsByKind: (kind: ListPanelTabKind, tabIds: string[]) => void;
  onRequestOpenTabInDetachedWindow: (tab: TabRef) => void;
}

interface RowMenuState {
  rowKey: string;
  action: ListPanelRowContextAction | null;
  /** At the pointer, or along the row when opened from the keyboard. */
  anchor: FloatingContextMenuAnchor;
}

interface ChatRenameState {
  sessionId: string;
  draft: string;
  saving: boolean;
  error: string | null;
}

/** Room a row leaves its text, and the width of a letter in its two lines (12px UI font, 10px mono). */
const ROW_CHROME_PX = 58;
const TITLE_COLUMN_PX = 7;
const DETAIL_COLUMN_PX = 6.1;
/** Up to this width titles take two lines (the container query in listPanel.scss). */
const TWO_LINE_TITLES_UP_TO_PX = 180;
const PAGE_STEP = 8;
/** The keys of the list that work outside its search field as well. */
const LIST_KEYS: ReadonlySet<string> = new Set([
  "ArrowDown",
  "ArrowUp",
  "PageDown",
  "PageUp",
  "Escape",
]);

/**
 * A terminal is closed for every window. A chat's tab belongs to the window that has it: closing it here would leave
 * it open there.
 */
const canCloseRow = (row: ListPanelRow): boolean =>
  row.kind === "terminal" || !row.inOtherWindow;

/** What a screen reader says of an entry: its whole title, which is shown cut when it is long. */
const nameEntry = (...parts: readonly (string | false)[]): string =>
  parts.filter(Boolean).join(", ");

const plainText = (segments: readonly HighlightSegment[]): string =>
  segments.map((segment) => segment.text).join("");

const terminalStatusOf = (tab: TerminalTabModel) =>
  resolveTerminalRuntimeIndicatorState(
    tab.config.type,
    tab.runtimeState || "initializing",
  );

/** Gives the keyboard back to what had it, or to the tab that is shown when that is gone or out of sight. */
const giveKeyboardBack = (
  store: AppStore,
  opener: Element | null,
): void => {
  if (opener instanceof HTMLElement && opener.isConnected) {
    opener.focus({ preventScroll: true });
    if (document.activeElement === opener) return;
  }
  store.focusShownTab();
};

/**
 * Every terminal and chat of the app, and the search over them and the stored chats. The search field holds the
 * keyboard for the whole list: arrows move a cursor through the entries, Enter opens the one it is on.
 */
export const TabList: React.FC<TabListProps> = observer(
  ({
    store,
    panelId,
    onRequestCloseTabsByKind,
    onRequestOpenTabInDetachedWindow,
  }) => {
    const listId = React.useId();
    const rootRef = React.useRef<HTMLDivElement | null>(null);
    const listRef = React.useRef<HTMLDivElement | null>(null);
    const [listElement, setListState] = React.useState<HTMLDivElement | null>(null);
    const setListElement = React.useCallback((element: HTMLDivElement | null) => {
      listRef.current = element;
      setListState(element);
    }, []);
    const inputRef = React.useRef<HTMLInputElement>(null);
    // what had the keyboard before the search field took it
    const openerRef = React.useRef<HTMLElement | null>(null);
    const [mode, setMode] = React.useState<ListPanelTabKind>("terminal");
    const [query, setQuery] = React.useState("");
    const [extra, setExtra] = React.useState<
      Partial<Record<ListPanelGroupId, number>>
    >({});
    const [searchFocused, setSearchFocused] = React.useState(false);
    const [notice, setNotice] = React.useState<string | null>(null);
    const [showHistory, setShowHistory] = React.useState(false);
    const [rowMenu, setRowMenu] = React.useState<RowMenuState | null>(null);
    const [chatRename, setChatRename] = React.useState<ChatRenameState | null>(
      null,
    );
    const t = store.i18n.t;
    const labels = t.layout.tabSearch;

    // -- rows ---------------------------------------------------------------------------------------------------

    const words = parseSearchWords(query);
    const isSearching = words.length > 0;

    // the stored chats are read while the search is in use
    const usesHistory = searchFocused || isSearching;
    React.useEffect(
      () => (usesHistory ? store.chatHistory.retain() : undefined),
      [store.chatHistory, usesHistory],
    );
    const storedChats = store.chatHistory.chats;
    const previewById = React.useMemo(
      () => new Map(storedChats?.map((chat) => [chat.id, chat.preview])),
      [storedChats],
    );

    const terminalTabById = new Map(
      store.terminalTabs.map((tab) => [tab.id, tab]),
    );
    const buildRows = (
      kind: ListPanelTabKind,
      sources: Parameters<typeof buildListPanelRows>[0]["sources"],
      globalActiveTabId: string | null,
    ) =>
      buildListPanelRows({
        sources,
        ownedTabIds: store.getOwnedTabIds(kind),
        panelIds: store.layout.getPanelIdsByKind(kind),
        getPanelTabIds: (id) => store.layout.getPanelTabIds(id),
        getPanelActiveTabId: (id) => store.layout.getPanelActiveTabId(id),
        globalActiveTabId,
      });
    const terminalRows = buildRows(
      "terminal",
      buildListPanelTerminalSources(
        store.terminalTabs.map((tab) => ({
          id: tab.id,
          title: tab.title || tab.config.title || tab.id,
          connectionLabel:
            tab.config.type === "local"
              ? t.terminal.local
              : tab.config.type === "ssh"
                ? "SSH"
                : tab.config.type || tab.id,
          connectionType: tab.config.type,
          address: describeTerminalAddress(tab),
          hostname: tab.systemInfo?.hostname,
          runtimeState: tab.runtimeState || "initializing",
        })),
      ),
      store.activeTerminalId,
    );
    const chatRows = buildRows(
      "chat",
      buildListPanelChatSources(
        store.chat.sessions.map((session) => ({
          id: session.id,
          title: session.title,
          loadedMessageCount: session.messageIds.length,
          totalMessageCount: session.totalMessageCount,
          isSessionBusy: session.isSessionBusy,
          updatedAt: session.updatedAt,
          preview: previewById.get(session.id),
        })),
        {
          messages: t.layout.listPanelChatMessages,
          running: t.layout.listPanelChatRunning,
          ready: t.layout.listPanelChatReady,
        },
      ),
      store.chat.activeSessionId,
    );

    const groups = isSearching
      ? buildListPanelSearchGroups({
          words,
          kind: mode,
          terminalRows,
          chatRows,
          storedChats,
          extra,
        })
      : [];
    const total = groups.reduce((sum, group) => sum + group.total, 0);
    const entries: ListPanelEntry[] = isSearching
      ? groups.flatMap((group) => group.entries)
      : (mode === "terminal" ? terminalRows : chatRows).map((row) => ({
          type: "tab",
          key: listPanelTabKey(row),
          row,
        }));
    const entryKeys = entries.map((entry) => entry.key);
    const cursor = useListCursor(entryKeys, words.join(" "));
    const cursorEntry = cursor.cursor ? entries[cursor.cursor.index] : null;
    const optionId = (index: number) => `${listId}-${index}`;

    // the list's own width: found words stay visible in titles it has no room for
    const [width, setWidth] = React.useState(0);
    React.useLayoutEffect(() => {
      const root = rootRef.current;
      if (!root) return undefined;
      const measure = () => setWidth(root.clientWidth);
      measure();
      const observer = new ResizeObserver(measure);
      observer.observe(root);
      return () => observer.disconnect();
    }, []);
    const titleColumns =
      ((width - ROW_CHROME_PX) / TITLE_COLUMN_PX) *
      (width <= TWO_LINE_TITLES_UP_TO_PX ? 2 : 1);
    const detailColumns = (width - ROW_CHROME_PX) / DETAIL_COLUMN_PX - 2;

    // -- scrolling ----------------------------------------------------------------------------------------------

    // The list moves only when the keyboard moves the cursor; tabs that come and go leave it where it is.
    const revealRef = React.useRef<"cursor" | "active" | null>(null);
    const scrollToRef = React.useRef<number | null>(null);
    const scrollBeforeSearchRef = React.useRef(0);
    React.useLayoutEffect(() => {
      const scrollTo = scrollToRef.current;
      scrollToRef.current = null;
      if (listRef.current && scrollTo !== null) {
        listRef.current.scrollTop = scrollTo;
      }
      const reveal = revealRef.current;
      revealRef.current = null;
      if (!reveal) return;
      listRef.current
        ?.querySelector(
          reveal === "cursor" ? "[aria-selected='true']" : "[aria-current='true']",
        )
        ?.scrollIntoView({ block: "nearest" });
    });

    const changeQuery = React.useCallback(
      (next: string) => {
        const wasSearching = parseSearchWords(query).length > 0;
        const willSearch = parseSearchWords(next).length > 0;
        if (willSearch) {
          if (!wasSearching) {
            scrollBeforeSearchRef.current = listRef.current?.scrollTop ?? 0;
          }
          scrollToRef.current = 0;
        } else if (wasSearching) {
          scrollToRef.current = scrollBeforeSearchRef.current;
        }
        setQuery(next);
        setExtra({});
        setNotice(null);
      },
      [query],
    );

    // -- the keyboard -------------------------------------------------------------------------------------------

    const noteOpener = (from: Element | EventTarget | null) => {
      if (
        from instanceof HTMLElement &&
        from !== document.body &&
        !rootRef.current?.contains(from) &&
        // a menu or dialog of this list gives the keyboard back
        !from.closest("[role='menu'], [aria-modal='true']")
      ) {
        openerRef.current = from;
      }
    };

    const showOutcome = React.useCallback(
      (kind: ListPanelTabKind, tabId: string, outcome: OpenTabOutcome) => {
        if (outcome === "no-room") {
          onRequestOpenTabInDetachedWindow({ kind, tabId });
        }
        // the keyboard goes with the tab to the other window; here it is where it was when the user comes back
        if (outcome === "no-room" || outcome === "other-window") {
          giveKeyboardBack(store, openerRef.current);
        }
        return outcome !== "gone";
      },
      [onRequestOpenTabInDetachedWindow, store],
    );

    const openEntry = async (
      entry: ListPanelEntry,
      { byKeyboard }: { byKeyboard: boolean },
    ): Promise<void> => {
      if (entry.type === "more") {
        setExtra((current) => ({
          ...current,
          [entry.group]:
            (current[entry.group] ?? 0) + entry.count,
        }));
        return;
      }
      setNotice(null);
      let opened: boolean;
      if (entry.type === "tab") {
        const { kind, id } = entry.row;
        opened = showOutcome(kind, id, await store.openTab(kind, id));
      } else {
        const { id, title } = entry.chat;
        try {
          opened = showOutcome(
            "chat",
            id,
            await store.openChatSessionFromHistory(id, { title }),
          );
          if (!opened) setNotice(labels.chatGone);
        } catch (error) {
          console.error("Failed to open chat from the history:", error);
          setNotice(labels.openFailed);
          return;
        }
        if (!opened) store.chatHistory.reload();
      }
      if (!opened) return;
      // From the keyboard the user has left the list: it is whole again when they look at it next. A click keeps the
      // results, so that the next one is a click away.
      if (byKeyboard) {
        changeQuery("");
        revealRef.current = "active";
      }
    };

    const moveCursor = (step: number) => {
      revealRef.current = "cursor";
      cursor.move(step);
    };

    /**
     * The keys of the list: pressed in the search field, or, those that mean nothing to a button, anywhere in the list
     * (the field takes the keyboard back then). Keys of an input method, of a rename, and of a menu or dialog opened
     * from here do not get here: each keeps its own.
     */
    const handleKeyDown = (event: React.KeyboardEvent<HTMLElement>) => {
      if (event.target !== inputRef.current) {
        if (!LIST_KEYS.has(event.key)) return;
        inputRef.current?.focus({ preventScroll: true });
      }
      if (
        event.key === "ContextMenu" ||
        (event.shiftKey && event.key === "F10")
      ) {
        if (cursorEntry?.type !== "tab" || !cursor.cursor) return;
        const element = document.getElementById(optionId(cursor.cursor.index));
        if (!element) return;
        event.preventDefault();
        const { left, top, width: rowWidth, height } =
          element.getBoundingClientRect();
        openRowMenu(cursorEntry.row, {
          rect: { left, top, width: rowWidth, height },
        });
        return;
      }
      // the field's own editing keys (Shift+arrows select, Cmd+arrows go to its ends)
      if (event.shiftKey || event.metaKey || event.ctrlKey || event.altKey) {
        return;
      }
      switch (event.key) {
        case "ArrowDown":
          moveCursor(1);
          break;
        case "ArrowUp":
          moveCursor(-1);
          break;
        case "PageDown":
          moveCursor(PAGE_STEP);
          break;
        case "PageUp":
          moveCursor(-PAGE_STEP);
          break;
        case "Enter":
          if (cursorEntry) void openEntry(cursorEntry, { byKeyboard: true });
          break;
        case "Escape":
          event.stopPropagation();
          if (query) {
            changeQuery("");
          } else {
            giveKeyboardBack(store, openerRef.current);
          }
          break;
        default:
          return;
      }
      event.preventDefault();
    };

    // -- row menu and rename ------------------------------------------------------------------------------------

    const resolveRowAction = React.useCallback(
      (row: ListPanelRow): ListPanelRowContextAction | null => {
        const tab =
          row.kind === "terminal"
            ? store.terminalTabs.find((entry) => entry.id === row.id)
            : undefined;
        return resolveListPanelRowContextAction({
          kind: row.kind,
          terminalType: tab?.config.type,
          terminalRuntimeState: tab?.runtimeState,
        });
      },
      [store],
    );

    const closeRowMenu = React.useCallback(() => setRowMenu(null), []);
    const rowByKey = (key: string): ListPanelRow | undefined =>
      [...terminalRows, ...chatRows].find(
        (row) => listPanelTabKey(row) === key,
      );
    const menuRow = rowMenu ? rowByKey(rowMenu.rowKey) : undefined;
    const isMenuStale =
      !!rowMenu && (!menuRow || resolveRowAction(menuRow) !== rowMenu.action);
    const isRenameStale =
      !!chatRename && !store.chat.getSessionById(chatRename.sessionId);
    React.useEffect(() => {
      if (isMenuStale) setRowMenu(null);
      if (isRenameStale) {
        setChatRename(null);
        inputRef.current?.focus({ preventScroll: true });
      }
    }, [isMenuStale, isRenameStale]);

    /** The menu and a rename give the keyboard back to the search field, with the cursor on their row. */
    const focusRow = (row: ListPanelRow) => {
      cursor.set(listPanelTabKey(row));
      inputRef.current?.focus({ preventScroll: true });
    };

    const openRowMenu = (
      row: ListPanelRow,
      anchor: FloatingContextMenuAnchor,
    ) => {
      // the menu gives the focus back to what had it when it opened
      focusRow(row);
      setRowMenu({
        rowKey: listPanelTabKey(row),
        action: resolveRowAction(row),
        anchor,
      });
    };

    const closeRow = (row: ListPanelRow) =>
      onRequestCloseTabsByKind(row.kind, [row.id]);

    const startChatRename = (sessionId: string) => {
      const session = store.chat.getSessionById(sessionId);
      if (!session) return;
      setChatRename({
        sessionId,
        draft: normalizeSessionTitleText(session.title),
        saving: false,
        error: null,
      });
    };

    const endChatRename = (row: ListPanelRow) => {
      setChatRename(null);
      focusRow(row);
    };

    const commitChatRename = async (row: ListPanelRow) => {
      if (!chatRename || chatRename.saving) return;
      const { sessionId, draft } = chatRename;
      const nextTitle = draft.trim();
      if (!nextTitle || row.title === nextTitle) {
        endChatRename(row);
        return;
      }
      setChatRename({ ...chatRename, saving: true, error: null });
      try {
        await store.chatHistory.renameChat(sessionId, nextTitle);
        endChatRename(row);
      } catch {
        setChatRename((current) =>
          current?.sessionId === sessionId
            ? {
                ...current,
                saving: false,
                error: t.chat.history.renameSessionFailed,
              }
            : current,
        );
      }
    };

    // Reconnect and Close leave the keyboard in the search field; Rename moves it into the title.
    const rowMenuItems = ((): FloatingContextMenuItem[] => {
      if (!rowMenu || !menuRow) return [];
      return [
        {
          kind: "action",
          id: "reconnect",
          label: t.layout.reconnectTab,
          icon: RotateCw,
          disabled: rowMenu.action !== "reconnect",
          onSelect: () => void store.reconnectTerminal(menuRow.id),
        },
        {
          kind: "action",
          id: "rename-session",
          label: t.chat.history.renameSession,
          icon: PencilLine,
          disabled: rowMenu.action !== "rename",
          onSelect: () => startChatRename(menuRow.id),
        },
        { kind: "separator", id: "close-separator" },
        {
          kind: "action",
          id: "close-tab",
          label: t.layout.closeTab,
          icon: X,
          disabled: !canCloseRow(menuRow),
          onSelect: () => closeRow(menuRow),
        },
      ];
    })();

    // -- header actions -----------------------------------------------------------------------------------------

    const changeMode = (nextMode: ListPanelTabKind) => {
      setChatRename(null);
      setExtra({});
      setNotice(null);
      setMode(nextMode);
      inputRef.current?.focus({ preventScroll: true });
    };

    const handleAddChat = () => {
      const sessionId = store.chat.createSession("New Chat", {
        activate: false,
      });
      void store
        .openTab("chat", sessionId)
        .then((outcome) => showOutcome("chat", sessionId, outcome));
    };

    const handleTerminalTabCreated = (tabId: string) => {
      // Whoever opens a terminal types into it next. Without a terminal panel the list alone shows that it is there.
      if (!store.layout.getPrimaryPanelId("terminal")) return;
      void store
        .openTab("terminal", tabId)
        .then((outcome) => showOutcome("terminal", tabId, outcome));
    };

    // -- rendering ----------------------------------------------------------------------------------------------

    const renderRename = (row: ListPanelRow, rename: ChatRenameState) => (
      <>
        <div className="list-panel-row-text">
          <input
            className="list-panel-row-rename-input"
            value={rename.draft}
            // not disabled, which would drop the focus
            readOnly={rename.saving}
            autoFocus
            aria-label={t.chat.history.renameSession}
            onFocus={(event) => event.currentTarget.select()}
            onChange={(event) => {
              const draft = event.target.value;
              setChatRename((current) =>
                current?.sessionId === row.id
                  ? { ...current, draft, error: null }
                  : current,
              );
            }}
            onKeyDown={(event) => {
              if (event.key !== "Enter" || isNativeImeKeyEvent(event)) return;
              event.preventDefault();
              void commitChatRename(row);
            }}
          />
          {rename.error ? (
            <span className="list-panel-row-rename-error" role="alert">
              {rename.error}
            </span>
          ) : null}
        </div>
        <div className="list-panel-row-rename-actions">
          <button
            type="button"
            className="list-panel-row-rename-action"
            title={t.common.save}
            aria-label={t.common.save}
            disabled={rename.saving}
            onClick={() => void commitChatRename(row)}
          >
            <Check size={13} strokeWidth={2.2} />
          </button>
          <button
            type="button"
            className="list-panel-row-rename-action"
            title={t.common.cancel}
            aria-label={t.common.cancel}
            disabled={rename.saving}
            onClick={() => endChatRename(row)}
          >
            <X size={13} strokeWidth={2.2} />
          </button>
        </div>
      </>
    );

    const renderTab = (
      entry: Extract<ListPanelEntry, { type: "tab" }>,
      index: number,
      isCursor: boolean,
    ) => {
      const { row } = entry;
      const tab =
        row.kind === "terminal" ? terminalTabById.get(row.id) : undefined;
      const Icon = tab
        ? resolveTerminalTabIcon(getTerminalConnectionIconKind(tab.config.type))
        : MessageSquare;
      const rename =
        row.kind === "chat" && chatRename?.sessionId === row.id
          ? chatRename
          : null;
      const icon = (
        <>
          <div className="list-panel-row-accent" aria-hidden="true" />
          <div className="list-panel-row-icon" aria-hidden="true">
            <Icon size={15} strokeWidth={2.1} />
          </div>
        </>
      );
      if (rename) {
        return (
          <div
            key={entry.key}
            className={clsx("list-panel-row is-renaming", {
              "is-active": row.active,
            })}
            // its keys are not the list's, wherever in it they are pressed
            onKeyDown={(event) => {
              event.stopPropagation();
              if (event.key !== "Escape" || isNativeImeKeyEvent(event)) return;
              event.preventDefault();
              if (!rename.saving) endChatRename(row);
            }}
          >
            {icon}
            {renderRename(row, rename)}
          </div>
        );
      }
      const place = row.inOtherWindow
        ? labels.inOtherWindow
        : row.host
          ? `panel ${row.host.panelIndex + 1}`
          : "";
      const connectionState =
        tab?.runtimeState === "exited"
          ? t.terminal.disconnected
          : tab?.runtimeState === "initializing"
            ? t.terminal.connecting
            : "";
      const detail = highlightRowDetail(row, words, detailColumns);
      return (
        <div
          key={entry.key}
          id={optionId(index)}
          className={clsx("list-panel-row", {
            "is-active": row.active,
            "is-cursor": isCursor,
          })}
          role="option"
          aria-selected={isCursor}
          aria-current={row.active ? "true" : undefined}
          aria-label={nameEntry(
            row.title,
            connectionState,
            plainText(detail),
            row.inOtherWindow && labels.inOtherWindow,
          )}
          title={place ? `${row.title} · ${place}` : row.title}
          onClick={() => void openEntry(entry, { byKeyboard: false })}
          onContextMenu={(event) => {
            event.preventDefault();
            event.stopPropagation();
            openRowMenu(row, { x: event.clientX, y: event.clientY });
          }}
          // only the window that has a tab can hand it over
          {...(!row.inOtherWindow
            ? {
                draggable: true,
                "data-layout-tab-draggable": "true",
                "data-layout-tab-id": row.id,
                "data-layout-tab-kind": row.kind,
                "data-layout-tab-panel-id": row.host?.panelId || panelId,
                "data-layout-tab-index": row.host?.tabIndex || 0,
              }
            : {})}
        >
          {icon}
          <div className="list-panel-row-text">
            <div className="list-panel-row-title">
              <MarkedText
                segments={highlightWords(row.title, words, titleColumns)}
              />
            </div>
            <div className="list-panel-row-subtitle">
              <span
                className={`list-panel-status-dot is-${tab ? terminalStatusOf(tab) : row.statusLabel}`}
                aria-hidden="true"
              />
              <span className="list-panel-row-detail">
                <MarkedText segments={detail} />
              </span>
              {row.inOtherWindow ? (
                <AppWindow
                  className="list-panel-row-window"
                  size={11}
                  strokeWidth={2}
                  aria-hidden="true"
                />
              ) : null}
            </div>
          </div>
          {/* a pointer's way to close; the keyboard and screen readers have it in the row menu */}
          {canCloseRow(row) ? (
            <span
              className="list-panel-row-close"
              title={t.common.close}
              aria-hidden="true"
              onMouseDown={(event) => event.preventDefault()}
              onClick={(event) => {
                event.stopPropagation();
                closeRow(row);
              }}
            >
              <X size={13} strokeWidth={2.2} />
            </span>
          ) : null}
        </div>
      );
    };

    const renderStoredChat = (
      entry: Extract<ListPanelEntry, { type: "history" }>,
      index: number,
      isCursor: boolean,
    ) => {
      const chat: StoredChat = entry.chat;
      const detail = highlightChatPreview(chat, words, detailColumns) ?? [
        {
          text: `${formatRelativeTime(chat.updatedAt, store.i18n.locale)} · ${t.layout.listPanelChatMessages(chat.messagesCount)}`,
          match: false,
        },
      ];
      return (
        <div
          key={entry.key}
          id={optionId(index)}
          className={clsx("list-panel-row", { "is-cursor": isCursor })}
          role="option"
          aria-selected={isCursor}
          aria-label={nameEntry(chat.displayTitle, plainText(detail))}
          title={chat.displayTitle}
          onMouseDown={(event) => event.preventDefault()}
          onClick={() => void openEntry(entry, { byKeyboard: false })}
        >
          <div className="list-panel-row-icon" aria-hidden="true">
            <History size={14} strokeWidth={2} />
          </div>
          <div className="list-panel-row-text">
            <div className="list-panel-row-title">
              <MarkedText
                segments={highlightWords(
                  chat.displayTitle,
                  words,
                  titleColumns,
                )}
              />
            </div>
            <div className="list-panel-row-subtitle">
              <span className="list-panel-row-detail">
                <MarkedText segments={detail} />
              </span>
            </div>
          </div>
        </div>
      );
    };

    const renderEntry = (entry: ListPanelEntry, index: number) => {
      // the cursor is shown while the keyboard is here
      const isCursor = searchFocused && cursor.cursor?.index === index;
      if (entry.type === "tab") return renderTab(entry, index, isCursor);
      if (entry.type === "history") {
        return renderStoredChat(entry, index, isCursor);
      }
      return (
        <div
          key={entry.key}
          id={optionId(index)}
          className={clsx("list-panel-more", { "is-cursor": isCursor })}
          role="option"
          aria-selected={isCursor}
          onMouseDown={(event) => event.preventDefault()}
          onClick={() => void openEntry(entry, { byKeyboard: false })}
        >
          <ChevronDown size={13} strokeWidth={2} aria-hidden="true" />
          {labels.showMore(entry.count)}
        </div>
      );
    };

    const groupLabels: Record<ListPanelGroupId, string> = {
      terminal: labels.terminals,
      chat: labels.chats,
      history: labels.history,
    };
    let nextIndex = 0;
    const isLoadingHistory = isSearching && storedChats === null;
    const emptyLabel = isSearching
      ? labels.noResults(query.trim())
      : mode === "terminal"
        ? t.layout.emptyTerminalTabs
        : t.layout.emptyChatTabs;

    return (
      <div
        className="tab-list"
        ref={rootRef}
        // a press between its parts keeps the keyboard in the list
        tabIndex={-1}
        onKeyDown={handleKeyDown}
        // a press on a row takes the focus from where it was before anything here gets it
        onMouseDownCapture={() => noteOpener(document.activeElement)}
      >
        <div className="list-panel-modebar">
          <div
            className="list-panel-mode-tabs"
            role="tablist"
            aria-label={t.layout.listPanelKind}
          >
            <button
              type="button"
              className={clsx("list-panel-mode-tab", {
                "is-active": mode === "terminal",
              })}
              role="tab"
              aria-selected={mode === "terminal"}
              aria-label={t.layout.terminalKind}
              title={t.layout.terminalKind}
              onClick={() => changeMode("terminal")}
            >
              <SquareTerminal size={14} strokeWidth={2.1} />
              <span className="list-panel-mode-label">
                {t.layout.terminalKind}
              </span>
              <span className="list-panel-mode-count">
                {terminalRows.length}
              </span>
            </button>
            <button
              type="button"
              className={clsx("list-panel-mode-tab", {
                "is-active": mode === "chat",
              })}
              role="tab"
              aria-selected={mode === "chat"}
              aria-label={t.layout.chatKind}
              title={t.layout.chatKind}
              onClick={() => changeMode("chat")}
            >
              <MessageSquare size={14} strokeWidth={2.1} />
              <span className="list-panel-mode-label">{t.layout.chatKind}</span>
              <span className="list-panel-mode-count">{chatRows.length}</span>
            </button>
          </div>
          {mode === "terminal" ? (
            <TerminalAddButton
              store={store}
              targetPanelId={store.layout.getPrimaryPanelId("terminal")}
              ensurePanelOnCreate={false}
              className="list-panel-add"
              title={t.layout.addTerminalTab}
              ariaLabel={t.layout.addTerminalTab}
              onTabCreated={handleTerminalTabCreated}
              createSshInBackground
            />
          ) : (
            <>
              <button
                type="button"
                className="list-panel-add"
                title={t.chat.history.title}
                aria-label={t.chat.history.title}
                aria-haspopup="dialog"
                onClick={() => setShowHistory(true)}
              >
                <History size={14} strokeWidth={2} />
              </button>
              <button
                type="button"
                className="list-panel-add"
                title={t.layout.addChatSession}
                aria-label={t.layout.addChatSession}
                onClick={handleAddChat}
              >
                <Plus size={14} strokeWidth={2.2} />
              </button>
            </>
          )}
        </div>

        <div className="list-panel-search">
          <SearchField
            inputRef={inputRef}
            value={query}
            onChange={changeQuery}
            label={labels.label}
            clearLabel={labels.clear}
            list={{
              id: listId,
              expanded: entries.length > 0,
              activeOptionId:
                searchFocused && cursor.cursor
                  ? optionId(cursor.cursor.index)
                  : undefined,
            }}
            onFocus={(event) => {
              setSearchFocused(true);
              noteOpener(event.relatedTarget);
            }}
            onBlur={() => setSearchFocused(false)}
          />
        </div>

        {notice ? (
          <div className="list-panel-notice" role="alert">
            {notice}
          </div>
        ) : null}

        <div className="list-panel-body-host overlay-scroll-host">
          <div
            ref={setListElement}
            id={listId}
            className="list-panel-body overlay-scroll-area"
            data-list-panel-mode={mode}
            {...(entries.length > 0
              ? { role: "listbox", "aria-label": labels.label }
              : {})}
          >
            {isSearching
              ? groups.map((group) => (
                  <div
                    key={group.id}
                    role="group"
                    aria-labelledby={`${listId}-${group.id}`}
                  >
                    <div
                      className="list-panel-group"
                      id={`${listId}-${group.id}`}
                      role="presentation"
                    >
                      <span>{groupLabels[group.id]}</span>
                      <span className="list-panel-group-count">
                        {group.total}
                      </span>
                    </div>
                    {group.entries.map((entry) => renderEntry(entry, nextIndex++))}
                  </div>
                ))
              : entries.map(renderEntry)}
            {isLoadingHistory ? (
              <div className="list-panel-loading">
                <LoaderCircle size={12} aria-hidden="true" />
                {labels.loadingHistory}
              </div>
            ) : entries.length === 0 ? (
              <div className="list-panel-empty">{emptyLabel}</div>
            ) : null}
          </div>
          <OverlayScrollbar scroller={listElement} axis="y" />
        </div>
        <div className="list-panel-visually-hidden" role="status">
          {isSearching && !isLoadingHistory
            ? total > 0
              ? labels.results(total)
              : emptyLabel
            : ""}
        </div>

        {rowMenu && menuRow ? (
          <FloatingContextMenu
            anchor={rowMenu.anchor}
            items={rowMenuItems}
            onClose={closeRowMenu}
            ariaLabel={menuRow.title}
          />
        ) : null}
        {showHistory ? (
          <ChatHistoryPanel
            store={store}
            onOpened={(sessionId, outcome) => {
              showOutcome("chat", sessionId, outcome);
            }}
            onClose={() => setShowHistory(false)}
          />
        ) : null}
      </div>
    );
  },
);
