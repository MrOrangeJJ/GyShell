import assert from "node:assert/strict";
import {
  foldSearchText,
  highlightWords,
  matchesEveryWord,
  parseSearchWords,
} from "./wordSearch";

const runCase = (name: string, fn: () => void): void => {
  fn();
  console.log(`PASS ${name}`);
};
/** The marked text of the segments in brackets. */
const show = (text: string, query: string, visibleColumns?: number): string =>
  highlightWords(text, parseSearchWords(query), visibleColumns)
    .map((segment) => (segment.match ? `[${segment.text}]` : segment.text))
    .join("");

runCase("words are split at any space, folded and not repeated", () => {
  assert.deepEqual(parseSearchWords("  Web\tPROD　web  "), ["web", "prod"]);
  assert.deepEqual(parseSearchWords(" \n　"), []);
  assert.deepEqual(parseSearchWords("生产 清理"), ["生产", "清理"]);
});

runCase("every word must be there, in any order and any of the texts, never across two of them", () => {
  const text = foldSearchText("web-prod-1", undefined, "deploy@10.0.0.9:2222");
  const matches = (query: string) => matchesEveryWord(text, parseSearchWords(query));
  assert.equal(matches("2222 PROD deploy"), true);
  assert.equal(matches("prod staging"), false);
  assert.equal(matches("prod-1deploy"), false);
  assert.equal(matches("prod-1 deploy"), true);
  assert.equal(matches(""), true, "nothing typed: everything");
  assert.equal(matchesEveryWord(foldSearchText("生产环境磁盘清理"), parseSearchWords("清理 生产")), true);
});

runCase("found words are marked, overlapping ones once", () => {
  assert.equal(show("logs web-prod", "prod WEB"), "logs [web]-[prod]");
  assert.equal(show("production", "prod duct"), "[product]ion");
  assert.equal(show("a.b(c)", "b("), "a.[b(]c)", "no pattern syntax");
  assert.equal(show("nothing", "else"), "nothing");
  assert.equal(show("nothing", ""), "nothing");
});

runCase("a match past the visible width cuts the start of the text, never the match", () => {
  const title = "a terminal with a very long name that goes on until zebra";
  assert.equal(show(title, "zebra", 200), title.replace("zebra", "[zebra]"), "it fits: the text is whole");
  assert.equal(show(title, "terminal zebra", 20).startsWith("a [terminal]"), true, "the first match is in view");
  const cut = show(title, "zebra", 20);
  assert.equal(cut, "...es on until [zebra]");
  assert.equal(cut.replace(/[[\]]/g, "").length, 20, "what is shown fills the width");
  assert.equal(show("zebra at the start of a long text", "zebra", 4), "[zebra] at the start of a long text");
  assert.equal(show(`${"x".repeat(40)}${"y".repeat(30)}`, "y".repeat(30), 10), `...[${"y".repeat(30)}]`);
});

runCase("wide characters take two columns", () => {
  assert.equal(show("生产环境磁盘清理脚本", "清理", 16), "生产环境磁盘[清理]脚本");
  assert.equal(show("生产环境磁盘清理脚本", "清理", 15), "...环境磁盘[清理]脚本");
});

runCase("without a known width a little is kept before the match", () => {
  assert.equal(show("0123456789abcdefghij match", "match"), "...9abcdefghij [match]");
  assert.equal(show("short match", "match"), "short [match]");
});

console.log("All word search extreme tests passed.");
