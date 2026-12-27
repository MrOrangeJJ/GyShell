import assert from "node:assert/strict";
import { autorun } from "mobx";
import { ChatDraft, ChatDraftError, type ChatDraftMessage } from "./ChatDraft";

const runCase = async (name: string, fn: () => Promise<void> | void): Promise<void> => {
  await fn();
  console.log(`PASS ${name}`);
};
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
const stored = (attachmentId: string) => ({ attachmentId, fileName: `${attachmentId}.png` });
const names = (draft: ChatDraft) => draft.images.map((image) => image.fileName);
/** An image that is read when the test says so. */
const slowImage = (fileName: string) => {
  let finish: (blob: Blob) => void = () => undefined;
  let fail: (error: Error) => void = () => undefined;
  const read = new Promise<Blob>((resolve, reject) => {
    finish = resolve;
    fail = reject;
  });
  return { source: { fileName, mimeType: "image/png", read: () => read }, finish: () => finish(new Blob(["x"])), fail: (reason: string) => fail(new Error(reason)) };
};
/** Takes what is delivered, as the store does when nothing goes wrong. */
const collect = () => {
  const sent: { text: string; images: (string | undefined)[] }[] = [];
  const deliver = async ({ body, images }: ChatDraftMessage, claim: () => boolean) => {
    if (claim()) sent.push({ text: body.text, images: images.map((image) => (image.reading ? "still reading" : image.fileName)) });
  };
  return { sent, deliver };
};
const quietly = async (fn: () => Promise<void>) => {
  const { error } = console;
  console.error = () => undefined;
  try {
    await fn();
  } finally {
    console.error = error;
  }
};

