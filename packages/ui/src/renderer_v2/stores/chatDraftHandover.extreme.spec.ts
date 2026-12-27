/**
 * Extreme tests for a draft that follows its chat from window to window: the stores of several windows with the main
 * process's own exchange between them.
 */
import assert from "node:assert/strict";
import { AppStore } from "./AppStore";

// the main process's module is no part of the renderer's TypeScript project
const exchangeModule: string = "../../../../electron/src/main/ChatDraftExchange";
const { ChatDraftExchange } = await import(exchangeModule);

// Node has files, but no reader of the browser's kind
(globalThis as any).FileReader = class {
  result = "";
  onload: () => void = () => undefined;
  readAsDataURL(file: Blob): void {
    void file.text().then((text) => {
      this.result = `data:;base64,${btoa(text)}`;
      this.onload();
    });
  }
};

const runCase = async (name: string, fn: () => Promise<void>): Promise<void> => {
  await fn();
  console.log(`PASS ${name}`);
};
const settle = () => new Promise((resolve) => setTimeout(resolve, 5));

const setUp = (names: string[], sessionId = "chat") => {
  const exchange = new ChatDraftExchange();
  const started: string[] = [];
  const windows = new Map<string, AppStore>();
  let current = names[0];
  let saveImage: () => Promise<unknown> = async () => ({ attachmentId: "stored" });
  let failLeaving = false;
  let runTask: (input: any, options: any) => Promise<void> = async () => undefined;
  const announce = (sessionIds: string[], from?: string) =>
    windows.forEach((store, name) => {
      if (name === from) return;
      const owned = sessionIds.filter((id) => store.getOwnedTabIds("chat").includes(id));
      as(name, () => (store as any).collectChatDrafts(owned));
    });
  const answer = {
    "windowing.leaveChatDrafts": async (parcels: any[]) => {
      if (failLeaving) throw new Error("no answer");
      const from = current;
      exchange.leave(structuredClone(parcels));
      announce(parcels.map((parcel) => parcel.sessionId), from);
    },
    "windowing.leaveChatDraftsForClose": (parcels: any[]) => exchange.leaveForClose(names.indexOf(current), structuredClone(parcels)),
    "windowing.collectChatDrafts": async (ids: string[]) => structuredClone(exchange.collect(names.indexOf(current), ids)),
    "agent.startTask": (_id: string, input: any, options: any) => {
      started.push(input.text);
      return runTask(input, options);
    },
    "system.saveImageAttachment": () => saveImage(),
  } as Record<string, any>;
  (globalThis as any).window = {
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    gyshell: new Proxy({}, { get: (_target, group: string) => new Proxy({}, { get: (_own, name: string) => answer[`${group}.${name}`] ?? (async () => undefined) }) }),
  };
  /** Does something in one of the windows. */
  const as = <T>(name: string, fn: () => T): T => {
    const before = current;
    current = name;
    try {
      return fn();
    } finally {
      current = before;
    }
  };
  for (const name of names) {
    const store = new AppStore();
    store.chat.ensureSession(sessionId, "Chat");
    windows.set(name, store);
  }
  // the first window has the chat
  names.slice(1).forEach((name) => as(name, () => windows.get(name)!.suppressTabs("chat", [sessionId], { syncLayout: false })));
  const draftOf = (name: string) => windows.get(name)!.chat.getSessionById(sessionId)!.draft;
  return {
    exchange, started, as, draftOf,
    texts: () => names.map((name) => draftOf(name).body.text),
    /** The chat's tab moves: the target takes it, then the source hides it (or the other way round). */
    move: async (from: string, to: string, targetFirst = true) => {
      const steps = [
        () => as(to, () => windows.get(to)!.unsuppressTabs("chat", [sessionId], { syncLayout: false })),
        () => as(from, () => windows.get(from)!.suppressTabs("chat", [sessionId], { syncLayout: false })),
      ];
      for (const step of targetFirst ? steps : steps.reverse()) {
        step();
        await settle();
      }
    },
    /** The window closes, and its chat goes back to `to`. */
    close: async (name: string, to: string) => {
      as(name, () => windows.get(name)!.leaveChatDraftsForClose());
      windows.delete(name);
      announce(exchange.releaseClosedWindow(names.indexOf(name)));
      as(to, () => windows.get(to)!.unsuppressTabs("chat", [sessionId], { syncLayout: false }));
      await settle();
    },
    send: (name: string) => as(name, () => windows.get(name)!.sendChatDraft(sessionId, { toQueue: false })),
    /** Writes a message and puts it into the chat's queue. */
    queue: async (name: string, text: string) => {
      draftOf(name).write({ text, html: text });
      await as(name, () => windows.get(name)!.sendChatDraft(sessionId, { toQueue: true }));
      return windows.get(name)!.chat.queue.getQueue(sessionId).at(-1)!;
    },
    /** A message row arrives in the window's chat. */
    row: (name: string, role: string, inSession = sessionId) =>
      windows.get(name)!.chat.handleUiUpdate({ type: "ADD_MESSAGE", sessionId: inSession, message: { id: `row-${Math.random()}`, role, type: "text", content: "" } }),
    setRunTask: (next: typeof runTask) => { runTask = next; },
    setSaveImage: (next: () => Promise<unknown>) => { saveImage = next; },
    setFailLeaving: (next: boolean) => { failLeaving = next; },
  };
};
const image = (read: () => Promise<Blob> = async () => new Blob(["png"])) => ({ fileName: "a.png", mimeType: "image/png", read });

