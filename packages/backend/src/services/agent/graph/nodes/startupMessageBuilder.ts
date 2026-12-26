import { type BaseMessage, HumanMessage } from "@langchain/core/messages";
import { RunnableLambda } from "@langchain/core/runnables";
import { v4 as uuidv4 } from "uuid";
import { InputParseHelper } from "../../../AgentHelper/InputParseHelper";
import {
  createBaseSystemPromptText,
  prependSystemInfoToUserInput,
  upsertSingleSystemMessageByText,
  USER_INSERTED_INPUT_INSTRUCTION,
  USER_INSERTED_INPUT_TAG,
} from "../../../AgentHelper/prompts";
import {
  buildGlobalMemoryBlock,
  createGlobalMemoryMessage,
  needsGlobalMemoryMessage,
  withoutGlobalMemoryMessages,
} from "../../../AgentHelper/utils/global_memory_message";
import type { StartTaskInput, StartTaskMode } from "../../../Gateway/types";
import type { ImageAttachmentService } from "../../../ImageAttachmentService";
import type { TerminalService } from "../../../TerminalService";
import type { IMemoryRuntime, ISkillRuntime } from "../../../runtimeContracts";
import type { AgentEventSink } from "../../agentPorts";
import type { AgentSettingsState } from "../../agentSettingsState";
import {
  getNextMainRequestMaxTokens,
  type SessionModelBindings,
} from "../../modelBindings";
import type { PassChatReferences } from "../../sessions/passChatReferences";
import type { AgentGraphState, AgentGraphUpdate } from "../graphState";

export interface StartupMessageBuilderNodePorts {
  modelBindings: Pick<SessionModelBindings, "getSessionModelBinding">;
  settings: Pick<AgentSettingsState, "current" | "getActiveMemoryProfileId">;
  terminalService: TerminalService;
  skillService: ISkillRuntime;
  memoryService: Pick<IMemoryRuntime, "getMemorySnapshot">;
  imageAttachmentService: ImageAttachmentService | null;
  passChat: Pick<PassChatReferences, "resolvePassChatMentionDetails">;
  events: AgentEventSink;
}

/** `startup_message_builder`: turns the user's input into the first message of the turn, with its context. */
export function createStartupMessageBuilderNode(
  ports: StartupMessageBuilderNodePorts,
) {
  return RunnableLambda.from(
    async (state: AgentGraphState): Promise<AgentGraphUpdate> => {
      const sessionId = state.sessionId;
      if (!sessionId) return state;
      const sessionBinding =
        ports.modelBindings.getSessionModelBinding(sessionId);
      const messages: BaseMessage[] = [...state.messages];

      const humanMessage = await buildUserInputMessage(
        ports,
        sessionId,
        state.startup_input ?? "",
        state.startup_mode === "inserted" ? "inserted" : "normal",
        sessionBinding.readFileSupport.image,
      );
      const turnBaseMessages = await placeGlobalMemory(ports, messages);
      const newMessages = upsertSingleSystemMessageByText(
        [...turnBaseMessages, humanMessage],
        createBaseSystemPromptText(),
      );

      return {
        messages: newMessages,
        token_state: {
          max_tokens: getNextMainRequestMaxTokens(sessionBinding, state),
          current_tokens: latestReportedTokens(newMessages),
        },
      };
    },
  );
}

