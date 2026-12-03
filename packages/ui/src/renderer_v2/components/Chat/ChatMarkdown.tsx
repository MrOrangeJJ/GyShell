import React from "react";
import { observer } from "mobx-react-lite";
import {
  Check,
  Copy,
  ExternalLink,
  FileText,
  Folder,
  FolderOpen,
  Link,
  PanelsTopLeft,
  Quote,
} from "lucide-react";
import ReactMarkdown, { type Components, type ExtraProps } from "react-markdown";
import remarkGfm from "remark-gfm";
import {
  findRecentChatCommandTerminalId,
  parseChatLinkTarget,
  resolveChatFileTarget,
  type ChatFileTargetResolution,
  type ChatLinkTarget,
} from "@gyshell/shared";
import type { AppStore, FileOpenTarget } from "../../stores/AppStore";
import {
  parentDirectoryOfPath,
  revealInFileManagerLabelKey,
  type FileOpenMode,
} from "../../lib/fileOpenAction";
import { openFileTargetWithFeedback } from "../../lib/fileOpenFeedback";
import {
  copyTextToClipboard,
  useCopyFeedback,
} from "../Common/useCopyFeedback";
import {
  FloatingContextMenu,
  type FloatingContextMenuItem,
} from "../Common/FloatingContextMenu";
import {
  ChatLinkNestingContext,
  ChatMarkdownContext,
  useChatMarkdownActions,
  type ChatFileLinkTarget,
  type ChatMarkdownActions,
} from "./chatMarkdownContext";
import { ChatMarkdownImage } from "./ChatMarkdownImage";
import { ChatCiteContext } from "./chatCiteContext";
import { chatTranscriptOf, readChatCiteSelection } from "../../lib/chatCite";

const extractNodeText = (node: React.ReactNode): string => {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (!node) return "";
  if (Array.isArray(node))
    return node.map((item) => extractNodeText(item)).join("");
  if (React.isValidElement(node)) return extractNodeText(node.props.children);
  return "";
};

/**
 * A fenced code block with its copy button. Defined once at module level so
 * every markdown re-render while a reply streams reuses the same component
 * type: the block and its button keep their DOM nodes (hover state, a press
 * in progress) instead of being remounted on each appended token. The copy
 * reads the block's text when clicked, so it copies what is shown then.
 */
const MarkdownCodeBlock: React.FC<
  React.ComponentPropsWithoutRef<"pre"> & ExtraProps
> = ({ node: _node, children, ...props }) => {
  const { copyCodeLabel } = useChatMarkdownActions();
  const { copiedKey, markCopied } = useCopyFeedback();
  const copyCode = async () => {
    const payload = extractNodeText(children).replace(/\n$/, "");
    if (await copyTextToClipboard(payload)) markCopied("code");
  };
  return (
    <div className="markdown-pre-wrap">
      <div className="markdown-pre-toolbar">
        <button
          type="button"
          className="message-copy-btn markdown-pre-copy-btn"
          title={copyCodeLabel}
          aria-label={copyCodeLabel}
          onClick={(event) => {
            event.preventDefault();
            event.stopPropagation();
            void copyCode();
          }}
        >
          {copiedKey === "code" ? <Check size={12} /> : <Copy size={12} />}
        </button>
      </div>
      <pre {...props}>{children}</pre>
    </div>
  );
};

/**
 * The second click of a double-click (users double-click file names out of
 * habit): the first already opened the link. Keyboard activation reports 0.
 */
const isRepeatClick = (event: React.MouseEvent): boolean => event.detail > 1;

const describeFileLink = (store: AppStore, link: ChatFileLinkTarget): string => {
  const scope = link.terminalId
    ? store.terminalTabs.find((tab) => tab.id === link.terminalId)?.title ||
      link.terminalId
    : "";
  const location = link.line ? `${link.path}:${link.line}` : link.path;
  return scope ? `${scope}: ${location}` : location;
};

/**
 * Markdown links of a chat reply: web links open in the system browser, file
 * links open the file (see AppStore.openFileTarget), anything else is plain
 * text. The window never navigates.
 */
const ChatMarkdownLink: React.FC<
  React.ComponentPropsWithoutRef<"a"> & ExtraProps
