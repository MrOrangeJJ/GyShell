import React from "react";
import {
  ClipboardPaste,
  Copy,
  GripVertical,
  RefreshCw,
  Save,
  Scissors,
  Search,
  TextSelect,
} from "lucide-react";
import { observer } from "mobx-react-lite";
import type { AppStore } from "../../stores/AppStore";
import { PanelFindBar } from "../Common/PanelFindBar";
import {
  FloatingContextMenu,
  type FloatingContextMenuItem,
} from "../Common/FloatingContextMenu";
import { copyTextToClipboard } from "../Common/useCopyFeedback";
import { formatMenuShortcut } from "../../lib/menuShortcuts";
import {
  cycleSearchIndex,
  findTextMatches,
  isFindShortcutEvent,
  resolveTextLineRange,
} from "../../lib/textSearch";
import { measureTextareaOffsetTop } from "../../lib/textareaMeasure";
import { ImagePreview } from "./ImagePreview";
import { PdfPreview } from "./PdfPreview";
import "./fileEditor.scss";

interface FileEditorPanelProps {
  store: AppStore;
  panelId: string;
  onLayoutHeaderContextMenu?: (event: React.MouseEvent<HTMLElement>) => void;
}

/**
 * Selects [start, end) and scrolls it into view: just enough ("nearest", for
 * find results) or to the upper third of the editor ("top", for opening a file
 * at a line).
 */
const revealTextareaMatch = (
  textarea: HTMLTextAreaElement,
  value: string,
  start: number,
  end: number,
  align: "nearest" | "top" = "nearest",
): void => {
  textarea.setSelectionRange(start, end);

  if (align === "top") {
    const targetTop = measureTextareaOffsetTop(textarea, value, start);
    textarea.scrollTop = Math.max(0, targetTop - textarea.clientHeight / 3);
    return;
  }

  const lineHeight = Number.parseFloat(
    window.getComputedStyle(textarea).lineHeight || "",
  );
  const resolvedLineHeight =
    Number.isFinite(lineHeight) && lineHeight > 0 ? lineHeight : 16;
  const lineNumber = value.slice(0, start).split("\n").length - 1;
  const targetTop = lineNumber * resolvedLineHeight;
  const targetBottom = targetTop + resolvedLineHeight;

  if (targetTop < textarea.scrollTop) {
    textarea.scrollTop = Math.max(0, targetTop - resolvedLineHeight * 2);
    return;
  }
  if (targetBottom > textarea.scrollTop + textarea.clientHeight) {
    textarea.scrollTop = Math.max(
      0,
      targetBottom - textarea.clientHeight + resolvedLineHeight * 2,
    );
  }
};

