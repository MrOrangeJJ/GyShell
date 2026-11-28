import React from "react";
import { SquareTerminal } from "lucide-react";
import type { ITheme, Terminal } from "@xterm/xterm";
import type { TerminalBlockLabels } from "./blockLabels";
import { BlockOutputRows } from "./BlockOutputRows";
import type { PendingTail } from "./blockPendingTail";

/**
 * The terminal's latest rows outside any block (blockPendingTail.ts), read-
 * only and live, with the way to answer them: the Classic view, where the
 * prompt takes the keyboard. Without rows only the action is shown.
 */
export const BlockLatestOutput: React.FC<{
  terminal: Terminal;
  tail?: PendingTail;
  theme: ITheme;
  /** Buffer revision: the rows are live. */
  version: number;
  labels: TerminalBlockLabels;
  /** Absent when there is nothing to answer (disconnected session). */
  onAnswer?: () => void;
}> = ({ terminal, tail, theme, version, labels, onAnswer }) => {
  const answer = onAnswer ? (
    <button type="button" className="terminal-block-answer" onClick={onAnswer}>
      <SquareTerminal size={12} aria-hidden="true" />
      <span>{labels.answerInClassic}</span>
    </button>
  ) : null;
  if (!tail) return answer;
  return (
    <section className="terminal-block-latest" aria-label={labels.latestOutput}>
      <div className="terminal-block-latest-head">
        <span className="terminal-block-latest-title">{labels.latestOutput}</span>
        {answer}
      </div>
      <pre className="terminal-block-output-text">
        <BlockOutputRows
          terminal={terminal}
          start={tail.start}
          end={tail.end}
          cols={terminal.cols}
          theme={theme}
          version={version}
        />
      </pre>
    </section>
  );
};
