import { AgentHelpers } from "../AgentHelper/helpers";
import type { PlannedToolCall } from "../AgentHelper/tool_batch_planner";
import type { FileTransferService } from "../FileTransferService";
import type { ImageAttachmentService } from "../ImageAttachmentService";
import type { TerminalService } from "../TerminalService";
import type { UIHistoryService } from "../UIHistoryService";
import type {
  IChatHistoryRuntime,
  ICommandPolicyRuntime,
  IMcpRuntime,
  IMemoryRuntime,
  ISkillRuntime,
} from "../runtimeContracts";
import { AgentSettingsState } from "./agentSettingsState";
import { CompactionCommit } from "./compaction/compactionCommit";
import { FallbackCompactionExports } from "./compaction/fallbackExports";
import { FallbackSummary } from "./compaction/fallbackSummary";
import { HistoryCompactor } from "./compaction/historyCompactor";
import { OrdinaryCompaction } from "./compaction/ordinaryCompaction";
import { ZeroRetentionRecovery } from "./compaction/zeroRetentionRecovery";
import { AgentGraph, type AgentGraphNodes } from "./graph/agentGraph";
import { createBatchToolcallExecutorNode } from "./graph/nodes/batchToolcallExecutor";
import { createCommandToolsNode } from "./graph/nodes/commandTools";
import { createFileToolsNode } from "./graph/nodes/fileTools";
import { createFinalOutputNode } from "./graph/nodes/finalOutput";
import { createFlushToolSupplementsNode } from "./graph/nodes/flushToolSupplements";
import { createMcpToolsNode } from "./graph/nodes/mcpTools";
import { createModelRequestNode } from "./graph/nodes/modelRequest";
import {
  createParallelToolsNode,
  type SingleToolNode,
} from "./graph/nodes/parallelTools";
import { createReadFileNode } from "./graph/nodes/readFile";
import { createStartupMessageBuilderNode } from "./graph/nodes/startupMessageBuilder";
import { createTaskCompletionGuardNode } from "./graph/nodes/taskCompletionGuard";
import { createTokenPrunerNode } from "./graph/nodes/tokenPruner";
import { createToolsNode } from "./graph/nodes/tools";
import { createGraphRouting, getSingleToolNodeName } from "./graph/routing";
import { createAgentHostCallbacks } from "./hostCallbacks";
import { MainRequestTools } from "./mainRequestTools";
import { SessionModelBindings } from "./modelBindings";
import { ModelDecisions } from "./modelDecisions";
import { createModelInputSources } from "./modelInputSources";
import { NativeReplay } from "./nativeReplay";
import { AgentRunner } from "./run/agentRunner";
import { CheckpointRecovery } from "./run/checkpointRecovery";
import { CommandSettlements } from "./run/commandSettlements";
import { RunInbox } from "./run/runInbox";
import { RunSaves } from "./run/runSaves";
import { AgentRunRegistry } from "./run/runScope";
import { SelfCorrectionAudits } from "./run/selfCorrectionAudits";
import { SessionTranscript } from "./run/sessionTranscript";
import { ChatSessionCatalog } from "./sessions/chatSessionCatalog";
import { ChatSessionRewrites } from "./sessions/chatSessionRewrites";
import { LocalReadTerminal } from "./sessions/localReadTerminal";
import { PassChatReferences } from "./sessions/passChatReferences";
import { FileMutationTurns } from "./tools/fileMutationTurns";
import { ToolExecutionContexts } from "./tools/toolExecutionContexts";
import { ToolPlanning } from "./tools/toolPlanning";

/** The services the composition root builds the agent from. */
export interface AgentServices {
  terminalService: TerminalService;
  commandPolicyService: ICommandPolicyRuntime;
  mcpToolService: IMcpRuntime;
  skillService: ISkillRuntime;
  memoryService: IMemoryRuntime;
  uiHistoryService: UIHistoryService;
  chatHistoryService: IChatHistoryRuntime;
  imageAttachmentService: ImageAttachmentService | null;
  fileTransferService: FileTransferService | null;
}

export type AgentCore = ReturnType<typeof createAgentCore>;

/**
 * Builds the agent's collaborators and hands each one the ports it declares. The only place that knows them all: the
 * result stays with AgentService_v2 and is never passed to a collaborator. The facade needs only a few of them; the
 * others are named for the specs.
 */
