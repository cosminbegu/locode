import assert from "node:assert/strict";
import { test } from "node:test";
import { applyEdit, diffLines } from "../src/edit.ts";

const src = "def a():\n    x = 1\n    return x\n\ndef b():\n    x = 1\n    return 2\n";
const text = (r: ReturnType<typeof applyEdit>) => (assert.ok(r.ok, r.ok ? "" : r.error), r.text);

test("exact edit, with $ patterns kept literal", () => {
  assert.equal(text(applyEdit(src, "return 2", "return '$&$1'")), src.replace("return 2", () => "return '$&$1'"));
});
test("ambiguous text is refused with line numbers", () => {
  const r = applyEdit(src, "    x = 1", "    x = 3");
  assert.ok(!r.ok && r.error.includes("lines 2, 6"));
});
test("copied line numbers are ignored", () => {
  assert.equal(text(applyEdit(src, "6\t    x = 1\n7\t    return 2", "6\t    x = 1\n7\t    return 9")), src.replace("return 2", "return 9"));
});
test("wrong indentation is corrected, including nesting", () => {
  assert.equal(text(applyEdit(src, "x = 1\nreturn 2", "x = 1\nif x:\n    return 3")), src.replace("    return 2", "    if x:\n        return 3"));
});
test("trailing spaces do not matter", () => {
  assert.equal(text(applyEdit("a  \nb\n", "a\nb\n", "c\n")), "c\n");
});
test("CRLF files stay CRLF", () => {
  assert.equal(text(applyEdit("a\r\nb\r\nc\r\n", "a\nb", "x\ny")), "x\r\ny\r\nc\r\n");
});
test("a miss shows the closest lines", () => {
  const r = applyEdit(src, "    x = 1\n    return 22", "z");
  assert.ok(!r.ok && r.error.includes("7\t    return 2"));
});
test("empty replacement deletes lines", () => {
  assert.equal(text(applyEdit("a\n  b\nc\n", "b\n", "")).includes("b"), false);
});
test("diff shows changes with context only", () => {
  const a = Array.from({ length: 40 }, (_, i) => `l${i}`);
  const b = [...a];
  b[5] = "X";
  b[30] = "Y";
  const d = diffLines(a.join("\n"), b.join("\n"));
  assert.deepEqual(d.filter((l) => l.kind === "+").map((l) => l.text), ["X", "Y"]);
  assert.deepEqual(d.filter((l) => l.kind === "@").map((l) => l.text), ["line 3", "line 28"]);
  assert.ok(d.length < 22);
});
