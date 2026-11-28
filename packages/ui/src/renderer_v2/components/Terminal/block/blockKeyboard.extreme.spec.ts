import assert from "node:assert/strict";
import {
  INITIAL_READ_ONLY_ANNOUNCEMENT,
  READ_ONLY_ANNOUNCEMENT_CLEAR_MS,
  READ_ONLY_ANNOUNCEMENT_INTERVAL_MS,
  commandDraftShortcutApplies,
  headerFocusInspects,
  initialBlockKeyboardState,
  isEditableTarget,
  isTerminalInputKey,
  isTypingKey,
  locateKeyboardFocus,
  noteBlockKeyboardFocus,
  reduceReadOnlyAnnouncement,
  resolveBlockKeyboardHandoff,
  resolveDraftResultFocus,
  resolveTerminalInputHandoff,
  streamFocusReleasesBlock,
  type BlockKeyboardState,
  type KeyboardFocusLocation,
  type ReadOnlyAnnouncement,
  type TypingKeyEvent,
} from "./blockKeyboard";

// ---------------------------------------------------------------------------
// Classic side: the xterm is inert in Block view; only the panel that asked
// gets the prompt's keyboard back in Classic.
// ---------------------------------------------------------------------------
{
  const block = resolveTerminalInputHandoff({
    viewMode: "block",
    promptFocusPending: false,
    isActive: true,
  });
  assert.deepEqual(block, {
    inert: true,
    blur: true,
    focusPrompt: false,
    promptFocusPending: false,
  });
  // Block never focuses the prompt and keeps a request for the Classic render.
  assert.equal(
    resolveTerminalInputHandoff({
      viewMode: "block",
      promptFocusPending: true,
      isActive: true,
    }).promptFocusPending,
    true,
  );
  // Classic: interactive; focus only when requested and the tab is visible.
  for (const isActive of [true, false]) {
    for (const promptFocusPending of [true, false]) {
      const classic = resolveTerminalInputHandoff({
        viewMode: "classic",
        promptFocusPending,
        isActive,
      });
      assert.equal(classic.inert, false);
      assert.equal(classic.blur, false);
      assert.equal(classic.focusPrompt, promptFocusPending && isActive);
      assert.equal(classic.promptFocusPending, false, "consumed once");
    }
  }

  // Two panels share the global view mode; only panel A's own control asked.
  const panels = [
    { name: "A", pending: true, focused: 0 },
    { name: "B", pending: false, focused: 0 },
  ];
  const render = (viewMode: "classic" | "block") => {
    for (const panel of panels) {
      const handoff = resolveTerminalInputHandoff({
        viewMode,
        promptFocusPending: panel.pending,
        isActive: true,
      });
      panel.pending = handoff.promptFocusPending;
      if (handoff.focusPrompt) panel.focused += 1;
    }
  };
  render("classic");
  render("classic"); // e.g. the runtime re-attaches: no second focus
  assert.deepEqual(
    panels.map(({ name, focused }) => [name, focused]),
    [
      ["A", 1],
      ["B", 0],
    ],
  );
}

// A drafted command is pasted at its prompt. The prompt takes the keyboard
// (back in Classic if needed) only while the user is still with this
// terminal: focus inside its shell, or nowhere (the popover closed).
for (const focus of ["none", "view"] as const) {
  assert.equal(
    resolveDraftResultFocus({ viewMode: "block", isActive: true, focus }),
    "show-classic",
    focus,
  );
  assert.equal(
    resolveDraftResultFocus({ viewMode: "classic", isActive: true, focus }),
    "focus-prompt",
    focus,
  );
}
// The user moved on (chat input, another panel): the command is pasted
// without taking the keyboard, which stays there, and the view shared by
// every panel does not change.
for (const viewMode of ["block", "classic"] as const) {
  assert.equal(
    resolveDraftResultFocus({ viewMode, isActive: true, focus: "elsewhere" }),
    "stage-only",
    viewMode,
  );
  // A background tab never takes the keyboard, wherever focus is.
  for (const focus of ["none", "view", "elsewhere"] as const) {
    assert.equal(
      resolveDraftResultFocus({ viewMode, isActive: false, focus }),
      "stage-only",
      `${viewMode} inactive ${focus}`,
    );
  }
}
// Located against the shell: the chat input is elsewhere, the prompt and the
// Block stream are inside.
{
  const body = { id: "body" };
  const prompt = { id: "xterm textarea" };
  const stream = { id: "block stream" };
  const chatInput = { id: "chat input" };
  const shell = { contains: (node: { id: string }) => node === prompt || node === stream };
  const located = (active: { id: string }) =>
    resolveDraftResultFocus({
      viewMode: "block",
      isActive: true,
      focus: locateKeyboardFocus(active, body, shell),
    });
  assert.equal(located(chatInput), "stage-only");
  assert.equal(located(stream), "show-classic");
  assert.equal(located(prompt), "show-classic");
  assert.equal(located(body), "show-classic");
}