/** The message of the turn's input: what the user wrote, enriched for the model. Shows the input in the chat. */
async function buildUserInputMessage(
  ports: StartupMessageBuilderNodePorts,
  sessionId: string,
  startupInput: StartTaskInput,
  startupMode: StartTaskMode,
  modelSupportsImage: boolean,
): Promise<HumanMessage> {
  const userMessageId = uuidv4();
  const { enrichedContent, displayContent, inputImages, modelImages } =
    await InputParseHelper.parseAndEnrich(
      startupInput,
      ports.skillService,
      ports.terminalService,
      {
        userInputTag:
          startupMode === "inserted"
            ? USER_INSERTED_INPUT_TAG
            : InputParseHelper.DEFAULT_USER_INPUT_TAG,
        includeContextDetails: true,
        userInputInstruction:
          startupMode === "inserted"
            ? USER_INSERTED_INPUT_INSTRUCTION
            : undefined,
        keepTaggedBodyLiteral: startupMode === "inserted",
        modelSupportsImage,
        imageAttachmentService: ports.imageAttachmentService || undefined,
        passChatMentionResolver: (references) =>
          ports.passChat.resolvePassChatMentionDetails(references),
      },
    );

  const injectedUserContent =
    startupMode === "normal"
      ? prependTerminalInventory(
          ports.terminalService,
          sessionId,
          enrichedContent,
        )
      : enrichedContent;

  const humanMessageContent =
    modelImages.length > 0
      ? ([
          {
            type: "text",
            text: injectedUserContent || "User attached image inputs.",
          },
          ...modelImages.map((item) => ({
            type: "image_url" as const,
            image_url: { url: item.dataUrl },
          })),
        ] as any)
      : injectedUserContent;

  const humanMessage = new HumanMessage(humanMessageContent);
  (humanMessage as any).additional_kwargs = {
    _gyshellMessageId: userMessageId,
    original_input: displayContent,
    input_kind: startupMode,
    ...(inputImages.length > 0 ? { input_images: inputImages } : {}),
  };

  ports.events.sendEvent(sessionId, {
    messageId: userMessageId,
    type: "user_input",
    content: displayContent,
    inputKind: startupMode,
    ...(inputImages.length > 0 ? { inputImages } : {}),
  });
  return humanMessage;
}

function prependTerminalInventory(
  terminals: TerminalService,
  sessionId: string,
  content: string,
): string {
  const terminalService = terminals as TerminalService & {
    getDisplayTerminals?: () => ReturnType<
      TerminalService["getDisplayTerminals"]
    >;
    isTerminalReconnectable?: (terminalId: string) => boolean;
  };
  const tabs =
    typeof terminalService.getDisplayTerminals === "function"
      ? terminalService.getDisplayTerminals()
      : terminalService.getAllTerminals();
  return prependSystemInfoToUserInput(content, tabs, sessionId, {
    isTerminalReconnectable: (terminalId) =>
      typeof terminalService.isTerminalReconnectable === "function"
        ? terminalService.isTerminalReconnectable(terminalId)
        : false,
  });
}

/**
 * Memory is its own message (GLOBAL_MEMORY_MD) placed before this turn's input whenever the model would not
 * otherwise see the current memory; the system prompt stays byte-stable. Disabled memory removes earlier
 * memory messages from the run (the model saw none before either).
 */
async function placeGlobalMemory(
  ports: Pick<StartupMessageBuilderNodePorts, "settings" | "memoryService">,
  messages: BaseMessage[],
): Promise<BaseMessage[]> {
  if (ports.settings.current?.memory?.enabled === false) {
    return withoutGlobalMemoryMessages(messages);
  }
  try {
    const snapshot = await ports.memoryService.getMemorySnapshot(
      ports.settings.getActiveMemoryProfileId(),
    );
    const memoryBlock = buildGlobalMemoryBlock({
      memoryFilePath: snapshot.filePath,
      memoryContent: snapshot.content,
    });
    if (needsGlobalMemoryMessage(messages, memoryBlock.digest)) {
      return [...messages, createGlobalMemoryMessage(memoryBlock, uuidv4())];
    }
  } catch (error) {
    console.warn(
      "[AgentService_v2] Failed to load memory.md for the memory message:",
      error,
    );
  }
  return messages;
}

/** The token count of the latest message that carries provider usage. */
function latestReportedTokens(messages: BaseMessage[]): number {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    const usage =
      (m as any).usage_metadata || (m as any).additional_kwargs?.usage;
    if (usage?.total_tokens) {
      return usage.total_tokens;
    }
  }
  return 0;
}
