import type { ChatDraftParcel } from "../gateway/ipcContract/desktopIpc";

/**
 * Unsent messages on their way from one window to another. A window leaves the draft of a chat it gives away, the
 * window that has the chat collects it; what is collected is gone from here, so that no message is in two windows.
 *
 * A window that is unloaded cannot say whether it closes or reloads: it leaves its drafts for the case that it closes.
 * Reloaded, it collects them itself. A parcel nobody collects (its chat is shown nowhere) stays until its chat is, or
 * until GyShell quits.
 */
export class ChatDraftExchange {
  private parcels: ChatDraftParcel[] = [];
  private readonly parcelsOfUnloadedWindow = new Map<
    number,
    readonly ChatDraftParcel[]
  >();

  leave(parcels: readonly ChatDraftParcel[]): void {
    this.parcels = [...this.parcels, ...parcels];
  }

  leaveForClose(windowId: number, parcels: readonly ChatDraftParcel[]): void {
    this.parcelsOfUnloadedWindow.set(windowId, [
      ...(this.parcelsOfUnloadedWindow.get(windowId) ?? []),
      ...parcels,
    ]);
  }

  /** The window is gone: its drafts can be collected. Returns the chats they belong to. */
  releaseClosedWindow(windowId: number): string[] {
    const parcels = this.parcelsOfUnloadedWindow.get(windowId) ?? [];
    this.parcelsOfUnloadedWindow.delete(windowId);
    this.leave(parcels);
    return parcels.map((parcel) => parcel.sessionId);
  }

  /** Hands out the drafts of these chats, in the order they were left. */
  collect(windowId: number, sessionIds: readonly string[]): ChatDraftParcel[] {
    const wanted = new Set(sessionIds);
    const isWanted = (parcel: ChatDraftParcel) => wanted.has(parcel.sessionId);
    const own = this.parcelsOfUnloadedWindow.get(windowId) ?? [];
    const collected = [...this.parcels, ...own].filter(isWanted);
    this.parcels = this.parcels.filter((parcel) => !isWanted(parcel));
    this.parcelsOfUnloadedWindow.set(
      windowId,
      own.filter((parcel) => !isWanted(parcel)),
    );
    return collected;
  }
}
