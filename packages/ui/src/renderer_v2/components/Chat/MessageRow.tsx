import React from "react";
import { observer } from "mobx-react-lite";
import { Check, Copy, CornerUpLeft, GitBranch } from "lucide-react";
import ReactMarkdown, { type Components, type ExtraProps } from "react-markdown";
import remarkGfm from "remark-gfm";
import type { AppStore } from "../../stores/AppStore";
import type { ChatMessage } from "../../stores/ChatStore";
import { renderMentionContent } from "../../lib/MentionParser";
import {
  CommandBanner,
  ToolCallBanner,
  FileEditBanner,
  SubToolBanner,
  ReasoningBanner,
  CompactionBanner,
  AskBanner,
  AlertBanner,
  SeamlessToolGroupBanner,
} from "./ChatBanner";
import type { ChatBannerUiState } from "./chatBannerUiState";
import {
  copyTextToClipboard,
  useCopyFeedback,
} from "../Common/useCopyFeedback";

interface MessageRowProps {
  store: AppStore;
  sessionId: string;
  messageId: string;
  onAskDecision: (messageId: string, decision: "allow" | "deny") => void;
  onRollback: (msg: ChatMessage) => void;
  onBranch: (msg: ChatMessage) => void;
  askLabels: { allow: string; deny: string; allowed: string; denied: string };
  isThinking: boolean;
  mergeWithPreviousAssistant?: boolean;
  showAssistantRoleLabel?: boolean;
  showAssistantGroupCopy?: boolean;
  assistantGroupMessageIds?: string[];
  assistantGroupBranchMessageId?: string | null;
  assistantGroupBranchBlockedByRunningCommand?: boolean;
  // Seamless mode: when set, render a grouped tool-activity banner
  seamlessGroupMessageIds?: string[];
  bannerUiState?: ChatBannerUiState;
  onBannerUiStateChange?: (patch: Partial<ChatBannerUiState>) => void;
  isSearchMatch?: boolean;
  isActiveSearchMatch?: boolean;
}

const extractNodeText = (node: React.ReactNode): string => {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (!node) return "";
  if (Array.isArray(node))
    return node.map((item) => extractNodeText(item)).join("");
  if (React.isValidElement(node)) return extractNodeText(node.props.children);
  return "";
};

const isCompletedWhitespaceAssistantText = (message: ChatMessage): boolean =>
  message.role === "assistant" &&
  message.type === "text" &&
  message.streaming !== true &&
  !/\S/.test(String(message.content || ""));

const CodeCopyLabelContext = React.createContext("Copy code");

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
  const label = React.useContext(CodeCopyLabelContext);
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
          title={label}
          aria-label={label}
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

const MarkdownLink: React.FC<
  React.ComponentPropsWithoutRef<"a"> & ExtraProps
> = ({ node: _node, ...props }) => (
  <a {...props} target="_blank" rel="noopener noreferrer" />
);

const MARKDOWN_REMARK_PLUGINS = [remarkGfm];
const MARKDOWN_COMPONENTS: Components = {
  pre: MarkdownCodeBlock,
  a: MarkdownLink,
};

