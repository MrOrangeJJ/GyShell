/** One piece of GyShell's work before it exits, such as saving state or closing a store or a server. */
export interface QuitStep {
  /** What the step does, for the log: "flush UI history state". */
  name: string;
  run: () => void | Promise<void>;
}

export interface QuitShutdown {
  /** Runs the steps the first time; every call returns that same run, which never rejects. */
  run(): Promise<void>;
  /** True once the run has ended. */
  readonly finished: boolean;
}

/**
 * GyShell's work before it exits, done once however a quit starts. The steps run in order. A step that fails is
 * logged and the next one still runs. A step whose promise is still pending after `limitMs` is logged and left
 * behind: a hung step must not keep a windowless GyShell running, which every later launch would wait on. The limit
 * cannot stop synchronous work: a step's synchronous part always runs to its end.
 */
export function createQuitShutdown(
  steps: () => QuitStep[],
  options: { limitMs: number; log?: (...args: unknown[]) => void },
): QuitShutdown {
  const log = options.log ?? console.error;
  let running: Promise<void> | null = null;
  let finished = false;

  const runStep = async (step: QuitStep): Promise<void> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<void>((resolve) => {
      timer = setTimeout(() => {
        log(`[Main] Quitting without waiting more for: ${step.name} (still running after ${options.limitMs} ms)`);
        resolve();
      }, options.limitMs);
    });
    try {
      await Promise.race([Promise.resolve().then(step.run), late]);
    } catch (error) {
      log(`[Main] Failed to ${step.name}:`, error);
    } finally {
      clearTimeout(timer);
    }
  };

  return {
    run() {
      if (!running) {
        running = (async () => {
          try {
            for (const step of steps()) await runStep(step);
          } catch (error) {
            log("[Main] Failed to list the quit steps:", error);
          } finally {
            finished = true;
          }
        })();
      }
      return running;
    },
    get finished() {
      return finished;
    },
  };
}
