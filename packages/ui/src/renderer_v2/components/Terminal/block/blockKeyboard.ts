import type { TerminalViewMode } from "../../../lib/ipcTypes";

/**
 * Keyboard handoff between the two terminal views. Pure and DOM-free so the
 * rules can be tested; XTermView and TerminalBlockView only apply them.
 *
 * Classic is the only view that takes input. The Block view is read-only:
 * the xterm under it is inert, so no key reaches a shell the user cannot
 * see. The view mode is shared by every terminal panel, so a switch moves the
 * keyboard only in the panel whose own control asked for it; other panels
 * (and chat, Settings) keep theirs. Inside the Block view the keyboard sits
 * on the stream, or on the view itself while a full-screen app shows through.
 * A drafted command takes the keyboard only while the user is still with its
 * terminal.
 */

/** Where the keyboard is, relative to one view: a Block view, or a whole
 *  terminal shell (both views and their footer). */
export type KeyboardFocusLocation =
  /** Nothing holds it: activeElement is null or <body> (its holder was removed). */
  | "none"
  /** The view's root or anything inside it. */
  | "view"
  /** Anywhere else: another panel, chat, Settings, a dialog. */
  | "elsewhere";

export const locateKeyboardFocus = <T>(
  active: T | null,
  body: T | null,
  view: { contains: (node: T) => boolean } | null,
): KeyboardFocusLocation => {
  if (active === null || active === body) return "none";
  return view?.contains(active) ? "view" : "elsewhere";
};

// ---------------------------------------------------------------------------
// Classic side (XTermView)
// ---------------------------------------------------------------------------

export interface TerminalInputHandoff {
  /** The xterm neither holds nor takes focus, keys, paste or pointer input. */
  inert: boolean;
  /** Drop the xterm's focus (entering the Block view). */
  blur: boolean;
  /** Give the prompt the keyboard (this panel asked to type in Classic). */
  focusPrompt: boolean;
  /** Whether a prompt-focus request is still pending afterwards. */
  promptFocusPending: boolean;
}

/**
 * What the xterm does when the view mode (or the runtime) changes. A prompt
 * focus request is made by this panel only (`showClassicView`) and consumed
 * by the first Classic render; an inactive tab consumes it without focusing.
 */
export const resolveTerminalInputHandoff = (input: {
  viewMode: TerminalViewMode;
  promptFocusPending: boolean;
  isActive: boolean;
}): TerminalInputHandoff =>
  input.viewMode === "block"
    ? {
        inert: true,
        blur: true,
        focusPrompt: false,
        promptFocusPending: input.promptFocusPending,
      }
    : {
        inert: false,
        blur: false,
        focusPrompt: input.promptFocusPending && input.isActive,
        promptFocusPending: false,
      };

/**
 * Where the keyboard goes when a drafted command is pasted at the prompt,
 * seconds after the request. The prompt takes it, back in Classic if the view
 * went back to Block meanwhile, only while the user is still with this
 * terminal: focus inside its shell, or nowhere (the draft popover closed on
 * submit). If they moved on (chat, another panel) or the tab is in the
 * background, the command is pasted without taking the keyboard, so keys
 * meant for the chat never go to the shell, and the view shared by every
 * panel does not change.
 */
export const resolveDraftResultFocus = (input: {
  viewMode: TerminalViewMode;
  isActive: boolean;
  /** Focus relative to this terminal's shell (Classic or Block view). */
  focus: KeyboardFocusLocation;
}): "show-classic" | "focus-prompt" | "stage-only" =>
  !input.isActive || input.focus === "elsewhere"
    ? "stage-only"
    : input.viewMode === "block"
      ? "show-classic"
      : "focus-prompt";

/** What `isEditableTarget` reads of an event target (an element, usually). */
interface EditableProbe {
  tagName?: string;
  isContentEditable?: boolean;
}

/** A text field or other editable element: its keys are its own. */
export const isEditableTarget = (
  target: EditableProbe | EventTarget | null | undefined,
): boolean => {
  const element = target as EditableProbe | null | undefined;
  if (!element) return false;
  return (
    element.isContentEditable === true ||
    element.tagName === "INPUT" ||
    element.tagName === "TEXTAREA" ||
    element.tagName === "SELECT"
  );
};