// The Command Draft shortcut: anywhere in the terminal (prompt, Block stream
// and headers, footer buttons), never while typing in a text field such as
// the command navigator's search. A shortcut may be a plain key.
{
  const xtermInput = { tagName: "TEXTAREA" };
  const otherTextarea = { tagName: "TEXTAREA" };
  const searchInput = { tagName: "INPUT" };
  const select = { tagName: "SELECT" };
  const editable = { tagName: "DIV", isContentEditable: true };
  const stream = { tagName: "DIV", isContentEditable: false };
  const header = { tagName: "DIV" };
  const button = { tagName: "BUTTON" };
  for (const target of [searchInput, otherTextarea, select, editable]) {
    assert.equal(isEditableTarget(target), true, target.tagName);
    assert.equal(commandDraftShortcutApplies(target, xtermInput), false, target.tagName);
  }
  for (const target of [stream, header, button]) {
    assert.equal(isEditableTarget(target), false, target.tagName);
    assert.equal(commandDraftShortcutApplies(target, xtermInput), true, target.tagName);
  }
  assert.equal(isEditableTarget(xtermInput), true);
  assert.equal(commandDraftShortcutApplies(xtermInput, xtermInput), true, "the prompt");
  // No runtime yet: text fields still keep their keys.
  assert.equal(commandDraftShortcutApplies(searchInput, undefined), false);
  assert.equal(commandDraftShortcutApplies(null, undefined), true);
  assert.equal(isEditableTarget(null), false);
}

// ---------------------------------------------------------------------------
// Where the keyboard is, relative to one Block view.
// ---------------------------------------------------------------------------
{
  const body = { id: "body" };
  const root = { id: "view root" };
  const stream = { id: "stream" };
  const otherPanel = { id: "other panel stream" };
  const chat = { id: "chat input" };
  const view = {
    contains: (node: { id: string }) => node === root || node === stream,
  };
  assert.equal(locateKeyboardFocus(null, body, view), "none");
  assert.equal(locateKeyboardFocus(body, body, view), "none");
  assert.equal(locateKeyboardFocus(root, body, view), "view");
  assert.equal(locateKeyboardFocus(stream, body, view), "view");
  assert.equal(locateKeyboardFocus(otherPanel, body, view), "elsewhere");
  assert.equal(locateKeyboardFocus(chat, body, view), "elsewhere");
  assert.equal(locateKeyboardFocus(stream, body, null), "elsewhere");
}

// ---------------------------------------------------------------------------
// Block side: keyboard requests and the alternate screen.
// ---------------------------------------------------------------------------
const handoff = (
  state: BlockKeyboardState,
  input: Partial<{
    listening: boolean;
    keyboardRequest: number;
    native: boolean;
    focus: KeyboardFocusLocation;
  }>,
) =>
  resolveBlockKeyboardHandoff(state, {
    listening: true,
    keyboardRequest: state.handledRequest,
    native: state.shownNative,
    focus: "none",
    ...input,
  });

// Shown without a request (Settings, another window, a split panel's
// switch): focus is left alone, even when nothing holds it.
{
  const state = initialBlockKeyboardState(0, false);
  for (const focus of ["none", "view", "elsewhere"] as const) {
    assert.equal(handoff(state, { focus }).target, undefined, focus);
  }
}

