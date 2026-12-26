import { dialog } from "electron";
import type { AgentService_v2 } from "../../../../backend/src/services/AgentService_v2";
import { writePrivateFileAtomic } from "../../../../backend/src/services/privateFileWrite";

type ConversationExport = NonNullable<
  ReturnType<AgentService_v2["exportHistory"]>
>;

const safeFileBaseName = (input: string): string => {
  const raw = String(input || "").trim();
  const cleaned = raw
    .replace(/[<>:"/\\|?*\u0000-\u001F]/g, "_")
    .replace(/\s+/g, " ")
    .trim();
  const normalized = cleaned.replace(/^[. ]+|[. ]+$/g, "");
  return normalized || "conversation";
};

const formatTimestamp = (d: Date): string => {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}_${pad(d.getHours())}-${pad(d.getMinutes())}-${pad(d.getSeconds())}`;
};

/** Asks the user where to save an exported conversation, and writes it there unless they cancel. */
export async function saveConversationExport(
  exported: ConversationExport,
): Promise<void> {
  const baseName = safeFileBaseName(exported.title);
  const ts = formatTimestamp(new Date());
  const isSimple = exported.mode === "simple";
  const { filePath } = await dialog.showSaveDialog({
    title: isSimple
      ? "Export Conversation (Markdown)"
      : "Export Conversation History",
    defaultPath: isSimple ? `${baseName}_${ts}.md` : `${baseName}_${ts}.json`,
    filters: isSimple
      ? [
          { name: "Markdown", extensions: ["md"] },
          { name: "All Files", extensions: ["*"] },
        ]
      : [
          { name: "JSON", extensions: ["json"] },
          { name: "All Files", extensions: ["*"] },
        ],
  });

  if (filePath) {
    // a symlink or a wider-mode file at the chosen path is replaced, never written through
    await writePrivateFileAtomic(
      filePath,
      exported.mode === "simple"
        ? exported.content
        : JSON.stringify(exported, null, 2),
    );
  }
}
