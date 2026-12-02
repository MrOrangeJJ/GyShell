import React, {
  useEffect,
  useRef,
  useState,
  useLayoutEffect,
  useCallback,
} from "react";
import {
  Square,
  Plus,
  X,
  History,
  CornerDownLeft,
  Play,
  MoreVertical,
  GripVertical,
} from "lucide-react";
import { observer } from "mobx-react-lite";
import type { AppStore } from "../../stores/AppStore";
import type { ChatMessage } from "../../stores/ChatStore";
import { PanelFindBar } from "../Common/PanelFindBar";
import { ChatHistoryPanel } from "./ChatHistoryPanel";
import { ChatMessageList } from "./ChatMessageList";
import { ConfirmDialog } from "../Common/ConfirmDialog";
import { Select } from "../../platform/Select";
import {
  reasoningLevelLabel,
  type ChatCite,
  type ChatSearchHit,
  type ReasoningEffort,
} from "@gyshell/shared";
import {
  FloatingContextMenu,
  type FloatingContextMenuItem,
} from "../Common/FloatingContextMenu";
import { copyTextToClipboard } from "../Common/useCopyFeedback";
import { chatTranscriptOf, readChatCiteSelection } from "../../lib/chatCite";
import { ChatCiteContext, type ChatCiteActions } from "./chatCiteContext";
import {
  profileEffortControl,
  selectProfileEffort,
} from "../../lib/modelProfileModel";
import type { SelectHandle } from "../../platform/windows/WindowsSelect";
import { QueueManager } from "./Queue/QueueManager";
import { QueueModeSwitch } from "./Queue/QueueModeSwitch";
import { CompactPanelTabSelect } from "../Layout/CompactPanelTabSelect";
import { resolvePanelTabBarMode } from "../Layout/panelHeaderPresentation";
import type { QueueItem } from "../../stores/ChatQueueStore";
import { RichInput, type RichInputHandle } from "./RichInput";
import { SeamlessOverlayCard } from "./ChatBanner";
import { resolveFloatingMenuPlacement } from "../../lib/menuPlacement";
import { isLinux, isWindows } from "../../platform/platform";
import { resolveSeamlessOverlayMessages } from "./chatRenderModel";
import {
  CHAT_PANEL_SESSION_TITLE_CHAR_LIMIT,
  formatChatPanelSessionTitle,
} from "../../lib/sessionTitleDisplay";
import type { ComposerDraft, InputImageAttachment } from "../../lib/userInput";
import {
  cycleSearchIndex,
  isFindShortcutEvent,
} from "../../lib/textSearch";
import "./chat.scss";

import { createPortal } from "react-dom";

const TokenTooltip: React.FC<{
  mouseX: number;
  mouseY: number;
  content: string;
}> = ({ mouseX, mouseY, content }) => {
  const tooltipRef = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    const el = tooltipRef.current;
    if (!el) return;

    // 1. Get actual dimensions of the element
    const measured = el.getBoundingClientRect();
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const margin = 24; // Keep 24px distance from the window edge
    const gap = 12; // 12px distance from the mouse cursor

    let x = mouseX;
    let y = mouseY - gap;

    // 2. Horizontal boundary avoidance
    const halfWidth = measured.width / 2;
    if (x - halfWidth < margin) {
      x = margin + halfWidth;
    } else if (x + halfWidth > vw - margin) {
      x = vw - margin - halfWidth;
    }

    // 3. Vertical boundary avoidance and flipping
    let verticalTranslate = "-100%"; // Default above the mouse
    if (y - measured.height < margin) {
      y = mouseY + gap; // Insufficient space, flip to bottom
      verticalTranslate = "0";
      if (y + measured.height > vh - margin) {
        y = vh - margin - measured.height;
      }
    }

    // 4. Update DOM directly synchronously, bypassing React state update cycle to eliminate flickering
    el.style.left = `${x}px`;
    el.style.top = `${y}px`;
    el.style.transform = `translate(-50%, ${verticalTranslate})`;
    el.style.opacity = "1";
  }, [mouseX, mouseY, content]);

  return createPortal(
    <div
      ref={tooltipRef}
      className="token-tooltip"
      style={{
        position: "fixed",
        left: mouseX,
        top: mouseY,
        opacity: 0, // Initially transparent, waiting for calculation to complete
        pointerEvents: "none",
        zIndex: 10000,
      }}
    >
      {content}
    </div>,
    document.body,
  );
};

const CHAT_PANEL_FOCUS_BYPASS_SELECTOR = [
  "input",
  "textarea",
  "select",
  "button",
  "a[href]",
  "[contenteditable]",
  "[data-panel-find-input='true']",
  "[data-layout-panel-draggable='true']",
  "[data-layout-tab-draggable='true']",
  "[draggable='true']",
  "[role='button']",
  "[role='link']",
  "[role='menuitem']",
  '[tabindex]:not([tabindex="-1"])',
].join(", ");

const shouldFocusChatPanelRoot = (target: HTMLElement | null): boolean =>
  !target?.closest(CHAT_PANEL_FOCUS_BYPASS_SELECTOR);

const renderChatSessionStatusDot = (
  isSessionBusy: boolean,
): React.ReactNode =>
  isSessionBusy ? (
    <span className="chat-tab-runtime-state" title="running" />
  ) : null;

interface ChatPanelProps {
  store: AppStore;
  panelId: string;
  sessionIds: string[];
  activeSessionId: string | null;
  onSelectSession: (sessionId: string) => void;
  onRequestCloseTabs?: (tabIds: string[]) => void;
  onLayoutHeaderContextMenu?: (event: React.MouseEvent<HTMLElement>) => void;
}

