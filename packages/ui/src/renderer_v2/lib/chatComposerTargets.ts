import { useSyncExternalStore } from "react";
import type { ChatCite } from "@gyshell/shared";

/**
 * The chat composers of this window that can take a cite from elsewhere (a terminal tab). Each chat panel registers
 * its composer while mounted and notes when the user works in it; a cite goes to the one used most recently that can
 * take it (it shows a chat), so citing from a terminal next to a chat lands in that chat.
 */
export interface ChatComposerTarget {
  readonly panelId: string;
  /** Whether the composer can take a cite now (its panel shows a chat). */
  canCite(): boolean;
  /** Puts the cite into the composer where its caret last was and focuses it; false when it could not. */
  insertCite(cite: ChatCite): boolean;
}

interface Registration {
  readonly target: ChatComposerTarget;
}

const registrations = new Map<string, Registration>();
// when the user last worked in each panel; kept across a panel's remounts (a layout change), so mounting is not use
const lastActiveByPanel = new Map<string, number>();
let activityClock = 0;
const listeners = new Set<() => void>();

/** Tells subscribers that whether a composer can take a cite may have changed (a chat shown, a panel gone). */
export const notifyChatComposerTargetsChanged = (): void => {
  listeners.forEach((listener) => listener());
};

const subscribe = (listener: () => void): (() => void) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};

/** Registers a panel's composer; returns its unregistration. A newer registration of the same panel replaces it. */
export const registerChatComposerTarget = (
  target: ChatComposerTarget,
): (() => void) => {
  const registration: Registration = { target };
  registrations.set(target.panelId, registration);
  notifyChatComposerTargetsChanged();
  return () => {
    if (registrations.get(target.panelId) === registration) {
      registrations.delete(target.panelId);
      notifyChatComposerTargetsChanged();
    }
  };
};

/** Notes that the user works in a chat panel (it becomes the first choice for cites from elsewhere). */
export const noteChatComposerActive = (panelId: string): void => {
  lastActiveByPanel.set(panelId, ++activityClock);
};

/**
 * The composer a cite from elsewhere goes to: the one used most recently that can take it (among panels never used,
 * the first registered).
 */
export const resolveChatComposerTarget = (): ChatComposerTarget | undefined => {
  let best: { target: ChatComposerTarget; lastActiveAt: number } | undefined;
  for (const { target } of registrations.values()) {
    if (!target.canCite()) continue;
    const lastActiveAt = lastActiveByPanel.get(target.panelId) ?? 0;
    if (!best || lastActiveAt > best.lastActiveAt) best = { target, lastActiveAt };
  }
  return best?.target;
};

/**
 * Cites into the composer resolveChatComposerTarget picks, one badge after another in the given order; false when
 * there is none or it refused them all.
 */
export const citeIntoChatComposer = (...cites: ChatCite[]): boolean => {
  const target = resolveChatComposerTarget();
  if (!target) return false;
  let inserted = false;
  for (const cite of cites) inserted = target.insertCite(cite) || inserted;
  return inserted;
};

/** Whether a composer of this window can take a cite now (re-renders when that changes). */
export const useChatComposerAvailable = (): boolean =>
  useSyncExternalStore(
    subscribe,
    () => resolveChatComposerTarget() !== undefined,
  );
