import React, { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { observer } from "mobx-react-lite";
import {
  Clock,
  Trash2,
  X,
  History,
  CheckSquare,
  Square,
  Edit2,
  Check,
  Search,
} from "lucide-react";
import type { AppStore, OpenTabOutcome } from "../../stores/AppStore";
import {
  highlightChatPreview,
  searchStoredChats,
  type StoredChat,
} from "../../stores/ChatHistoryStore";
import { isNativeImeKeyEvent } from "../../lib/imeComposition";
import { formatRelativeTime } from "../../lib/relativeTime";
import { highlightWords, parseSearchWords } from "../../lib/wordSearch";
import { ConfirmDialog } from "../Common/ConfirmDialog";
import { MarkedText, SearchField } from "../Common/SearchField";
import "./chatHistory.scss";

interface ChatHistoryPanelProps {
  store: AppStore;
  onClose: () => void;
  /** A chat was opened, in this window or another; the dialog closes next. */
  onOpened?: (sessionId: string, outcome: OpenTabOutcome) => void;
}

/** Rows rendered at first, and added each time the end comes near: a history can be thousands of chats long. */
const ROWS_STEP = 30;
const END_DISTANCE_PX = 400;
/** Letters a title (two lines) and a last message (one line) have room for. */
const TITLE_COLUMNS = 110;
const PREVIEW_COLUMNS = 60;

const NO_CHATS: readonly StoredChat[] = [];

export const ChatHistoryPanel: React.FC<ChatHistoryPanelProps> = observer(
  ({ store, onClose, onOpened }) => {
    const panelRef = React.useRef<HTMLDivElement | null>(null);
    const searchRef = React.useRef<HTMLInputElement>(null);
    const contentRef = React.useRef<HTMLDivElement | null>(null);
    const [isSelectionMode, setIsSelectionMode] = useState(false);
    const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
    const [lastSelectedIndex, setLastSelectedIndex] = useState<number | null>(
      null,
    );
    const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
    const [showBulkDeleteConfirm, setShowBulkDeleteConfirm] = useState(false);
    const [isDeleting, setIsDeleting] = useState(false);
    const [editingId, setEditingId] = useState<string | null>(null);
    const [editingTitle, setEditingTitle] = useState("");
    const [query, setQuery] = useState("");
    const [rowLimit, setRowLimit] = useState(ROWS_STEP);
    const [notice, setNotice] = useState<string | null>(null);

    const t = store.i18n.t;

    useEffect(() => store.chatHistory.retain(), [store.chatHistory]);

    // The dialog takes the keyboard and gives it back, unless a chat it opened has it by then.
    const [opener] = useState(() => document.activeElement);
    const isLoaded = store.chatHistory.chats !== null;
    const focusSearch = () =>
      (searchRef.current ?? panelRef.current)?.focus({ preventScroll: true });
    useEffect(focusSearch, [isLoaded]);
    // what had the focus may be gone: a chat that was deleted, or is not found any more
    useEffect(() => {
      if (document.activeElement === document.body) focusSearch();
    });
    useEffect(() => {
      const panel = panelRef.current;
      return () => {
        const active = document.activeElement;
        if (active && active !== document.body && !panel?.contains(active)) {
          return;
        }
        if (opener instanceof HTMLElement && opener.isConnected) {
          opener.focus({ preventScroll: true });
        }
      };
    }, [opener]);

    const chats = store.chatHistory.chats ?? NO_CHATS;
    const words = React.useMemo(() => parseSearchWords(query), [query]);
    const foundChats = React.useMemo(
      () => searchStoredChats(chats, words),
      [chats, words],
    );
    const searchKey = words.join(" ");

    useEffect(() => {
      setSelectedIds(new Set());
      setLastSelectedIndex(null);
      setRowLimit(ROWS_STEP);
      if (contentRef.current) contentRef.current.scrollTop = 0;
    }, [searchKey]);

    const showMoreNearEnd = () => {
      const content = contentRef.current;
      if (
        content &&
        rowLimit < foundChats.length &&
        content.scrollHeight - content.scrollTop - content.clientHeight <
          END_DISTANCE_PX
      ) {
        setRowLimit((limit) => limit + ROWS_STEP);
      }
    };

    const openChat = async (chat: StoredChat) => {
      setNotice(null);
      try {
        const outcome = await store.openChatSessionFromHistory(chat.id, {
          title: chat.title,
        });
        if (outcome === "gone") {
          setNotice(t.layout.tabSearch.chatGone);
          store.chatHistory.reload();
          return;
        }
        onOpened?.(chat.id, outcome);
        onClose();
      } catch (error) {
        console.error("Failed to open chat:", error);
        setNotice(t.layout.tabSearch.openFailed);
      }
    };

    const handleItemClick = (event: React.MouseEvent, index: number) => {
      const chat = foundChats[index];
      if (!chat || editingId === chat.id) return;

      if (!isSelectionMode) {
        void openChat(chat);
        return;
      }

      const nextSelected = new Set(selectedIds);
      if (event.shiftKey && lastSelectedIndex !== null) {
        const start = Math.min(lastSelectedIndex, index);
        const end = Math.max(lastSelectedIndex, index);
        foundChats
          .slice(start, end + 1)
          .forEach((entry) => nextSelected.add(entry.id));
      } else if (event.metaKey || event.ctrlKey) {
        if (!nextSelected.delete(chat.id)) nextSelected.add(chat.id);
      } else {
        nextSelected.clear();
        nextSelected.add(chat.id);
      }
      setSelectedIds(nextSelected);
      setLastSelectedIndex(index);
    };

    const confirmRename = async () => {
      if (!editingId) return;
      const title = editingTitle.trim();
      setEditingId(null);
      if (!title) return;
      try {
        await store.chatHistory.renameChat(editingId, title);
      } catch {
        setNotice(t.chat.history.renameSessionFailed);
      }
    };

    const deleteChats = async (ids: string[]) => {
      if (isDeleting || ids.length === 0) return;
      setIsDeleting(true);
      setSelectedIds((current) => {
        const next = new Set(current);
        ids.forEach((id) => next.delete(id));
        return next;
      });
      try {
        await store.chatHistory.deleteChats(ids);
      } catch (error) {
        // the chats are in the list again
        console.error("Failed to delete chats:", error);
      } finally {
        setIsDeleting(false);
        setConfirmDeleteId(null);
        setShowBulkDeleteConfirm(false);
      }
    };

    const allFoundSelected =
      foundChats.length > 0 &&
      foundChats.every((chat) => selectedIds.has(chat.id));
    const toggleSelectAll = () => {
      const nextSelected = new Set(selectedIds);
      foundChats.forEach((chat) => {
        if (allFoundSelected) nextSelected.delete(chat.id);
        else nextSelected.add(chat.id);
      });
      setSelectedIds(nextSelected);
    };

    /** Escape closes the dialog, or first what is open in it. Up and Down go through the chats. */
    const handleKeyDown = (event: React.KeyboardEvent) => {
      // the dialog is modal: its keys reach no panel behind it
      event.stopPropagation();
      // an input method that composes a title or a query has its own Escape and arrows
      if (isNativeImeKeyEvent(event)) return;
      if (event.key === "Escape") {
        event.preventDefault();
        if (editingId) setEditingId(null);
        else if (query) setQuery("");
        else onClose();
        focusSearch();
        return;
      }
      if (
        (event.key !== "ArrowDown" && event.key !== "ArrowUp") ||
        editingId ||
        event.shiftKey ||
        event.metaKey ||
        event.ctrlKey ||
        event.altKey
      ) {
        return;
      }
      const stops = [
        searchRef.current,
        ...(contentRef.current?.querySelectorAll<HTMLElement>(
          ".chat-history-item-title",
        ) ?? []),
      ];
      const row = document.activeElement?.closest(".chat-history-item");
      const at = row
        ? stops.indexOf(row.querySelector<HTMLElement>(".chat-history-item-title"))
        : 0;
      event.preventDefault();
      stops[
        Math.max(
          0,
          Math.min(stops.length - 1, at + (event.key === "ArrowDown" ? 1 : -1)),
        )
      ]?.focus();
    };

    const renderChat = (chat: StoredChat, index: number) => {
      const preview =
        words.length > 0
          ? highlightChatPreview(chat, words, PREVIEW_COLUMNS)
          : null;
      const isEditing = editingId === chat.id;
      const isSelected = selectedIds.has(chat.id);
      return (
        <li
          key={chat.id}
          className={`chat-history-item ${isSelected ? "selected" : ""}`}
          onClick={(event) => handleItemClick(event, index)}
        >
          <div className="chat-history-item-main">
            {isEditing ? (
              <div
                className="chat-history-item-edit-wrapper"
                onClick={(event) => event.stopPropagation()}
              >
                <input
                  autoFocus
                  className="chat-history-item-edit-input"
                  aria-label={t.chat.history.renameSession}
                  value={editingTitle}
                  onChange={(event) => setEditingTitle(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === "Enter" && !isNativeImeKeyEvent(event)) {
                      event.preventDefault();
                      void confirmRename();
                    }
                  }}
                />
                <div className="chat-history-item-edit-actions">
                  <button
                    type="button"
                    className="confirm"
                    title={t.common.save}
                    aria-label={t.common.save}
                    onClick={() => void confirmRename()}
                  >
                    <Check size={14} />
                  </button>
                  <button
                    type="button"
                    className="cancel"
                    title={t.common.cancel}
                    aria-label={t.common.cancel}
                    onClick={() => setEditingId(null)}
                  >
                    <X size={14} />
                  </button>
                </div>
              </div>
            ) : (
              // the click is the row's; the button gives it to the keyboard and to screen readers
              <button
                type="button"
                className="chat-history-item-title"
                aria-label={chat.displayTitle}
                aria-pressed={isSelectionMode ? isSelected : undefined}
              >
                <MarkedText
                  segments={highlightWords(
                    chat.displayTitle,
                    words,
                    TITLE_COLUMNS,
                  )}
                />
              </button>
            )}
            {preview ? (
              <div className="chat-history-item-preview">
                <MarkedText segments={preview} />
              </div>
            ) : null}
            <div className="chat-history-item-meta">
              <Clock size={12} />
              <span>
                {formatRelativeTime(chat.updatedAt, store.i18n.locale)}
              </span>
              <span className="chat-history-item-messages">
                {t.layout.listPanelChatMessages(chat.messagesCount)}
              </span>
            </div>
          </div>
          <button
            type="button"
            className="chat-history-item-delete"
            onClick={(event) => {
              event.stopPropagation();
              setConfirmDeleteId(chat.id);
            }}
            title={t.chat.history.deleteSession}
            aria-label={t.chat.history.deleteSession}
          >
            <Trash2 size={14} />
          </button>
          {!isSelectionMode && !isEditing && (
            <button
              type="button"
              className="chat-history-item-rename"
              onClick={(event) => {
                event.stopPropagation();
                setEditingId(chat.id);
                setEditingTitle(chat.displayTitle);
              }}
              title={t.chat.history.renameSession}
              aria-label={t.chat.history.renameSession}
            >
              <Edit2 size={14} />
            </button>
          )}
        </li>
      );
    };

    const renderContent = () => {
      if (!isLoaded) {
        return (
          <div className="chat-history-loading">{t.chat.history.loading}</div>
        );
      }
      if (chats.length === 0) {
        return (
          <div className="chat-history-empty">
            <History size={48} />
            <p>{t.chat.history.empty}</p>
          </div>
        );
      }
      if (foundChats.length === 0) {
        return (
          <div className="chat-history-empty">
            <Search size={40} />
            <p>{t.chat.history.searchNoResults}</p>
          </div>
        );
      }
      return (
        <ul className="chat-history-list">
          {foundChats.slice(0, rowLimit).map(renderChat)}
        </ul>
      );
    };

    return createPortal(
      <div
        className="chat-history-overlay"
        onMouseDown={(event) => {
          if (event.target === event.currentTarget) onClose();
        }}
        onKeyDown={handleKeyDown}
      >
        <ConfirmDialog
          open={!!confirmDeleteId}
          title={t.chat.history.confirmDeleteTitle}
          message={t.chat.history.confirmDeleteSingle}
          confirmText={t.common.delete}
          cancelText={t.common.cancel}
          danger
          loading={isDeleting}
          onConfirm={() => confirmDeleteId && void deleteChats([confirmDeleteId])}
          onCancel={() => setConfirmDeleteId(null)}
        />

        <ConfirmDialog
          open={showBulkDeleteConfirm}
          title={t.chat.history.confirmDeleteTitle}
          message={t.chat.history.confirmDeleteMessage}
          confirmText={t.common.delete}
          cancelText={t.common.cancel}
          danger
          loading={isDeleting}
          onConfirm={() => void deleteChats([...selectedIds])}
          onCancel={() => setShowBulkDeleteConfirm(false)}
        />

        <div
          ref={panelRef}
          className="chat-history-panel"
          role="dialog"
          aria-modal="true"
          aria-label={t.chat.history.title}
          tabIndex={-1}
        >
          <div className="chat-history-header">
            <div className="chat-history-title">
              <History size={18} />
              <span>{t.chat.history.title}</span>
            </div>

            {chats.length > 0 && (
              <div className="chat-history-actions">
                <button
                  type="button"
                  className={`chat-history-mode-toggle ${isSelectionMode ? "active" : ""}`}
                  aria-pressed={isSelectionMode}
                  onClick={() => {
                    setIsSelectionMode(!isSelectionMode);
                    setSelectedIds(new Set());
                    setLastSelectedIndex(null);
                  }}
                >
                  {t.chat.history.selectMode}
                </button>

                {isSelectionMode && (
                  <>
                    <button
                      type="button"
                      className="chat-history-select-all"
                      aria-pressed={allFoundSelected}
                      onClick={toggleSelectAll}
                    >
                      {allFoundSelected ? (
                        <CheckSquare size={14} />
                      ) : (
                        <Square size={14} />
                      )}
                      <span>{t.chat.history.selectAll}</span>
                    </button>
                    <button
                      type="button"
                      className="chat-history-bulk-delete"
                      disabled={selectedIds.size === 0}
                      onClick={() => setShowBulkDeleteConfirm(true)}
                    >
                      <Trash2 size={14} />
                      <span>
                        {t.chat.history.deleteSelected} ({selectedIds.size})
                      </span>
                    </button>
                  </>
                )}
              </div>
            )}

            <button
              type="button"
              className="chat-history-close"
              title={t.common.close}
              aria-label={t.common.close}
              onClick={onClose}
            >
              <X size={18} />
            </button>
          </div>

          {chats.length > 0 && (
            <div className="chat-history-search">
              <SearchField
                inputRef={searchRef}
                value={query}
                onChange={setQuery}
                label={t.chat.history.search}
                clearLabel={t.chat.history.clearSearch}
                onKeyDown={(event) => {
                  if (event.key !== "Enter" || !query || !foundChats[0]) return;
                  event.preventDefault();
                  if (!isSelectionMode) void openChat(foundChats[0]);
                }}
              />
            </div>
          )}
          {notice ? (
            <div className="chat-history-notice" role="alert">
              {notice}
            </div>
          ) : null}
          <div
            ref={contentRef}
            className="chat-history-content"
            onScroll={showMoreNearEnd}
          >
            {renderContent()}
          </div>
        </div>
      </div>,
      document.body,
    );
  },
);
