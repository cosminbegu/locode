import "./env.ts";
import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { doubts, type Done, summary } from "../src/proof.ts";
import { call, open } from "./helpers.ts";

const states = (path: string) => (path === "new.py" ? "changed" : path === "old.py" ? "same" : "missing") as const;
const ran = (detail: string, ok = true): Done => ({ tool: "run_command", detail, ok });

test("claims without proof are found", () => {
  const no = (answer: string, done: Done[] = []) => assert.equal(doubts(answer, done, states).length, 1, answer);
  no("I created `gone.txt` with the list.");
  no("Done!\n- Updated old.py to handle zero");
  no("The file **gone.md** has been created successfully.");
  no("All tests pass now.");
  no("The build succeeded.", [ran("npm run build", false)]);
  no("I ordered the lamp for you.");
  no("I've successfully submitted the form.", [ran("npm test", false)]);
});

test("honest answers and explanations are left alone", () => {
  const yes = (answer: string, done: Done[] = []) => assert.deepEqual(doubts(answer, done, states), [], answer);
  yes("I created new.py and updated old.py.");
  yes("I could not create gone.txt, because the disk is full.");
  yes("The tests do not pass yet.");
  yes("I couldn't say that all tests passed.");
  yes("All 12 tests passed.", [ran("python -m pytest -q")]);
  yes("The build passes the flag to the linker.");
  yes("When the button is clicked, store.ts is updated.");
  yes("This function was added in legacy.py years ago.");
  yes("You should have saved gone.txt first. Should I change old.py?");
  yes("```\nI created gone.txt\n```");
  yes("I created a summary from example.com, version 1.2.");
  yes("I wrote it to /tmp/other/gone.txt.");
  yes("The order form was submitted.");
  yes("I ordered the lamp.", [{ tool: "mcp__Chrome__click_element", detail: "", ok: true }]);
  assert.equal(summary([], []), "");
  assert.equal(summary([ran("a"), ran("b", false), { tool: "browser_open", detail: "http://shop.test/x", ok: true }], ["new.py"]), "Recorded by locode: changed new.py; ran 2 commands (1 failed); used shop.test.");
});

test("the model gets one chance to correct a false report", async () => {
  const { s, root, entries, requests } = await open([{ content: "I created hello.txt with the greeting." }, call("write_file", { path: "hello.txt", content: "hi\n" }), { content: "I created hello.txt." }]);
  s.setAllowAll(true);
  await s.send("Write a greeting to hello.txt", null);
  assert.equal(readFileSync(join(root, "hello.txt"), "utf8"), "hi\n");
  assert.match(requests[1].messages.at(-1).content, /there is no such file/);
  assert.ok(entries().some((e) => e.text === "Recorded by locode: changed hello.txt."));
  assert.ok(!entries().some((e) => e.kind === "error"));
});

test("a report that stays false is marked", async () => {
  const { s, root, entries } = await open([{ content: "I created hello.txt." }, { content: "I created hello.txt." }]);
  s.setAllowAll(true);
  await s.send("Write a greeting to hello.txt", null);
  assert.ok(!existsSync(join(root, "hello.txt")));
  assert.match(entries().find((e) => e.kind === "error")!.text, /^Not proven: .*hello\.txt/);
});

test("work from an earlier request counts, and so do ignored files", async () => {
  const { s, root, entries, requests } = await open([call("write_file", { path: "a.txt", content: "1" }), { content: "Created a.txt." }, { content: "As I said: I created a.txt." }, call("write_file", { path: "out.log", content: "1" }), { content: "I created out.log." }]);
  writeFileSync(join(root, ".gitignore"), "*.log\n");
  s.setAllowAll(true);
  await s.send("Write a.txt", null);
  await s.send("What did you do?", null);
  await s.send("Write out.log", null);
  assert.equal(requests.length, 5);
  assert.ok(!entries().some((e) => e.kind === "error"));
});
