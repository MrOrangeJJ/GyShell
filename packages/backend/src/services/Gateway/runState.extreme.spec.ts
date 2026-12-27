import type { FeedbackWaiter } from "../../command-policy/FileCommandPolicyStore";
import { GatewayService } from "./GatewayService";
import type { StartTaskInput, StartTaskMode } from "./types";
import { UIHistoryService } from "../UIHistoryService";

const assertEqual = <T>(actual: T, expected: T, message: string): void => {
  if (actual !== expected) {
    throw new Error(
      `${message}. expected=${String(expected)} actual=${String(actual)}`,
    );
  }
};

const assertRejects = async (
  fn: () => Promise<unknown>,
  pattern: RegExp,
  message: string,
): Promise<void> => {
  try {
    await fn();
    throw new Error(`${message}: expected rejection`);
  } catch (error) {
    const actualMessage =
      error instanceof Error ? error.message : String(error);
    if (!pattern.test(actualMessage)) {
      throw new Error(
        `${message}: unexpected error message "${actualMessage}"`,
      );
    }
  }
};

const runCase = async (
  name: string,
  fn: () => Promise<void> | void,
): Promise<void> => {
  await fn();
  console.log(`PASS ${name}`);
};

class FakeAgentRuntime {
  renamedSessions: Array<{ sessionId: string; title: string }> = [];
  deleteError: Error | null = null;
  eventPublisher: ((sessionId: string, event: any) => void) | null = null;

  onRun:
    | ((
        context: unknown,
        input: StartTaskInput,
        signal: AbortSignal,
        startMode: StartTaskMode,
      ) => Promise<void> | void)
    | null = null;

  setEventPublisher(publisher: (sessionId: string, event: any) => void): void {
    this.eventPublisher = publisher;
  }

  publishEvent(sessionId: string, event: any): void {
    this.eventPublisher?.(sessionId, event);
  }

  setFeedbackWaiter(): void {}

  setQueuedInsertionProvider(): void {}

  setQueuedInsertionAcknowledger(): void {}

  setQueuedInsertionAvailabilityWaiter(): void {}

  setQueuedInsertionEnqueuer(): void {}

  setBackgroundExecCommandRegistrar(): void {}

  setBackgroundExecCommandCompleter(): void {}

  setUnfinishedBackgroundExecCommandProvider(): void {}

  async run(
    context: unknown,
    input: StartTaskInput,
    signal: AbortSignal,
    startMode: StartTaskMode = "normal",
  ): Promise<void> {
    await this.onRun?.(context, input, signal, startMode);
  }

  isAbortError(error: unknown): boolean {
    return error instanceof Error && error.name === "AbortError";
  }

  releaseSessionModelBinding(): void {}

  listStoredChatSessions(): any[] {
    return [];
  }

  listStoredChatSessionSummaries(): any[] {
    return [];
  }

  loadChatSession(): null {
    return null;
  }

  deleteChatSession(): void {
    if (this.deleteError) throw this.deleteError;
  }

  deleteChatSessions(): void {
    if (this.deleteError) throw this.deleteError;
  }

  renameChatSession(sessionId: string, title: string): void {
    this.renamedSessions.push({ sessionId, title });
  }

  exportChatSession(): null {
    return null;
  }

  rollbackToMessage(): { ok: boolean; removedCount: number } {
    return { ok: false, removedCount: 0 };
  }

  branchFromMessage(): { ok: boolean } {
    return { ok: false };
  }
}

class FakeUIHistoryService {
  readonly recordedEvents: Array<{ sessionId: string; event: any }> = [];
  readonly flushCalls: string[] = [];
  readonly flushOptions: any[] = [];

  recordEvent(sessionId: string, event: any): any[] {
    this.recordedEvents.push({ sessionId, event });
    return [];
  }

  flush(sessionId?: string, options?: any): void {
    if (sessionId) {
      this.flushCalls.push(sessionId);
      this.flushOptions.push(options);
    }
  }

  getAllSessionSummaries(): any[] {
    return [];
  }

  getSession(): null {
    return null;
  }

