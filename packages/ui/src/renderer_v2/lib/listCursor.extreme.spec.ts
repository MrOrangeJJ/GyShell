import assert from "node:assert/strict";
import { moveListCursor, placeListCursor } from "./listCursor";

const runCase = (name: string, fn: () => void): void => {
  fn();
  console.log(`PASS ${name}`);
};

runCase("the cursor stays on its entry while others come, go and move", () => {
  const cursor = { key: "b", index: 1 };
  assert.deepEqual(placeListCursor(["a", "b", "c"], cursor), { key: "b", index: 1 });
  assert.deepEqual(placeListCursor(["new", "a", "b", "c"], cursor), { key: "b", index: 2 });
  assert.deepEqual(placeListCursor(["b"], cursor), { key: "b", index: 0 });
});

runCase("an entry that goes leaves the cursor in its place, or on the last entry", () => {
  assert.deepEqual(placeListCursor(["a", "c"], { key: "b", index: 1 }), { key: "c", index: 1 });
  assert.deepEqual(placeListCursor(["a"], { key: "c", index: 2 }), { key: "a", index: 0 });
  assert.equal(placeListCursor([], { key: "c", index: 2 }), null);
  assert.equal(placeListCursor(["a"], null), null, "no cursor stays none");
});

runCase("arrows start at the end they come from and stop at the ends", () => {
  const keys = ["a", "b", "c"];
  assert.deepEqual(moveListCursor(keys, null, 1), { key: "a", index: 0 });
  assert.deepEqual(moveListCursor(keys, null, -1), { key: "c", index: 2 });
  assert.deepEqual(moveListCursor(keys, { key: "b", index: 1 }, 1), { key: "c", index: 2 });
  assert.deepEqual(moveListCursor(keys, { key: "c", index: 2 }, 1), { key: "c", index: 2 });
  assert.deepEqual(moveListCursor(keys, { key: "a", index: 0 }, -8), { key: "a", index: 0 });
  assert.deepEqual(moveListCursor(keys, { key: "a", index: 0 }, 8), { key: "c", index: 2 });
  assert.equal(moveListCursor([], null, 1), null);
});

console.log("All list cursor extreme tests passed.");