export const ChatPanel: React.FC<ChatPanelProps> = observer(
  ({
    store,
    panelId,
    sessionIds,
    activeSessionId,
    onSelectSession,
    onRequestCloseTabs,
    onLayoutHeaderContextMenu,
  }) => {
    const panelRef = useRef<HTMLDivElement>(null);
    const richInputRef = useRef<RichInputHandle>(null);
    const profileSelectRef = useRef<SelectHandle>(null);
    const effortSelectRef = useRef<SelectHandle>(null);
    // the footer pills toggle their select on any click inside, so a mousedown there is not an outside click
    const profilePillRef = useRef<HTMLDivElement>(null);
    const effortPillRef = useRef<HTMLDivElement>(null);
    const [inputEmpty, setInputEmpty] = useState(true);

    const checkInputEmpty = useCallback((draft?: ComposerDraft) => {
      const current = draft ||
        richInputRef.current?.getDraft() || { text: "", images: [] };
      setInputEmpty(
        !(current.text.trim().length > 0 || current.images.length > 0),
      );
    }, []);
    const [showHistory, setShowHistory] = useState(false);
    // a failed branch or rollback of a session, shown while that session is active
    const [actionError, setActionError] = useState<{
      sessionId: string;
      message: string;
    } | null>(null);
    const [rollbackTarget, setRollbackTarget] = useState<ChatMessage | null>(
      null,
    );
    const [rollbackPending, setRollbackPending] = useState(false);
    const [queueEditTarget, setQueueEditTarget] = useState<QueueItem | null>(
      null,
    );
    const [mousePos, setMousePos] = useState<{ x: number; y: number } | null>(
      null,
    );
    const [showExportMenu, setShowExportMenu] = useState(false);
    const [overlayExpandedById, setOverlayExpandedById] = useState<
      Record<string, boolean>
    >({});
    const [overlayShowDetailsById, setOverlayShowDetailsById] = useState<
      Record<string, boolean>
    >({});
    const [findOpen, setFindOpen] = useState(false);
    const [searchQuery, setSearchQuery] = useState("");
    const [findResult, setFindResult] = useState<{
      sessionId: string;
      query: string;
      hits: ChatSearchHit[];
      totalMatches: number;
      index: number;
      navigation: number;
    } | null>(null);
    const [exportMenuStyle, setExportMenuStyle] = useState<
      React.CSSProperties | undefined
    >(undefined);
    const exportMenuButtonRef = useRef<HTMLButtonElement>(null);
    const exportMenuRef = useRef<HTMLDivElement>(null);
    const searchInputRef = useRef<HTMLInputElement | null>(null);
    // the context menu of the transcript, with what was selected when it opened
    const [transcriptMenu, setTranscriptMenu] = useState<{
      anchor: { x: number; y: number };
      selectionText: string;
      cite: ChatCite | null;
    } | null>(null);
    const t = store.i18n.t;
    const contextMenuId = React.useMemo(
      () => `chat-panel-${panelId}`,
      [panelId],
    );
    const panelRect = store.layout.getPanelRect(panelId);
    const tabBarMode = resolvePanelTabBarMode(
      "chat",
      panelRect?.width || 0,
      sessionIds.length,
      store.panelTabDisplayMode,
    );

    // Get active session
    const activeSession = store.chat.getSessionById(activeSessionId);
    const activeHeaderSession =
      activeSession || store.chat.getSessionById(sessionIds[0] || "");
    const normalizedSearchQuery = searchQuery.trim();
    // Never navigate with the previous query/session's answer during debounce.
    const currentFind =
      findResult?.sessionId === activeSessionId &&
      findResult?.query === normalizedSearchQuery
        ? findResult
        : null;
    const hitCount = currentFind?.hits.length ?? 0;
    const activeSearchMatch = currentFind?.hits[currentFind.index] ?? null;
    const searchCountByMessage = React.useMemo(() => {
      const counts = new Map<string, number>();
      for (const hit of currentFind?.hits ?? [])
        counts.set(hit.messageId, hit.occurrence + 1);
      return counts;
    }, [currentFind?.hits]);

    const isOverlayOpen = store.view !== "main";
    const isThinking = activeSession?.isThinking || false;
    const isQueueMode = activeSessionId
      ? store.chat.queue.isQueueMode(activeSessionId)
      : false;
    const queueItems = activeSessionId
      ? store.chat.queue.getQueue(activeSessionId)
      : [];
    const isQueueRunning = activeSessionId
      ? store.chat.queue.isRunning(activeSessionId)
      : false;
    const inputDisabled = !activeSessionId;
    const canQueueRun = isQueueMode && !isQueueRunning && queueItems.length > 0;
    const primaryDisabled = isQueueMode
      ? inputEmpty && !canQueueRun
      : inputEmpty;
    const latestTokens = store.chat.getLatestTokens(activeSessionId);
    const latestMaxTokens = store.chat.getLatestMaxTokens(activeSessionId);
    const askLabels = {
      allow: t.common.allow,
      deny: t.common.deny,
      allowed: t.common.allowed,
      denied: t.common.denied,
    };
    const exportMenuPlatformClassName = React.useMemo(() => {
      if (isWindows()) return "is-platform-windows";
      if (isLinux()) return "is-platform-linux";
      return "";
    }, []);

    // Auto-resize input - removed as RichInput handles its own size via contentEditable

    const normalizeInputImages = (
      images: Array<InputImageAttachment & { localFile?: File }>,
    ): InputImageAttachment[] =>
      images
        .map((item) => ({
          ...(item.attachmentId ? { attachmentId: item.attachmentId } : {}),
          ...(item.fileName ? { fileName: item.fileName } : {}),
          ...(item.mimeType ? { mimeType: item.mimeType } : {}),
          ...(typeof item.sizeBytes === "number"
            ? { sizeBytes: item.sizeBytes }
            : {}),
          ...(item.sha256 ? { sha256: item.sha256 } : {}),
          ...(item.previewDataUrl
            ? { previewDataUrl: item.previewDataUrl }
            : {}),
          ...(item.status ? { status: item.status } : {}),
          ...(item.localFile instanceof File
            ? { localFile: item.localFile }
            : {}),
        }))
        .filter(
          (item) =>
            !!String(item.attachmentId || "").trim() ||
            (item as any).localFile instanceof File,
        );

    const handleSendNormal = async (draft: ComposerDraft) => {
      if (!draft.text.trim() && draft.images.length === 0) return;
      if (!activeSessionId) return;
      const sent = await store.sendChatMessage(
        activeSessionId,
        {
          text: draft.text,
          ...(draft.images.length > 0
            ? { images: normalizeInputImages(draft.images) }
            : {}),
        },
        { mode: "normal" },
      );
      if (!sent) return;
      richInputRef.current?.clear();
      setInputEmpty(true);
    };

    const handleQueueAdd = (draft: ComposerDraft) => {
      if (!draft.text.trim() && draft.images.length === 0) return;
      if (!activeSessionId) return;
      store.chat.addQueueItem(
        activeSessionId,
        draft.text,
        normalizeInputImages(draft.images),
      );
      richInputRef.current?.clear();
      setInputEmpty(true);
    };

    const handleQueueRun = () => {
      if (!activeSessionId) return;
      store.chat.startQueue(activeSessionId);
    };

    const handlePrimaryAction = async () => {
      const draft = richInputRef.current?.getDraft() || {
        text: "",
        images: [],
      };
      if (isQueueMode) {
        if (draft.text.trim() || draft.images.length > 0) {
          handleQueueAdd(draft);
        } else if (!isThinking && queueItems.length > 0 && !isQueueRunning) {
          handleQueueRun();
        }
        return;
      }
      if (draft.text.trim() || draft.images.length > 0) {
        await handleSendNormal(draft);
      }
    };

    const shouldShowInlinePrimaryWhileThinking = isThinking && !inputEmpty;
    const shouldShowPrimaryIdle = !isThinking;
    const shouldShowPrimary =
      shouldShowInlinePrimaryWhileThinking || shouldShowPrimaryIdle;
    const useQueueAddIcon = isQueueMode && !inputEmpty;
    const shouldShowStop = isThinking;
    const runtimeActionCount =
      (shouldShowPrimary ? 1 : 0) + (shouldShowStop ? 1 : 0);

    const computeExportMenuPosition = useCallback(() => {
      const button = exportMenuButtonRef.current;
      const menu = exportMenuRef.current;
      if (!button || !menu) return;
      const rect = button.getBoundingClientRect();
      const measured = menu.getBoundingClientRect();
      const placement = resolveFloatingMenuPlacement({
        anchorRect: {
          left: rect.left,
          top: rect.top,
          width: rect.width,
          height: rect.height,
        },
        menuWidth: Math.ceil(measured.width),
        menuHeight: Math.ceil(measured.height),
        viewportWidth: window.innerWidth,
        viewportHeight: window.innerHeight,
        margin: 8,
        gap: 2,
        preferredMaxHeight: 240,
      });
      setExportMenuStyle({
        position: "fixed",
        top: placement.top,
        left: placement.left,
        maxHeight: placement.maxHeight,
        maxWidth: placement.maxWidth,
      });
    }, []);

    const toggleExportMenu = (e: React.MouseEvent) => {
      e.stopPropagation();
      if (showExportMenu) {
        setShowExportMenu(false);
        return;
      }
      setShowExportMenu(true);
    };

    const handleHistoryExport = async (mode: "simple" | "detailed") => {
      if (!activeSessionId) return;
      try {
        await window.gyshell.agent.exportHistory(activeSessionId, mode);
      } catch (error) {
        console.error("Failed to export history:", error);
      } finally {
        setShowExportMenu(false);
      }
    };

    const handleCopySessionId = async () => {
      const sessionId = activeSession?.id || activeSessionId;
      if (!sessionId) {
        setShowExportMenu(false);
        return;
      }
      try {
        await navigator.clipboard.writeText(sessionId);
      } catch (error) {
        console.error("Failed to copy session ID:", error);
      } finally {
        setShowExportMenu(false);
      }
    };

    const stopCurrentRun = () => {
      if (activeSessionId) {
        store.chat.stopQueue(activeSessionId);
        window.gyshell.agent.stopTask(activeSessionId);
        // Optimistically stop thinking in UI
        store.chat.setThinking(false, activeSessionId);
      }
    };

    const renderPrimaryAction = () => (
      <button
        className="icon-btn-sm primary"
        onClick={() => {
          void handlePrimaryAction();
        }}
        disabled={shouldShowPrimaryIdle ? primaryDisabled : false}
      >
        {useQueueAddIcon ? (
          <Plus size={16} strokeWidth={2} />
        ) : isQueueMode ? (
          <Play size={16} strokeWidth={2} />
        ) : (
          <CornerDownLeft size={16} strokeWidth={2} />
        )}
      </button>
    );

    const renderStopAction = () => (
      <button className="icon-btn-sm danger" onClick={stopCurrentRun}>
        <Square size={16} fill="currentColor" />
      </button>
    );

    const isLayoutDragSource = store.layout.draggingPanelId === panelId;

    const profiles = store.settings?.models.profiles || [];
    const activeProfileId = store.settings?.models.activeProfileId;
    const lockedProfileId = activeSession?.lockedProfileId || null;
    const profileSelectorValue = lockedProfileId || activeProfileId || "";
    const profileSelectorDisabled = Boolean(
      activeSession?.isSessionBusy && lockedProfileId,
    );
    // effort switch: the shown profile's main effort, clamped to the main model; hidden when the main
    // model has no reasoning section, disabled exactly when the profile selector is; a change applies from the next run
    const shownProfile = profiles.find((p) => p.id === profileSelectorValue);
    const mainEffort = shownProfile
      ? profileEffortControl(
          shownProfile,
          store.settings?.models.items ?? [],
          "main",
        )
      : undefined;
    const effortTooltip =
      shownProfile?.kind === "global"
        ? t.chat.effortTooltips.global
        : t.chat.effortTooltips.composable;
    // the pill cuts a model's own (long) name of the level short: the hover text starts with the whole of it
    const effortName =
      mainEffort?.names &&
      Object.prototype.hasOwnProperty.call(mainEffort.names, mainEffort.value)
        ? mainEffort.names[mainEffort.value]
        : undefined;
    const effortTitle = effortName
      ? `${effortName}\n${effortTooltip}`
      : effortTooltip;

    const handleAskDecision = async (
      messageId: string,
      decision: "allow" | "deny",
    ) => {
      const sessionId = activeSession?.id;
      if (!sessionId) return;

      const msg = activeSession.messagesById.get(messageId);
      if (msg?.backendMessageId) {
        // 1. Immediately remove from UI for instant feedback
        store.chat.removeMessage(messageId, sessionId);
        // 2. Send decision using backendMessageId
        console.log(
          `[ChatPanel] Sending decision ${decision} for feedbackId=${msg.backendMessageId}`,
        );
        await window.gyshell.agent.replyMessage(msg.backendMessageId, {
          decision,
        });
      }
    };

    const handleRollbackConfirm = async () => {
      if (!rollbackTarget || !activeSession?.id || rollbackPending) return;
      const backendMessageId = rollbackTarget.backendMessageId;
      if (!backendMessageId) return;
      const sessionId = activeSession.id;
      setActionError(null);
      // the dialog stays open, its buttons disabled, until the rollback has run: no second run, no cancel midway
      setRollbackPending(true);
      try {
        // The draft comes back from the message as stored: a row still showing its bounded preview (or pruned
        // back to it) loads its full payload first, while the message still exists. A message that cannot be
        // restored whole (its cites included) is not rolled back.
        let draftSource =
          activeSession.messagesById.get(rollbackTarget.id) ?? rollbackTarget;
        if (draftSource.deferredPayload?.fields.length) {
          const [full] = await store.chat.loadFullMessages(sessionId, [
            draftSource.id,
          ]);
          if (!full || full.deferredPayload?.fields.length) {
            setActionError({ sessionId, message: t.chat.rollback.failed });
            return;
          }
          draftSource = full;
        }
        const result = await window.gyshell.agent.rollbackToMessage(
          sessionId,
          backendMessageId,
        );
        // a refused rollback (the history changed meanwhile, or the message is gone) cut nothing: keep the view
        if (!result?.ok) {
          setActionError({ sessionId, message: t.chat.rollback.failed });
          return;
        }
        store.chat.rollbackToMessage(sessionId, backendMessageId);
        richInputRef.current?.setDraft({
          text: draftSource.content || "",
          images: normalizeInputImages(
            (draftSource.metadata?.inputImages || []) as Array<
              InputImageAttachment & { localFile?: File }
            >,
          ),
        });
        setInputEmpty(false);
      } catch (error) {
        console.error("Failed to rollback message:", error);
        setActionError({ sessionId, message: t.chat.rollback.failed });
      } finally {
        setRollbackPending(false);
        setRollbackTarget(null);
      }
    };

    const handleBranchFromMessage = async (message: ChatMessage) => {
      if (!activeSession?.id || !message.backendMessageId) return;
      const sourceSessionId = activeSession.id;
      setActionError(null);
      try {
        const result = await store.chat.branchFromMessage(
          sourceSessionId,
          message.backendMessageId,
        );
        if (!result.sessionId) return;
        store.layout.attachTabToPanel("chat", result.sessionId, panelId);
        onSelectSession(result.sessionId);
      } catch (error) {
        console.error("Failed to branch chat session:", error);
        setActionError({
          sessionId: sourceSessionId,
          message: error instanceof Error ? error.message : String(error),
        });
      }
    };

    // A cite goes into this panel's composer, where its caret last was.
    const citeActions = React.useMemo<ChatCiteActions>(
      () => ({
        cite: (cite) => {
          richInputRef.current?.insertCite(cite);
        },
      }),
      [],
    );
    const closeTranscriptMenu = useCallback(() => setTranscriptMenu(null), []);
    // the menu acts on the chat it was opened over: another chat shown in the panel closes it
    useEffect(() => {
      setTranscriptMenu(null);
    }, [activeSessionId]);
    const copyLabel = t.fileOpen.copySelection;
    const citeLabel = t.chat.cite;
    const transcriptMenuItems = React.useMemo<FloatingContextMenuItem[]>(() => {
      if (!transcriptMenu) return [];
      const { selectionText, cite } = transcriptMenu;
      return [
        {
          kind: "action",
          id: "copy-selection",
          label: copyLabel,
          disabled: !selectionText.trim(),
          onSelect: () => void copyTextToClipboard(selectionText),
        },
        {
          kind: "action",
          id: "cite-selection",
          label: citeLabel,
          disabled: !cite || inputDisabled,
          onSelect: () => {
            if (cite) citeActions.cite(cite);
          },
        },
      ];
    }, [citeActions, citeLabel, copyLabel, inputDisabled, transcriptMenu]);

    const handleQueueEditRequest = (item: QueueItem) => {
      const currentDraft = richInputRef.current?.getDraft() || {
        text: "",
        images: [],
      };
      if (currentDraft.text.trim() || currentDraft.images.length > 0) {
        setQueueEditTarget(item);
        return;
      }
      if (!activeSessionId) return;
      store.chat.removeQueueItem(activeSessionId, item.id);
      richInputRef.current?.setDraft({
        text: item.content,
        images: item.images || [],
      });
      setInputEmpty(false);
    };

    const handleQueueEditConfirm = () => {
      if (!queueEditTarget || !activeSessionId) return;
      store.chat.removeQueueItem(activeSessionId, queueEditTarget.id);
      richInputRef.current?.setDraft({
        text: queueEditTarget.content,
        images: queueEditTarget.images || [],
      });
      setInputEmpty(false);
      setQueueEditTarget(null);
    };

    useLayoutEffect(() => {
      if (!showExportMenu) return;
      computeExportMenuPosition();
    }, [showExportMenu, computeExportMenuPosition]);

    useEffect(() => {
      if (!queueEditTarget) return;
      if (!queueItems.some((item) => item.id === queueEditTarget.id)) {
        setQueueEditTarget(null);
      }
    }, [queueEditTarget, queueItems]);

    useEffect(() => {
      const panelEl = panelRef.current;
      if (!panelEl) return;

      const getSelectionText = () => {
        // In rich input mode, we just use window selection
        return window.getSelection()?.toString() || "";
      };

      const handleContextMenu = (event: MouseEvent) => {
        const target = event.target as HTMLElement | null;
        // Links in replies show their own menu. This native listener runs
        // before React's, so the link cannot stop it from showing this one.
        if (
          target?.closest(".panel-header-minimal") ||
          target?.closest("[data-chat-link]")
        ) {
          return;
        }
        event.preventDefault();
        const selectionText = getSelectionText();
        // the transcript's own menu: copy or cite what is selected
        const transcript = chatTranscriptOf(target);
        if (transcript) {
          setTranscriptMenu({
            anchor: { x: event.clientX, y: event.clientY },
            selectionText,
            cite: readChatCiteSelection(transcript),
          });
          return;
        }
        window.gyshell.ui.showContextMenu({
          id: contextMenuId,
          canCopy: selectionText.trim().length > 0,
          canPaste: true,
        });
      };

      const onContextMenuAction = (data: {
        id: string;
        action: "copy" | "paste";
      }) => {
        if (data.id !== contextMenuId) return;
        if (data.action === "copy") {
          const selectionText = getSelectionText();
          if (selectionText) {
            navigator.clipboard.writeText(selectionText).catch(() => {
              // ignore
            });
          }
          return;
        }
        if (data.action === "paste") {
          navigator.clipboard
            .readText()
            .then((text) => {
              if (text) {
                // We don't have an easy way to insert into RichInput from here
                // but RichInput handles Ctrl+V itself. This is for context menu.
                // For now, we just append or ignore if not focused.
              }
            })
            .catch(() => {
              // ignore
            });
        }
      };

      panelEl.addEventListener("contextmenu", handleContextMenu);
      const removeContextMenuListener =
        window.gyshell.ui.onContextMenuAction(onContextMenuAction);
      return () => {
        panelEl.removeEventListener("contextmenu", handleContextMenu);
        removeContextMenuListener();
      };
    }, [contextMenuId]);

    useEffect(() => {
      if (!showExportMenu) return;

      const onDocMouseDown = (event: MouseEvent) => {
        const target = event.target as Node;
        if (exportMenuRef.current?.contains(target)) return;
        if (exportMenuButtonRef.current?.contains(target)) return;
        setShowExportMenu(false);
      };

      const onKeyDown = (event: KeyboardEvent) => {
        if (event.key === "Escape") {
          setShowExportMenu(false);
        }
      };

      const onReflow = () => computeExportMenuPosition();

      document.addEventListener("mousedown", onDocMouseDown);
      document.addEventListener("keydown", onKeyDown);
      window.addEventListener("resize", onReflow);
      window.addEventListener("scroll", onReflow, true);

      return () => {
        document.removeEventListener("mousedown", onDocMouseDown);
        document.removeEventListener("keydown", onKeyDown);
        window.removeEventListener("resize", onReflow);
        window.removeEventListener("scroll", onReflow, true);
      };
    }, [showExportMenu, computeExportMenuPosition]);

    // Refresh on edits/completed turns, without launching a full history scan
    // for every streamed token. Keep the selected occurrence when still present.
    const findRevision =
      normalizedSearchQuery && !isThinking ? activeSession?.uiRevision : undefined;
    useEffect(() => {
      let cancelled = false;
      if (!activeSessionId || !normalizedSearchQuery) return;
      const timer = window.setTimeout(() => {
        void store.chat
          .searchMessages(activeSessionId, normalizedSearchQuery)
          .then((result) => {
            if (cancelled) return;
            if (!result) {
              setFindResult(null);
              return;
            }
            setFindResult((previous) => {
              const selected =
                previous?.sessionId === activeSessionId &&
                previous.query === normalizedSearchQuery
                  ? previous.hits[previous.index]
                  : null;
              const index = selected
                ? result.matches.findIndex(
                    (hit) =>
                      hit.messageId === selected.messageId &&
                      hit.occurrence === selected.occurrence,
                  )
                : 0;
              return {
                sessionId: activeSessionId,
                query: normalizedSearchQuery,
                hits: result.matches,
                totalMatches: result.totalMatches,
                index: Math.max(0, index),
                navigation: previous?.navigation ?? 0,
              };
            });
          })
          .catch((error) => {
            if (cancelled) return;
            console.warn("Failed to search chat history:", error);
            setFindResult(null);
          });
      }, 150);
      return () => {
        cancelled = true;
        window.clearTimeout(timer);
      };
    }, [activeSessionId, findRevision, normalizedSearchQuery, store.chat]);

    const targetMessage =
      activeSearchMatch &&
      activeSession?.messagesById.get(activeSearchMatch.messageId);
    const targetNeedsBody =
      targetMessage?.deferredPayload?.fields.includes("content");
    useEffect(() => {
      if (!activeSessionId || !activeSearchMatch) return;
      const load = !targetMessage
        ? store.chat.loadMessagesAroundPosition(
            activeSessionId,
            activeSearchMatch.position,
            300,
          )
        : targetNeedsBody
          ? store.chat.loadFullMessages(activeSessionId, [
              activeSearchMatch.messageId,
            ])
          : null;
      void load?.catch((error) =>
        console.warn("Failed to load chat find target:", error),
      );
    }, [
      activeSearchMatch,
      targetMessage,
      targetNeedsBody,
      activeSessionId,
      store.chat,
    ]);

    const focusSearchInput = useCallback(() => {
      requestAnimationFrame(() => {
        searchInputRef.current?.focus();
        searchInputRef.current?.select();
      });
    }, []);

    const openFind = useCallback(() => {
      setFindOpen(true);
      focusSearchInput();
    }, [focusSearchInput]);

    const closeFind = useCallback(() => {
      setFindOpen(false);
      setSearchQuery("");
      setFindResult(null);
    }, []);

    const moveSearchResult = useCallback(
      (direction: "next" | "previous") => {
        if (!hitCount) return;
        setFindResult(
          (current) =>
            current && {
              ...current,
              index: cycleSearchIndex(
                current.index,
                current.hits.length,
                direction,
              ),
              navigation: current.navigation + 1,
            },
        );
      },
      [hitCount],
    );

    const handlePanelKeyDownCapture = useCallback(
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

    const handlePanelMouseDownCapture = useCallback(
      (event: React.MouseEvent<HTMLElement>) => {
        if (store.layout.tree.focusedPanelId !== panelId) {
          store.layout.setFocusedPanel(panelId);
        }

        const target = event.target as HTMLElement | null;
        if (!shouldFocusChatPanelRoot(target)) {
          return;
        }

        requestAnimationFrame(() => {
          panelRef.current?.focus({ preventScroll: true });
        });
      },
      [panelId, store.layout],
    );

    const handlePanelFocusCapture = useCallback(() => {
      if (store.layout.tree.focusedPanelId !== panelId) {
        store.layout.setFocusedPanel(panelId);
      }
    }, [panelId, store.layout]);

    return (
      <div
        className={`panel panel-chat${isLayoutDragSource ? " is-dragging-source" : ""}`}
        ref={panelRef}
        tabIndex={-1}
        onKeyDownCapture={handlePanelKeyDownCapture}
        onMouseDownCapture={handlePanelMouseDownCapture}
        onFocusCapture={handlePanelFocusCapture}
      >
        <div
          className="panel-header-minimal is-draggable"
          draggable
          data-layout-panel-draggable="true"
          data-layout-panel-id={panelId}
          data-layout-panel-kind="chat"
          onContextMenu={onLayoutHeaderContextMenu}
          title={t.chat.dragHint}
          aria-label={t.chat.dragHint}
        >
          <div className="panel-tab-drag-handle" aria-hidden="true">
            <GripVertical size={12} strokeWidth={2.4} />
          </div>
          {tabBarMode === "select" ? (
            <CompactPanelTabSelect
              className="chat-tabs-select"
              panelId={panelId}
              panelKind="chat"
              value={activeHeaderSession?.id || null}
              options={sessionIds
                .map((sessionId) => store.chat.getSessionById(sessionId))
                .filter(
                  (session): session is NonNullable<typeof session> =>
                    !!session,
                )
                .map((session) => ({
                  value: session.id,
                  label: formatChatPanelSessionTitle(session.title),
                  trailing: renderChatSessionStatusDot(session.isSessionBusy),
                  trailingMeasureKey: session.isSessionBusy ? "running" : "",
                  onClose: () => {
                    if (onRequestCloseTabs) {
                      onRequestCloseTabs([session.id]);
                      return;
                    }
                    store.chat.closeSession(session.id);
                  },
                  closeTitle: t.common.close,
                }))}
              onChange={onSelectSession}
              actions={
                activeHeaderSession ? (
                  <button
                    className="gyshell-compact-tab-select-action"
                    onClick={(event) => {
                      event.stopPropagation();
                      if (onRequestCloseTabs) {
                        onRequestCloseTabs([activeHeaderSession.id]);
                        return;
                      }
                      store.chat.closeSession(activeHeaderSession.id);
                    }}
                    title={t.common.close}
                  >
                    <X size={12} strokeWidth={2.2} />
                  </button>
                ) : null
              }
            />
          ) : (
            <div
              className="chat-tabs"
              data-layout-tab-bar="true"
              data-layout-tab-panel-id={panelId}
              data-layout-tab-kind="chat"
            >
              {sessionIds.map((sessionId, index) => {
                const session = store.chat.getSessionById(sessionId);
                if (!session) return null;
                return (
                  <div
                    key={session.id}
                    className={`chat-tab ${session.id === activeSessionId ? "active" : ""}`}
                    style={{
                      maxWidth: `${CHAT_PANEL_SESSION_TITLE_CHAR_LIMIT + 8}ch`,
                    }}
                    onClick={() => onSelectSession(session.id)}
                    draggable
                    data-layout-tab-draggable="true"
                    data-layout-tab-id={session.id}
                    data-layout-tab-kind="chat"
                    data-layout-tab-panel-id={panelId}
                    data-layout-tab-index={index}
                  >
                    <span className="chat-tab-title">
                      {formatChatPanelSessionTitle(session.title)}
                    </span>
                    {renderChatSessionStatusDot(session.isSessionBusy)}
                    <button
                      className="chat-tab-close"
                      onClick={(event) => {
                        event.stopPropagation();
                        if (onRequestCloseTabs) {
                          onRequestCloseTabs([session.id]);
                          return;
                        }
                        store.chat.closeSession(session.id);
                      }}
                    >
                      <X size={12} strokeWidth={2.2} />
                    </button>
                  </div>
                );
              })}
            </div>
          )}
          <div className="chat-tabs-actions">
            <button
              className="chat-tab-add"
              onClick={() => {
                const sessionId = store.chat.createSession("New Chat", {
                  activate: false,
                });
                store.layout.attachTabToPanel("chat", sessionId, panelId);
              }}
            >
              <Plus size={14} />
            </button>
            <button
              className="chat-tab-history"
              onClick={() => setShowHistory(true)}
            >
              <History size={14} />
            </button>
            <button
              ref={exportMenuButtonRef}
              className="chat-tab-history-menu"
              onClick={toggleExportMenu}
              title={t.chat.history.exportMenuTitle}
              aria-label={t.chat.history.exportMenuTitle}
              aria-haspopup="menu"
              aria-expanded={showExportMenu}
            >
              <MoreVertical size={14} />
            </button>
          </div>
        </div>

        {actionError?.sessionId === activeSessionId && (
          <div className="chat-branch-error" role="alert">
            <span>{actionError.message}</span>
            <button
              className="icon-btn-sm"
              title={t.common.close}
              aria-label={t.common.close}
              onClick={() => setActionError(null)}
            >
              <X size={14} />
            </button>
          </div>
        )}

        {showExportMenu &&
          createPortal(
            <div
              ref={exportMenuRef}
              className={
                exportMenuPlatformClassName
                  ? `win-select-menu chat-export-menu ${exportMenuPlatformClassName}`
                  : "win-select-menu chat-export-menu"
              }
              role="menu"
              style={exportMenuStyle}
            >
              <button
                type="button"
                className="win-select-option"
                role="menuitem"
                onClick={() => handleHistoryExport("simple")}
              >
                {t.chat.history.exportSimple}
              </button>
              <button
                type="button"
                className="win-select-option"
                role="menuitem"
                onClick={() => handleHistoryExport("detailed")}
              >
                {t.chat.history.exportDetailed}
              </button>
              <button
                type="button"
                className="win-select-option"
                role="menuitem"
                onClick={handleCopySessionId}
                disabled={!activeSessionId}
              >
                {t.chat.history.copySessionId}
              </button>
            </div>,
            document.body,
          )}

        {showHistory && (
          <ChatHistoryPanel
            store={store}
            onClose={() => setShowHistory(false)}
          />
        )}

        <ConfirmDialog
          open={!!rollbackTarget}
          title={t.chat.rollback.title}
          message={t.chat.rollback.message}
          confirmText={t.chat.rollback.confirm}
          cancelText={t.chat.rollback.cancel}
          danger
          loading={rollbackPending}
          onCancel={() => setRollbackTarget(null)}
          onConfirm={handleRollbackConfirm}
        />
        <ConfirmDialog
          open={!!queueEditTarget}
          title={t.chat.queue.editConfirmTitle}
          message={t.chat.queue.editConfirmMessage}
          confirmText={t.chat.queue.editConfirm}
          cancelText={t.chat.queue.editCancel}
          onCancel={() => setQueueEditTarget(null)}
          onConfirm={handleQueueEditConfirm}
        />

        {findOpen ? (
          <PanelFindBar
            inputRef={searchInputRef}
            value={searchQuery}
            placeholder={t.chat.searchPlaceholder}
            resultLabel={
              currentFind ? (hitCount
                ? t.common.findResults(currentFind.index + 1, currentFind.totalMatches)
                : t.common.findNoResults) : ""
            }
            resultTitle={currentFind && currentFind.totalMatches > hitCount ? t.common.findLimit(hitCount) : undefined}
            onChange={setSearchQuery}
            onPrevious={() => moveSearchResult("previous")}
            onNext={() => moveSearchResult("next")}
            onClose={closeFind}
            disableNavigation={!hitCount}
          />
        ) : null}

        <ChatCiteContext.Provider value={inputDisabled ? null : citeActions}>
          <ChatMessageList
            store={store}
            sessionId={activeSessionId}
            isThinking={isThinking}
            placeholder={t.chat.placeholder}
            askLabels={askLabels}
            onAskDecision={handleAskDecision}
            onRollback={(message) => setRollbackTarget(message)}
            onBranch={(message) => {
              void handleBranchFromMessage(message);
            }}
            searchTarget={activeSearchMatch}
            searchNavigation={currentFind?.navigation}
            searchQuery={currentFind?.query}
            searchCountByMessage={searchCountByMessage}
          />
        </ChatCiteContext.Provider>

        {transcriptMenu && (
          <FloatingContextMenu
            anchor={transcriptMenu.anchor}
            items={transcriptMenuItems}
            onClose={closeTranscriptMenu}
          />
        )}

        {store.chatDisplayMode === "seamless" &&
          (() => {
            if (!activeSession) return null;
            const overlayMessages =
              resolveSeamlessOverlayMessages(activeSession);
            if (overlayMessages.length === 0) return null;
            return (
              <div className="seamless-overlay">
                {overlayMessages.map((msg) => (
                  <SeamlessOverlayCard
                    key={msg.id}
                    msg={msg}
                    onAskDecision={handleAskDecision}
                    onRemove={() =>
                      store.chat.removeMessage(msg.id, activeSession.id)
                    }
                    askLabels={askLabels}
                    expanded={overlayExpandedById[msg.id]}
                    onExpandedChange={(v) =>
                      setOverlayExpandedById((prev) => ({
                        ...prev,
                        [msg.id]: v,
                      }))
                    }
                    showDetails={overlayShowDetailsById[msg.id]}
                    onShowDetailsChange={(v) =>
                      setOverlayShowDetailsById((prev) => ({
                        ...prev,
                        [msg.id]: v,
                      }))
                    }
                  />
                ))}
              </div>
            );
          })()}

        <div className="chat-input-area">
          {isQueueMode && activeSessionId && queueItems.length > 0 && (
            <div className="queue-area">
              <QueueManager
                items={queueItems}
                isRunning={isQueueRunning}
                onReorder={(fromIndex, toIndex) =>
                  store.chat.moveQueueItem(activeSessionId, fromIndex, toIndex)
                }
                onEdit={handleQueueEditRequest}
                editLabel={t.common.edit}
              />
            </div>
          )}
          <div className="input-container">
            <RichInput
              ref={richInputRef}
              store={store}
              placeholder={t.chat.placeholder}
              onSend={(draft) => {
                if (isQueueMode) {
                  handleQueueAdd(draft);
                  return;
                }
                void handleSendNormal(draft);
              }}
              onInput={(draft) => checkInputEmpty(draft)}
              disabled={inputDisabled}
            />

            <div className="input-footer">
              <div className="input-left-tools">
                <div
                  ref={profilePillRef}
                  className={`chat-profile-selector ${profileSelectorDisabled ? "is-disabled" : ""}`}
                  onClick={() => {
                    if (!profileSelectorDisabled) {
                      profileSelectRef.current?.toggle();
                    }
                  }}
                >
                  <span
                    className="profile-icon profile-icon-terminal"
                    aria-hidden="true"
                  >
                    ❯_
                  </span>
                  <Select
                    ref={profileSelectRef}
                    toggleArea={profilePillRef}
                    className="profile-dropdown"
                    ariaLabel={t.settings.profileActive}
                    value={profileSelectorValue}
                    options={profiles.map((p) => ({
                      value: p.id,
                      label: p.name,
                    }))}
                    disabled={profileSelectorDisabled}
                    onChange={(id) => store.setActiveProfile(id)}
                    // Keep the mac-style "text-only" look for this compact selector
                    hideArrow
                  />
                </div>
                {shownProfile && mainEffort && (
                  <div
                    ref={effortPillRef}
                    className={`chat-effort-selector ${profileSelectorDisabled ? "is-disabled" : ""}`}
                    title={effortTitle}
                    onClick={() => {
                      if (!profileSelectorDisabled) {
                        effortSelectRef.current?.toggle();
                      }
                    }}
                  >
                    <Select
                      ref={effortSelectRef}
                      toggleArea={effortPillRef}
                      className="profile-dropdown"
                      ariaLabel={t.settings.profileEffort}
                      value={mainEffort.value}
                      options={mainEffort.options.map((level) => ({
                        value: level,
                        label: reasoningLevelLabel(
                          mainEffort.names,
                          level,
                          t.chat.effortLevels,
                        ),
                      }))}
                      disabled={profileSelectorDisabled}
                      title={effortTitle}
                      onChange={(effort) => {
                        selectProfileEffort(
                          store,
                          shownProfile.id,
                          "main",
                          mainEffort,
                          effort as ReasoningEffort,
                        ).catch((error) =>
                          console.error("Failed to set the effort", error),
                        );
                      }}
                      hideArrow
                    />
                  </div>
                )}
              </div>
              <div className="input-actions">
                <div className="input-actions-static">
                  <QueueModeSwitch
                    enabled={isQueueMode}
                    disabled={!activeSessionId}
                    onToggle={() => {
                      if (activeSessionId) {
                        store.chat.setQueueMode(activeSessionId, !isQueueMode);
                      }
                    }}
                    labelOn={t.chat.queue.modeQueue}
                    labelOff={t.chat.queue.modeNormal}
                  />
                </div>
                <div className="input-actions-runtime">
                  {runtimeActionCount <= 1 ? (
                    <div className="runtime-buttons is-single">
                      {shouldShowPrimary
                        ? renderPrimaryAction()
                        : shouldShowStop
                          ? renderStopAction()
                          : null}
                    </div>
                  ) : (
                    <div className="runtime-buttons is-double">
                      {shouldShowPrimary ? renderPrimaryAction() : null}
                      {shouldShowStop ? renderStopAction() : null}
                    </div>
                  )}
                </div>
              </div>
            </div>

            {latestTokens > 0 && latestMaxTokens > 0 && (
              <div
                className="token-progress-bar"
                onMouseMove={(e) => setMousePos({ x: e.clientX, y: e.clientY })}
                onMouseLeave={() => setMousePos(null)}
              >
                <div
                  className="token-progress-fill"
                  style={{
                    width: `${Math.min(100, Math.round((latestTokens / latestMaxTokens) * 100))}%`,
                  }}
                />
              </div>
            )}
            {mousePos && !isOverlayOpen && (
              <TokenTooltip
                mouseX={mousePos.x}
                mouseY={mousePos.y}
                content={`${(latestTokens / 1000).toFixed(1)}k / ${(latestMaxTokens / 1000).toFixed(1)}k    ${Math.round((latestTokens / latestMaxTokens) * 100)}%`}
              />
            )}
          </div>
        </div>
      </div>
    );
  },
);