> = observer(({ node: _node, href, children, ...props }) => {
  const { store, streaming, openFileLink, showLinkMenu } =
    useChatMarkdownActions();
  const target = React.useMemo(() => parseChatLinkTarget(href), [href]);

  // a jump within the reply (GFM footnotes and their back-references)
  if (typeof href === "string" && /^#[^\s#]+$/.test(href)) {
    return (
      <a
        {...props}
        href={href}
        draggable={false}
        onClick={(event) => {
          event.preventDefault();
          let id = href.slice(1);
          try {
            id = decodeURIComponent(id);
          } catch {
            // keep the raw id
          }
          event.currentTarget
            .closest(".markdown-body")
            ?.querySelector(`[id="${CSS.escape(id)}"]`)
            ?.scrollIntoView({ block: "nearest" });
        }}
      >
        {children}
      </a>
    );
  }

  if (target.kind === "other") {
    return (
      <span className="chat-link-inert" title={href || undefined}>
        {children}
      </span>
    );
  }

  // Links cannot be dragged: dropped on the window, a file link would navigate it away.
  if (target.kind === "web") {
    return (
      <a
        {...props}
        href={target.url}
        title={target.url}
        draggable={false}
        data-chat-link=""
        onClick={(event) => {
          event.preventDefault();
          if (isRepeatClick(event)) return;
          void window.gyshell.system.openExternal(target.url);
        }}
        onAuxClick={(event) => {
          event.preventDefault();
          // a middle click opens the page too, as it does in a browser
          if (event.button === 1) void window.gyshell.system.openExternal(target.url);
        }}
        onContextMenu={(event) => showLinkMenu(event, target)}
      >
        <ChatLinkNestingContext.Provider value={true}>
          {children}
        </ChatLinkNestingContext.Provider>
      </a>
    );
  }

  const Icon = /[\\/]$/.test(target.path) ? Folder : FileText;
  return (
    <a
      {...props}
      href={href}
      className={`chat-file-link${streaming ? " is-pending" : ""}`}
      title={describeFileLink(store, target)}
      aria-disabled={streaming || undefined}
      draggable={false}
      data-chat-link=""
      onClick={(event) => {
        event.preventDefault();
        if (streaming || isRepeatClick(event)) return;
        void openFileLink(target, { invert: event.metaKey || event.ctrlKey });
      }}
      onAuxClick={(event) => event.preventDefault()}
      onContextMenu={(event) => showLinkMenu(event, target)}
    >
      <Icon className="chat-file-link-icon" size={12} aria-hidden="true" />
      <ChatLinkNestingContext.Provider value={true}>
        {children}
      </ChatLinkNestingContext.Provider>
    </a>
  );
});

const MARKDOWN_REMARK_PLUGINS = [remarkGfm];
const MARKDOWN_COMPONENTS: Components = {
  pre: MarkdownCodeBlock,
  a: ChatMarkdownLink,
  img: ChatMarkdownImage,
};

/** Destinations are classified by the link and image components, so none is rewritten. */
const keepUrl = (url: string): string => url;

interface ChatMarkdownProps {
  store: AppStore;
  sessionId: string;
  content: string;
  streaming: boolean;
  copyCodeLabel: string;
}

interface LinkMenuState {
  anchor: { x: number; y: number };
  items: FloatingContextMenuItem[];
}

