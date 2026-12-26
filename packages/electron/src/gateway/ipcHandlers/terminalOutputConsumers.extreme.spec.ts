import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { TerminalOutputConsumers } from "./terminalOutputConsumers";

const runCase = (name: string, fn: () => void): void => {
  fn();
  console.log(`PASS ${name}`);
};

const createWorld = () => {
  const detached: string[] = [];
  const consumers = new TerminalOutputConsumers({
    detachOutputConsumer: (terminalId, consumerId) => {
      detached.push(`${terminalId} ${consumerId}`);
    },
  });
  const openWindow = (id: number) => ({
    sender: Object.assign(new EventEmitter(), { id }),
  });
  const track = (
    window: ReturnType<typeof openWindow>,
    terminalId: string,
    consumerId: string,
  ) => consumers.track(window as any, terminalId, consumerId);
  return { consumers, detached, openWindow, track };
};

runCase("a view is found only by its own window, terminal and id", () => {
  const { consumers, openWindow, track } = createWorld();
  const qualified = track(openWindow(1), "t1", "view");

  assert.equal(consumers.find(1, "t1", "view"), qualified);
  assert.equal(consumers.find(1, "t2", "view"), undefined);
  assert.equal(consumers.find(1, "t1", "other"), undefined);
  assert.equal(consumers.find(2, "t1", "view"), undefined);
});

runCase(
  "an unknown view without a terminal id finds nothing and does not throw",
  () => {
    const { consumers, openWindow, track } = createWorld();
    const noTerminalId = undefined as unknown as string;

    assert.equal(consumers.find(1, noTerminalId, "view"), undefined);
    track(openWindow(1), "t1", "view");
    assert.equal(consumers.find(1, noTerminalId, "other"), undefined);
  },
);

runCase("a view that shows another terminal leaves the last one", () => {
  const { consumers, detached, openWindow, track } = createWorld();
  const window = openWindow(1);
  const qualified = track(window, "t1", "view");
  track(window, "t1", "view");
  assert.deepEqual(detached, []);

  track(window, "t2", "view");
  assert.deepEqual(detached, [`t1 ${qualified}`]);
  assert.equal(consumers.find(1, "t1", "view"), undefined);
});

runCase(
  "a view that detaches itself is forgotten and not detached again",
  () => {
    const { consumers, detached, openWindow, track } = createWorld();
    const window = openWindow(1);
    const qualifiedConsumerId = track(window, "t1", "view");

    assert.deepEqual(consumers.untrack(1, "view"), {
      terminalId: "t1",
      qualifiedConsumerId,
    });
    assert.equal(consumers.find(1, "t1", "view"), undefined);
    assert.equal(consumers.untrack(1, "view"), undefined);
    window.sender.emit("did-navigate");
    assert.deepEqual(detached, []);
  },
);

runCase(
  "a window that reloads, crashes or closes detaches its views, every time",
  () => {
    for (const event of ["did-navigate", "render-process-gone", "destroyed"]) {
      const { consumers, detached, openWindow, track } = createWorld();
      const [window, other] = [openWindow(1), openWindow(2)];
      const kept = track(other, "t1", "a");
      // a window is destroyed once, but can reload or crash again after its views came back
      for (let round = 0; round < (event === "destroyed" ? 1 : 3); round += 1) {
        detached.length = 0;
        const [a, b] = [track(window, "t1", "a"), track(window, "t2", "b")];
        window.sender.emit(event);
        window.sender.emit(event);
        assert.deepEqual(detached, [`t1 ${a}`, `t2 ${b}`], `${event} ${round}`);
        assert.equal(consumers.find(1, "t1", "a"), undefined, event);
      }
      assert.equal(consumers.find(2, "t1", "a"), kept, event);
      assert.ok(
        window.sender.listenerCount("did-navigate") <= 1,
        "one listener per window, not per view",
      );
    }
  },
);
