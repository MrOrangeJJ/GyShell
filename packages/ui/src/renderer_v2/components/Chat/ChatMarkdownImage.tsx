import React from "react";
import { observer } from "mobx-react-lite";
import type { ExtraProps } from "react-markdown";
import { Globe, ImageOff } from "lucide-react";
import { parseChatLinkTarget } from "@gyshell/shared";
import type { FileOpenTarget } from "../../stores/AppStore";
import { ChatMediaStore, type ChatMediaEntry } from "../../stores/ChatMediaStore";
import { resolveFilePreviewKindForPath } from "../../lib/filePreviewSupport";
import { fileNameOfPath } from "../../lib/fileOpenAction";
import {
  ChatLinkNestingContext,
  useChatMarkdownActions,
  type ChatFileLinkTarget,
} from "./chatMarkdownContext";

/** Largest terminal file shown inline in chat. */
export const CHAT_IMAGE_MAX_BYTES = 20 * 1024 * 1024;

type ImageLoadState =
  | { status: "loading" }
  | { status: "ready"; key: string; entry: ChatMediaEntry; fileTarget?: FileOpenTarget }
  | { status: "error"; message: string };

const ImagePlaceholder: React.FC<{
  icon?: React.ReactNode;
  text: string;
  detail?: string;
  title?: string;
  action?: { label: string; onClick: () => void };
}> = ({ icon, text, detail, title, action }) => {
  const insideLink = React.useContext(ChatLinkNestingContext);
  // inside a reply link (a badge image, say) the action must not also follow the link
  const runAction = (event: React.SyntheticEvent) => {
    event.preventDefault();
    event.stopPropagation();
    action?.onClick();
  };
  return (
    <span className="chat-image-placeholder" title={title}>
      {icon ?? <ImageOff size={14} aria-hidden="true" />}
      <span className="chat-image-placeholder-text">{text}</span>
      {detail ? <span className="chat-image-placeholder-detail">{detail}</span> : null}
      {action ? (
        insideLink ? (
          // a <button> may not sit inside the link's <a>
          <span
            role="button"
            tabIndex={0}
            className="chat-image-placeholder-action"
            onClick={runAction}
            onKeyDown={(event) => {
              if (event.key === "Enter" || event.key === " ") runAction(event);
            }}
          >
            {action.label}
          </span>
        ) : (
          <button
            type="button"
            className="chat-image-placeholder-action"
            onClick={runAction}
          >
            {action.label}
          </button>
        )
      ) : null}
    </span>
  );
};

/**
 * A loaded image; a click opens the window's lightbox. Inside a link the image
 * is the link's content, so the click follows the link instead.
 */
const LoadedImage: React.FC<{
  mediaKey: string;
  entry: ChatMediaEntry;
  alt: string;
  caption: string;
  fileName: string;
  fileTarget?: FileOpenTarget;
  onBroken: () => void;
}> = ({ mediaKey, entry, alt, caption, fileName, fileTarget, onBroken }) => {
  const { store } = useChatMarkdownActions();
  const insideLink = React.useContext(ChatLinkNestingContext);
  const image = (
    <img src={entry.url} alt={alt} loading="lazy" draggable={false} onError={onBroken} />
  );
  if (insideLink) {
    return <span className="chat-image is-link-content">{image}</span>;
  }
  return (
    <span className="chat-image">
      <button
        type="button"
        className="chat-image-button"
        title={caption}
        onClick={() =>
          store.openChatImageLightbox({
            mediaKey,
            url: entry.url,
            alt,
            caption,
            fileName,
            mimeType: entry.mimeType,
            ...(fileTarget ? { fileTarget } : {}),
          })
        }
      >
        {image}
      </button>
      <span className="chat-image-caption" title={caption}>
        {alt || fileName}
      </span>
    </span>
  );
};

/** `![alt](</abs/path.png>)`: an image file on one of the user's terminals. */
const TerminalFileImage: React.FC<{ link: ChatFileLinkTarget; alt: string }> = observer(
  ({ link, alt }) => {
    const { store, streaming, resolveFileLink, describeResolutionFailure } =
      useChatMarkdownActions();
    const t = store.i18n.t.chat.images;
    const [state, setState] = React.useState<ImageLoadState>({ status: "loading" });
    const [attempt, setAttempt] = React.useState(0);

    React.useEffect(() => {
      // a reply still being written may hold half a path
      if (streaming) return;
      let cancelled = false;
      let release: (() => void) | null = null;
      const fail = (message: string) => {
        if (!cancelled) setState({ status: "error", message });
      };
      setState({ status: "loading" });
      void (async () => {
        const resolution = await resolveFileLink(link);
        // the row scrolled away meanwhile: do not read a file nobody will see
        if (cancelled) return;
        if (!resolution.ok) return fail(describeResolutionFailure(resolution, link));
        if (!resolution.exists) return fail(t.notFound);
        if (
          resolution.isDirectory ||
          resolveFilePreviewKindForPath(resolution.path) !== "image"
        ) {
          return fail(t.notAnImage);
        }
        if ((resolution.size ?? 0) > CHAT_IMAGE_MAX_BYTES) return fail(t.tooLarge);
        const key = ChatMediaStore.fileKey(
          resolution.terminalId,
          resolution.path,
          resolution.size,
          resolution.modifiedAt,
        );
        const acquired = await store.chatMedia.acquire(key, () =>
          window.gyshell.filesystem.readFileBase64(resolution.terminalId, resolution.path, {
            maxBytes: CHAT_IMAGE_MAX_BYTES,
          }),
        );
        const { entry } = acquired;
        if (cancelled || !entry.mimeType.startsWith("image/")) {
          acquired.release();
          return fail(t.notAnImage);
        }
        release = acquired.release;
        setState({
          status: "ready",
          key,
          entry,
          fileTarget: {
            terminalId: resolution.terminalId,
            path: resolution.path,
            size: resolution.size,
          },
        });
      })().catch(() => fail(t.failed));
      return () => {
        cancelled = true;
        release?.();
      };
      // link fields, not the object: a re-render parses an equal new object
    }, [attempt, describeResolutionFailure, link.path, link.terminalId, resolveFileLink, store, streaming, t]);

    const name = fileNameOfPath(link.path);
    if (state.status === "ready") {
      return (
        <LoadedImage
          mediaKey={state.key}
          entry={state.entry}
          alt={alt}
          caption={state.fileTarget?.path ?? link.path}
          fileName={name}
          fileTarget={state.fileTarget}
          onBroken={() => {
            store.chatMedia.invalidate(state.key);
            setState({ status: "error", message: t.notAnImage });
          }}
        />
      );
    }
    if (state.status === "error") {
      return (
        <ImagePlaceholder
          text={state.message}
          detail={alt || name}
          title={link.path}
          action={{ label: store.i18n.t.common.refresh, onClick: () => setAttempt((n) => n + 1) }}
        />
      );
    }
    return <ImagePlaceholder text={t.loading} detail={alt || name} title={link.path} />;
  },
);

