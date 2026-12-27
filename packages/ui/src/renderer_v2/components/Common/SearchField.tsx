import React from "react";
import clsx from "clsx";
import { Search, X } from "lucide-react";
import type { HighlightSegment } from "../../lib/textSearch";
import {
  createImeCompositionTracker,
  disposeImeCompositionTracker,
  isNativeImeKeyEvent,
  markImeCompositionEnd,
  markImeCompositionStart,
  shouldSuppressPostCompositionEnter,
} from "../../lib/imeComposition";
import "./searchField.scss";

interface SearchFieldProps {
  value: string;
  onChange: (value: string) => void;
  /** Names the field: its placeholder and its accessible name. */
  label: string;
  clearLabel: string;
  /** Said at its end while something is searched for, as how many were found. */
  status?: string;
  className?: string;
  inputRef?: React.RefObject<HTMLInputElement>;
  /** The list the field operates, for screen readers. */
  list?: { id: string; expanded: boolean; activeOptionId?: string };
  /** Keys pressed in the field. Those that belong to an input method (Enter and arrows while composing) are not reported. */
  onKeyDown?: (event: React.KeyboardEvent<HTMLInputElement>) => void;
  onFocus?: (event: React.FocusEvent<HTMLInputElement>) => void;
  onBlur?: (event: React.FocusEvent<HTMLInputElement>) => void;
}

/**
 * A field that filters what is below it. While an input method composes, the letters typed so far are not a word yet:
 * they are shown in the field, and the filter changes once the word is chosen.
 */
export const SearchField: React.FC<SearchFieldProps> = ({
  value,
  onChange,
  label,
  clearLabel,
  status,
  className,
  inputRef,
  list,
  onKeyDown,
  onFocus,
  onBlur,
}) => {
  const ownInputRef = React.useRef<HTMLInputElement>(null);
  const fieldRef = inputRef ?? ownInputRef;
  const compositionRef = React.useRef(createImeCompositionTracker());
  const [composed, setComposed] = React.useState<string | null>(null);

  React.useEffect(
    () => () => disposeImeCompositionTracker(compositionRef.current),
    [],
  );

  const text = composed ?? value;
  return (
    <div
      className={clsx("search-field", className)}
      title={label}
      onMouseDown={(event) => {
        // a press beside the letters is one in the field as well
        if (event.target === fieldRef.current) return;
        event.preventDefault();
        fieldRef.current?.focus();
      }}
    >
      <Search
        className="search-field-icon"
        size={12}
        strokeWidth={2}
        aria-hidden="true"
      />
      <input
        ref={fieldRef}
        type="text"
        className="search-field-input"
        value={text}
        placeholder={label}
        aria-label={label}
        spellCheck={false}
        autoComplete="off"
        {...(list
          ? {
              role: "combobox",
              "aria-autocomplete": "list" as const,
              "aria-haspopup": "listbox" as const,
              "aria-controls": list.id,
              "aria-expanded": list.expanded,
              "aria-activedescendant": list.activeOptionId,
            }
          : {})}
        onChange={(event) => {
          if (compositionRef.current.isComposing) {
            setComposed(event.target.value);
          } else {
            onChange(event.target.value);
          }
        }}
        onCompositionStart={() => {
          markImeCompositionStart(compositionRef.current);
          setComposed(value);
        }}
        onCompositionEnd={(event) => {
          markImeCompositionEnd(compositionRef.current);
          setComposed(null);
          onChange(event.currentTarget.value);
        }}
        onKeyDown={(event) => {
          if (compositionRef.current.isComposing || isNativeImeKeyEvent(event)) {
            // the key is the input method's, not the list's or a dialog's around it
            event.stopPropagation();
            return;
          }
          if (shouldSuppressPostCompositionEnter(compositionRef.current, event)) {
            event.preventDefault();
            event.stopPropagation();
            return;
          }
          onKeyDown?.(event);
        }}
        onFocus={onFocus}
        onBlur={onBlur}
      />
      {status ? <span className="search-field-status">{status}</span> : null}
      {text ? (
        <button
          type="button"
          className="search-field-clear"
          title={clearLabel}
          aria-label={clearLabel}
          onClick={() => {
            onChange("");
            fieldRef.current?.focus();
          }}
        >
          <X size={12} strokeWidth={2.2} />
        </button>
      ) : null}
    </div>
  );
};

/** Text with the found words marked. */
export const MarkedText: React.FC<{ segments: readonly HighlightSegment[] }> = ({
  segments,
}) => (
  <>
    {segments.map((segment, index) =>
      segment.match ? (
        <mark key={index} className="search-mark">
          {segment.text}
        </mark>
      ) : (
        segment.text
      ),
    )}
  </>
);
