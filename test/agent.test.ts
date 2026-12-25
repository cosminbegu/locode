import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, realpathSync, symlinkSync, writeFileSync, existsSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { Agent } from "../src/agent.ts";
import { Browser } from "../src/browser.ts";
import { type Backend, chat, probe, recoverToolCalls } from "../src/llm.ts";
import { chunkFile, CodeIndex, identifierTerms, listFiles } from "../src/search.ts";
import { resolveInside, runShell, type ToolContext } from "../src/tools.ts";

const servers: Server[] = [];
after(() => servers.forEach((s) => s.close()));
async function serve(handler: (path: string, body: any) => { status?: number; body: string }) {
  const requests: any[] = [];
  const s = createServer(async (req, res) => {
    let raw = "";
    for await (const c of req) raw += c;
    const body = raw ? JSON.parse(raw) : null;
    requests.push({ path: req.url, body });
    const r = handler(req.url!, body);
    res.writeHead(r.status ?? 200).end(r.body);
  });
  servers.push(s);
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
  return { url: `http://127.0.0.1:${(s.address() as AddressInfo).port}`, requests };
}
const sse = (...events: any[]) => events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join("") + "data: [DONE]\n\n";
const say = (content: string) => sse({ choices: [{ delta: { content }, finish_reason: "stop" }] });
const callTool = (name: string, args: object) =>
  sse({ choices: [{ delta: { tool_calls: [{ index: 0, id: "c" + Math.random(), function: { name, arguments: JSON.stringify(args) } }] } }] }, { choices: [{ delta: {}, finish_reason: "tool_calls" }] });

const project = () => realpathSync(mkdtempSync(join(tmpdir(), "locode-")));
const context = (root: string, ok = true): ToolContext => ({
  root,
  files: { read: (p) => (existsSync(p) ? readFileSync(p, "utf8") : null), write: (p, t) => writeFileSync(p, t) },
  index: new CodeIndex(root, ":memory:"),
  browser: new Browser(true),
  approve: async () => ({ ok, reason: ok ? undefined : "no thanks" }),
});
const quiet = { onText() {}, onReasoning() {}, onStep() {}, onToolStart() {}, onToolEnd() {}, onNotice() {} };
const llama = (url: string, ctx = 32768): Backend => ({ kind: "llama", url, model: "m", label: "m", ctx });
const opts = { contextLimit: 32768, thinking: true, maxSteps: 12 };

