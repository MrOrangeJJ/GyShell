import React from "react";
import { createPortal } from "react-dom";
import { observer } from "mobx-react-lite";
import { AppWindow, Check, Copy, Download, FileText, FolderOpen, Link2, X } from "lucide-react";
import { copyTextToClipboard, useCopyFeedback } from "../Common/useCopyFeedback";
import type { AppStore, ChatImageLightboxRequest } from "../../stores/AppStore";
import { ImagePreview } from "../FileSystem/ImagePreview";
import {
  copyImageToClipboard,
  saveImageAs,
  withImageExtension,
} from "../../lib/chatImageActions";
import { revealInFileManagerLabelKey } from "../../lib/fileOpenAction";
import { openFileTargetWithFeedback } from "../../lib/fileOpenFeedback";
// ImagePreview's styles
import "../FileSystem/fileEditor.scss";

interface ChatImageLightboxProps {
  store: AppStore;
  request: ChatImageLightboxRequest;
  onClose: () => void;
}

/** A chat image shown over the window, zoomable and pannable, with its file actions. */
const ChatImageLightbox: React.FC<ChatImageLightboxProps> = ({
  store,
  request,
  onClose,
}) => {
  const t = store.i18n.t;
  const { url, alt, caption, fileName, fileTarget } = request;
  const closeButtonRef = React.useRef<HTMLButtonElement | null>(null);
  const dialogRef = React.useRef<HTMLDivElement | null>(null);
  const { copiedKey, markCopied } = useCopyFeedback();
  const pathLabel = copiedKey === "path" ? t.filesystem.fullPathCopied : t.fileOpen.copyPath;
  const imageLabel = copiedKey === "image" ? t.chat.images.imageCopied : t.chat.images.copyImage;
  const isLocalFile =
    !!fileTarget &&
    store.terminalTabs.find((tab) => tab.id === fileTarget.terminalId)?.config
      ?.type === "local";

  React.useEffect(() => {
    // focus moves into the dialog and back to what opened it (the image) on close
    const opener =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;
    closeButtonRef.current?.focus({ preventScroll: true });
    return () => {
      if (opener?.isConnected) opener.focus({ preventScroll: true });
    };
  }, []);

  React.useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.stopPropagation();
        onClose();
        return;
      }
      // Tab cycles through the dialog's controls only
      if (event.key !== "Tab") return;
      const controls = Array.from(
        dialogRef.current?.querySelectorAll<HTMLElement>("button:not(:disabled)") ?? [],
      );
      if (controls.length === 0) return;
      const index = controls.indexOf(document.activeElement as HTMLElement);
      const next = event.shiftKey
        ? index <= 0
          ? controls.length - 1
          : index - 1
        : index < 0 || index >= controls.length - 1
          ? 0
          : index + 1;
      event.preventDefault();
      controls[next].focus();
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [onClose]);

  const runAndClose = (action: () => Promise<void> | void) => {
    onClose();
    void action();
  };

  return createPortal(
    <div
      ref={dialogRef}
      className="chat-image-lightbox"
      role="dialog"
      aria-modal="true"
      aria-label={caption}
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div className="chat-image-lightbox-frame">
        <div className="chat-image-lightbox-toolbar">
          <span className="chat-image-lightbox-title" title={caption}>
            {caption}
          </span>
          {fileTarget ? (
            <>
              <button
                type="button"
                className="icon-btn-sm"
                title={t.fileOpen.openInGyShell}
                aria-label={t.fileOpen.openInGyShell}
                onClick={() =>
                  runAndClose(() =>
                    openFileTargetWithFeedback(store, fileTarget, { mode: "internal" }),
                  )
                }
              >
                <FileText size={14} strokeWidth={2} />
              </button>
              <button
                type="button"
                className="icon-btn-sm"
                title={t.fileOpen.openWithDefaultApp}
                aria-label={t.fileOpen.openWithDefaultApp}
                onClick={() =>
                  runAndClose(() =>
                    openFileTargetWithFeedback(store, fileTarget, { mode: "system" }),
                  )
                }
              >
                <AppWindow size={14} strokeWidth={2} />
              </button>
              {isLocalFile ? (
                <button
                  type="button"
                  className="icon-btn-sm"
                  title={t.fileOpen[revealInFileManagerLabelKey()]}
                  aria-label={t.fileOpen[revealInFileManagerLabelKey()]}
                  onClick={() =>
                    runAndClose(async () => {
                      const outcome = await store.revealFileInOS(fileTarget);
                      if (!outcome.ok) window.alert(outcome.message);
                    })
                  }
                >
                  <FolderOpen size={14} strokeWidth={2} />
                </button>
              ) : null}
              <button
                type="button"
                className="icon-btn-sm"
                title={pathLabel}
                aria-label={pathLabel}
                onClick={async () => {
                  if (await copyTextToClipboard(fileTarget.path)) markCopied("path");
                  else window.alert(t.filesystem.copyFullPathFailed);
                }}
              >
                {copiedKey === "path" ? <Check size={14} /> : <Link2 size={14} />}
              </button>
            </>
          ) : null}
          <button
            type="button"
            className="icon-btn-sm"
            title={imageLabel}
            aria-label={imageLabel}
            onClick={() =>
              void copyImageToClipboard(url).then((ok) => {
                if (!ok) {
                  window.alert(t.chat.images.copyImageFailed);
                  return;
                }
                markCopied("image");
              })
            }
          >
            {copiedKey === "image" ? (
              <Check size={14} strokeWidth={2} />
            ) : (
              <Copy size={14} strokeWidth={2} />
            )}
          </button>
          <button
            type="button"
            className="icon-btn-sm"
            title={t.chat.images.saveImageAs}
            aria-label={t.chat.images.saveImageAs}
            onClick={() =>
              saveImageAs(url, withImageExtension(fileName, request.mimeType ?? ""))
            }
          >
            <Download size={14} strokeWidth={2} />
          </button>
          <button
            ref={closeButtonRef}
            type="button"
            className="icon-btn-sm"
            title={t.chat.images.close}
            aria-label={t.chat.images.close}
            onClick={onClose}
          >
            <X size={14} strokeWidth={2} />
          </button>
        </div>
        <div className="chat-image-lightbox-body">
          <ImagePreview src={url} alt={alt} errorMessage={t.chat.images.failed} />
        </div>
      </div>
    </div>,
    document.body,
  );
};

/** The window's one chat image lightbox (AppStore.chatImageLightbox). */
export const ChatImageLightboxHost: React.FC<{ store: AppStore }> = observer(
  ({ store }) => {
    const request = store.chatImageLightbox;
    const close = React.useCallback(() => store.closeChatImageLightbox(), [store]);
    if (!request) return null;
    // keyed by image: opening another image starts a fresh dialog
    return (
      <ChatImageLightbox
        key={`${request.mediaKey}\u0000${request.url}`}
        store={store}
        request={request}
        onClose={close}
      />
    );
  },
);
