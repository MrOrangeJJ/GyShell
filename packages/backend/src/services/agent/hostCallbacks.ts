import type {
  QueuedAgentInsertionAcknowledger,
  QueuedAgentInsertionAvailabilityWaiter,
  QueuedAgentInsertionEnqueuer,
  QueuedAgentInsertionProvider,
  RunBackgroundExecCommandCompleter,
  RunBackgroundExecCommandRegistrar,
  RunBackgroundFileTransferCompleter,
  RunBackgroundFileTransferRegistrar,
  UnfinishedRunBackgroundExecCommandProvider,
  UnfinishedRunBackgroundFileTransferProvider,
} from "../AgentHelper/queuedInsertions";

export type FeedbackWaiter = (
  messageId: string,
  timeoutMs?: number,
) => Promise<any | null>;

/**
 * What the host (GatewayService) lends the agent, set through the set* methods of AgentService_v2 and null until then.
 * Collaborators hold this object and read a callback when they need it, so a callback set later is seen too.
 */
export interface AgentHostCallbacks {
  waitForFeedback: FeedbackWaiter | null;
  queuedInsertionProvider: QueuedAgentInsertionProvider | null;
  queuedInsertionAcknowledger: QueuedAgentInsertionAcknowledger | null;
  queuedInsertionAvailabilityWaiter: QueuedAgentInsertionAvailabilityWaiter | null;
  queuedInsertionEnqueuer: QueuedAgentInsertionEnqueuer | null;
  backgroundExecCommandRegistrar: RunBackgroundExecCommandRegistrar | null;
  backgroundExecCommandCompleter: RunBackgroundExecCommandCompleter | null;
  unfinishedBackgroundExecCommandProvider: UnfinishedRunBackgroundExecCommandProvider | null;
  backgroundFileTransferRegistrar: RunBackgroundFileTransferRegistrar | null;
  backgroundFileTransferCompleter: RunBackgroundFileTransferCompleter | null;
  unfinishedBackgroundFileTransferProvider: UnfinishedRunBackgroundFileTransferProvider | null;
}

export function createAgentHostCallbacks(): AgentHostCallbacks {
  return {
    waitForFeedback: null,
    queuedInsertionProvider: null,
    queuedInsertionAcknowledger: null,
    queuedInsertionAvailabilityWaiter: null,
    queuedInsertionEnqueuer: null,
    backgroundExecCommandRegistrar: null,
    backgroundExecCommandCompleter: null,
    unfinishedBackgroundExecCommandProvider: null,
    backgroundFileTransferRegistrar: null,
    backgroundFileTransferCompleter: null,
    unfinishedBackgroundFileTransferProvider: null,
  };
}