test("edits a file through a tool call and answers", async () => {
  const root = project();
  writeFileSync(join(root, "a.txt"), "one\ntwo\n");
  let n = 0;
  const s = await serve(() => ({ body: n++ === 0 ? callTool("edit_file", { path: "a.txt", old_text: "two", new_text: "2" }) : say("done") }));
  const a = new Agent(root, llama(s.url), opts);
  await a.run("go", context(root), quiet, new AbortController().signal);
  assert.equal(readFileSync(join(root, "a.txt"), "utf8"), "one\n2\n");
  assert.equal(a.messages.at(-1)!.content, "done");
});
test("a rejected edit changes nothing and tells the model why", async () => {
  const root = project();
  writeFileSync(join(root, "a.txt"), "one\n");
  let n = 0;
  const s = await serve(() => ({ body: n++ === 0 ? callTool("write_file", { path: "a.txt", content: "x" }) : say("ok") }));
  const a = new Agent(root, llama(s.url), opts);
  await a.run("go", context(root, false), quiet, new AbortController().signal);
  assert.equal(readFileSync(join(root, "a.txt"), "utf8"), "one\n");
  assert.match(a.messages.find((m) => m.role === "tool")!.content, /rejected.*no thanks/);
});
test("a looping model is stopped and asked for a summary", async () => {
  const root = project();
  writeFileSync(join(root, "a.txt"), "one\n");
  const s = await serve((_, b) => ({ body: b.tools ? callTool("read_file", { path: "a.txt" }) : say("I was stuck") }));
  const a = new Agent(root, llama(s.url), { ...opts, maxSteps: 40 });
  await a.run("go", context(root), quiet, new AbortController().signal);
  assert.equal(a.messages.at(-1)!.content, "I was stuck");
  assert.ok(s.requests.length <= 7, `${s.requests.length} requests`);
});
test("aborting mid-tool leaves a valid conversation", async () => {
  const root = project();
  const ctl = new AbortController();
  const s = await serve(() => ({ body: callTool("run_command", { command: "sleep 20" }) }));
  const a = new Agent(root, llama(s.url), opts);
  const ctx = { ...context(root), signal: ctl.signal };
  setTimeout(() => ctl.abort(), 300);
  await assert.rejects(a.run("go", ctx, quiet, ctl.signal));
  const calls = a.messages.flatMap((m) => m.toolCalls ?? []).map((c) => c.id);
  assert.deepEqual(a.messages.filter((m) => m.role === "tool").map((m) => m.toolCallId), calls);
});
test("compaction keeps the system prompt, the current task and call/result pairs", () => {
  const root = project();
  const a = new Agent(root, llama("", 8192), { ...opts, contextLimit: 8192 });
  for (let t = 0; t < 4; t++) {
    a.messages.push({ role: "user", content: `task ${t}` });
    for (let i = 0; i < 5; i++) {
      a.messages.push({ role: "assistant", content: "", toolCalls: [{ id: `${t}.${i}`, name: "read_file", args: {} }] });
      a.messages.push({ role: "tool", content: "x".repeat(6000), toolCallId: `${t}.${i}` });
    }
  }
  a.messages.push({ role: "user", content: "nudge", synthetic: true });
  assert.ok(a.compact());
  assert.equal(a.messages[0].role, "system");
  assert.ok(a.messages.some((m) => m.content === "task 3"));
  assert.equal(a.messages[1].role, "user");
  assert.deepEqual(a.messages.filter((m) => m.role === "tool").map((m) => m.toolCallId), a.messages.flatMap((m) => m.toolCalls ?? []).map((c) => c.id));
  assert.ok(a.messages.reduce((n, m) => n + m.content.length, 0) / 3.3 < 6144);
});
test("a stream that ends early is an error, not a short answer", async () => {
  const s = await serve(() => ({ body: `data: ${JSON.stringify({ choices: [{ delta: { content: "hal" } }] })}\n\n` }));
  await assert.rejects(chat(llama(s.url), [{ role: "user", content: "x" }]), /closed the connection/);
});
test("tool calls printed as text are recovered, only for known tools", () => {
  const known = new Set(["read_file"]);
  const xml = recoverToolCalls("ok <tool_call>\n<function=read_file>\n<parameter=path>\na.ts\n</parameter>\n</function>\n</tool_call>", known);
  assert.deepEqual([xml.calls[0].args, xml.rest], [{ path: "a.ts" }, "ok"]);
  assert.deepEqual(recoverToolCalls('<tool_call>{"name":"read_file","arguments":{"path":"b"}}</tool_call>', known).calls[0].args, { path: "b" });
  assert.equal(recoverToolCalls("<function=nope></function>", known).calls.length, 0);
});
test("Ollama: finds models, sends num_ctx, reads tool calls", async () => {
  const s = await serve((path) => {
    if (path === "/api/tags") return { body: JSON.stringify({ models: [{ name: "qwen:7b" }, { name: "nomic-embed-text" }] }) };
    if (path === "/api/show") return { body: JSON.stringify({ model_info: { "qwen.context_length": 40960 } }) };
    if (path === "/api/chat")
      return { body: `${JSON.stringify({ message: { content: "hi", tool_calls: [{ function: { name: "read_file", arguments: { path: "a" } } }] } })}\n${JSON.stringify({ done: true, prompt_eval_count: 5 })}\n` };
    return { status: 404, body: "" };
  });
  const [b, ...others] = await probe(s.url);
  assert.deepEqual([b.kind, b.model, b.ctx, others.length], ["ollama", "qwen:7b", 40960, 0]);
  const r = await chat(b, [{ role: "user", content: "x" }], { numCtx: 12345 });
  assert.equal(s.requests.at(-1).body.options.num_ctx, 12345);
  assert.deepEqual([r.content, r.toolCalls[0].args], ["hi", { path: "a" }]);
});
test("paths cannot leave the project, including through links", () => {
  const root = project();
  symlinkSync("/etc", join(root, "link"));
  for (const p of ["../x", "/etc/passwd", "link/passwd", "link/new/file"]) assert.throws(() => resolveInside(root, p), /outside/);
  assert.equal(resolveInside(root, "new/dir/f.txt"), join(root, "new/dir/f.txt"));
});
test("a timed out command and its children are stopped", async () => {
  const t = Date.now();
  const r = await runShell("sleep 30 & sleep 30", tmpdir(), { timeout: 300 });
  assert.match(r.note, /stopped after/);
  assert.ok(Date.now() - t < 5000);
});
test("keyword index finds identifiers by part and follows changes", async () => {
  const root = project();
  writeFileSync(join(root, "auth.py"), "def verifyUserPassword(u):\n    return check(u)\n");
  writeFileSync(join(root, "other.py"), "def render_page():\n    pass\n");
  const index = new CodeIndex(root, ":memory:");
  await index.update(await listFiles(root));
  assert.equal((await index.search("password verification user"))[0].path, "auth.py");
  writeFileSync(join(root, "auth.py"), "def nothing_here(): pass\n# longer now, changed\n");
  await index.update(await listFiles(root));
  assert.equal((await index.search("password")).length, 0);
  assert.ok(identifierTerms("parseHTTPHeader").includes("http"));
});
test("chunks cover every line once", () => {
  const src = Array.from({ length: 300 }, (_, i) => (i % 25 ? `  line${i}` : `function f${i}() {`)).join("\n");
  const chunks = chunkFile("a.js", src);
  assert.equal(chunks[0].start, 1);
  chunks.slice(1).forEach((c, i) => assert.equal(c.start, chunks[i].end + 1));
  assert.equal(chunks.at(-1)!.end, 300);
});

