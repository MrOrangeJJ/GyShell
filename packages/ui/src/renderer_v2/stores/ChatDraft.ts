import { action, computed, makeObservable, observable } from "mobx";
import type { ChatDraftParcel, ChatDraftProblem } from "../lib/ipcTypes";
import {
  readComposerImage,
  toComposerImages,
  toInputImages,
  type ComposerImageAttachment,
  type ImageSource,
  type UnsentImage,
} from "../lib/userInput";

/** What is written in a composer, without its images. A new object for every change. */
export interface ChatDraftBody {
  /** As it is sent: mentions and cites as their tokens. */
  readonly text: string;
  /** The composer's content as it was; without it the composer is filled from `text`. */
  readonly html?: string;
  /** The caret in `html`: child indexes down to its node, then the offset in it. */
  readonly caret?: readonly number[];
}

export interface ChatDraftMessage {
  readonly body: ChatDraftBody;
  readonly images: readonly ComposerImageAttachment[];
}

interface OutgoingMessage extends ChatDraftMessage {
  readonly id: number;
}

/** What stopped a message, for the user to read. */
export class ChatDraftError extends Error {
  constructor(readonly problem: ChatDraftProblem) {
    super(`${problem.kind} image`);
  }
}

const EMPTY_BODY: ChatDraftBody = { text: "" };

/**
 * The unsent message of one chat. It is part of the chat's session record (ChatSession.draft): every composer that
 * shows the chat, one after another as the layout changes, works on this one, and it goes when the chat is closed or
 * deleted. A chat that goes to another window takes it along (handOver, receive).
 */
export class ChatDraft {
  body: ChatDraftBody = EMPTY_BODY;
  images: readonly ComposerImageAttachment[] = [];
  /** Messages taken out to be sent that have not left yet: their images are read or stored. */
  outgoing: readonly OutgoingMessage[] = [];
  /** Why the last message did not go, or what of it is missing. */
  problem: ChatDraftProblem | null = null;
  private lastSend: Promise<void> = Promise.resolve();
  private messageCount = 0;

  constructor() {
    makeObservable<ChatDraft, "take" | "claim" | "putBack" | "replaceImage">(
      this,
      {
        body: observable.ref,
        images: observable.ref,
        outgoing: observable.ref,
        problem: observable.ref,
        isEmpty: computed,
        write: action,
        attach: action,
        removeImages: action,
        replace: action,
        clear: action,
        dismissProblem: action,
        handOver: action,
        receive: action,
        recall: action,
        take: action,
        claim: action,
        putBack: action,
        replaceImage: action,
      },
    );
  }

  get isEmpty(): boolean {
    return !this.body.text.trim() && this.images.length === 0;
  }

  /** The composer's content after an edit. */
  write(body: ChatDraftBody): void {
    this.body = body;
  }

  /** Attaches images. They are shown from now on, and read into this draft whichever chat is shown by then. */
  attach(sources: readonly ImageSource[]): void {
    const images = sources.map(readComposerImage);
    this.images = [...this.images, ...images];
    images.forEach((image) => this.finishReading(image));
  }

  /** Removes one image, or all of them. */
  removeImages(id?: string): void {
    this.images =
      id === undefined ? [] : this.images.filter((image) => image.id !== id);
    this.problem = null;
  }

  /** Another message to write on: one taken back from the chat or its queue. */
  replace(draft: {
    text: string;
    images?: readonly UnsentImage[];
  }): void {
    this.body = { text: draft.text };
    this.images = toComposerImages(draft.images ?? []);
    this.problem = null;
  }

  clear(): void {
    this.replace({ text: "" });
  }

  dismissProblem(): void {
    this.problem = null;
  }

