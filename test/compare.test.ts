import "./env.ts";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { type Config, configPath, loadConfig } from "../src/config.ts";
import { checkProfile, profileKey } from "../src/profiles.ts";
import { Session, type SessionEvent } from "../src/session.ts";

const project = () => realpathSync(mkdtempSync(join(tmpdir(), "locode-")));
type Reply = (body: any) => object | null;

/** A stand-in llama.cpp server. A reply of null never answers. */
async function local(name: string, reply: Reply = () => ({ content: `${name} says hi` })) {
  const requests: any[] = [];
  const server = createServer((req, res) => {
    let text = "";
    req.on("data", (d) => (text += d));
    req.on("end", () => {
      if (req.url === "/props") return res.end(JSON.stringify({ model_alias: name, n_ctx: 8192 }));
      if (req.url !== "/v1/chat/completions") return (res.statusCode = 404), res.end();
      requests.push(JSON.parse(text));
      const delta = reply(requests.at(-1));
      if (delta) res.end(`data: ${JSON.stringify({ choices: [{ delta, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`);
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  after(() => (server.closeAllConnections(), server.close()));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { url, id: `live:${url}|${name}`, requests };
}

async function open(chatUrls: string[], extra: Partial<Config> = {}, root = project()) {
  const events: SessionEvent[] = [];
  const s = new Session(root, { ...loadConfig(), chatUrls, startHelpers: false, autocomplete: false, modelDirs: [], embedUrl: "http://127.0.0.1:1", ...extra }, (e) => events.push(e));
  after(() => s.close());
  await s.start();
  const last = async () => {
    await new Promise((r) => setTimeout(r, 90));
    return events.filter((e) => e.type === "compare").at(-1)!;
  };
  return { s, root, last };
}
const call = (name: string, args: object): object => ({ tool_calls: [{ index: 0, id: "c1", function: { name, arguments: JSON.stringify(args) } }] });

test("a profile accepts only sensible values, and matches a model however it was started", () => {
  assert.deepEqual(checkProfile({ temperature: "0", context: "8192.4", thinking: false, prompt: "", other: 1 }), { temperature: 0, context: 8192, thinking: false, prompt: "" });
  assert.deepEqual(checkProfile({ temperature: "", context: null }), {});
  for (const bad of [{ temperature: 3 }, { temperature: "x" }, { context: 10 }]) assert.throws(() => checkProfile(bad));
  assert.equal(profileKey("M-Q4-00001-of-00002.gguf"), profileKey("M-Q4"));
  assert.notEqual(profileKey("M", "Shop"), profileKey("M"));
});

test("a profile applies to its own model only, and follows renamed instructions", async () => {
  const [a, b] = [await local("a"), await local("b")];
  const { s } = await open([a.url, b.url], { prompts: [{ name: "Pirate", text: "Talk like a pirate." }] });
  s.saveProfile("local|a", { temperature: 1.1, prompt: "Pirate", thinking: false });
  await s.send("one", null);
  await s.useModel(b.id);
  await s.send("two", null);
  const [ra, rb] = [a.requests[0], b.requests[0]];
  assert.deepEqual([ra.temperature, ra.messages[0].content.includes("pirate"), ra.chat_template_kwargs?.enable_thinking], [1.1, true, false]);
  assert.deepEqual([rb.temperature, rb.messages[0].content.includes("pirate"), rb.chat_template_kwargs?.enable_thinking === false], [0.3, false, false]);
  await s.changeSettings({ prompts: [{ name: "Sailor", text: "Talk like a pirate." }] });
  assert.equal(s.settings().profiles["local|a"].prompt, "Sailor");
  assert.equal(JSON.parse(readFileSync(configPath, "utf8")).profiles["local|a"].prompt, "Sailor");
  await s.changeSettings({ prompts: [] });
  assert.deepEqual(s.settings().profiles["local|a"], { temperature: 1.1, thinking: false });
  s.saveProfile("local|a", {});
  assert.deepEqual(s.settings().profiles, {});
});

test("compares without touching the chat or the project, and keeps score", async () => {
  // This model tries to write a file it was never offered.
  const a = await local("a", (b) => (b.messages.at(-1).role === "user" ? call("write_file", { path: "evil.txt", content: "x" }) : { content: "gave up" }));
  const b = await local("b", (r) => (r.messages.at(-1).role === "user" ? call("read_file", { path: "note.txt" }) : { content: r.messages.at(-1).content.includes("secret 42") ? "read it" : "missed it" }));
  const { s, root, last } = await open([a.url, b.url]);
  writeFileSync(join(root, "note.txt"), "secret 42\n");
  s.setAllowAll(true);
  await s.compare([a.id, b.id], "look @note.txt", true);
  const { runs, active } = await last();
  assert.equal(active, false);
  assert.deepEqual(runs.map((r) => [r.state, r.text, r.lookups]), [["done", "gave up", 1], ["done", "read it", 1]]);
  assert.ok(!existsSync(join(root, "evil.txt")));
  assert.deepEqual(a.requests[0].tools.map((t: any) => t.function.name).sort(), ["list_files", "read_file", "search_code", "search_text"]);
  assert.ok(a.requests[0].messages.at(-1).content.includes("secret 42"));
  assert.equal(s.conversations().length, 0);
  s.judge(b.id);
  s.judge(a.id);
  assert.equal((await last()).judged, b.id);
  assert.deepEqual((await s.models()).map((m) => m.score), [{ best: 0, runs: 1 }, { best: 1, runs: 1 }]);
  // The chat works as before, with all its tools.
  await s.send("hello", null);
  assert.ok(a.requests.at(-1).tools.length > 4);
  await s.compare([a.id, b.id], "no tools please", false);
  assert.equal(b.requests.at(-1).tools, undefined);
  await assert.rejects(s.compare([a.id], "x", true), /two to four/);
  await assert.rejects(s.compare([a.id, b.id], "@missing.txt", true), /missing\.txt was not found/);
  await assert.rejects(s.compare([a.id, "live:gone|x"], "x", true), /no longer available/);
  await s.compare([a.id, b.id], "still works", false);
});

test("one failure does not end the comparison, and Stop does", async () => {
  const good = await local("good");
  const bad = await local("bad", () => ({ content: "" }));
  const stuck = await local("stuck", () => null);
  const { s, last } = await open([bad.url, good.url, stuck.url]);
  await s.compare([bad.id, good.id], "x", false);
  assert.deepEqual((await last()).runs.map((r) => r.state), ["failed", "done"]);
  const running = s.compare([stuck.id, good.id], "x", false);
  await new Promise((r) => setTimeout(r, 300));
  await assert.rejects(s.compare([bad.id, good.id], "x", false), /Wait until/);
  s.stop();
  await running;
  assert.deepEqual((await last()).runs.map((r) => r.state), ["stopped", "stopped"]);
  assert.equal(good.requests.length, 1);
});

test("loads model files one after another and frees each before the next", { skip: process.platform === "win32" }, async () => {
  const dir = project();
  const diary = join(dir, "diary.txt");
  for (const n of ["one", "two", "broken"]) writeFileSync(join(dir, `${n}.gguf`), "x");
  const bin = join(dir, "llama-server");
  writeFileSync(
    bin,
    `#!${process.execPath}
const { appendFileSync } = require("node:fs");
const arg = (n) => process.argv[process.argv.indexOf(n) + 1];
const name = arg("--alias");
const note = (t) => appendFileSync(${JSON.stringify(diary)}, t + " " + name + "\\n");
if (name === "broken") process.exit(1);
note("start");
process.on("SIGTERM", () => setTimeout(() => (note("end"), process.exit()), 200));
require("node:http").createServer((q, r) => {
  if (q.url === "/props") return r.end(JSON.stringify({ model_alias: name, n_ctx: Number(arg("-c")) }));
  if (q.url === "/health") return r.end('{"status":"ok"}');
  if (q.url !== "/v1/chat/completions") { r.statusCode = 404; return r.end(); }
  r.end("data: " + JSON.stringify({ choices: [{ delta: { content: "I am " + name }, finish_reason: "stop" }] }) + "\\n\\ndata: [DONE]\\n\\n");
}).listen(Number(arg("--port")), "127.0.0.1");
`,
  );
  chmodSync(bin, 0o755);
  const { s, last } = await open([], { modelDirs: [dir], llamaServer: bin });
  assert.deepEqual(readdirSync(dir).filter((f) => f.endsWith(".gguf")).length, 3);
  await s.compare(["one", "broken", "two"].map((n) => `file:${join(dir, n)}.gguf`), "who are you", false);
  assert.deepEqual((await last()).runs.map((r) => [r.state, r.text]), [["done", "I am one"], ["failed", ""], ["done", "I am two"]]);
  assert.deepEqual(readFileSync(diary, "utf8").trim().split("\n"), ["start one", "end one", "start two", "end two"]);
});