test("a full context is summarized in the middle of a task, which then continues", async () => {
  const root = project();
  writeFileSync(join(root, "big.txt"), "some words\n".repeat(900));
  let n = 0;
  const s = await serve((_, b) => {
    const last = b.messages.at(-1).content;
    if (/Write a summary/.test(last)) return { body: say("SUMMARY") };
    if (/SUMMARY[\s\S]*latest request, word for word:\nfix the wheel/.test(last)) return { body: say("finished") };
    return { body: callTool("read_file", { path: "big.txt", start_line: 1 + n++ }) };
  });
  const a = new Agent(root, llama(s.url, 8192), { contextLimit: 8192, thinking: true, maxSteps: 30, autoCompact: true });
  const phases: string[] = [];
  await a.run("fix the wheel", context(root), { ...quiet, onCompact: (p) => phases.push(p) }, new AbortController().signal);
  assert.deepEqual([a.messages.at(-1)!.content, phases], ["finished", ["start", "done"]]);
});
const both = (content: string, name: string, args: object) => sse({ choices: [{ delta: { content, tool_calls: [{ index: 0, id: "c" + Math.random(), function: { name, arguments: JSON.stringify(args) } }] } }] }, { choices: [{ delta: {}, finish_reason: "tool_calls" }] });
test("saying the same and only counting up is a loop", async () => {
  const root = project();
  writeFileSync(join(root, "a.txt"), Array.from({ length: 20000 }, (_, i) => `line ${i}`).join("\n"));
  let n = 0;
  const s = await serve((_, b) => ({ body: b.tools ? both("Let me look at the actual page source to find the real API endpoint.", "read_file", { path: "a.txt", start_line: 1 + 400 * n++ }) : say("I was stuck") }));
  const a = new Agent(root, llama(s.url), { ...opts, maxSteps: 60 });
  a.unattended = true;
  await a.run("go", context(root), quiet, new AbortController().signal);
  assert.equal(a.messages.at(-1)!.content, "I was stuck");
  assert.ok(s.requests.length <= 9, `${s.requests.length} requests`);
  assert.match(a.messages.filter((m) => m.role === "tool")[3].content, /nearly the same 4 times/);
});
test("reading a long file without a word is not stopped", async () => {
  const root = project();
  writeFileSync(join(root, "a.txt"), Array.from({ length: 8000 }, (_, i) => `line ${i}`).join("\n"));
  let n = 0;
  const s = await serve(() => ({ body: n < 20 ? callTool("read_file", { path: "a.txt", start_line: 1 + 400 * n++ }) : say("read it all") }));
  const a = new Agent(root, llama(s.url), { ...opts, maxSteps: 60 });
  await a.run("go", context(root), quiet, new AbortController().signal);
  assert.equal(a.messages.at(-1)!.content, "read it all");
});