const run = async (): Promise<void> => {
  await runCase("a message is sent once, and the draft is empty from that moment", async () => {
    const draft = new ChatDraft();
    const { sent, deliver } = collect();
    await draft.send(deliver);
    draft.write({ text: " \n", html: " <br>" });
    await draft.send(deliver);
    assert.deepEqual(sent, [], "nothing, and white space, is no message");
    draft.replace({ text: "deploy it", images: [stored("a")] });
    const sending = draft.send(deliver);
    assert.equal(draft.isEmpty, true);
    await Promise.all([sending, draft.send(deliver)]);
    assert.deepEqual(sent, [{ text: "deploy it", images: ["a.png"] }]);
    draft.replace({ text: "", images: [stored("b")] });
    await draft.send(deliver);
    assert.equal(sent.length, 2, "images alone are a message");
    assert.equal(draft.outgoing.length, 0);
  });

  await runCase("an image attached right before sending goes with the message, and later messages wait their turn", async () => {
    const draft = new ChatDraft();
    const { sent, deliver } = collect();
    const image = slowImage("late.png");
    draft.write({ text: "look", html: "look" });
    draft.attach([image.source]);
    assert.deepEqual(names(draft), ["late.png"], "shown at once");
    const first = draft.send(deliver);
    draft.write({ text: "second", html: "second" });
    const second = draft.send(deliver);
    await settle();
    assert.deepEqual(sent, []);
    assert.equal(draft.outgoing[0].images.length, 1, "what the user is told it waits for");
    assert.deepEqual(names(draft), [], "it does not show up in the emptied composer");
    image.finish();
    await Promise.all([first, second]);
    assert.deepEqual(sent, [{ text: "look", images: ["late.png"] }, { text: "second", images: [] }]);
    assert.deepEqual(names(draft), []);
  });

  await runCase("a message whose image fails stays, says why, and keeps what was written since", async () => {
    await quietly(async () => {
      const draft = new ChatDraft();
      const { sent, deliver } = collect();
      const bad = slowImage("bad.png");
      draft.write({ text: "first", html: "<b>first</b>" });
      draft.attach([bad.source]);
      const sending = draft.send(deliver);
      draft.write({ text: "typed since", html: "typed since" });
      bad.fail("gone");
      await sending;
      assert.deepEqual(sent, []);
      assert.equal(draft.body.text, "first\ntyped since");
      assert.deepEqual(draft.problem, { kind: "unreadable", fileName: "bad.png", reason: "gone" });
      draft.removeImages(draft.images[0].id);
      assert.equal(draft.problem, null, "the reason goes with the image");
      await draft.send(deliver);
      assert.deepEqual(sent, [{ text: "first\ntyped since", images: [] }]);

      draft.replace({ text: "again", images: [stored("a")] });
      await draft.send(async () => {
        throw new ChatDraftError({ kind: "notStored", fileName: "a.png", reason: "disk full" });
      });
      assert.equal(draft.body.text, "again");
      assert.deepEqual(names(draft), ["a.png"]);
      assert.deepEqual(draft.problem, { kind: "notStored", fileName: "a.png", reason: "disk full" });
      assert.equal(draft.outgoing.length, 0);
    });
  });

  await runCase("a message its window takes back before it left is not sent", async () => {
    const draft = new ChatDraft();
    const { sent, deliver } = collect();
    const image = slowImage("a.png");
    draft.write({ text: "one", html: "one" });
    draft.attach([image.source]);
    const first = draft.send(deliver);
    draft.write({ text: "two", html: "two" });
    const second = draft.send(deliver);
    draft.write({ text: "three", html: "three" });
    draft.recall();
    assert.equal(draft.body.text, "one\ntwo\nthree", "in the order they were written");
    image.finish();
    await Promise.all([first, second]);
    assert.deepEqual(sent, []);
    assert.equal(draft.images.length, 1);
    assert.equal(draft.images[0].reading, undefined, "read into the draft it is in now");
  });

  await runCase("what goes to another window is gone here; images being read follow, or are named", async () => {
    const draft = new ChatDraft();
    const slow = slowImage("slow.png");
    draft.write({ text: "hi", html: "h<i>i</i>", caret: [0, 1] });
    draft.attach([{ fileName: "ready.png", read: async () => new Blob(["xyz"]) }]);
    await draft.whenImagesAreRead();
    draft.attach([slow.source]);
    const parcel = draft.handOver("chat")!;
    assert.deepEqual(parcel.body, { text: "hi", html: "h<i>i</i>", caret: [0, 1] });
    assert.deepEqual(parcel.images.map((image) => [image.fileName, image.bytes?.length]), [["ready.png", 3]]);
    assert.equal(parcel.problem, undefined);
    assert.equal(draft.body.text, "");
    assert.equal(draft.handOver("chat"), null, "nothing more yet");

    const there = new ChatDraft();
    there.receive(structuredClone(parcel));
    slow.finish();
    await draft.whenImagesAreRead();
    there.receive(structuredClone(draft.handOver("chat")!));
    assert.deepEqual(names(draft), []);
    assert.equal(there.body.html, "h<i>i</i>", "images that follow leave the text alone");
    assert.deepEqual(names(there).sort(), ["ready.png", "slow.png"]);
    assert.equal(await there.images.find((image) => image.fileName === "ready.png")!.localFile!.text(), "xyz");

    draft.attach([slowImage("never.png").source]);
    const last = draft.handOver("chat", { last: true })!;
    there.receive(last);
    assert.deepEqual(there.problem, { kind: "leftBehind", fileNames: ["never.png"] });
    assert.equal(there.body.text, "hi");
  });

  await runCase("an image without content is named to the other window, never left out without a word", () => {
    const draft = new ChatDraft();
    draft.replace({ text: "", images: [stored("a"), { fileName: "b.png", localFile: new File(["x"], "b.png") }] });
    const parcel = draft.handOver("chat")!;
    assert.deepEqual(parcel.images.map((image) => image.fileName), ["a.png"]);
    assert.deepEqual(parcel.problem, { kind: "leftBehind", fileNames: ["b.png"] });
  });

  await runCase("a draft that arrives comes before what is written already", () => {
    const draft = new ChatDraft();
    draft.write({ text: "here", html: "here" });
    draft.receive({ sessionId: "chat", body: { text: "there", html: "there" }, images: [] });
    assert.equal(draft.body.text, "there\nhere");
    assert.equal(draft.body.html, undefined, "the composer shows the joined text");
  });

  await runCase("images that nothing can be sent of are left out, each kept one has its own id", () => {
    const draft = new ChatDraft();
    draft.replace({ text: "", images: [stored("a"), { fileName: "lost.png" }, stored("a")] });
    assert.deepEqual(names(draft), ["a.png", "a.png"]);
    assert.equal(new Set(draft.images.map((image) => image.id)).size, 2);
  });

  await runCase("typing tells the panel only when the draft becomes empty or stops being it", () => {
    const draft = new ChatDraft();
    const seen: boolean[] = [];
    const stop = autorun(() => seen.push(draft.isEmpty));
    for (const text of ["h", "he", "hel", "help"]) draft.write({ text, html: text });
    draft.write({ text: "", html: "" });
    stop();
    assert.deepEqual(seen, [true, false, true]);
  });
  console.log("All chat draft extreme tests passed.");
};

// a case that never ends lets the process end: that is a failure, until the last one is through
process.exitCode = 1;
run().then(() => {
  process.exitCode = 0;
}).catch((error) => {
  console.error(error);
  process.exit(1);
});