// A request is acted on once and takes the keyboard wherever it was (the
// control that asked has just been removed).
{
  let state = initialBlockKeyboardState(3, false);
  const first = handoff(state, { keyboardRequest: 4, focus: "none" });
  assert.equal(first.target, "stream");
  assert.equal(first.state.handledRequest, 4);
  state = first.state;
  assert.equal(handoff(state, { focus: "none" }).target, undefined, "consumed");
  // While a full-screen app shows through, the view itself takes it.
  assert.equal(
    handoff(state, { keyboardRequest: 5, native: true }).target,
    "view",
  );
  // A request made while hidden (inactive tab) waits until shown.
  const hidden = handoff(state, { listening: false, keyboardRequest: 6 });
  assert.equal(hidden.target, undefined);
  assert.equal(hidden.state.handledRequest, 4);
  assert.equal(
    handoff(hidden.state, { keyboardRequest: 6 }).target,
    "stream",
  );
}

// Split layout: one global switch shows Block view in both panels; only the
// panel whose control asked (A) takes the keyboard, B leaves focus alone.
{
  const a = initialBlockKeyboardState(0, false);
  const b = initialBlockKeyboardState(0, false);
  assert.equal(handoff(a, { keyboardRequest: 1, focus: "none" }).target, "stream");
  assert.equal(handoff(b, { keyboardRequest: 0, focus: "none" }).target, undefined);
}

// The alternate screen comes or goes while this view holds the keyboard:
// it moves to the new screen's home, whether its holder was removed (focus
// on <body>) or the root is reused (focus still on it).
{
  const holding = noteBlockKeyboardFocus(initialBlockKeyboardState(0, false), true);
  for (const focus of ["none", "view"] as const) {
    assert.equal(handoff(holding, { native: true, focus }).target, "view", focus);
  }
  const holdingNative = noteBlockKeyboardFocus(
    initialBlockKeyboardState(0, true),
    true,
  );
  for (const focus of ["none", "view"] as const) {
    assert.equal(
      handoff(holdingNative, { native: false, focus }).target,
      "stream",
      focus,
    );
  }
  // Focus in another panel or the chat is never taken.
  assert.equal(handoff(holding, { native: true, focus: "elsewhere" }).target, undefined);
  assert.equal(
    handoff(holdingNative, { native: false, focus: "elsewhere" }).target,
    undefined,
  );
  // Never had the keyboard: a screen change takes nothing, even from <body>.
  const idle = initialBlockKeyboardState(0, false);
  assert.equal(handoff(idle, { native: true, focus: "none" }).target, undefined);
  // No screen change: nothing moves (an ordinary re-render).
  assert.equal(handoff(holding, { focus: "none" }).target, undefined);
}

// Hidden: the keyboard is not in the view, and a screen change that happened
// meanwhile is not acted on later.
{
  const holding = noteBlockKeyboardFocus(initialBlockKeyboardState(0, false), true);
  const hidden = handoff(holding, { listening: false, native: true });
  assert.equal(hidden.target, undefined);
  assert.equal(hidden.state.keyboardInside, false);
  assert.equal(hidden.state.shownNative, true);
  assert.equal(handoff(hidden.state, { native: true, focus: "none" }).target, undefined);
}

// Focus tracking returns the same object when nothing changes.
{
  const state = initialBlockKeyboardState(0, false);
  assert.equal(noteBlockKeyboardFocus(state, false), state);
  const inside = noteBlockKeyboardFocus(state, true);
  assert.equal(inside.keyboardInside, true);
  assert.equal(noteBlockKeyboardFocus(inside, true), inside);
}

