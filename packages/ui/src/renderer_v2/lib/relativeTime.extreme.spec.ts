import assert from "node:assert/strict";
import { formatRelativeTime } from "./relativeTime";

const now = new Date(2026, 5, 20, 12, 0, 0).getTime();
const minute = 60_000;
const ago = (age: number, locale = "en") => formatRelativeTime(now - age, locale, now);

assert.equal(ago(4 * minute + 1), "4m ago");
assert.equal(ago(3 * 60 * minute), "3h ago");
assert.equal(ago(30 * 60 * minute), "yesterday");
assert.equal(ago(-5 * minute), ago(0), "a clock that runs ahead does not show a time to come");
assert.equal(ago(30 * 24 * 60 * minute), new Date(now - 30 * 24 * 60 * minute).toLocaleDateString("en"));
assert.equal(ago(3 * 60 * minute, "zh-CN"), "3小时前");
console.log("All relative time extreme tests passed.");
