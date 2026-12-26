import type { InputImageAttachment } from "../../../types";
import type { StartTaskInput, StartTaskOptions } from "../types";
import { badRequest } from "./rpcErrors";
import { withoutUndefined, type RpcParams } from "./rpcParams";

/** The message a client starts a task with, and the images it uploads for one. */

export function readStartTaskOptions(
  raw: unknown,
): StartTaskOptions | undefined {
  if (!raw) return undefined;
  if (typeof raw !== "object" || Array.isArray(raw)) {
    throw badRequest("Invalid start task options.");
  }
  const options = raw as StartTaskOptions;
  if (
    options.startMode &&
    options.startMode !== "normal" &&
    options.startMode !== "inserted"
  ) {
    throw badRequest('options.startMode must be "normal" or "inserted".');
  }
  return options;
}

export function readStartTaskInput(params: RpcParams): StartTaskInput {
  const userInput = params.userInput;
  if (typeof userInput === "string") {
    return userInput;
  }
  if (userInput && typeof userInput === "object" && !Array.isArray(userInput)) {
    const payload = userInput as { text?: unknown; images?: unknown };
    const text = typeof payload.text === "string" ? payload.text : "";
    const images = readInputImages(payload.images);
    return {
      text,
      ...(images.length > 0 ? { images } : {}),
    };
  }

  const legacyUserText = params.userText;
  if (typeof legacyUserText === "string") {
    return legacyUserText;
  }
  throw badRequest("Missing user input payload.");
}

function readInputImages(raw: unknown): InputImageAttachment[] {
  if (!raw) return [];
  if (!Array.isArray(raw)) {
    throw badRequest("images must be an array.");
  }
  return raw.map((item, index) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      throw badRequest(`images[${index}] must be an object.`);
    }
    const entry = item as Record<string, unknown>;
    const attachmentId = trimmedText(entry.attachmentId);
    if (!attachmentId) {
      throw badRequest(`images[${index}] requires attachmentId.`);
    }
    const sizeBytes = Number.isFinite(entry.sizeBytes)
      ? Number(entry.sizeBytes)
      : undefined;
    return {
      attachmentId,
      ...withoutUndefined({
        fileName: trimmedText(entry.fileName),
        mimeType: trimmedText(entry.mimeType),
        sizeBytes:
          sizeBytes !== undefined && sizeBytes >= 0 ? sizeBytes : undefined,
        sha256: trimmedText(entry.sha256),
        previewDataUrl: trimmedText(entry.previewDataUrl),
        status:
          entry.status === "ready" || entry.status === "missing"
            ? entry.status
            : undefined,
      }),
    };
  });
}

export function readSaveImageAttachmentPayload(raw: unknown): {
  dataBase64: string;
  fileName?: string;
  mimeType?: string;
  previewDataUrl?: string;
} {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw badRequest("payload must be an object.");
  }
  const payload = raw as Record<string, unknown>;
  const dataBase64 = trimmedText(payload.dataBase64);
  if (!dataBase64) {
    throw badRequest("payload.dataBase64 is required.");
  }
  return {
    dataBase64,
    ...withoutUndefined({
      fileName: trimmedText(payload.fileName),
      mimeType: trimmedText(payload.mimeType),
      previewDataUrl: trimmedText(payload.previewDataUrl),
    }),
  };
}

/** The text without the blanks around it; blank or no text is none. */
function trimmedText(value: unknown): string | undefined {
  return typeof value === "string" ? value.trim() || undefined : undefined;
}