  getMaxUiRevision(): number {
    return 0;
  }

  getUiRevision(): number {
    return 0;
  }

  noteUiRevision(): void {}
}

const createGatewayWithUiHistory = (
  uiHistory: FakeUIHistoryService | UIHistoryService,
): {
  gateway: GatewayService;
  agent: FakeAgentRuntime;
  policy: { waiter?: FeedbackWaiter };
} => {
  const agent = new FakeAgentRuntime();
  const policy: { waiter?: FeedbackWaiter } = {};
  const gateway = new GatewayService(
    {
      setRawEventPublisher: () => {},
      getAllTerminals: () => [],
    } as any,
    agent as any,
    uiHistory as any,
    {
      setFeedbackWaiter: (waiter: FeedbackWaiter) => (policy.waiter = waiter),
    } as any,
    {
      getSettings: () =>
        ({
          models: {
            activeProfileId: "profile-1",
          },
        }) as any,
    } as any,
    {
      on: () => ({}),
    } as any,
  );
  return { gateway, agent, policy };
};

const createGateway = (): {
  gateway: GatewayService;
  agent: FakeAgentRuntime;
  uiHistory: FakeUIHistoryService;
} => {
  const uiHistory = new FakeUIHistoryService();
  return { ...createGatewayWithUiHistory(uiHistory), uiHistory };
};