// Exhaustive invariants over every input combination.
for (const listening of [true, false])
  for (const requested of [true, false])
    for (const shownNative of [true, false])
      for (const native of [true, false])
        for (const keyboardInside of [true, false])
          for (const focus of ["none", "view", "elsewhere"] as const) {
            const state: BlockKeyboardState = {
              handledRequest: 7,
              shownNative,
              keyboardInside,
            };
            const result = resolveBlockKeyboardHandoff(state, {
              listening,
              keyboardRequest: requested ? 8 : 7,
              native,
              focus,
            });
            const label = JSON.stringify({
              listening,
              requested,
              shownNative,
              native,
              keyboardInside,
              focus,
            });
            assert.equal(result.state.shownNative, native, label);
            if (!listening) {
              assert.equal(result.target, undefined, label);
              assert.equal(result.state.keyboardInside, false, label);
              continue;
            }
            assert.equal(result.state.handledRequest, requested ? 8 : 7, label);
            if (result.target) {
              assert.equal(result.target, native ? "view" : "stream", label);
            }
            if (focus === "elsewhere" && !requested) {
              assert.equal(result.target, undefined, `never steals: ${label}`);
            }
            if (requested) assert.ok(result.target, `request taken: ${label}`);
            if (!requested && shownNative === native) {
              assert.equal(result.target, undefined, `no cause: ${label}`);
            }
          }

// ---------------------------------------------------------------------------
// Focus by code is not a press: an open block stays open.
// ---------------------------------------------------------------------------
assert.equal(
  streamFocusReleasesBlock({ onStreamItself: true, pressInBlock: false, byCode: false }),
  true,
  "a press on empty stream space closes the open block",
);
assert.equal(
  streamFocusReleasesBlock({ onStreamItself: true, pressInBlock: false, byCode: true }),
  false,
  "focusStream() keeps it open",
);
assert.equal(
  streamFocusReleasesBlock({ onStreamItself: true, pressInBlock: true, byCode: false }),
  false,
  "reading or selecting output keeps it open",
);
assert.equal(
  streamFocusReleasesBlock({ onStreamItself: false, pressInBlock: false, byCode: false }),
  false,
  "focus inside a block (a header, a button) is not the stream",
);
assert.equal(headerFocusInspects({ byCode: false }), true);
assert.equal(headerFocusInspects({ byCode: true }), false, "a jump placed it already");

// ---------------------------------------------------------------------------
// Typing keys.
// ---------------------------------------------------------------------------
const key = (
  value: string,
  modifiers: Partial<Omit<TypingKeyEvent, "key" | "getModifierState">> & {
    altGraph?: boolean;
  } = {},
): TypingKeyEvent => ({
  key: value,
  ctrlKey: modifiers.ctrlKey ?? false,
  altKey: modifiers.altKey ?? false,
  shiftKey: modifiers.shiftKey ?? false,
  metaKey: modifiers.metaKey ?? false,
  isComposing: modifiers.isComposing ?? false,
  getModifierState: (name) => name === "AltGraph" && modifiers.altGraph === true,
});
const PLATFORMS = ["macos", "windows", "linux"] as const;
const PC_PLATFORMS = ["windows", "linux"] as const;

// Every platform: printable keys type; named keys, Space, Meta and IME
// composition do not.
for (const platform of PLATFORMS) {
  for (const value of ["a", "Z", "1", "~", "é", "中", "@"]) {
    assert.equal(isTypingKey(key(value), platform), true, `${platform} ${value}`);
  }
  for (const value of [" ", "Enter", "Tab", "Escape", "ArrowUp", "PageDown", "F5", "Dead"]) {
    assert.equal(isTypingKey(key(value), platform), false, `${platform} ${value}`);
  }
  assert.equal(isTypingKey(key("c", { ctrlKey: true }), platform), false, `${platform} Ctrl+C`);
  assert.equal(isTypingKey(key("v", { metaKey: true }), platform), false, `${platform} Meta+V`);
  assert.equal(isTypingKey(key("o", { metaKey: true, ctrlKey: true }), platform), false);
  assert.equal(isTypingKey(key("å", { metaKey: true, altKey: true }), platform), false);
  assert.equal(isTypingKey(key("@", { metaKey: true, altGraph: true }), platform), false);
  assert.equal(isTypingKey(key("a", { isComposing: true }), platform), false, `${platform} IME`);
  assert.equal(
    isTypingKey(key("@", { altGraph: true, isComposing: true }), platform),
    false,
  );
  assert.equal(isTypingKey(key(" ", { altKey: true }), platform), false, "Space scrolls");
  assert.equal(isTypingKey(key(" ", { altGraph: true }), platform), false, "Space scrolls");
}