/** `![alt](https://…)`: loaded through the main process, per the "Web Images in Chat" setting. */
const WebImage: React.FC<{ url: string; alt: string }> = observer(({ url, alt }) => {
  const { store, streaming } = useChatMarkdownActions();
  const t = store.i18n.t.chat.images;
  const policy = store.chatRemoteImages;
  // loaded once already (the row scrolled away and back): show it again
  const [requested, setRequested] = React.useState(
    () => policy === "always" || !!store.chatMedia.get(ChatMediaStore.webKey(url)),
  );
  const [attempt, setAttempt] = React.useState(0);
  const [state, setState] = React.useState<ImageLoadState | null>(null);
  const { host, fileName } = React.useMemo(() => {
    try {
      const parsed = new URL(url);
      return { host: parsed.host, fileName: fileNameOfPath(parsed.pathname) || "image" };
    } catch {
      return { host: url, fileName: "image" };
    }
  }, [url]);

  React.useEffect(() => {
    if (policy === "always") setRequested(true);
  }, [policy]);

  React.useEffect(() => {
    if (!requested || streaming || policy === "never") return;
    let cancelled = false;
    let release: (() => void) | null = null;
    const key = ChatMediaStore.webKey(url);
    setState({ status: "loading" });
    store.chatMedia
      .acquire(key, async () => {
        const result = await window.gyshell.system.fetchRemoteImage(url);
        if (!result.ok) throw new Error(t.webErrors[result.code] ?? t.failed);
        return result;
      })
      .then((acquired) => {
        if (cancelled) {
          acquired.release();
          return;
        }
        release = acquired.release;
        setState({ status: "ready", key, entry: acquired.entry });
      })
      .catch((error: unknown) => {
        if (cancelled) return;
        const message = error instanceof Error && error.message ? error.message : t.failed;
        setState({ status: "error", message });
      });
    return () => {
      cancelled = true;
      release?.();
    };
  }, [attempt, policy, requested, store, streaming, t, url]);

  if (policy === "never") {
    return (
      <ImagePlaceholder
        icon={<Globe size={14} aria-hidden="true" />}
        text={t.blockedWebImage}
        detail={alt || host}
        title={url}
      />
    );
  }
  if (state?.status === "ready") {
    return (
      <LoadedImage
        mediaKey={state.key}
        entry={state.entry}
        alt={alt}
        caption={url}
        fileName={fileName}
        onBroken={() => {
          store.chatMedia.invalidate(state.key);
          setState({ status: "error", message: t.notAnImage });
        }}
      />
    );
  }
  if (state?.status === "error") {
    return (
      <ImagePlaceholder
        icon={<Globe size={14} aria-hidden="true" />}
        text={state.message}
        detail={alt || host}
        title={url}
        action={{
          label: store.i18n.t.common.refresh,
          onClick: () => {
            setRequested(true);
            setAttempt((n) => n + 1);
          },
        }}
      />
    );
  }
  if (state?.status === "loading") {
    return (
      <ImagePlaceholder
        icon={<Globe size={14} aria-hidden="true" />}
        text={t.loading}
        detail={host}
        title={url}
      />
    );
  }
  return (
    <ImagePlaceholder
      icon={<Globe size={14} aria-hidden="true" />}
      text={`${t.webImage} · ${host}`}
      detail={alt || undefined}
      title={url}
      action={{ label: t.loadImage, onClick: () => setRequested(true) }}
    />
  );
});

/**
 * Markdown images of a chat reply. Files on the user's terminals (local or
 * SSH) are read through the backend; web images follow the user's setting;
 * images embedded as data: URIs are not shown.
 */
export const ChatMarkdownImage: React.FC<
  React.ComponentPropsWithoutRef<"img"> & ExtraProps
> = ({ node: _node, src, alt }) => {
  const altText = typeof alt === "string" ? alt : "";
  if (typeof src === "string" && /^\s*data:/i.test(src)) return <>{altText}</>;

  const target = parseChatLinkTarget(src);
  if (target.kind === "file") {
    return <TerminalFileImage link={target} alt={altText} />;
  }
  // `web` also covers mailto:, which is no image source
  if (target.kind === "web" && /^https?:/i.test(target.url)) {
    return <WebImage url={target.url} alt={altText} />;
  }
  return (
    <ImagePlaceholder
      text={altText || String(src || "")}
      title={typeof src === "string" ? src : undefined}
    />
  );
};
