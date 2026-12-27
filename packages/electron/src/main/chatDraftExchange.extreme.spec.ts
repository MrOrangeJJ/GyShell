import assert from "node:assert/strict";
import { ChatDraftExchange } from "./ChatDraftExchange";

const runCase = (name: string, fn: () => void): void => {
  fn();
  console.log(`PASS ${name}`);
};
const parcel = (sessionId: string, text: string) => ({ sessionId, body: { text }, images: [] });
const texts = (parcels: { body: { text: string } }[]) => parcels.map((entry) => entry.body.text);

runCase("a draft is handed out once, to whoever has the chat, in the order it was left", () => {
  const exchange = new ChatDraftExchange();
  exchange.leave([parcel("a", "first"), parcel("b", "other")]);
  exchange.leave([parcel("a", "second")]);
  assert.deepEqual(texts(exchange.collect(2, ["a", "c"])), ["first", "second"]);
  assert.deepEqual(exchange.collect(1, ["a"]), [], "gone for every window");
  assert.deepEqual(texts(exchange.collect(1, ["b"])), ["other"], "chats nobody asked for wait");
});

runCase("the drafts of an unloaded window are its own until it is closed", () => {
  const exchange = new ChatDraftExchange();
  exchange.leaveForClose(7, [parcel("a", "reloaded"), parcel("b", "kept")]);
  assert.deepEqual(exchange.collect(1, ["a", "b"]), [], "it may only be reloading");
  assert.deepEqual(texts(exchange.collect(7, ["a"])), ["reloaded"], "then it takes them back itself");
  // reloaded again before it showed the second chat: that draft is still there
  exchange.leaveForClose(7, [parcel("a", "newer")]);
  assert.deepEqual(exchange.releaseClosedWindow(7), ["b", "a"]);
  assert.deepEqual(texts(exchange.collect(1, ["a", "b"])), ["kept", "newer"]);
  assert.deepEqual(exchange.releaseClosedWindow(7), [], "released once");
  assert.deepEqual(exchange.releaseClosedWindow(8), [], "a window that left nothing");
});

console.log("All chat draft exchange extreme tests passed.");