const run = async (): Promise<void> => {
  await runCase(
    "only an approval that a run waits for now is pending: not an answered, expired or stopped one",
    async () => {
      const messages: any[] = [
        { role: "user", type: "text", content: "old" },
        {
          role: "system",
          type: "ask",
          content: "rm old",
          timestamp: 1,
          metadata: { approvalId: "old" },
        },
        { role: "user", type: "text", content: "new" },
      ];
      const uiHistory = new FakeUIHistoryService();
      Object.assign(uiHistory, {
        getMessages: () => messages,
        recordFeedbackDecision: () => null,
      });
      const { gateway, agent, policy } = createGatewayWithUiHistory(uiHistory);
      const waits: Record<string, Promise<unknown>> = {};
      const ask = (approvalId: string, timeoutMs: number): void => {
        messages.push({
          role: "system",
          type: "ask",
          content: `run ${approvalId}`,
          timestamp: 1_000,
          metadata: {
            approvalId,
            command: `run ${approvalId}`,
            toolName: "exec_command",
          },
        });
        waits[approvalId] = policy.waiter!(approvalId, timeoutMs);
      };
      const pending = (): string[] =>
        gateway.listPendingApprovals().map((approval) => approval.approvalId);
      let finish = (): void => {};
      agent.onRun = () => new Promise<void>((resolve) => (finish = resolve));
      assertEqual(pending().length, 0, "no run, nothing pending");
      const dispatched = gateway.dispatchTask("session-1", "new");
      await new Promise((resolve) => setTimeout(resolve, 5));
      ask("answered", 60_000);
      ask("expired", 20);
      ask("open", 60_000);
      assertEqual(
        pending().join(),
        "answered,expired,open",
        "all are waited for",
      );
      const [first] = gateway.listPendingApprovals();
      assertEqual(
        [
          first.sessionId,
          first.command,
          first.toolName,
          first.expiresAt - first.askedAt,
        ].join(),
        "session-1,run answered,exec_command,120000",
        "what a client is told of an approval",
      );
      assertEqual(gateway.submitFeedback("answered", { decision: "allow" }).ok, true, "an answer that is waited for");
      // the command runs now, and listens under the same id for "skip wait"
      const skipped = (gateway as any).waitForFeedback("answered", 60_000);
      assertEqual(gateway.submitFeedback("answered", { decision: "deny" }).ok, false, "a second answer comes too late");
      assertEqual(gateway.submitFeedback("answered", { type: "SKIP_WAIT" }).ok, true, "skipping is another matter");
      assertEqual((await skipped)?.type, "SKIP_WAIT", "and is heard, whatever answers came before it");
      await waits.answered;
      assertEqual(
        pending().join(),
        "expired,open",
        "answered: no longer pending, even before the transcript says so",
      );
      await waits.expired;
      assertEqual(pending().join(), "open", "expired: nobody waits for it");
      assertEqual(gateway.submitFeedback("expired", { decision: "allow" }).ok, false, "nor takes an answer");
      const stop = new AbortController();
      const stopped = policy.waiter!("stopped", 60_000, stop.signal);
      stop.abort();
      assertEqual(
        await Promise.race([
          stopped,
          new Promise((resolve) => setTimeout(resolve, 200, "still waiting")),
        ]),
        null,
        "a stopped run gives up its question at once",
      );
      assertEqual(gateway.submitFeedback("stopped", { decision: "allow" }).ok, false, "and says so to an answer");
      assertEqual(gateway.submitFeedback("early", { type: "SKIP_WAIT" }).ok, true, "other feedback may come first");
      assertEqual(gateway.isSessionBusy("session-1"), true, "the run is on");
      finish();
      await dispatched;
      assertEqual(pending().length, 0, "the run ended");
      assertEqual(
        gateway.isSessionBusy("session-1"),
        false,
        "the session is free",
      );
      assertEqual(
        gateway.isSessionBusy("unknown"),
        false,
        "an unknown session is not busy",
      );
      gateway.submitFeedback("open", { decision: "deny" });
    },
  );

  await runCase("how the last run ended is recorded: finished, failed, stopped, and not yet", async () => {
    const { gateway, agent } = createGateway();
    const ended = (): string => JSON.stringify(gateway.getLastRunOutcome("s"));
    assertEqual(gateway.getLastRunOutcome("s"), undefined, "no run yet");
    agent.onRun = async () => {};
    await gateway.dispatchTask("s", "a");
    assertEqual(ended(), '{"state":"completed"}', "finished");
    agent.onRun = async () => {
      throw new Error("no credit");
    };
    await gateway.dispatchTask("s", "b").catch(() => undefined);
    assertEqual(ended(), '{"state":"failed","error":"no credit"}', "failed");
    // the agent saves what it has and returns when it is stopped, exactly as when it is done
    agent.onRun = (_context, _input, signal) =>
      new Promise<void>((resolve) => signal.addEventListener("abort", () => setTimeout(resolve, 20)));
    const run = gateway.dispatchTask("s", "c");
    await new Promise((resolve) => setTimeout(resolve, 5));
    assertEqual(gateway.getLastRunOutcome("s"), undefined, "a new run has not ended");
    await gateway.stopTask("s");
    await run;
    assertEqual(ended(), '{"state":"stopped"}', "stopped");
  });

  await runCase("run-state listener tracks dispatch completion", async () => {
    const { gateway, agent } = createGateway();
    const activeCounts: number[] = [];

    gateway.onRunStateChanged((snapshot) => {
      activeCounts.push(snapshot.activeCount);
    });

    agent.onRun = async () => {};
    await gateway.dispatchTask("session-1", "hello");

    assertEqual(
      activeCounts.join(","),
      "0,1,0",
      "listener should see idle, running, idle",
    );
  });

  await runCase("run-state listener tracks manual stop", async () => {
    const { gateway, agent } = createGateway();
    const activeCounts: number[] = [];

    gateway.onRunStateChanged((snapshot) => {
      activeCounts.push(snapshot.activeCount);
    });
    agent.onRun = async (_context, _input, signal) => {
      await new Promise<void>((_resolve, reject) => {
        signal.addEventListener(
          "abort",
          () => {
            const error = new Error("AbortError");
            error.name = "AbortError";
            reject(error);
          },
          { once: true },
        );
      });
    };

    const task = gateway.dispatchTask("session-1", "hello");
    await Promise.resolve();
    await gateway.stopTask("session-1");
    await task;

    assertEqual(
      activeCounts.join(","),
      "0,1,0",
      "manual stop should release the active run state",
    );
  });

  await runCase(
    "pause and resume preserve exact session identity and active runtime state",
    async () => {
      const { gateway, agent } = createGateway();
      const exactSessionId = "  Session::会话  ";
      let releaseRun: () => void = () => undefined;
      agent.onRun = async () => {
        await new Promise<void>((resolve) => {
          releaseRun = resolve;
        });
      };

      const task = gateway.dispatchTask(exactSessionId, "hello");
      await Promise.resolve();
      assertEqual(
        gateway.getSession(exactSessionId)?.status,
        "running",
        "the exact session should enter running state",
      );

      await gateway.pauseTask("Session::会话");
      assertEqual(
        gateway.getSession(exactSessionId)?.status,
        "running",
        "a trimmed lookalike must not pause the opaque session",
      );
      await gateway.pauseTask(exactSessionId);
      assertEqual(
        gateway.getSession(exactSessionId)?.status,
        "paused",
        "the exact selector should pause the active session",
      );
      await gateway.resumeTask(exactSessionId);
      assertEqual(
        gateway.getSession(exactSessionId)?.status,
        "running",
        "resume should restore the live run state without creating a new run",
      );

      releaseRun();
      await task;
      assertEqual(
        gateway.getSession(exactSessionId)?.status,
        "idle",
        "the resumed run should still use normal completion cleanup",
      );
    },
  );

  await runCase(
    "pause is status-only and natural completion still owns cleanup",
    async () => {
      const { gateway, agent } = createGateway();
      let releaseRun: () => void = () => undefined;
      let executionContinued = false;
      const activeCounts: number[] = [];
      gateway.onRunStateChanged((snapshot) => {
        activeCounts.push(snapshot.activeCount);
      });
      agent.onRun = async () => {
        await new Promise<void>((resolve) => {
          releaseRun = resolve;
        });
        executionContinued = true;
      };

      const task = gateway.dispatchTask("session-status-only", "hello");
      await Promise.resolve();
      await gateway.pauseTask("session-status-only");
      assertEqual(
        gateway.getSession("session-status-only")?.status,
        "paused",
        "pause should expose the status annotation",
      );

      releaseRun();
      await task;
      assertEqual(
        executionContinued,
        true,
        "status-only pause must not be represented as suspended execution",
      );
      assertEqual(
        gateway.getSession("session-status-only")?.status,
        "idle",
        "natural completion must clear a paused annotation",
      );
      assertEqual(
        activeCounts.join(","),
        "0,1,0",
        "pause/resume annotations must not emit false active-run transitions",
      );

      await gateway.resumeTask("session-status-only");
      assertEqual(
        gateway.getSession("session-status-only")?.status,
        "idle",
        "resume after completion must not create a run",
      );
    },
  );

  await runCase("stopTask aborts and clears a status-only paused run", async () => {
    const { gateway, agent } = createGateway();
    agent.onRun = async (_context, _input, signal) => {
      await new Promise<void>((_resolve, reject) => {
        signal.addEventListener(
          "abort",
          () => {
            const error = new Error("AbortError");
            error.name = "AbortError";
            reject(error);
          },
          { once: true },
        );
      });
    };

    const task = gateway.dispatchTask("session-paused-stop", "hello");
    await Promise.resolve();
    await gateway.pauseTask("session-paused-stop");
    await gateway.stopTask("session-paused-stop", { waitForCompletion: true });
    await task;

    const context = gateway.getSession("session-paused-stop");
    assertEqual(context?.status, "idle", "stop must clear paused status");
    assertEqual(context?.activeRunId, null, "stop must clear the active run id");
    assertEqual(
      context?.abortController,
      null,
      "stop must clear the abort controller",
    );
  });

  await runCase(
    "pause and resume reject malformed selectors and no-op for absent sessions",
    async () => {
      const { gateway } = createGateway();
      for (const selector of [null, 17, "   ", "\ud800"]) {
        await assertRejects(
          () => gateway.pauseTask(selector as any),
          /Session id is required/,
          "pauseTask should reject malformed session ids",
        );
        await assertRejects(
          () => gateway.resumeTask(selector as any),
          /Session id is required/,
          "resumeTask should reject malformed session ids",
        );
      }

      await gateway.pauseTask("missing-session");
      await gateway.resumeTask("missing-session");
      assertEqual(
        gateway.getSession("missing-session"),
        undefined,
        "pause/resume must not materialize a missing session",
      );
    },
  );

  await runCase("session rename broadcasts a UI update to every client", () => {
    const { gateway, agent } = createGateway();
    const updates: any[] = [];
    gateway.registerTransport({
      id: "rename-observer",
      type: "other",
      send: () => {},
      emitEvent: () => {},
      sendUIUpdate: (action) => updates.push(action),
    });
    gateway.registerSession("session-1", "window-a");
    gateway.registerSession("session-1", "window-b");
    gateway.unregisterSession("session-1", "window-a");

    gateway.renameSession("session-1", "Renamed Chat");

    assertEqual(
      JSON.stringify(agent.renamedSessions),
      JSON.stringify([{ sessionId: "session-1", title: "Renamed Chat" }]),
      "rename should persist through the agent runtime",
    );
    assertEqual(
      JSON.stringify(updates),
      JSON.stringify([
        {
          type: "SESSION_RENAMED",
          sessionId: "session-1",
          title: "Renamed Chat",
          uiRevision: 1,
        },
      ]),
      "rename should fan out through the canonical UI update transport",
    );
  });

  await runCase("renderer owner cleanup releases empty sessions", () => {
    const { gateway } = createGateway();
    gateway.registerSession("session-owner-cleanup", "window-a");
    gateway.unregisterSessionOwner("window-a");

    let renameRejected = false;
    try {
      gateway.renameSession("session-owner-cleanup", "Must not persist");
    } catch {
      renameRejected = true;
    }

    assertEqual(
      renameRejected,
      true,
      "an empty session should stop being renameable after its last renderer owner exits",
    );
  });

  await runCase("deleted sessions reject delayed rename resurrection", async () => {
    const { gateway, agent, uiHistory } = createGateway();
    gateway.registerSession("session-deleted");
    await gateway.deleteChatSession("session-deleted");

    agent.publishEvent("session-deleted", {
      type: "command_finished",
      isNowait: true,
      commandOutput: { executionState: "finished" },
    });

    let registerRejected = false;
    let renameRejected = false;
    let dispatchRejected = false;
    try {
      gateway.registerSession("session-deleted");
    } catch {
      registerRejected = true;
    }
    try {
      gateway.renameSession("session-deleted", "Must not return");
    } catch {
      renameRejected = true;
    }
    try {
      await gateway.dispatchTask("session-deleted", "Must not run");
    } catch {
      dispatchRejected = true;
    }

    assertEqual(
      registerRejected,
      true,
      "deleted ids should remain tombstoned for this gateway lifetime",
    );
    assertEqual(
      renameRejected,
      true,
      "a delayed rename must not recreate deleted history rows",
    );
    assertEqual(
      dispatchRejected,
      true,
      "a delayed task dispatch must not recreate a deleted session",
    );
    assertEqual(
      gateway.getSession("session-deleted"),
      undefined,
      "rejected dispatch must not recreate a runtime context",
    );
    assertEqual(
      agent.renamedSessions.length,
      0,
      "rejected rename must not reach persistence",
    );
    assertEqual(
      uiHistory.recordedEvents.length,
      0,
      "a late background completion must not recreate deleted UI history",
    );
    assertEqual(
      uiHistory.flushCalls.length,
      0,
      "a deleted session must not be flushed after its tombstone",
    );
  });

  await runCase("every typed nowait transition creates its own durability boundary", () => {
    const { agent, uiHistory } = createGateway();
    agent.publishEvent("session-nowait", {
      type: "command_finished",
      isNowait: true,
      commandOutput: { executionState: "running" },
    });
    assertEqual(
      uiHistory.flushCalls.length,
      1,
      "the initial running handoff must survive a restart before completion",
    );

    agent.publishEvent("session-nowait", {
      type: "command_finished",
      isNowait: true,
      commandOutput: { executionState: "finished" },
    });
    assertEqual(
      uiHistory.recordedEvents.length,
      2,
      "both running and final nowait snapshots should update live history",
    );
    assertEqual(
      uiHistory.flushCalls.join(","),
      "session-nowait,session-nowait",
      "both running and final background transitions must be durable",
    );
    assertEqual(
      uiHistory.flushOptions.every(
        (options) => options?.preserveLiveTransientState === true,
      ),
      true,
      "background durability must not clear transient state from a concurrent active run",
    );
  });

  await runCase(
    "manual stop persists a command-running handoff published after done",
    async () => {
      const { gateway, agent, uiHistory } = createGateway();
      agent.onRun = async (_context, _input, signal) => {
        await new Promise<void>((_resolve, reject) => {
          signal.addEventListener(
            "abort",
            () => {
              queueMicrotask(() => {
                agent.publishEvent("session-stop-running", {
                  type: "command_finished",
                  isNowait: true,
                  commandOutput: { executionState: "running" },
                });
                const error = new Error("AbortError");
                error.name = "AbortError";
                reject(error);
              });
            },
            { once: true },
          );
        });
      };

      const task = gateway.dispatchTask("session-stop-running", "hello");
      await Promise.resolve();
      await gateway.stopTask("session-stop-running");
      await task;

      assertEqual(
        uiHistory.recordedEvents
          .map(({ event }) =>
            event.type === "command_finished"
              ? `${event.type}:${event.commandOutput?.executionState}`
              : event.type,
          )
          .join(","),
        "done,command_finished:running",
        "the regression fixture must preserve the real stop/event ordering",
      );
      assertEqual(
        uiHistory.flushCalls.join(","),
        "session-stop-running,session-stop-running",
        "the late running handoff must flush after the earlier done boundary",
      );
      assertEqual(
        uiHistory.flushOptions[1]?.preserveLiveTransientState,
        true,
        "the late running snapshot must persist without mutating newer live state",
      );
    },
  );

  await runCase(
    "manual-stop running handoff survives store reload as outcome unknown",
    async () => {
      const persistedSessions = new Map<string, any>();
      const persistedSummaries = new Map<string, any>();
      const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;
      const store = {
        listUiSessionSummaries: () =>
          [...persistedSummaries.values()].map(clone),
        listUiSessions: () => [...persistedSessions.values()].map(clone),
        loadUiSession: (sessionId: string) => {
          const session = persistedSessions.get(sessionId);
          return session ? clone(session) : null;
        },
        saveUiSessions: (
          entries: Array<{ session: { id: string }; summary: { id: string } }>,
        ) => {
          entries.forEach(({ session, summary }) => {
            persistedSessions.set(session.id, clone(session));
            persistedSummaries.set(summary.id, clone(summary));
          });
        },
        deleteUiSessions: () => {},
      } as any;
      const uiHistory = new UIHistoryService({ store });
      const { gateway, agent } = createGatewayWithUiHistory(uiHistory);
      const runningContract = {
        contractVersion: 1,
        terminalId: "terminal-stop-durable",
        historyCommandMatchId: "task-stop-durable",
        executionState: "running",
        exitCode: null,
        capture: {
          state: "in_progress",
          observedUtf8Bytes: 7,
          retainedUtf8Bytes: 7,
          availableLineCount: 1,
          revision: 1,
          terminalControlsObserved: false,
        },
        presentation: {
          state: "full",
          returnedUtf8Bytes: 7,
          hasMoreCapturedOutput: false,
          pollCursor: "process-local-stop-cursor",
        },
      };

      agent.onRun = async (_context, _input, signal) => {
        agent.publishEvent("session-stop-durable", {
          type: "command_started",
          messageId: "message-stop-durable",
          commandId: "message-stop-durable",
          command: "long-running",
          tabName: "Terminal",
        });
        await new Promise<void>((_resolve, reject) => {
          signal.addEventListener(
            "abort",
            () => {
              queueMicrotask(() => {
                agent.publishEvent("session-stop-durable", {
                  type: "command_finished",
                  messageId: "message-stop-durable",
                  commandId: "message-stop-durable",
                  command: "long-running",
                  tabName: "Terminal",
                  outputDelta: "partial",
                  outputMode: "replace",
                  isNowait: true,
                  commandOutput: runningContract,
                });
                const error = new Error("AbortError");
                error.name = "AbortError";
                reject(error);
              });
            },
            { once: true },
          );
        });
      };

      const task = gateway.dispatchTask("session-stop-durable", "hello");
      await Promise.resolve();
      await gateway.stopTask("session-stop-durable");
      await task;

      const persistedContract = persistedSessions
        .get("session-stop-durable")
        ?.messages.find(
          (message: any) =>
            message.metadata?.commandId === "message-stop-durable",
        )?.metadata?.commandOutput;
      assertEqual(
        persistedContract?.executionState,
        "running",
        "the post-stop handoff must reach durable storage before restart",
      );

      const reloaded = new UIHistoryService({ store });
      const recoveredContract = reloaded
        .getSession("session-stop-durable")
        ?.messages.find(
          (message) =>
            message.metadata?.commandId === "message-stop-durable",
        )?.metadata?.commandOutput;
      assertEqual(
        recoveredContract?.executionState,
        "outcome_unknown",
        "restart must not claim that a process-local running command is still tracked",
      );
      assertEqual(
        recoveredContract?.capture.reason,
        "tracking_lost",
        "restart recovery must explain why command completeness became unknown",
      );
    },
  );

  await runCase("session deletion tombstones before waiting for stop", async () => {
    const { gateway, agent } = createGateway();
    agent.onRun = (_context, _input, signal) =>
      new Promise<void>((_resolve, reject) => {
        signal.addEventListener(
          "abort",
          () => {
            const error = new Error("AbortError");
            error.name = "AbortError";
            reject(error);
          },
          { once: true },
        );
      });
    const running = gateway.dispatchTask("session-deleting", "Running");
    // the delete's stop of the running run is held until released
    let releaseStop: () => void = () => {};
    const stopHeld = new Promise<void>((resolve) => {
      releaseStop = resolve;
    });
    const stopTask = gateway.stopTask.bind(gateway);
    let stopCalls = 0;
    gateway.stopTask = async (...args: Parameters<GatewayService["stopTask"]>) => {
      stopCalls += 1;
      await stopHeld;
      await stopTask(...args);
    };

    const deletion = gateway.deleteChatSession("session-deleting");
    await Promise.resolve();
    assertEqual(stopCalls, 1, "precondition: the delete waits for the running run to stop");

    let dispatchRejected = false;
    try {
      await gateway.dispatchTask("session-deleting", "Must not race delete");
    } catch {
      dispatchRejected = true;
    }

    assertEqual(
      dispatchRejected,
      true,
      "dispatch should reject as soon as deletion begins",
    );
    releaseStop();
    await deletion;
    await running;
    assertEqual(
      gateway.getSession("session-deleting"),
      undefined,
      "the delete finished once the run stopped",
    );
  });

  await runCase("failed persistence deletion rolls back the tombstone", async () => {
    const { gateway, agent } = createGateway();
    agent.deleteError = new Error("storage unavailable");

    let deletionRejected = false;
    try {
      await gateway.deleteChatSession("session-delete-failed");
    } catch {
      deletionRejected = true;
    }
    assertEqual(deletionRejected, true, "storage deletion errors should surface");

    agent.deleteError = null;
    await gateway.dispatchTask("session-delete-failed", "Recovery run");
    assertEqual(
      gateway.getSession("session-delete-failed")?.sessionId,
      "session-delete-failed",
      "failed deletion must not strand the retained UI session behind a tombstone",
    );
  });
};

// a case left waiting forever (a dispatch that waits for a held stop instead of being refused) empties the event
// loop with run() still pending: that fails the run instead of exiting 0
let settled = false;
process.once("beforeExit", () => {
  if (settled) return;
  console.error("A Gateway run-state case never settled.");
  process.exitCode = 1;
});

run()
  .then(() => {
    console.log("All Gateway run-state extreme tests passed.");
  })
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(() => {
    settled = true;
  });