const run = async (): Promise<void> => {
  for (const targetFirst of [true, false]) {
    await runCase(`a draft goes with its chat and leaves no copy (${targetFirst ? "taken before" : "taken after"} it is given)`, async () => {
      const w = setUp(["main", "second", "third"]);
      w.draftOf("main").write({ text: "draft", html: "draft" });
      w.draftOf("main").attach([image()]);
      await w.draftOf("main").whenImagesAreRead();
      await w.move("main", "second", targetFirst);
      assert.deepEqual(w.texts(), ["", "draft", ""]);
      assert.equal(w.draftOf("main").images.length, 0);
      assert.equal(await w.draftOf("second").images[0].localFile!.text(), "png");
      await w.move("second", "third", targetFirst);
      await w.move("third", "main", targetFirst);
      assert.deepEqual(w.texts(), ["draft", "", ""]);
      assert.equal(w.draftOf("main").images.length, 1);
    });
  }

  await runCase("a message sent in the other window does not come back, the newer draft does", async () => {
    const w = setUp(["main", "second"]);
    w.draftOf("main").write({ text: "old", html: "old" });
    await w.move("main", "second");
    await w.send("second");
    w.draftOf("second").write({ text: "newer", html: "newer" });
    await w.close("second", "main");
    assert.deepEqual(w.started, ["old"]);
    assert.equal(w.draftOf("main").body.text, "newer");
  });

  await runCase("text goes at once, an image that is still read follows it", async () => {
    const w = setUp(["main", "second"]);
    let finish: (blob: Blob) => void = () => undefined;
    w.draftOf("main").write({ text: "draft", html: "draft" });
    w.draftOf("main").attach([image(() => new Promise((resolve) => { finish = resolve; }))]);
    await w.move("main", "second");
    assert.deepEqual(w.texts(), ["", "draft"]);
    assert.equal(w.draftOf("second").images.length, 0);
    finish(new Blob(["png"]));
    await settle();
    await settle();
    assert.equal(w.draftOf("main").images.length, 0);
    assert.equal(w.draftOf("second").images[0]?.fileName, "a.png");
    assert.deepEqual(w.texts(), ["", "draft"]);
  });

  await runCase("a window that closes while an image is read or stored gives the message back, once, and names what is missing", async () => {
    const reading = setUp(["main", "second"]);
    await reading.move("main", "second");
    reading.draftOf("second").write({ text: "unread", html: "unread" });
    reading.draftOf("second").attach([image(() => new Promise(() => undefined))]);
    void reading.send("second");
    await reading.close("second", "main");
    assert.equal(reading.draftOf("main").body.text, "unread");
    assert.deepEqual(reading.draftOf("main").problem, { kind: "leftBehind", fileNames: ["a.png"] });

    const storing = setUp(["main", "second"]);
    await storing.move("main", "second");
    let stored: (value: unknown) => void = () => undefined;
    storing.setSaveImage(() => new Promise((resolve) => { stored = resolve; }));
    storing.draftOf("second").write({ text: "storing", html: "storing" });
    storing.draftOf("second").attach([image()]);
    const sending = storing.send("second");
    await settle();
    await storing.close("second", "main");
    stored({ attachmentId: "late" });
    await sending;
    assert.deepEqual(storing.started, [], "what went back is not sent as well");
    assert.equal(storing.draftOf("main").body.text, "storing");
    assert.equal(storing.draftOf("main").images.length, 1);
  });

  await runCase("a message that fails after its chat left is in the window that has the chat", async () => {
    const { error } = console;
    console.error = () => undefined;
    try {
      const w = setUp(["main", "second"]);
      let fail: (reason: Error) => void = () => undefined;
      w.setSaveImage(() => new Promise((_resolve, reject) => { fail = reject; }));
      w.draftOf("main").write({ text: "not sent", html: "not sent" });
      w.draftOf("main").attach([image()]);
      const sending = w.send("main");
      await settle();
      await w.move("main", "second");
      fail(new Error("disk full"));
      await sending;
      await settle();
      assert.deepEqual(w.texts(), ["", "not sent"]);
      assert.deepEqual(w.draftOf("second").problem, { kind: "notStored", fileName: "a.png", reason: "disk full" });
    } finally {
      console.error = error;
    }
  });

  await runCase("a draft that cannot be handed over stays where it is", async () => {
    const { error } = console;
    console.error = () => undefined;
    try {
      const w = setUp(["main", "second"]);
      w.draftOf("main").write({ text: "draft", html: "draft" });
      w.setFailLeaving(true);
      await w.move("main", "second");
      assert.deepEqual(w.texts(), ["draft", ""]);
    } finally {
      console.error = error;
    }
  });
  await runCase("the next message leaves once the one before it is in the chat, or its task is over", async () => {
    for (const taken of ["shown", "over", "failed"]) {
      const w = setUp(["main"]);
      const modes: string[] = [];
      let end: () => void = () => undefined;
      w.setRunTask((_input, { startMode }) => {
        modes.push(startMode);
        return new Promise((resolve, reject) => { end = taken === "failed" ? () => reject(new Error("refused")) : resolve; });
      });
      const { error } = console;
      console.error = () => undefined;
      try {
        for (const text of ["first", "second"]) {
          w.draftOf("main").write({ text, html: text });
          void w.send("main");
        }
        await settle();
        w.row("main", "assistant");
        w.row("main", "user", "another chat");
        await settle();
        assert.deepEqual(w.started, ["first"], `${taken}: the second waits`);
        if (taken === "shown") w.row("main", "user");
        else end();
        await settle();
        assert.deepEqual(w.started, ["first", "second"], taken);
        assert.deepEqual(modes, ["normal", "inserted"], taken);
      } finally {
        console.error = error;
      }
    }
  });

  await runCase("a message that waits for the one before it goes back when its window closes", async () => {
    const w = setUp(["main", "second"]);
    await w.move("main", "second");
    w.setRunTask(() => new Promise(() => undefined));
    for (const text of ["first", "second"]) {
      w.draftOf("second").write({ text, html: text });
      void w.send("second");
    }
    await settle();
    await w.close("second", "main");
    assert.deepEqual(w.started, ["first"]);
    assert.equal(w.draftOf("main").body.text, "second");
  });

  await runCase("a message taken back from the queue keeps its images in every window", async () => {
    const w = setUp(["main", "second"]);
    w.draftOf("main").attach([image()]);
    const queued = await w.queue("main", "    indented\nline");
    assert.equal(queued.content, "    indented\nline", "queued as it is written");
    w.draftOf("main").replace({ text: queued.content, images: queued.images });
    await w.move("main", "second");
    assert.equal(w.draftOf("second").body.text, "    indented\nline");
    assert.equal(await w.draftOf("second").images[0]?.localFile?.text(), "png");
    assert.equal(w.draftOf("second").problem, null);
    // the window that has it now reloads or closes
    await w.close("second", "main");
    assert.equal(await w.draftOf("main").images[0]?.localFile?.text(), "png");
  });

  console.log("All chat draft hand-over extreme tests passed.");
};

// a case that never ends lets the process end: that is a failure, until the last one is through
process.exitCode = 1;
run().then(() => {
  process.exitCode = 0;
}).catch((error) => {
  console.error(error);
  process.exit(1);
});
