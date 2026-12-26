import path from "node:path";
import type { BaseMessage } from "@langchain/core/messages";
import { TokenManager } from "../../AgentHelper/TokenManager";
import { PASS_CHAT_HISTORY_TAG } from "../../AgentHelper/prompts";
import { PassChatTempExportService } from "../../PassChatTempExportService";
import { resolveHistoryStoragePaths } from "../../history/historyStoragePaths";
import { cloneMessageWithPatch } from "../../llmCore/message_clone";
import { ZERO_RETENTION_HISTORY_PATH_KEY } from "./zeroRetentionMarker";

/**
 * Histories exported by fallback and zero-retention compactions. A summary marker names its export by path, so an
 * export lives as long as a message of its session names it.
 */
export class FallbackCompactionExports {
  private exportService: PassChatTempExportService | null = null;

  getExportService(): PassChatTempExportService {
    if (!this.exportService) {
      this.exportService = new PassChatTempExportService({
        baseDir: path.join(
          resolveHistoryStoragePaths().baseDir,
          "fallback-compaction-history",
        ),
        maxFiles: null,
        groupBySession: true,
      });
    }
    return this.exportService;
  }

  deleteExportsForSession(sessionId: string): void {
    this.getExportService().deleteExportsForSession(sessionId);
  }

  rewriteExportsForBranch(
    messages: BaseMessage[],
    sourceSessionId: string,
    branchSessionId: string,
  ): BaseMessage[] {
    let changed = false;
    const rewritten = messages.map((message) => {
      if (!TokenManager.hasLastCompactionFlag(message)) return message;
      if ((message as any).additional_kwargs?.fallback_compaction !== true) {
        return message;
      }
      if (typeof message.content !== "string") return message;
      if (!message.content.includes(PASS_CHAT_HISTORY_TAG)) return message;

      const exportService = this.getExportService();
      let rewrittenHistoryPath = "";
      const nextContent = message.content.replace(
        /Markdown Export Path: (.+)/g,
        (fullMatch, rawPath: string) => {
          const sourcePath = String(rawPath || "").trim();
          if (!sourcePath) return fullMatch;
          const markdown = exportService.readManagedMarkdownForSessionSync(
            sourcePath,
            sourceSessionId,
          );
          if (markdown === null) return fullMatch;

          try {
            const branchExportPath = exportService.exportMarkdownSync({
              sessionId: branchSessionId,
              title: "Branch fallback compaction history",
              markdown,
            });
            changed = true;
            rewrittenHistoryPath = branchExportPath;
            return `Markdown Export Path: ${branchExportPath}`;
          } catch {
            return fullMatch;
          }
        },
      );

      if (nextContent === message.content) return message;
      const additionalKwargs = {
        ...((message as any).additional_kwargs || {}),
      };
      if (
        rewrittenHistoryPath &&
        additionalKwargs.zero_retention_compaction === true
      ) {
        additionalKwargs[ZERO_RETENTION_HISTORY_PATH_KEY] =
          rewrittenHistoryPath;
      }
      return cloneMessageWithPatch(message, {
        content: nextContent,
        additionalKwargs,
      });
    });

    return changed ? rewritten : messages;
  }

  deleteUnreferencedExports(
    sessionId: string,
    removedMessages: BaseMessage[],
    remainingMessages: BaseMessage[],
  ): void {
    const removedPaths = this.collectManagedExportPaths(
      removedMessages,
      sessionId,
    );
    if (removedPaths.size === 0) return;

    const remainingPaths = this.collectManagedExportPaths(
      remainingMessages,
      sessionId,
    );
    for (const filePath of removedPaths) {
      if (remainingPaths.has(filePath)) continue;
      this.getExportService().deleteManagedExportPathForSession(
        filePath,
        sessionId,
      );
    }
  }

  private collectManagedExportPaths(
    messages: BaseMessage[],
    sessionId: string,
  ): Set<string> {
    const paths = new Set<string>();
    const exportService = this.getExportService();

    for (const message of messages) {
      if (!TokenManager.hasLastCompactionFlag(message)) continue;
      if ((message as any).additional_kwargs?.fallback_compaction !== true) {
        continue;
      }
      if (typeof message.content !== "string") continue;
      if (!message.content.includes(PASS_CHAT_HISTORY_TAG)) continue;

      const matches = message.content.matchAll(/Markdown Export Path: (.+)/g);
      for (const match of matches) {
        const filePath = String(match[1] || "").trim();
        if (!filePath) continue;
        if (exportService.isManagedExportPathForSession(filePath, sessionId)) {
          paths.add(filePath);
        }
      }
    }

    return paths;
  }
}
