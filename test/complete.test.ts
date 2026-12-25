import assert from "node:assert/strict";
import { test } from "node:test";
import { cleanCompletion, Completer, planCompletion } from "../src/complete.ts";

const at = (src: string) => {
  const lines = src.split("\n");
  const line = lines.findIndex((l) => l.includes("|"));
  const col = lines[line].indexOf("|");
  lines[line] = lines[line].replace("|", "");
  return { lines, line, col, path: "a.py", extra: [] };
};

test("no suggestions inside words", () => {
  assert.equal(planCompletion(at("foo|bar = 1")), null);
  assert.deepEqual(planCompletion(at("print(|)")), { singleLine: true });
  assert.deepEqual(planCompletion(at("def f():\n    |")), { singleLine: false });
  assert.deepEqual(planCompletion(at("x = |")), { singleLine: true });
});
test("closing brackets already present are not doubled", () => {
  assert.equal(cleanCompletion("a, b)", at("print(|)"), true), "a, b");
});
test("does not repeat the code that follows", () => {
  const c = at("def f():\n    |\n    return total");
  assert.equal(cleanCompletion("total = 1\n    return total", c, false), "total = 1");
  assert.equal(cleanCompletion("return total", c, false), "");
});
test("stops when the block ends and strips special tokens", () => {
  assert.equal(cleanCompletion("return 1\n\ndef g():\n    pass", at("def f():\n    |"), false), "return 1");
  assert.equal(cleanCompletion("1<|endoftext|>junk", at("x = |"), true), "1");
});
test("typing into a suggestion keeps the rest", () => {
  const c = new Completer();
  c.ghost = "hello";
  assert.ok(c.typed("he"));
  assert.equal(c.ghost, "llo");
  assert.ok(!c.typed("x"));
});
test("keeps an inner closing brace when the outer one follows", () => {
  const body = "if a > b {\n\t\treturn a\n\t}\n\treturn b";
  assert.equal(cleanCompletion(body + "\n}", at("func Max() int {\n\t|\n}"), false), body);
});