// macOS: Option alone types (å, ∂, @ on some layouts); Ctrl+anything is a
// shortcut, Ctrl+Option included.
for (const value of ["å", "∂", "@", "€"]) {
  assert.equal(isTypingKey(key(value, { altKey: true }), "macos"), true, `Option ${value}`);
}
assert.equal(isTypingKey(key("a", { ctrlKey: true, altKey: true }), "macos"), false, "Ctrl+Option+A");
assert.equal(isTypingKey(key("@", { ctrlKey: true, altGraph: true }), "macos"), false);

// Windows/Linux: AltGr (Ctrl+Alt, or reported as AltGraph) types; Alt or
// Ctrl alone is a shortcut.
for (const platform of PC_PLATFORMS) {
  assert.equal(isTypingKey(key("x", { altKey: true }), platform), false, `${platform} Alt+X`);
  assert.equal(
    isTypingKey(key("@", { ctrlKey: true, altKey: true }), platform),
    true,
    `${platform} Ctrl+Alt @`,
  );
  assert.equal(isTypingKey(key("{", { altGraph: true }), platform), true, `${platform} AltGraph {`);
  assert.equal(
    isTypingKey(key("\\", { altGraph: true, ctrlKey: true, altKey: true }), platform),
    true,
  );
}

// Keys used to answer a prompt or stop a program also meet the read-only
// hint: Enter, Backspace, and Ctrl+C (unless it copies a selection).
{
  const plain = { hasSelection: false, onControl: false };
  const selected = { hasSelection: true, onControl: false };
  const onButton = { hasSelection: false, onControl: true };
  for (const platform of PLATFORMS) {
    for (const context of [plain, selected, onButton]) {
      // Typing keys count wherever they go.
      assert.equal(isTerminalInputKey(key("y"), platform, context), true, `${platform} y`);
      // Backspace counts, also on a button (it activates nothing there).
      assert.equal(isTerminalInputKey(key("Backspace"), platform, context), true, `${platform} Backspace`);
      assert.equal(isTerminalInputKey(key("Backspace", { shiftKey: true }), platform, context), true);
      // Never: Meta combinations (Cmd+C copies on macOS), IME, other keys.
      assert.equal(isTerminalInputKey(key("c", { metaKey: true }), platform, context), false, `${platform} Cmd+C`);
      assert.equal(isTerminalInputKey(key("Enter", { metaKey: true }), platform, context), false);
      assert.equal(isTerminalInputKey(key("Enter", { isComposing: true }), platform, context), false, "IME Enter");
      for (const value of ["Escape", "Tab", "ArrowUp", "PageDown", " ", "F5"]) {
        assert.equal(isTerminalInputKey(key(value), platform, context), false, `${platform} ${value}`);
      }
      assert.equal(isTerminalInputKey(key("Enter", { ctrlKey: true }), platform, context), false);
      assert.equal(isTerminalInputKey(key("Backspace", { altKey: true }), platform, context), false);
      // Ctrl+Shift+C copies in many terminals; Ctrl+Alt+C is not interrupt.
      assert.equal(isTerminalInputKey(key("C", { ctrlKey: true, shiftKey: true }), platform, context), false);
    }
    // Enter answers [Y/n], but on a button or link it activates it.
    assert.equal(isTerminalInputKey(key("Enter"), platform, plain), true, `${platform} Enter`);
    assert.equal(isTerminalInputKey(key("Enter", { shiftKey: true }), platform, plain), true);
    assert.equal(isTerminalInputKey(key("Enter"), platform, onButton), false, `${platform} Enter on a button`);
    // Ctrl+C with nothing selected: an interrupt.
    assert.equal(isTerminalInputKey(key("c", { ctrlKey: true }), platform, plain), true, `${platform} Ctrl+C`);
  }
  // Ctrl+C on a selection copies on Windows and Linux: no hint there. On
  // macOS copying is Cmd+C, so Ctrl+C is always the interrupt.
  for (const platform of PC_PLATFORMS) {
    assert.equal(isTerminalInputKey(key("c", { ctrlKey: true }), platform, selected), false, `${platform} copy`);
  }
  assert.equal(isTerminalInputKey(key("c", { ctrlKey: true }), "macos", selected), true);
  // AltGr+C still types a character on Windows/Linux (as before).
  assert.equal(isTerminalInputKey(key("c", { ctrlKey: true, altKey: true }), "windows", selected), true);
  assert.equal(isTerminalInputKey(key("c", { ctrlKey: true, altKey: true }), "macos", plain), false);
}

