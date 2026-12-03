import { isLinux, isWindows } from "../platform/platform";

/** A key of a shortcut: `mod` is Cmd on macOS and Ctrl elsewhere. */
export type MenuShortcutKey = "mod" | "shift" | "alt" | string;

const MAC_SYMBOLS: Record<string, string> = {
  mod: "⌘",
  meta: "⌘",
  ctrl: "⌃",
  shift: "⇧",
  alt: "⌥",
  enter: "↩",
  delete: "⌦",
  backspace: "⌫",
  escape: "⎋",
};

const OTHER_NAMES: Record<string, string> = {
  mod: "Ctrl",
  ctrl: "Ctrl",
  meta: "Meta",
  shift: "Shift",
  alt: "Alt",
  enter: "Enter",
  delete: "Del",
  backspace: "Backspace",
  escape: "Esc",
};

/** Whether menus follow the macOS conventions (⌘ shortcuts). */
export const isMacMenuPlatform = (): boolean => !isWindows() && !isLinux();

/**
 * A shortcut as a menu row shows it, in the platform's convention: `⌘C` / `⇧⌘V` on macOS, `Ctrl+C` / `Ctrl+Shift+V`
 * elsewhere. Display only: the keys themselves are handled where they apply.
 */
export const formatMenuShortcut = (...keys: MenuShortcutKey[]): string => {
  const mac = isMacMenuPlatform();
  const names = keys.map((key) => {
    const lower = key.toLowerCase();
    const symbol = mac ? MAC_SYMBOLS[lower] : OTHER_NAMES[lower];
    return symbol ?? (key.length === 1 ? key.toUpperCase() : key);
  });
  if (!mac) return names.join("+");
  // macOS orders modifiers ⌃⌥⇧⌘ before the key
  const order = ["⌃", "⌥", "⇧", "⌘"];
  const modifiers = names
    .filter((name) => order.includes(name))
    .sort((a, b) => order.indexOf(a) - order.indexOf(b));
  return [...modifiers, ...names.filter((name) => !order.includes(name))].join(
    "",
  );
};
