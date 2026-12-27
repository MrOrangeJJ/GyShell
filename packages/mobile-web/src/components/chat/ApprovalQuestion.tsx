import React from "react";
import {
  isLineEndKey,
  revealHiddenCharacters,
  splitTerminalInput,
} from "@gyshell/shared";
import { useMobileI18n } from "../../i18n/provider";
import type { ChatMessage } from "../../types";

export interface ApprovalActions {
  onAskDecision: (
    message: ChatMessage,
    decision: "allow" | "deny",
  ) => Promise<void>;
  /** Puts all of a message that arrived cut in its place; false when it cannot be loaded. */
  onLoadWhole: (message: ChatMessage) => Promise<boolean>;
}

/** Input for a terminal as it will arrive: keys as keys, each line on its own. */
const TerminalInputText: React.FC<{ input: string }> = ({ input }) => {
  const { t } = useMobileI18n();
  return (
    <>
      {splitTerminalInput(input).map((part, index, parts) => {
        if ("text" in part) {
          return (
            <React.Fragment key={index}>
              {revealHiddenCharacters(part.text)}
            </React.Fragment>
          );
        }
        const name = t.approval.keyNames[part.key] ?? part.key;
        return (
          <React.Fragment key={index}>
            <kbd className="terminal-key" role="img" aria-label={t.approval.key(name)}>
              {isLineEndKey(part.key) ? `⏎ ${name}` : name}
            </kbd>
            {isLineEndKey(part.key) && index < parts.length - 1 ? "\n" : null}
          </React.Fragment>
        );
      })}
    </>
  );
};

/**
 * What the agent asks to run, as it will run, and the answer. Nothing can be allowed before all of it is here: a long
 * command arrives cut, with its middle missing. All of it stands above the buttons, so the way to them leads past it.
 */
export const ApprovalQuestion: React.FC<
  ApprovalActions & { message: ChatMessage }
> = ({ message, onAskDecision, onLoadWhole }) => {
  const { t } = useMobileI18n();
  const { decision, intent, toolName, tabName } = message.metadata || {};
  const isCut = message.deferredPayload?.fields.includes("content") === true;
  const [loadFailed, setLoadFailed] = React.useState(false);
  const [isAnswering, setIsAnswering] = React.useState(false);

  const loadWhole = async (): Promise<void> => {
    setLoadFailed(false);
    if (!(await onLoadWhole(message))) setLoadFailed(true);
  };
  const answer = async (value: "allow" | "deny"): Promise<void> => {
    setIsAnswering(true);
    await onAskDecision(message, value);
    setIsAnswering(false);
  };
  React.useEffect(() => {
    if (isCut && !decision) void loadWhole();
  }, [isCut, decision, message.id]);

  const characters = message.content.length;
  return (
    <>
      <pre className="approval-command" aria-label={t.approval.whatRuns}>
        {toolName === "write_stdin" ? (
          <TerminalInputText input={message.content} />
        ) : (
          revealHiddenCharacters(message.content)
        )}
      </pre>
      {decision ? null : isCut ? (
        <p className="approval-note" role="status">
          {loadFailed ? t.approval.loadFailed : t.approval.loading}
          {loadFailed ? (
            <button type="button" onClick={() => void loadWhole()}>
              {t.approval.retry}
            </button>
          ) : null}
        </p>
      ) : characters > LONG_COMMAND ? (
        <p className="approval-note">{t.approval.length(characters)}</p>
      ) : null}
      {tabName ? <p className="decision-intent">{t.approval.onTab(tabName)}</p> : null}
      {intent ? (
        <p className="decision-intent">{t.format.claimedIntent(revealHiddenCharacters(intent))}</p>
      ) : null}
      {decision ? (
        <p className="decision-result">
          {decision === "unanswered"
            ? t.approval.unanswered
            : t.common.decision(decision)}
        </p>
      ) : (
        <div className="decision-actions">
          <button
            type="button"
            className="accent-btn"
            disabled={isCut || isAnswering}
            onClick={() => void answer("allow")}
          >
            {t.common.allow}
          </button>
          <button
            type="button"
            className="danger-btn"
            disabled={isAnswering}
            onClick={() => void answer("deny")}
          >
            {t.common.deny}
          </button>
        </div>
      )}
    </>
  );
};

/** About a phone screen of text: from here on the start is out of sight at the buttons. */
const LONG_COMMAND = 600;