export const FileEditorPanel: React.FC<FileEditorPanelProps> = observer(
  ({ store, panelId, onLayoutHeaderContextMenu }) => {
    const t = store.i18n.t;
    const fileEditor = store.fileEditor;
    const isLayoutDragSource =
      store.layout.isDragging && store.layout.draggingPanelId === panelId;
    const textareaRef = React.useRef<HTMLTextAreaElement | null>(null);
    // the editor's context menu, with the selection it acts on as it was when it opened
    const [contextMenu, setContextMenu] = React.useState<{
      anchor: { x: number; y: number };
      start: number;
      end: number;
    } | null>(null);
    const closeContextMenu = React.useCallback(() => setContextMenu(null), []);
    // the menu acts on the text it was opened over: another file, or the editor leaving text mode, closes it
    React.useEffect(() => {
      setContextMenu(null);
    }, [fileEditor.mode, fileEditor.filePath]);
    const searchInputRef = React.useRef<HTMLInputElement | null>(null);
    const [findOpen, setFindOpen] = React.useState(false);
    const [searchQuery, setSearchQuery] = React.useState("");
    const [searchResultIndex, setSearchResultIndex] = React.useState(-1);

    const canSave = fileEditor.canSave;
    const currentPath = fileEditor.filePath || "";
    const normalizedSearchQuery = React.useMemo(
      () => searchQuery.trim(),
      [searchQuery],
    );
    const searchMatches = React.useMemo(
      () =>
        normalizedSearchQuery && fileEditor.mode === "text"
          ? findTextMatches(fileEditor.content, normalizedSearchQuery)
          : [],
      [fileEditor.content, fileEditor.mode, normalizedSearchQuery],
    );
    const activeSearchMatch =
      searchResultIndex >= 0 ? searchMatches[searchResultIndex] || null : null;

    React.useEffect(() => {
      if (!normalizedSearchQuery) {
        setSearchResultIndex(-1);
        return;
      }
      setSearchResultIndex(0);
    }, [currentPath, normalizedSearchQuery]);

    React.useEffect(() => {
      setSearchResultIndex((current) => {
        if (!normalizedSearchQuery || searchMatches.length <= 0) {
          return -1;
        }
        if (current < 0 || current >= searchMatches.length) {
          return 0;
        }
        return current;
      });
    }, [normalizedSearchQuery, searchMatches.length]);

    React.useEffect(() => {
      const textarea = textareaRef.current;
      if (!textarea || !activeSearchMatch || fileEditor.mode !== "text") {
        return;
      }
      revealTextareaMatch(
        textarea,
        fileEditor.content,
        activeSearchMatch.start,
        activeSearchMatch.end,
      );
    }, [activeSearchMatch, fileEditor.content, fileEditor.mode]);

    const revealRequest = fileEditor.revealRequest;
    React.useEffect(() => {
      const textarea = textareaRef.current;
      if (!revealRequest || !textarea || fileEditor.mode !== "text") {
        return;
      }
      const { start, end } = resolveTextLineRange(
        fileEditor.content,
        revealRequest.line,
      );
      textarea.focus({ preventScroll: true });
      revealTextareaMatch(textarea, fileEditor.content, start, end, "top");
      fileEditor.consumeRevealRequest(revealRequest.nonce);
    }, [fileEditor, fileEditor.content, fileEditor.mode, revealRequest]);

    const focusSearchInput = React.useCallback(() => {
      requestAnimationFrame(() => {
        searchInputRef.current?.focus();
        searchInputRef.current?.select();
      });
    }, []);

    const openFind = React.useCallback(() => {
      setFindOpen(true);
      focusSearchInput();
    }, [focusSearchInput]);

    const closeFind = React.useCallback(() => {
      setFindOpen(false);
      setSearchQuery("");
      setSearchResultIndex(-1);
    }, []);

    React.useEffect(() => {
      if (fileEditor.mode !== "text" && findOpen) {
        closeFind();
      }
    }, [closeFind, fileEditor.mode, findOpen]);

    const moveSearchResult = React.useCallback(
      (direction: "next" | "previous") => {
        if (!normalizedSearchQuery || searchMatches.length <= 0) {
          return;
        }
        setSearchResultIndex((current) =>
          cycleSearchIndex(current, searchMatches.length, direction),
        );
      },
      [normalizedSearchQuery, searchMatches.length],
    );

    /** Runs an edit on the textarea with the selection the menu was opened on (the menu took the focus). */
    const editAtMenuSelection =
      (edit: (textarea: HTMLTextAreaElement, start: number, end: number) => void) => () => {
        const textarea = textareaRef.current;
        if (!textarea || !contextMenu) return;
        textarea.focus({ preventScroll: true });
        textarea.setSelectionRange(contextMenu.start, contextMenu.end);
        edit(textarea, contextMenu.start, contextMenu.end);
      };
    const contextMenuItems: FloatingContextMenuItem[] = contextMenu
      ? (() => {
          const hasSelection = contextMenu.end > contextMenu.start;
          const readOnly = fileEditor.busy;
          const selectedText = () =>
            (textareaRef.current?.value || "").slice(contextMenu.start, contextMenu.end);
          return [
            {
              kind: "action",
              id: "cut",
              label: t.common.textEditing.cut,
              icon: Scissors,
              hint: formatMenuShortcut("mod", "X"),
              disabled: !hasSelection || readOnly,
              // the editor's own commands: undoable, and the textarea's input event updates the file
              onSelect: editAtMenuSelection(() => {
                document.execCommand("cut");
              }),
            },
            {
              kind: "action",
              id: "copy",
              label: t.common.textEditing.copy,
              icon: Copy,
              hint: formatMenuShortcut("mod", "C"),
              disabled: !hasSelection,
              onSelect: editAtMenuSelection(() => void copyTextToClipboard(selectedText())),
            },
            {
              kind: "action",
              id: "paste",
              label: t.common.textEditing.paste,
              icon: ClipboardPaste,
              hint: formatMenuShortcut("mod", "V"),
              disabled: readOnly,
              onSelect: editAtMenuSelection((textarea, start, end) => {
                void navigator.clipboard
                  .readText()
                  .then((clipboardText) => {
                    if (!clipboardText || !textarea.isConnected) return;
                    // the clipboard read took a moment: paste over the selection the menu was opened on
                    textarea.focus({ preventScroll: true });
                    textarea.setSelectionRange(start, end);
                    document.execCommand("insertText", false, clipboardText);
                  })
                  .catch(() => undefined);
              }),
            },
            { kind: "separator", id: "select-separator" },
            {
              kind: "action",
              id: "select-all",
              label: t.common.textEditing.selectAll,
              icon: TextSelect,
              hint: formatMenuShortcut("mod", "A"),
              onSelect: editAtMenuSelection((textarea) => textarea.select()),
            },
            {
              kind: "action",
              id: "find",
              label: t.fileEditor.find,
              icon: Search,
              hint: formatMenuShortcut("mod", "F"),
              onSelect: () => openFind(),
            },
          ];
        })()
      : [];

    const handlePanelKeyDownCapture = React.useCallback(
      (event: React.KeyboardEvent<HTMLElement>) => {
        if (fileEditor.mode !== "text" || !isFindShortcutEvent(event)) {
          return;
        }
        event.preventDefault();
        event.stopPropagation();
        openFind();
      },
      [fileEditor.mode, openFind],
    );

    return (
      <div
        className={`panel panel-file-editor${isLayoutDragSource ? " is-dragging-source" : ""}`}
        onKeyDownCapture={handlePanelKeyDownCapture}
      >
        <div
          className="file-editor-header is-draggable"
          draggable
          data-layout-panel-draggable="true"
          data-layout-panel-id={panelId}
          data-layout-panel-kind="fileEditor"
          onContextMenu={onLayoutHeaderContextMenu}
        >
          <div className="panel-tab-drag-handle" aria-hidden="true">
            <GripVertical size={12} strokeWidth={2.4} />
          </div>
          <div className="file-editor-header-main">
            <span className="file-editor-title">{t.fileEditor.title}</span>
            {currentPath ? (
              <span className="file-editor-path">{currentPath}</span>
            ) : null}
          </div>
          {fileEditor.mode === "text" && fileEditor.dirty ? (
            <span className="file-editor-dirty">
              {t.fileEditor.unsavedChanges}
            </span>
          ) : null}
          <button
            className="icon-btn-sm"
            title={t.common.refresh}
            onClick={() => {
              void fileEditor.refresh();
            }}
            disabled={
              !fileEditor.hasActiveDocument ||
              fileEditor.mode === "loading" ||
              fileEditor.busy
            }
          >
            <RefreshCw size={14} strokeWidth={2} />
          </button>
          <button
            className="icon-btn-sm primary"
            title={t.common.save}
            onClick={() => {
              void fileEditor.save();
            }}
            disabled={!canSave}
          >
            <Save size={14} strokeWidth={2} />
          </button>
        </div>

        <div className="file-editor-status-bar">
          {fileEditor.errorMessage ? (
            <span className="file-editor-status-error">
              {fileEditor.errorMessage}
            </span>
          ) : fileEditor.statusMessage ? (
            <span className="file-editor-status-message">
              {fileEditor.statusMessage}
            </span>
          ) : (
            <span className="file-editor-status-placeholder" />
          )}
        </div>

        {findOpen ? (
          <PanelFindBar
            inputRef={searchInputRef}
            value={searchQuery}
            placeholder={t.fileEditor.searchPlaceholder}
            resultLabel={
              normalizedSearchQuery
                ? searchMatches.length > 0
                  ? t.common.findResults(
                      Math.max(0, searchResultIndex + 1),
                      searchMatches.length,
                    )
                  : t.common.findNoResults
                : ""
            }
            onChange={setSearchQuery}
            onPrevious={() => moveSearchResult("previous")}
            onNext={() => moveSearchResult("next")}
            onClose={closeFind}
            disableNavigation={searchMatches.length <= 0}
          />
        ) : null}

        <div className="panel-body file-editor-body">
          {!fileEditor.hasActiveDocument || fileEditor.mode === "idle" ? (
            <div className="file-editor-empty-state">
              {t.fileEditor.emptyHint}
            </div>
          ) : fileEditor.mode === "loading" ? (
            <div className="file-editor-empty-state">
              {t.fileEditor.loadingPreview}
            </div>
          ) : fileEditor.mode === "error" ? (
            <div className="file-editor-error">
              {fileEditor.errorMessage || t.fileEditor.previewErrorFallback}
            </div>
          ) : fileEditor.mode === "image" ? (
            <ImagePreview
              src={fileEditor.previewDataUrl}
              alt={currentPath}
              errorMessage={t.fileEditor.previewErrorFallback}
            />
          ) : fileEditor.mode === "pdf" ? (
            <PdfPreview
              contentBase64={fileEditor.contentBase64}
              filePath={currentPath}
              labels={{
                loadingDocument: t.fileEditor.loadingPdf,
                renderingPage: t.fileEditor.renderingPdfPage,
                previousPage: t.fileEditor.previousPdfPage,
                nextPage: t.fileEditor.nextPdfPage,
                zoomIn: t.fileEditor.zoomIn,
                zoomOut: t.fileEditor.zoomOut,
                pageLabel: t.fileEditor.pdfPageLabel,
                renderError: t.fileEditor.pdfRenderError,
              }}
            />
          ) : (
            <textarea
              ref={textareaRef}
              className="file-editor-textarea"
              value={fileEditor.content}
              onChange={(event) => fileEditor.updateContent(event.target.value)}
              onContextMenu={(event) => {
                event.preventDefault();
                const textarea = textareaRef.current;
                setContextMenu({
                  anchor: { x: event.clientX, y: event.clientY },
                  start: textarea?.selectionStart ?? 0,
                  end: textarea?.selectionEnd ?? textarea?.selectionStart ?? 0,
                });
              }}
              onKeyDown={(event) => {
                const isSaveShortcut =
                  (event.metaKey || event.ctrlKey) &&
                  !event.altKey &&
                  event.key.toLowerCase() === "s";
                if (!isSaveShortcut) return;
                event.preventDefault();
                void fileEditor.save();
              }}
              disabled={fileEditor.busy}
            />
          )}
        </div>
        {contextMenu && fileEditor.mode === "text" ? (
          <FloatingContextMenu
            anchor={contextMenu.anchor}
            items={contextMenuItems}
            onClose={closeContextMenu}
          />
        ) : null}
      </div>
    );
  },
);