// ---------------------------------------------------------------------------
// Read-only announcements: throttled, and every accepted one is read.
// ---------------------------------------------------------------------------
assert.ok(
  READ_ONLY_ANNOUNCEMENT_CLEAR_MS < READ_ONLY_ANNOUNCEMENT_INTERVAL_MS,
  "the region is normally empty again before the next announcement",
);
{
  let state = INITIAL_READ_ONLY_ANNOUNCEMENT;
  state = reduceReadOnlyAnnouncement(state, { type: "typed", now: 0 });
  assert.deepEqual(state, { id: 1, at: 0, shown: true });
  const throttled = reduceReadOnlyAnnouncement(state, { type: "typed", now: 3999 });
  assert.equal(throttled, state, "same object: no re-render, no new timer");
  // The reported bug: typing again right as the interval passes, before the
  // (late) clear timer of the previous announcement fires.
  state = reduceReadOnlyAnnouncement(state, {
    type: "typed",
    now: READ_ONLY_ANNOUNCEMENT_INTERVAL_MS,
  });
  assert.deepEqual(state, { id: 2, at: READ_ONLY_ANNOUNCEMENT_INTERVAL_MS, shown: true });
  const stale = reduceReadOnlyAnnouncement(state, { type: "cleared", id: 1 });
  assert.equal(stale, state, "an older timer never hides a newer announcement");
  state = reduceReadOnlyAnnouncement(state, { type: "cleared", id: 2 });
  assert.deepEqual(state, { id: 2, at: READ_ONLY_ANNOUNCEMENT_INTERVAL_MS, shown: false });
  assert.equal(reduceReadOnlyAnnouncement(state, { type: "cleared", id: 2 }), state);
}

// Simulation with late timers: every accepted announcement gets a new id (a
// fresh, keyed addition to the live region) and stays shown until its own
// clear timer fires.
{
  let seed = 7;
  const random = () => {
    seed = (seed * 1103515245 + 12345) % 2 ** 31;
    return seed / 2 ** 31;
  };
  type Pending = { at: number; id: number };
  let state: ReadOnlyAnnouncement = INITIAL_READ_ONLY_ANNOUNCEMENT;
  let pending: Pending[] = [];
  let now = 0;
  let accepted = 0;
  let lastAcceptedAt = -Infinity;
  for (let step = 0; step < 4000; step += 1) {
    now += Math.floor(random() * 1500);
    // Fire due timers (in order), as the effect would.
    pending.sort((left, right) => left.at - right.at);
    while (pending.length && pending[0].at <= now) {
      const timer = pending.shift() as Pending;
      const before = state;
      state = reduceReadOnlyAnnouncement(state, { type: "cleared", id: timer.id });
      if (timer.id !== before.id) assert.equal(state, before, "stale timer ignored");
    }
    const before = state;
    state = reduceReadOnlyAnnouncement(state, { type: "typed", now });
    if (state !== before) {
      accepted += 1;
      assert.ok(now - lastAcceptedAt >= READ_ONLY_ANNOUNCEMENT_INTERVAL_MS);
      lastAcceptedAt = now;
      assert.equal(state.id, before.id + 1, "a new id per announcement");
      assert.equal(state.shown, true);
      // The clear timer may fire late (a busy main thread).
      pending.push({
        at: now + READ_ONLY_ANNOUNCEMENT_CLEAR_MS + Math.floor(random() * 6000),
        id: state.id,
      });
    } else {
      assert.ok(now - lastAcceptedAt < READ_ONLY_ANNOUNCEMENT_INTERVAL_MS);
    }
    // Whatever is shown is the latest announcement.
    if (state.shown) assert.equal(state.id, accepted);
  }
  assert.ok(accepted > 100, `simulation exercised announcements (${accepted})`);
}

console.log(
  "PASS block keyboard: prompt/inert handoff, Command Draft shortcut targets, per-panel requests, alternate-screen moves, no stealing, focus by code, typing keys (AltGr), and read-only announcements",
);
