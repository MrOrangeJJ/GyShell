import type { IpcMainInvokeEvent } from "electron";
import type { ElectronGatewayIpcServices } from "./services";

interface TrackedConsumer {
  terminalId: string;
  qualifiedConsumerId: string;
}

/**
 * The terminal views each window has attached to the output flow control. A view is known to the terminal service under
 * an id no other window can use, and a window that reloads, crashes or closes detaches all of its views: output held
 * back for a view that is gone would never go on.
 */
export class TerminalOutputConsumers {
  private outputConsumersByWebContentsId = new Map<
    number,
    Map<string, TrackedConsumer>
  >();
  private outputConsumerCleanupRegisteredWebContentsIds = new Set<number>();

  constructor(
    private readonly terminalService: Pick<
      ElectronGatewayIpcServices["terminalService"],
      "detachOutputConsumer"
    >,
  ) {}

  /** Returns the id to attach the view under. A view that shows another terminal now is detached from the last one. */
  track(
    event: IpcMainInvokeEvent,
    terminalId: string,
    consumerId: string,
  ): string {
    const webContentsId = event.sender.id;
    const qualifiedConsumerId = `electron-webcontents:${webContentsId}:${consumerId}`;
    let consumers = this.outputConsumersByWebContentsId.get(webContentsId);
    if (!consumers) {
      consumers = new Map();
      this.outputConsumersByWebContentsId.set(webContentsId, consumers);
    }
    if (
      !this.outputConsumerCleanupRegisteredWebContentsIds.has(webContentsId)
    ) {
      this.outputConsumerCleanupRegisteredWebContentsIds.add(webContentsId);
      const releaseConsumers = () => {
        const owned = this.outputConsumersByWebContentsId.get(webContentsId);
        this.outputConsumersByWebContentsId.delete(webContentsId);
        for (const consumer of owned?.values() || []) {
          this.terminalService.detachOutputConsumer(
            consumer.terminalId,
            consumer.qualifiedConsumerId,
          );
        }
      };
      event.sender.on("did-navigate", releaseConsumers);
      event.sender.on("render-process-gone", releaseConsumers);
      event.sender.once("destroyed", () => {
        this.outputConsumerCleanupRegisteredWebContentsIds.delete(
          webContentsId,
        );
        releaseConsumers();
      });
    }
    const previous = consumers.get(consumerId);
    if (previous && previous.terminalId !== terminalId) {
      this.terminalService.detachOutputConsumer(
        previous.terminalId,
        previous.qualifiedConsumerId,
      );
    }
    consumers.set(consumerId, { terminalId, qualifiedConsumerId });
    return qualifiedConsumerId;
  }

  untrack(
    webContentsId: number,
    consumerId: string,
  ): TrackedConsumer | undefined {
    const consumers = this.outputConsumersByWebContentsId.get(webContentsId);
    const tracked = consumers?.get(consumerId);
    consumers?.delete(consumerId);
    return tracked;
  }

  /** The id the window's view of this terminal is attached under; none when it shows another terminal by now. */
  find(
    webContentsId: number,
    terminalId: string,
    consumerId: string,
  ): string | undefined {
    const tracked = this.outputConsumersByWebContentsId
      .get(webContentsId)
      ?.get(consumerId);
    if (!tracked || tracked.terminalId !== terminalId) return undefined;
    return tracked.qualifiedConsumerId;
  }
}