/** An assistant reply rendered as Markdown, with GyShell's link and image handling. */
export const ChatMarkdown: React.FC<ChatMarkdownProps> = ({
  store,
  sessionId,
  content,
  streaming,
  copyCodeLabel,
}) => {
  const [menu, setMenu] = React.useState<LinkMenuState | null>(null);
  const closeMenu = React.useCallback(() => setMenu(null), []);
  const citeActions = React.useContext(ChatCiteContext);

  const resolveFileLink = React.useCallback(
    (link: ChatFileLinkTarget) =>
      resolveChatFileTarget(
        {
          terminals: store.terminalTabs.map((tab) => ({
            id: tab.id,
            supportsFilesystem: tab.capabilities.supportsFilesystem,
          })),
          preferredLocalTerminalId: store.getPreferredLocalTerminalId(),
          recentChatTerminalId: (() => {
            const session = store.chat.getSessionById(sessionId);
            return findRecentChatCommandTerminalId(
              session?.messageIds.map((id) => session.messagesById.get(id)),
            );
          })(),
          stat: (terminalId, path) =>
            window.gyshell.filesystem.stat(terminalId, path),
        },
        link,
      ),
    [sessionId, store],
  );

  const describeResolutionFailure = React.useCallback(
    (
      resolution: Extract<ChatFileTargetResolution, { ok: false }>,
      link: ChatFileLinkTarget,
    ): string =>
      resolution.reason === "terminalClosed"
        ? store.i18n.t.fileOpen.terminalClosed(link.path)
        : resolution.reason === "statFailed"
          ? store.i18n.t.fileOpen.failed(resolution.error)
          : store.i18n.t.fileOpen.terminalUnavailable,
    [store],
  );

  const openFileLink = React.useCallback(
    async (
      link: ChatFileLinkTarget,
      options?: { invert?: boolean; mode?: FileOpenMode },
    ) => {
      const resolution = await resolveFileLink(link);
      if (!resolution.ok) {
        window.alert(describeResolutionFailure(resolution, link));
        return;
      }
      // found nowhere: say so instead of opening (which could ask to drop unsaved edits)
      if (!resolution.exists) {
        window.alert(store.i18n.t.fileOpen.notFound(resolution.path));
        return;
      }
      await openFileTargetWithFeedback(
        store,
        {
          terminalId: resolution.terminalId,
          path: resolution.path,
          isDirectory: resolution.isDirectory,
          size: resolution.size,
          line: link.line,
        },
        options,
      );
    },
    [describeResolutionFailure, resolveFileLink, store],
  );

  // the menu a resolved file link fills in must still be the one open
  const menuTokenRef = React.useRef(0);
  const showLinkMenu = React.useCallback(
    (event: React.MouseEvent, target: ChatLinkTarget) => {
      event.preventDefault();
      // a menu opened from the keyboard has no pointer position: open it at the link
      const linkRect = event.currentTarget.getBoundingClientRect();
      const anchor =
        event.clientX === 0 && event.clientY === 0
          ? { x: linkRect.left, y: linkRect.bottom }
          : { x: event.clientX, y: event.clientY };
      const t = store.i18n.t;
      const token = ++menuTokenRef.current;
      const selection = window.getSelection()?.toString() ?? "";
      const cite = citeActions
        ? readChatCiteSelection(chatTranscriptOf(event.currentTarget))
        : null;
      const selectionItems: FloatingContextMenuItem[] = selection.trim()
        ? [
            {
              kind: "action",
              id: "copy-selection",
              label: t.fileOpen.copySelection,
              icon: Copy,
              onSelect: () => void copyTextToClipboard(selection),
            },
            ...(cite && citeActions
              ? [
                  {
                    kind: "action" as const,
                    id: "cite-selection",
                    label: t.chat.cite,
                    icon: Quote,
                    onSelect: () => citeActions.cite(cite),
                  },
                ]
              : []),
            { kind: "separator", id: "selection-separator" },
          ]
        : [];

      if (target.kind === "web") {
        setMenu({
          anchor,
          items: [
            ...selectionItems,
            {
              kind: "action",
              id: "open-link",
              label: t.fileOpen.openLink,
              icon: ExternalLink,
              onSelect: () =>
                void window.gyshell.system.openExternal(target.url),
            },
            {
              kind: "action",
              id: "copy-link",
              label: t.fileOpen.copyLink,
              icon: Link,
              onSelect: () => void copyTextToClipboard(target.url),
            },
          ],
        });
        return;
      }
      if (target.kind !== "file") return;

      // Shown at once; the open actions follow once the file is found (a slow
      // SSH tab may take a while), and never while the reply is still written.
      setMenu({
        anchor,
        items: [...selectionItems, buildCopyPathItem(store, target.path)],
      });
      if (streaming) return;
      void resolveFileLink(target).then((resolution) => {
        if (menuTokenRef.current !== token) return;
        setMenu((current) =>
          current
            ? {
                anchor,
                items: [
                  ...selectionItems,
                  ...buildFileLinkMenuItems(store, target, resolution),
                ],
              }
            : current,
        );
      });
    },
    [citeActions, resolveFileLink, store, streaming],
  );

  const actions = React.useMemo<ChatMarkdownActions>(
    () => ({
      store,
      streaming,
      copyCodeLabel,
      resolveFileLink,
      describeResolutionFailure,
      openFileLink,
      showLinkMenu,
    }),
    [
      copyCodeLabel,
      describeResolutionFailure,
      openFileLink,
      resolveFileLink,
      showLinkMenu,
      store,
      streaming,
    ],
  );

  return (
    <ChatMarkdownContext.Provider value={actions}>
      <ReactMarkdown
        remarkPlugins={MARKDOWN_REMARK_PLUGINS}
        components={MARKDOWN_COMPONENTS}
        urlTransform={keepUrl}
      >
        {content}
      </ReactMarkdown>
      {menu ? (
        <FloatingContextMenu
          anchor={menu.anchor}
          items={menu.items}
          onClose={closeMenu}
        />
      ) : null}
    </ChatMarkdownContext.Provider>
  );
};