/**
 * The Command Draft shortcut works anywhere in the terminal, in both views
 * (the Block stream and headers are not editable), but not while typing in
 * one of its text fields, such as the command navigator's search: a
 * shortcut bound to a plain key must still type there. The xterm's own input
 * is a textarea, but it is the terminal itself.
 */
export const commandDraftShortcutApplies = (
  target: EditableProbe | EventTarget | null | undefined,
  terminalInput: unknown,
): boolean =>
  !isEditableTarget(target) || (target != null && target === terminalInput);

// ---------------------------------------------------------------------------
// Block side (TerminalBlockView)
// ---------------------------------------------------------------------------

export interface BlockKeyboardState {
  /** Last keyboard request of this panel that was acted on. */
  handledRequest: number;
  /** The screen last handed the keyboard (alternate or normal). */
  shownNative: boolean;
  /**
   * The keyboard is in this view. Kept when its focused element is removed
   * (no blur fires then), e.g. when the alternate screen comes or goes.
   */
  keyboardInside: boolean;
}

export const initialBlockKeyboardState = (
  keyboardRequest: number,
  native: boolean,
): BlockKeyboardState => ({
  handledRequest: keyboardRequest,
  shownNative: native,
  keyboardInside: false,
});

/** Focus entered the view, or left it (`inside` false) or moved within it. */
export const noteBlockKeyboardFocus = (
  state: BlockKeyboardState,
  inside: boolean,
): BlockKeyboardState =>
  state.keyboardInside === inside ? state : { ...state, keyboardInside: inside };

/** The element that takes the keyboard: the stream, or the view itself while
 *  a full-screen app shows through (there is no stream then). */
export type BlockKeyboardTarget = "stream" | "view";

/**
 * Runs whenever the view is shown or hidden, the alternate screen comes or
 * goes, or this panel asks for the keyboard (`keyboardRequest` bumped by its
 * own view switch or jump; each bump is acted on once).
 *
 * - A request takes the keyboard: the control that asked has just gone.
 * - A screen change moves the keyboard to the new screen's home, but only
 *   while this view holds it: focus is in the view (the reused root, which
 *   is no stop in the stream) or nowhere (its holder was removed).
 * - Otherwise focus stays where it is, in particular in another panel or
 *   the chat, which switched to Block view at the same time.
 */
export const resolveBlockKeyboardHandoff = (
  state: BlockKeyboardState,
  input: {
    /** The view is shown in the active tab. */
    listening: boolean;
    keyboardRequest: number;
    native: boolean;
    focus: KeyboardFocusLocation;
  },
): { state: BlockKeyboardState; target?: BlockKeyboardTarget } => {
  if (!input.listening) {
    return {
      state: { ...state, shownNative: input.native, keyboardInside: false },
    };
  }
  const requested = input.keyboardRequest !== state.handledRequest;
  const screenChanged = input.native !== state.shownNative;
  const holdsKeyboard =
    state.keyboardInside && (input.focus === "none" || input.focus === "view");
  const next: BlockKeyboardState = {
    ...state,
    handledRequest: input.keyboardRequest,
    shownNative: input.native,
  };
  if (!requested && !(screenChanged && holdsKeyboard)) return { state: next };
  return { state: next, target: input.native ? "view" : "stream" };
};

/**
 * A focus landing on the stream itself closes the open block only when it
 * comes from a press on empty stream space: not from a press inside a block
 * (reading or selecting its output), and not from code (`focusStream`).
 */
export const streamFocusReleasesBlock = (input: {
  onStreamItself: boolean;
  pressInBlock: boolean;
  byCode: boolean;
}): boolean => input.onStreamItself && !input.pressInBlock && !input.byCode;

/** A header focus opens its block, unless code put it there (a jump has
 *  already selected and placed the block). */
export const headerFocusInspects = (input: { byCode: boolean }): boolean =>
  !input.byCode;

/** The subset of a keyboard event the typing check reads. */
export interface TypingKeyEvent {
  key: string;
  ctrlKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
  metaKey: boolean;
  isComposing: boolean;
  getModifierState: (key: string) => boolean;
}

/** The platform's modifier conventions (the app's platform-* classes). */
export type KeyboardPlatform = "macos" | "windows" | "linux";

