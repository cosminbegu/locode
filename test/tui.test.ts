import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { colAt, TextBuffer, visualCol } from "../src/buffer.ts";
import { renderEntry } from "../src/chatview.ts";
import { type Input, InputParser, Screen, textWidth } from "../src/term.ts";

test("undo and redo return to exact states, and track unsaved changes", () => {
  const b = new TextBuffer("a.ts", "one\ntwo\nthree");
  const states = [b.text];
  b.moveTo({ line: 1, col: 3 });
  for (const ch of "abc") b.insert(ch, true);
  states.push(b.text);
  b.newline();
  states.push(b.text);
  b.anchor = { line: 0, col: 1 };
  b.insert("X\nY");
  states.push(b.text);
  for (const s of states.slice(0, -1).reverse()) assert.ok(b.undo() && b.text === s);
  assert.equal(b.dirty, false);
  for (const s of states.slice(1)) assert.ok(b.redo() && b.text === s);
  assert.equal(b.dirty, true);
});
test("indent, dedent, comment and bracket newlines", () => {
  const b = new TextBuffer("a.ts", "f({})\n  x\n  y");
  b.moveTo({ line: 0, col: 3 });
  b.newline();
  assert.deepEqual([b.lines.slice(0, 3), b.cursor], [["f({", "  ", "})"], { line: 1, col: 2 }]);
  b.anchor = { line: 3, col: 0 };
  b.cursor = { line: 4, col: 3 };
  b.toggleComment();
  assert.deepEqual(b.lines.slice(3), ["  // x", "  // y"]);
  b.toggleComment();
  b.indent();
  assert.deepEqual(b.lines.slice(3), ["    x", "    y"]);
  b.dedent();
  assert.deepEqual(b.lines.slice(3), ["  x", "  y"]);
});
test("cursor treats emoji and combined characters as one", () => {
  const b = new TextBuffer("a.txt", "a👨‍👩‍👧é你");
  b.move("right");
  b.move("right");
  assert.equal(b.cursor.col, 1 + "👨‍👩‍👧".length);
  b.backspace();
  assert.equal(b.text, "aé你");
  assert.equal(visualCol("\t你x", 2), 6);
  assert.equal(colAt("\t你x", 5), 1);
});
test("outside changes load only when there is no unsaved work", () => {
  const p = join(mkdtempSync(join(tmpdir(), "locode-")), "a.txt");
  writeFileSync(p, "one\r\ntwo");
  const b = TextBuffer.open(p);
  writeFileSync(p, "ONE\r\ntwo");
  utimesSync(p, 1, 1);
  assert.ok(b.syncFromDisk() && b.lines[0] === "ONE" && !b.dirty);
  b.insert("x");
  writeFileSync(p, "other");
  utimesSync(p, 2, 2);
  b.syncFromDisk();
  assert.ok(b.changedOnDisk && b.lines[0].includes("x"));
  b.save();
  assert.equal(readFileSync(p, "utf8"), "xONE\r\ntwo");
});
test("input arriving in pieces is parsed whole", async () => {
  const got: Input[] = [];
  const p = new InputParser((i) => got.push(i));
  for (const part of ["\x1b[1", ";2C", "\x1b[200~a\r", "b\x1b[201~", "\x1b[<0;5;", "7M", "é", "\x1bb"]) p.feed(part);
  assert.deepEqual(got.map((g) => (g.type === "key" ? `${g.shift ? "S-" : ""}${g.alt ? "A-" : ""}${g.name}` : g.type === "paste" ? g.text : `${g.x},${g.y}`)), ["S-right", "a\nb", "4,6", "é", "A-b"]);
  p.feed("\x1b");
  await new Promise((r) => setTimeout(r, 80));
  assert.equal((got.at(-1) as any).name, "escape");
});
test("file and model text cannot send escape codes to the terminal", () => {
  const s = new Screen();
  s.resize(40, 2);
  s.put(0, 0, "a\x1b]0;evil\x07b\u009bc", { fg: 0xffffff });
  const out = s.flush();
  assert.ok(!out.includes("\x1b]") && !out.includes("\x07") && !out.includes("\u009b"));
});
test("chat text always fits its panel", () => {
  const text = "# Title\n- a long bullet with `code` and **bold** words that wrap\n```ts\nconst x = 'averyveryverylongstringwithnospaces';\n```\n你好世界你好世界你好世界";
  for (const w of [12, 25, 60])
    for (const row of renderEntry({ kind: "assistant", text }, w)) assert.ok(textWidth(row.map((s) => s.text).join("")) <= w);
});