export const MessageRow: React.FC<MessageRowProps> = observer(
  ({
    store,
    sessionId,
    messageId,
    onAskDecision,
    onRollback,
    onBranch,
    askLabels,
    isThinking,
    mergeWithPreviousAssistant = false,
    showAssistantRoleLabel = false,
    showAssistantGroupCopy = false,
    assistantGroupMessageIds = [],
    assistantGroupBranchMessageId = null,
    assistantGroupBranchBlockedByRunningCommand = false,
    seamlessGroupMessageIds,
    bannerUiState,
    onBannerUiStateChange,
    isSearchMatch = false,
    isActiveSearchMatch = false,
  }) => {
    const session = store.chat.getSessionById(sessionId);
    const msg = session?.messagesById.get(messageId);

    const { copiedKey, markCopied } = useCopyFeedback();

    const normalizedAssistantGroupMessageIds = assistantGroupMessageIds.filter(
      (id) => typeof id === "string" && id.length > 0,
    );
    const groupCopyKey =
      normalizedAssistantGroupMessageIds.length > 0
        ? `assistant-group:${normalizedAssistantGroupMessageIds.join(":")}`
        : "";
    // The render model decides when a turn's output has ended; row-level
    // streaming flags never hide the controls of a finished turn.
    const shouldShowGroupCopy =
      showAssistantGroupCopy && normalizedAssistantGroupMessageIds.length > 0;
    const deferredAutoLoadIds = (() => {
      if (!session || session.geometryLoaded) return [];
      if (seamlessGroupMessageIds && seamlessGroupMessageIds.length > 0) {
        const tailId = seamlessGroupMessageIds[seamlessGroupMessageIds.length - 1];
        const tail = tailId ? session.messagesById.get(tailId) : undefined;
        return tail?.deferredPayload?.fields.length ? [tail.id] : [];
      }
      return msg?.deferredPayload?.fields.length ? [msg.id] : [];
    })();
    const deferredAutoLoadKey = deferredAutoLoadIds.join(":");
    const requestFullMessages = React.useCallback(
      (messageIds: string[]) =>
        store.chat.loadFullMessages(sessionId, messageIds),
      [sessionId, store.chat],
    );

    React.useEffect(() => {
      if (!deferredAutoLoadKey) return;
      void requestFullMessages(deferredAutoLoadIds)
        .catch((error) => {
          console.warn("Failed to load deferred chat payload:", error);
        });
    }, [deferredAutoLoadKey, requestFullMessages]);

    const copyConnectedAssistantRun = React.useCallback(async () => {
      if (!shouldShowGroupCopy) return;
      const formatted = await window.gyshell.agent.formatMessagesMarkdown(
        sessionId,
        normalizedAssistantGroupMessageIds,
      );
      const payload = String(formatted || "").trim();
      if (!payload) return;
      await navigator.clipboard.writeText(payload);
      markCopied(groupCopyKey);
    }, [
      groupCopyKey,
      markCopied,
      normalizedAssistantGroupMessageIds,
      sessionId,
      shouldShowGroupCopy,
    ]);

    if (!session) return null;
    const turnActionLabels = store.i18n.t.chat.turnActions;
    // Historical rows may start from a bounded projection. Render that
    // projection immediately; the store hydrates deferred fields in the
    // background so a long history never turns into a blank-row/reflow loop.

    const assistantGroupBranchMessage = assistantGroupBranchMessageId
      ? session.messagesById.get(assistantGroupBranchMessageId)
      : null;
    const branchMessage =
      shouldShowGroupCopy &&
      assistantGroupBranchMessage &&
      assistantGroupBranchMessage.role !== "system" &&
      assistantGroupBranchMessage.backendMessageId
        ? assistantGroupBranchMessage
        : null;
    // The backend branches only an idle chat, through a prefix without a
    // running command. Otherwise the button stays in place, focusable
    // (aria-disabled, not disabled), keeps its name and explains why it is
    // unavailable.
    const branchUnavailableReason = isThinking
      ? turnActionLabels.branchWhileRunning
      : assistantGroupBranchBlockedByRunningCommand
        ? turnActionLabels.branchWhileCommandRuns
        : null;
    const branchUnavailable = branchUnavailableReason !== null;

    // Shared copy/branch controls rendered at the tail of an assistant turn.
    // Kept as a single element so both classic rows and seamless tool groups
    // surface identical actions.
    const assistantGroupActions = shouldShowGroupCopy ? (
      <div className="message-assistant-group-actions">
        <button
          type="button"
          className="message-copy-btn message-assistant-copy-btn"
          title={turnActionLabels.copy}
          aria-label={turnActionLabels.copy}
          onClick={() => {
            void copyConnectedAssistantRun();
          }}
        >
          {copiedKey === groupCopyKey ? <Check size={12} /> : <Copy size={12} />}
        </button>
        {branchMessage && (
          <button
            type="button"
            className="message-copy-btn message-assistant-branch-btn"
            title={branchUnavailableReason ?? turnActionLabels.branch}
            aria-label={turnActionLabels.branch}
            aria-description={branchUnavailableReason ?? undefined}
            aria-disabled={branchUnavailable || undefined}
            onClick={() => {
              if (!branchUnavailable) onBranch(branchMessage);
            }}
          >
            <GitBranch size={12} />
          </button>
        )}
      </div>
    ) : null;

    // Seamless mode: render a grouped tool-activity banner for multiple messages
    if (seamlessGroupMessageIds && seamlessGroupMessageIds.length > 0) {
      const groupMessages = seamlessGroupMessageIds
        .map((id) => session.messagesById.get(id))
        .filter((m): m is ChatMessage => !!m);
      if (groupMessages.length === 0) return null;
      return (
        <div
          className={`message-row-container role-assistant${mergeWithPreviousAssistant ? " is-group-continuation" : ""}${isSearchMatch ? " is-search-match" : ""}${isActiveSearchMatch ? " is-search-active" : ""}`}
        >
          {showAssistantRoleLabel && (
            <div className="message-role-label assistant">ASSISTANT</div>
          )}
          <SeamlessToolGroupBanner
            messages={groupMessages}
            expanded={bannerUiState?.expanded}
            onExpandedChange={(expanded) =>
              onBannerUiStateChange?.({ expanded })
            }
            expandedStepIds={bannerUiState?.expandedStepIds}
            onExpandedStepIdsChange={(expandedStepIds) =>
              onBannerUiStateChange?.({ expandedStepIds })
            }
            expandedDetailIds={bannerUiState?.expandedDetailIds}
            onExpandedDetailIdsChange={(expandedDetailIds) =>
              onBannerUiStateChange?.({ expandedDetailIds })
            }
            onRequestFullMessages={requestFullMessages}
          />
          {assistantGroupActions}
        </div>
      );
    }

    if (!msg) return null;
    if (msg.type === "compaction_boundary") {
      return (
        <div
          className={`message-row-container role-compaction-boundary${isSearchMatch ? " is-search-match" : ""}${isActiveSearchMatch ? " is-search-active" : ""}`}
          role="separator"
          aria-label="Context compacted"
          title="Older context was compacted above this point."
        >
          <div className="compaction-boundary-marker">
            <span className="compaction-boundary-line" />
            <span className="compaction-boundary-label">[CTX COMPACTED]</span>
            <span className="compaction-boundary-line" />
          </div>
        </div>
      );
    }
    const isUser = msg.role === "user";

    // Logic: If this is an 'alert' (retry hint), only show it if it's the absolute last message in the session
    // We check messageIds to see if this ID is the very last one.
    const isLastMessage =
      session.messageIds[session.messageIds.length - 1] === messageId;
    const isRetryHint =
      msg.type === "alert" && msg.metadata?.subToolLevel === "info";

    if (isRetryHint && !isLastMessage) {
      return null;
    }
    if (
      (msg.type === "reasoning" || msg.type === "compaction") &&
      !isLastMessage
    ) {
      return null;
    }

    // Handle special message types
    if (msg.type === "tokens_count") {
      return null;
    }
    if (isCompletedWhitespaceAssistantText(msg)) {
      return null;
    }
    const canRollback =
      isUser && !!msg.backendMessageId && !msg.streaming && !isThinking;

    const renderAssistantRow = (children: React.ReactNode) => (
      <div
        className={`message-row-container role-assistant${mergeWithPreviousAssistant ? " is-group-continuation" : ""}${isSearchMatch ? " is-search-match" : ""}${isActiveSearchMatch ? " is-search-active" : ""}`}
      >
        {showAssistantRoleLabel && (
          <div className="message-role-label assistant">ASSISTANT</div>
        )}
        {children}
        {assistantGroupActions}
      </div>
    );

    if (isUser) {
      const inputImages = msg.metadata?.inputImages || [];
      return (
        <div
          className={`message-row-container role-user${isSearchMatch ? " is-search-match" : ""}${isActiveSearchMatch ? " is-search-active" : ""}`}
        >
          <div className="message-role-label user">USER</div>
          <div className="message-user-row">
            <div className={`message-text ${msg.role}`}>
              <div className="plain-text">
                {renderMentionContent(msg.content)}
                {msg.streaming && <span className="cursor-blink" />}
              </div>
              {inputImages.length > 0 && (
                <div className="message-user-images">
                  {inputImages.map((image, index) => {
                    const src = String(image.previewDataUrl || "").trim();
                    return (
                      <div
                        key={`${image.attachmentId || "image"}-${index}`}
                        className="message-user-image-item"
                      >
                        {src ? (
                          <img src={src} alt="Attached image" loading="lazy" />
                        ) : (
                          <div className="message-user-image-missing">IMG</div>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
            <div className="message-user-actions">
              <button
                type="button"
                className="message-action-btn message-rollback-btn"
                aria-label="Rollback and re-edit"
                title="Rollback and re-edit"
                onClick={() => onRollback(msg)}
                disabled={!canRollback}
              >
                <CornerUpLeft size={14} />
              </button>
            </div>
          </div>
        </div>
      );
    }

    if (msg.type === "command") {
      return renderAssistantRow(
        <CommandBanner
          msg={msg}
          expanded={bannerUiState?.expanded}
          onExpandedChange={(expanded) => onBannerUiStateChange?.({ expanded })}
          isSkipping={bannerUiState?.isSkipping}
          onSkippingChange={(isSkipping) =>
            onBannerUiStateChange?.({ isSkipping })
          }
        />,
      );
    }
    if (msg.type === "tool_call") {
      return renderAssistantRow(
        <ToolCallBanner
          msg={msg}
          expanded={bannerUiState?.expanded}
          onExpandedChange={(expanded) => onBannerUiStateChange?.({ expanded })}
        />,
      );
    }
    if (msg.type === "file_edit") {
      return renderAssistantRow(
        <FileEditBanner
          msg={msg}
          expanded={bannerUiState?.expanded}
          onExpandedChange={(expanded) => onBannerUiStateChange?.({ expanded })}
        />,
      );
    }
    if (msg.type === "sub_tool") {
      return renderAssistantRow(
        <SubToolBanner
          msg={msg}
          expanded={bannerUiState?.expanded}
          onExpandedChange={(expanded) => onBannerUiStateChange?.({ expanded })}
        />,
      );
    }
    if (msg.type === "reasoning") {
      return renderAssistantRow(
        <ReasoningBanner
          msg={msg}
          expanded={bannerUiState?.expanded}
          onExpandedChange={(expanded) => onBannerUiStateChange?.({ expanded })}
        />,
      );
    }
    if (msg.type === "compaction") {
      return renderAssistantRow(<CompactionBanner msg={msg} />);
    }
    if (msg.type === "ask") {
      return renderAssistantRow(
        <AskBanner
          msg={msg}
          expanded={bannerUiState?.expanded}
          onExpandedChange={(expanded) => onBannerUiStateChange?.({ expanded })}
          onDecision={(id, decision) => onAskDecision(id, decision)}
          labels={askLabels}
        />,
      );
    }
    if (msg.type === "alert" || msg.type === "error") {
      return renderAssistantRow(
        <AlertBanner
          msg={msg}
          onRemove={() => store.chat.removeMessage(msg.id, sessionId)}
          showDetails={bannerUiState?.showDetails}
          onShowDetailsChange={(showDetails) =>
            onBannerUiStateChange?.({ showDetails })
          }
        />,
      );
    }

    return renderAssistantRow(
      <>
        <div className={`message-text ${msg.role}`}>
          <div
            className={
              msg.role === "assistant" ? "markdown-body" : "plain-text"
            }
          >
            {msg.role === "assistant" ? (
              <CodeCopyLabelContext.Provider value={turnActionLabels.copyCode}>
                <ReactMarkdown
                  remarkPlugins={MARKDOWN_REMARK_PLUGINS}
                  components={MARKDOWN_COMPONENTS}
                >
                  {msg.content}
                </ReactMarkdown>
              </CodeCopyLabelContext.Provider>
            ) : (
              msg.content
            )}
            {msg.streaming && <span className="cursor-blink" />}
          </div>
        </div>
      </>,
    );
  },
);