/**
 * A key that would type into a terminal (Space scrolls the stream; Meta
 * never types).
 * - macOS: Option types characters (`å`, `∂`, `@` on some layouts), so Alt
 *   alone counts; anything with Ctrl is a shortcut.
 * - Windows/Linux: AltGr characters (`@`, `{`, `\` on many layouts) arrive
 *   as Ctrl+Alt or report AltGraph and count; Ctrl or Alt alone is a
 *   shortcut.
 */
export const isTypingKey = (
  event: TypingKeyEvent,
  platform: KeyboardPlatform,
): boolean => {
  if (
    event.key.length !== 1 ||
    event.key === " " ||
    event.metaKey ||
    event.isComposing
  ) {
    return false;
  }
  if (platform === "macos") return !event.ctrlKey;
  const altGraph =
    event.getModifierState("AltGraph") || (event.ctrlKey && event.altKey);
  return altGraph || (!event.ctrlKey && !event.altKey);
};

/**
 * A key a terminal would take as input, so the read-only Block view answers
 * it with its hint: a typing key (`isTypingKey`), or one of the keys used to
 * answer a prompt or stop a program:
 * - Enter and Backspace (Shift allowed), except Enter on a button or link,
 *   which it activates;
 * - Ctrl+C (interrupt). On macOS copying is Cmd+C, so Ctrl+C always counts;
 *   on Windows and Linux Ctrl+C copies a selection, so it counts only when
 *   nothing is selected. Ctrl+Shift+C (copy in many terminals) never does.
 * Cmd/Meta combinations and keys during IME composition never count.
 */
export const isTerminalInputKey = (
  event: TypingKeyEvent,
  platform: KeyboardPlatform,
  context: {
    /** Text is selected in the page (Ctrl+C copies it on Windows/Linux). */
    hasSelection: boolean;
    /** The key went to a button or link (Enter activates it). */
    onControl: boolean;
  },
): boolean => {
  if (event.isComposing || event.metaKey) return false;
  if (isTypingKey(event, platform)) return true;
  if (event.key === "Enter" || event.key === "Backspace") {
    return (
      !event.ctrlKey &&
      !event.altKey &&
      !(event.key === "Enter" && context.onControl)
    );
  }
  if (event.key.toLowerCase() === "c" && event.ctrlKey) {
    if (event.altKey || event.shiftKey) return false;
    return platform === "macos" || !context.hasSelection;
  }
  return false;
};

// ---------------------------------------------------------------------------
// Read-only hint for screen readers
// ---------------------------------------------------------------------------

/** Typing announces the read-only hint at most this often. */
export const READ_ONLY_ANNOUNCEMENT_INTERVAL_MS = 4000;
/**
 * The live region is emptied this long after an announcement, well before
 * the next one may come, so each one is a fresh addition that is read out.
 */
export const READ_ONLY_ANNOUNCEMENT_CLEAR_MS = 1500;

export interface ReadOnlyAnnouncement {
  /** Bumped per announcement; keys the live-region text so a repeat of the
   *  same words is still a new addition. */
  id: number;
  /** When the last announcement was made (ms), for the throttle. */
  at: number;
  /** The live region shows announcement `id`. */
  shown: boolean;
}

export const INITIAL_READ_ONLY_ANNOUNCEMENT: ReadOnlyAnnouncement = {
  id: 0,
  at: -Infinity,
  shown: false,
};

export type ReadOnlyAnnouncementEvent =
  | { type: "typed"; now: number }
  /** The clear timer of announcement `id` fired. */
  | { type: "cleared"; id: number };

/**
 * Throttled announcements. Every accepted one gets a new id (so it is read
 * even if the region still shows the previous one), and only its own clear
 * timer hides it: a late timer of an older one never swallows a newer one.
 */
export const reduceReadOnlyAnnouncement = (
  state: ReadOnlyAnnouncement,
  event: ReadOnlyAnnouncementEvent,
): ReadOnlyAnnouncement => {
  switch (event.type) {
    case "typed":
      return event.now - state.at >= READ_ONLY_ANNOUNCEMENT_INTERVAL_MS
        ? { id: state.id + 1, at: event.now, shown: true }
        : state;
    case "cleared":
      return event.id === state.id && state.shown
        ? { ...state, shown: false }
        : state;
  }
};
