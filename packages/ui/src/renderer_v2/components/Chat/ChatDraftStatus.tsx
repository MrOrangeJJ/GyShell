import React from "react";
import { observer } from "mobx-react-lite";
import { CircleAlert, LoaderCircle, X } from "lucide-react";
import type { ChatDraft } from "../../stores/ChatDraft";
import type { ChatDraftProblem } from "../../lib/ipcTypes";

interface ChatDraftStatusProps {
  draft: ChatDraft;
  dismissLabel: string;
  labels: {
    preparingImages: string;
    problem: {
      unreadable: (fileName: string, reason: string) => string;
      notStored: (fileName: string, reason: string) => string;
      leftBehind: (fileNames: string[]) => string;
    };
  };
}

const describe = (
  problem: ChatDraftProblem,
  labels: ChatDraftStatusProps["labels"]["problem"],
): string =>
  problem.kind === "leftBehind"
    ? labels.leftBehind(problem.fileNames)
    : labels[problem.kind](problem.fileName, problem.reason);

/** Above the composer: a message that waits for its images, and why one did not go. */
export const ChatDraftStatus: React.FC<ChatDraftStatusProps> = observer(
  ({ draft, dismissLabel, labels }) => (
    <>
      {draft.outgoing.some((message) => message.images.length > 0) ? (
        <div className="chat-draft-status" role="status">
          <LoaderCircle size={12} aria-hidden="true" />
          {labels.preparingImages}
        </div>
      ) : null}
      {draft.problem ? (
        <div className="chat-draft-status is-problem" role="alert">
          <CircleAlert size={13} aria-hidden="true" />
          <span>{describe(draft.problem, labels.problem)}</span>
          <button
            type="button"
            title={dismissLabel}
            aria-label={dismissLabel}
            onClick={() => draft.dismissProblem()}
          >
            <X size={12} aria-hidden="true" />
          </button>
        </div>
      ) : null}
    </>
  ),
);