export function createAgentCore(services: AgentServices) {
  const helpers = new AgentHelpers();
  const settings = new AgentSettingsState();
  const host = createAgentHostCallbacks();
  const runs = new AgentRunRegistry();
  const modelInput = createModelInputSources(services.terminalService);
  const modelBindings = new SessionModelBindings({ settings });
  const mainRequestTools = new MainRequestTools({
    settings,
    skillService: services.skillService,
    mcpToolService: services.mcpToolService,
  });
  const nativeReplay = new NativeReplay({
    chatHistoryService: services.chatHistoryService,
    runs,
    modelBindings,
    mainRequestTools,
    modelInput,
  });
  const decisions = new ModelDecisions({
    modelBindings,
    retrier: helpers,
    modelInput,
  });
  const selfCorrection = new SelfCorrectionAudits({ decisions });
  const releaseSessionModels = (sessionId: string): void => {
    modelBindings.releaseSessionModelBinding(sessionId);
    selfCorrection.clearSession(sessionId);
  };

  const localReadTerminal = new LocalReadTerminal({
    terminalService: services.terminalService,
    settings,
  });
  const passChat = new PassChatReferences({
    uiHistoryService: services.uiHistoryService,
    localReadTerminal,
  });
  const fallbackExports = new FallbackCompactionExports();

  const settlements = new CommandSettlements({
    chatHistoryService: services.chatHistoryService,
  });
  const transcript = new SessionTranscript({
    settings,
    settlements,
    modelInput,
  });
  const sessions = new ChatSessionCatalog({
    chatHistoryService: services.chatHistoryService,
    uiHistoryService: services.uiHistoryService,
    settings,
    fallbackExports,
    releaseSessionModels,
  });
  const rewrites = new ChatSessionRewrites({
    chatHistoryService: services.chatHistoryService,
    uiHistoryService: services.uiHistoryService,
    modelInput,
    transcript,
    fallbackExports,
  });
  const runSaves = new RunSaves({
    chatHistoryService: services.chatHistoryService,
    runs,
    sessions,
  });

  const fallbackSummary = new FallbackSummary({
    modelBindings,
    uiHistoryService: services.uiHistoryService,
    fallbackExports,
    passChat,
  });
  const ordinaryCompaction = new OrdinaryCompaction({
    decisions,
    fallbackSummary,
  });
  const zeroRetention = new ZeroRetentionRecovery({
    uiHistoryService: services.uiHistoryService,
    fallbackExports,
    passChat,
    localReadTerminal,
  });
  const compactionCommit = new CompactionCommit({
    chatHistoryService: services.chatHistoryService,
    modelBindings,
    transcript,
    runSaves,
    runs,
    events: helpers,
  });
  const compactor = new HistoryCompactor({
    modelBindings,
    nativeReplay,
    uiHistoryService: services.uiHistoryService,
    ordinary: ordinaryCompaction,
    zeroRetention,
    commit: compactionCommit,
    fallbackExports,
    events: helpers,
  });

  const planning = new ToolPlanning({
    terminalService: services.terminalService,
    mcpToolService: services.mcpToolService,
    settings,
  });
  const fileMutationTurns = new FileMutationTurns({
    planning,
    terminalService: services.terminalService,
  });
  const executionContexts = new ToolExecutionContexts({
    terminalService: services.terminalService,
    fileTransferService: services.fileTransferService,
    commandPolicyService: services.commandPolicyService,
    settings,
    host,
    runs,
    events: helpers,
  });
  const inbox = new RunInbox({ host, runs, events: helpers });

  const singleToolNodes = {
    tools: createToolsNode({
      planning,
      executionContexts,
      modelBindings,
      decisions,
      skillService: services.skillService,
      events: helpers,
    }),
    command_tools: createCommandToolsNode({
      terminalService: services.terminalService,
      planning,
      executionContexts,
      settlements,
      decisions,
      runs,
      events: helpers,
    }),
    file_tools: createFileToolsNode({
      mutationTurns: fileMutationTurns,
      planning,
      executionContexts,
      events: helpers,
    }),
    read_file: createReadFileNode({
      planning,
      modelBindings,
      executionContexts,
      events: helpers,
    }),
    mcp_tools: createMcpToolsNode({
      mcpToolService: services.mcpToolService,
      events: helpers,
    }),
  };
  const toolNodes = {
    getSingleToolNode: (toolCall: PlannedToolCall): SingleToolNode =>
      singleToolNodes[
        getSingleToolNodeName(toolCall.name, services.mcpToolService)
      ],
  };
  const nodes: AgentGraphNodes = {
    startup_message_builder: createStartupMessageBuilderNode({
      modelBindings,
      settings,
      terminalService: services.terminalService,
      skillService: services.skillService,
      memoryService: services.memoryService,
      imageAttachmentService: services.imageAttachmentService,
      passChat,
      events: helpers,
    }),
    token_pruner_runtime: createTokenPrunerNode({
      runs,
      inbox,
      modelBindings,
      nativeReplay,
      compactor,
    }),
    model_request: createModelRequestNode({
      runs,
      inbox,
      modelBindings,
      mainRequestTools,
      nativeReplay,
      modelInput,
      selfCorrection,
      compactor,
      settings,
      retrier: helpers,
      events: helpers,
    }),
    batch_toolcall_executor: createBatchToolcallExecutorNode({
      inbox,
      planning,
      events: helpers,
    }),
    parallel_tools: createParallelToolsNode({
      planning,
      toolNodes,
      events: helpers,
    }),
    flush_tool_supplements: createFlushToolSupplementsNode(),
    task_completion_guard: createTaskCompletionGuardNode({
      inbox,
      decisions,
      events: helpers,
    }),
    ...singleToolNodes,
    final_output: createFinalOutputNode({
      inbox,
      uiHistoryService: services.uiHistoryService,
      settings,
      events: helpers,
    }),
  };
  const routing = createGraphRouting({
    settings,
    mcpToolService: services.mcpToolService,
  });
  const graph = new AgentGraph(nodes, routing);

  const checkpointRecovery = new CheckpointRecovery({
    graph,
    runs,
    chatHistoryService: services.chatHistoryService,
    modelBindings,
    transcript,
    runSaves,
  });
  const runner = new AgentRunner({
    settings,
    sessions,
    modelBindings,
    selfCorrection,
    runs,
    chatHistoryService: services.chatHistoryService,
    modelInput,
    graph,
    transcript,
    runSaves,
    checkpointRecovery,
    events: helpers,
  });

  return {
    helpers,
    settings,
    host,
    runs,
    modelInput,
    modelBindings,
    mainRequestTools,
    nativeReplay,
    decisions,
    selfCorrection,
    releaseSessionModels,
    localReadTerminal,
    passChat,
    fallbackExports,
    settlements,
    transcript,
    sessions,
    rewrites,
    runSaves,
    fallbackSummary,
    ordinaryCompaction,
    zeroRetention,
    compactionCommit,
    compactor,
    planning,
    fileMutationTurns,
    executionContexts,
    inbox,
    toolNodes,
    nodes,
    routing,
    graph,
    checkpointRecovery,
    runner,
  };
}