/**
 * Context menu of a file link: open in GyShell or with the default app, show in
 * the OS file manager (files on this computer) or the Files panel, copy path.
 */
const buildCopyPathItem = (
  store: AppStore,
  path: string,
): FloatingContextMenuItem => ({
  kind: "action",
  id: "copy-path",
  label: store.i18n.t.fileOpen.copyPath,
  icon: Link,
  onSelect: () => void copyTextToClipboard(path),
});

const buildFileLinkMenuItems = (
  store: AppStore,
  link: ChatFileLinkTarget,
  resolution: ChatFileTargetResolution,
): FloatingContextMenuItem[] => {
  const t = store.i18n.t;
  const copyPath = buildCopyPathItem(
    store,
    resolution.ok ? resolution.path : link.path,
  );
  // a file found nowhere has nothing to open (opening it could ask to drop unsaved edits)
  if (!resolution.ok || !resolution.exists) return [copyPath];

  const target: FileOpenTarget = {
    terminalId: resolution.terminalId,
    path: resolution.path,
    isDirectory: resolution.isDirectory,
    size: resolution.size,
    line: link.line,
  };
  const isLocal =
    store.terminalTabs.find((tab) => tab.id === resolution.terminalId)?.config
      ?.type === "local";
  const items: FloatingContextMenuItem[] = [
    {
      kind: "action",
      id: "open-internal",
      label: resolution.isDirectory
        ? t.fileOpen.showInFilesPanel
        : t.fileOpen.openInGyShell,
      icon: resolution.isDirectory ? PanelsTopLeft : FileText,
      onSelect: () =>
        void openFileTargetWithFeedback(store, target, { mode: "internal" }),
    },
  ];
  // a remote folder cannot be handed to a local app
  if (isLocal || !resolution.isDirectory) {
    items.push({
      kind: "action",
      id: "open-system",
      label: t.fileOpen.openWithDefaultApp,
      icon: ExternalLink,
      onSelect: () =>
        void openFileTargetWithFeedback(store, target, { mode: "system" }),
    });
  }
  if (isLocal) {
    items.push({
      kind: "action",
      id: "reveal-os",
      label: t.fileOpen[revealInFileManagerLabelKey()],
      icon: FolderOpen,
      onSelect: () =>
        void store.revealFileInOS(target).then((outcome) => {
          if (!outcome.ok) window.alert(outcome.message);
        }),
    });
  }
  if (!resolution.isDirectory) {
    items.push({
      kind: "action",
      id: "reveal-panel",
      label: t.fileOpen.showInFilesPanel,
      icon: PanelsTopLeft,
      onSelect: () => {
        const outcome = store.revealInFileSystemPanel(
          resolution.terminalId,
          parentDirectoryOfPath(resolution.path),
          resolution.path,
        );
        if (!outcome.ok) window.alert(outcome.message);
      },
    });
  }
  items.push({ kind: "separator", id: "separator" }, copyPath);
  return items;
};
