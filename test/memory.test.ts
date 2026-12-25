import "./env.ts";
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { readMemory, remember, writeMemory } from "../src/memory.ts";
import { call, open, project } from "./helpers.ts";

test("notes are added, replaced and never hold secrets", () => {
  const root = project();
  remember(root, "Run the tests with npm test");
  remember(root, "- Prices are in\neuros");
  assert.equal(readMemory(root), "- Run the tests with npm test\n- Prices are in euros\n");
  assert.match(remember(root, "Prices are in euros"), /already/);
  remember(root, "Prices are in lei", "Prices are in euros");
  assert.equal(readMemory(root), "- Run the tests with npm test\n- Prices are in lei\n");
  assert.throws(() => remember(root, "x", "no such note"), /no such note/);
  assert.throws(() => remember(root, "The password is hunter2"), /Passwords/);
  assert.throws(() => remember(root, "a".repeat(301)), /300/);
  assert.throws(() => writeMemory(root, "a".repeat(7000)), /6000/);
});

test("a note from one conversation reaches the next", async () => {
  const { s, requests } = await open([call("remember", { note: "The user wants tabs, not spaces" }), { content: "Noted." }, { content: "Hello." }]);
  await s.send("Always use tabs here", null);
  s.newChat();
  await s.send("Hello", null);
  assert.ok(!requests[0].messages[0].content.includes("wants tabs"));
  assert.match(requests[2].messages[0].content, /The user wants tabs, not spaces/);
});

test("the model finds code by name, and hears about certain mistakes", async () => {
  const root = project();
  writeFileSync(join(root, "prices.py"), "# total is used below\ndef total(items):\n    return sum(items)\n");
  writeFileSync(join(root, "main.py"), "from prices import total\n\nprint(total([1]))\n");
  const { s, requests } = await open([call("find_uses", { name: "prices.total()" }), call("find_definition", { name: "total", path: "main.py", line: 9 }), call("edit_file", { path: "main.py", old_text: "print(total([1]))", new_text: "print(totl([1]))" }), { content: "Changed." }, call("edit_file", { path: "main.py", old_text: "totl", new_text: "total" }), { content: "I fixed main.py." }], {}, root);
  s.setAllowAll(true);
  await s.send("Change main.py", null);
  const tools = requests.flatMap((r) => r.messages).filter((m: any) => m.role === "tool").map((m: any) => m.content);
  assert.match(tools[0], /3 places.*\n(.*\n)*main\.py:3: print\(total\(\[1\]\)\)/);
  assert.match(tools[1], /prices\.py:2: def total/);
  assert.match(requests[4].messages.at(-1).content, /main\.py:3: "totl" is not defined/);
  assert.equal(requests.length, 6);
});