  /**
   * Sends the message. The draft is empty from here on, so that nothing sends it again and no composer shows it again
   * after. `deliver` is called once its images are read and the messages before it are gone; it asks `claim` right
   * before the message leaves, and does not send one that is claimed already (its window closes, and the message goes
   * with the draft). A message that cannot be sent is back in the draft, which says why.
   */
  async send(
    deliver: (message: ChatDraftMessage, claim: () => boolean) => Promise<void>,
  ): Promise<void> {
    const message = this.take();
    if (!message) return;
    const previous = this.lastSend;
    this.lastSend = (async () => {
      await previous;
      const images = await Promise.all(
        message.images.map((image) => image.reading ?? image),
      );
      const claim = () => this.claim(message);
      try {
        const unreadable = images.find((image) => image.unreadable);
        if (unreadable) {
          throw new ChatDraftError({
            kind: "unreadable",
            fileName: unreadable.fileName ?? "",
            reason: unreadable.unreadable ?? "",
          });
        }
        await deliver({ ...message, images }, claim);
      } catch (error) {
        console.error("[ChatDraft] The message was not sent:", error);
        if (!claim()) return;
        this.putBack(
          { ...message, images },
          error instanceof ChatDraftError ? error.problem : null,
        );
      }
    })();
    await this.lastSend;
  }

  /** Settles when no image of the draft is being read any more. */
  async whenImagesAreRead(): Promise<void> {
    await Promise.all(this.images.map((image) => image.reading));
  }

  /**
   * Takes out what goes to another window, null when there is nothing. Images still being read stay, to follow once
   * they are read, unless this is the `last` chance: then the parcel names them, as it does images without content.
   */
  handOver(
    sessionId: string,
    options?: { last: boolean },
  ): ChatDraftParcel | null {
    const staying = options?.last
      ? []
      : this.images.filter((image) => image.reading);
    const going = this.images.filter(
      (image) => !image.reading && (image.attachmentId || image.bytes),
    );
    const missing = this.images.filter(
      (image) => !staying.includes(image) && !going.includes(image),
    );
    if (!this.body.text.trim() && going.length + missing.length === 0) {
      return null;
    }
    const problem: ChatDraftProblem | null =
      missing.length > 0
        ? {
            kind: "leftBehind",
            fileNames: missing.map((image) => image.fileName ?? ""),
          }
        : this.problem;
    const parcel: ChatDraftParcel = {
      sessionId,
      body: this.body,
      images: toInputImages(going).map(
        ({ localFile: _localFile, bytes, ...image }) =>
          image.attachmentId ? image : { ...image, bytes },
      ),
      ...(problem ? { problem } : {}),
    };
    this.body = EMPTY_BODY;
    this.images = staying;
    this.problem = null;
    return parcel;
  }

  /** A draft that came with the chat from another window, before what is written here already. */
  receive(parcel: ChatDraftParcel): void {
    this.putBack(
      { body: parcel.body, images: toComposerImages(parcel.images) },
      parcel.problem ?? this.problem,
    );
  }

  /** Takes back the messages that have not left yet: their window closes. */
  recall(): void {
    [...this.outgoing].reverse().forEach((message) => {
      if (this.claim(message)) this.putBack(message, this.problem);
    });
  }

  private take(): OutgoingMessage | null {
    if (this.isEmpty) return null;
    const message = {
      id: ++this.messageCount,
      body: this.body,
      images: this.images,
    };
    this.clear();
    this.outgoing = [...this.outgoing, message];
    return message;
  }

  private claim({ id }: OutgoingMessage): boolean {
    if (!this.outgoing.some((message) => message.id === id)) return false;
    this.outgoing = this.outgoing.filter((message) => message.id !== id);
    return true;
  }

  private putBack(
    { body, images }: ChatDraftMessage,
    problem: ChatDraftProblem | null,
  ): void {
    if (body.text) {
      this.body = this.body.text.trim()
        ? { text: `${body.text}\n${this.body.text}` }
        : { ...body };
    }
    this.images = [...images, ...this.images];
    this.problem = problem;
    images.forEach((image) => this.finishReading(image));
  }

  /** The image as it was read replaces the one being read, in the draft or in a message that waits for it. */
  private finishReading(image: ComposerImageAttachment): void {
    void image.reading?.then((read) => this.replaceImage(read));
  }

  private replaceImage(read: ComposerImageAttachment): void {
    const replace = (images: readonly ComposerImageAttachment[]) =>
      images.map((image) => (image.id === read.id ? read : image));
    this.images = replace(this.images);
    this.outgoing = this.outgoing.map((message) => ({
      ...message,
      images: replace(message.images),
    }));
  }
}
