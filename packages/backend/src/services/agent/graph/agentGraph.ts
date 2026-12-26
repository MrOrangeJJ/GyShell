import type { Runnable } from "@langchain/core/runnables";
import { END, START, StateGraph } from "@langchain/langgraph";
import { TransientStateMemorySaver } from "../../AgentHelper/transientState";
import { AGENT_RECURSION_LIMIT } from "../../settings/agentSettings";
import { type AgentGraphState, StateAnnotation } from "./graphState";
import type { GraphRouting } from "./routing";

type AgentNode = Runnable<any, any>;

/** The graph's nodes by their graph names. */
export interface AgentGraphNodes {
  startup_message_builder: AgentNode;
  token_pruner_runtime: AgentNode;
  model_request: AgentNode;
  batch_toolcall_executor: AgentNode;
  parallel_tools: AgentNode;
  flush_tool_supplements: AgentNode;
  task_completion_guard: AgentNode;
  tools: AgentNode;
  command_tools: AgentNode;
  file_tools: AgentNode;
  read_file: AgentNode;
  mcp_tools: AgentNode;
  final_output: AgentNode;
}

const TOOL_CALL_NODES = [
  "tools",
  "command_tools",
  "file_tools",
  "read_file",
  "mcp_tools",
  "parallel_tools",
] as const;

/**
 * The compiled agent loop and its checkpoints. A session's checkpoint lives in memory, only while the session runs. The
 * graph is compiled once: its nodes and routes read settings, tools and models when they run.
 */
export class AgentGraph {
  private readonly checkpointer = new TransientStateMemorySaver();
  private readonly compiled: any;

  constructor(nodes: AgentGraphNodes, routing: GraphRouting) {
    this.compiled = compileAgentGraph(nodes, routing, this.checkpointer);
  }

  /** Runs the loop to its end on the session's thread. */
  invoke(
    initialState: Partial<AgentGraphState>,
    run: { sessionId: string; signal: AbortSignal },
  ): Promise<any> {
    return this.compiled.invoke(initialState, {
      recursionLimit: AGENT_RECURSION_LIMIT,
      signal: run.signal,
      durability: "exit",
      configurable: { thread_id: run.sessionId },
    });
  }

  /** The state the session's checkpoint holds. */
  getState(sessionId: string): Promise<any> {
    return this.compiled.getState({
      configurable: { thread_id: sessionId },
    });
  }

  async clearCheckpoint(sessionId: string): Promise<void> {
    try {
      // Clear MemorySaver state for this thread after task completion/error.
      await this.checkpointer.deleteThread(sessionId);
    } catch {
      // best-effort cleanup
    }
  }
}

function compileAgentGraph(
  nodes: AgentGraphNodes,
  routing: GraphRouting,
  checkpointer: TransientStateMemorySaver,
): any {
  const workflow = new StateGraph(StateAnnotation) as any;
  for (const [name, node] of Object.entries(nodes)) {
    workflow.addNode(name, node);
  }

  workflow.addEdge(START, "startup_message_builder");
  workflow.addEdge("startup_message_builder", "token_pruner_runtime");
  workflow.addEdge("token_pruner_runtime", "model_request");

  workflow.addEdge("model_request", "batch_toolcall_executor");
  workflow.addConditionalEdges(
    "batch_toolcall_executor",
    routing.routeModelOutput,
    [
      ...TOOL_CALL_NODES,
      "token_pruner_runtime",
      "task_completion_guard",
      "final_output",
    ],
  );

  workflow.addConditionalEdges(
    "task_completion_guard",
    routing.routeCompletionGuardOutput,
    ["token_pruner_runtime", "final_output"],
  );

  for (const name of TOOL_CALL_NODES) {
    workflow.addConditionalEdges(name, routing.routeAfterToolCall, [
      ...TOOL_CALL_NODES,
      "flush_tool_supplements",
      "token_pruner_runtime",
    ]);
  }
  workflow.addEdge("flush_tool_supplements", "token_pruner_runtime");

  workflow.addConditionalEdges("final_output", routing.routeFinalOutput, [
    "token_pruner_runtime",
    END,
  ]);

  return workflow.compile({ checkpointer });
}
