import "./env.ts";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { type Config, loadConfig } from "../src/config.ts";
import { formatDuration } from "../src/format.ts";
import { listEmptyFolders } from "../src/search.ts";
import { type Attachment, type Entry, Session, type SessionEvent } from "../src/session.ts";

const project = () => realpathSync(mkdtempSync(join(tmpdir(), "locode-")));

/** A stand-in chat server that records what it was sent. */
async function open(root: string, vision: boolean, kind: "llama" | "ollama" = "llama", extra: Partial<Config> = {}, answer: (body: any) => object = () => ({ content: "ok" })) {
  const requests: any[] = [];
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (d) => (body += d));
    req.on("end", () => {
      const reply = (v: unknown) => res.end(JSON.stringify(v));
      if (kind === "llama" && req.url === "/props") return reply({ model_alias: "m", n_ctx: 8192, modalities: { vision } });
      if (kind === "ollama" && req.url === "/api/tags") return reply({ models: [{ name: "m" }] });
      if (req.url === "/api/show") return reply({ capabilities: vision ? ["completion", "vision"] : ["completion"], model_info: {} });
      if (req.url === "/api/chat") return requests.push(JSON.parse(body)), reply({ message: { content: "ok" }, done: true });
      if (req.url === "/v1/chat/completions") {
        requests.push(JSON.parse(body));
        return res.end(`data: ${JSON.stringify({ choices: [{ delta: answer(JSON.parse(body)), finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`);
      }
      res.statusCode = 404;
      res.end();
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const nowhere = "http://127.0.0.1:1";
  const events: SessionEvent[] = [];
  const s = new Session(
    root,
    { ...loadConfig(), browserAuto: "ask", chatUrls: [url], fimUrl: nowhere, embedUrl: nowhere, modelDirs: [], contextLimit: 8192, thinking: true, autocomplete: false, startHelpers: false, headlessBrowser: true, maxSteps: 5, autoCompact: true, backupDir: "", mcpServers: {}, disabledMcp: [], disabledPlugins: [], prompts: [], activePrompt: "", services: [], profiles: {}, scores: {}, ...extra },
    (e) => events.push(e),
  );
  after(() => (s.close(), server.close()));
  await s.start();
  const notices = () => [...new Set(events.flatMap((e) => (e.type === "entry" ? [e.entry] : [])))].filter((e: Entry) => e.kind === "notice").map((e) => e.text);
  return { s, requests, events, notices, ask: (text: string, a: Attachment[]) => s.send(text, null, a) };
}
const image = { name: "shot.png", image: "data:image/jpeg;base64,QUJD" };

test("creates files and folders inside the project only", async () => {
  const root = project();
  const { s, events } = await open(root, false);
  assert.equal(await s.create("a/b", "folder"), "a/b");
  assert.equal(await s.create("a/c/x.ts", "file"), "a/c/x.ts");
  assert.ok(existsSync(join(root, "a/c/x.ts")));
  const last = events.filter((e) => e.type === "files").at(-1)!;
  assert.deepEqual([last.files, last.emptyFolders], [["a/c/x.ts"], ["a/b"]]);
  await assert.rejects(s.create("a/c/x.ts", "file"), /already exists/);
  await assert.rejects(s.create("../out", "folder"), /outside the project/);
  await assert.rejects(s.create(".git/hooks/x", "file"), /\.git/);
});

test("empty folders ignored by git stay hidden", async () => {
  const root = project();
  execFileSync("git", ["init", "-q"], { cwd: root });
  writeFileSync(join(root, ".gitignore"), "out/\n");
  for (const d of ["out", "out/deep", "src/new"]) mkdirSync(join(root, d), { recursive: true });
  assert.deepEqual(await listEmptyFolders(root), ["src/new"]);
});

test("attached text reaches the model and long files are cut", async () => {
  const { ask, requests, notices } = await open(project(), false);
  await ask("explain", [{ name: "notes.txt", text: "the secret is 42" }, { name: "big.log", text: "x".repeat(50_000) }]);
  const sent = requests[0].messages.at(-1).content;
  assert.match(sent, /^explain[\s\S]*Attached file notes\.txt:\nthe secret is 42/);
  assert.ok(sent.length < 12_000);
  assert.ok(notices().some((n) => n.startsWith("big.log is too long")));
  assert.ok(notices().some((n) => n.startsWith("Worked for")));
});

test("images go to models that can see them, and only to those", async () => {
  const seeing = await open(project(), true);
  await seeing.ask("", [image]);
  assert.deepEqual(seeing.requests[0].messages.at(-1).content[1], { type: "image_url", image_url: { url: image.image } });
  const ollama = await open(project(), true, "ollama");
  await ollama.ask("what is this", [image]);
  assert.deepEqual(ollama.requests[0].messages.at(-1).images, ["QUJD"]);
  const blind = await open(project(), false);
  await blind.ask("what is this", [image]);
  assert.equal(typeof blind.requests[0].messages.at(-1).content, "string");
  assert.ok(blind.notices().some((n) => /cannot read images/.test(n)));
});

test("durations read naturally", () => {
  assert.deepEqual([400, 12_000, 72_000, 3_720_000].map(formatDuration), ["less than 1s", "12s", "1m 12s", "1h 2m"]);
});

test("allow all skips the question, is remembered for the project, and can be turned off", async () => {
  const root = project();
  const { s } = await open(root, false);
  const ask = (x: any) => x.approve({ kind: "command", command: "ls" });
  const waiting = ask(s);
  s.setAllowAll(true);
  assert.deepEqual(await waiting, { ok: true, reason: undefined });
  assert.equal((await ask(s)).ok, true);
  const again = (await open(root, false)).s;
  assert.equal((await ask(again)).ok, true);
  again.setAllowAll(false);
  const asked = ask(again);
  again.stop();
  assert.equal((await asked).ok, false);
  const other = (await open(project(), false)).s;
  const fresh = ask(other);
  other.stop();
  assert.equal((await fresh).ok, false);
});

const text = (s: any) => (s.entries as Entry[]).map((e) => e.text);
const until = async (ok: () => boolean) => {
  for (let i = 0; i < 200 && !ok(); i++) await new Promise((r) => setTimeout(r, 25));
  assert.ok(ok());
};

test("conversations are kept in the project and come back after a restart", async () => {
  const root = project();
  const a = await open(root, false);
  await a.ask("first question", []);
  a.s.newChat();
  await a.ask("second question", []);
  a.s.close();
  assert.equal(readFileSync(join(root, ".locode/.gitignore"), "utf8"), "*\n");
  const b = await open(root, false);
  assert.ok(text(b.s).includes("second question"));
  const list = b.s.conversations();
  assert.deepEqual(list.map((c) => [c.title, c.current]), [["second question", true], ["first question", false]]);
  b.s.openConversation(list[1].id);
  await b.ask("and now?", []);
  assert.deepEqual(b.requests[0].messages.slice(1).map((m: any) => m.content.split("\n")[0]), ["first question", "ok", "and now?"]);
  b.s.deleteConversation(list[1].id);
  assert.equal(b.s.conversations().length, 1);
  assert.throws(() => b.s.deleteConversation("../../x"), /not valid/);
  assert.ok(!(await b.events.filter((e) => e.type === "files").at(-1)!.files.some((f) => f.startsWith(".locode"))));
});

test("a project cannot redirect saved conversations elsewhere", async () => {
  const root = project();
  const outside = project();
  symlinkSync(outside, join(root, ".locode"));
  const { s, ask } = await open(root, false);
  await ask("hello there", []);
  assert.deepEqual(readdirSync(outside), []);
  assert.ok(text(s).some((t) => /could not be (saved|opened)/.test(t)));
});

test("backup copies conversations and restores deleted ones without overwriting newer ones", async () => {
  const root = project();
  const backupDir = project();
  const { s, ask } = await open(root, false, "llama", { backupDir });
  await ask("keep me", []);
  await until(() => existsSync(join(backupDir, "locode conversations")));
  const [c] = s.conversations();
  s.deleteConversation(c.id);
  assert.equal(s.conversations().length, 0);
  assert.equal(s.restoreBackup(), 1);
  assert.equal(s.conversations()[0].title, "keep me");
  assert.equal(s.restoreBackup(), 0);
  await assert.rejects(s.changeSettings({ backupDir: join(root, "nope") }), /does not exist/);
});

test("compacting replaces the messages with a summary but keeps the visible chat", async () => {
  const { s, ask, requests } = await open(project(), false, "llama", {}, (b) => ({ content: /Write a summary/.test(b.messages.at(-1).content) ? "SUMMARY 1" : "ok" }));
  await ask("remember apples", []);
  await s.compact("fruit names");
  assert.match(requests.at(-1).messages.at(-1).content, /in particular: fruit names/);
  await ask("next", []);
  const sent = requests.at(-1).messages;
  assert.deepEqual(sent.map((m: any) => m.role), ["system", "user", "assistant", "user"]);
  assert.match(sent[1].content, /SUMMARY 1[\s\S]*word for word[\s\S]*- remember apples$/);
  assert.equal(sent[1].said, undefined);
  await s.compact();
  await ask("again", []);
  assert.match(requests.at(-1).messages[1].content, /- remember apples\n- next$/);
  assert.ok(text(s).includes("remember apples"));
});

test("MCP servers: tools are offered, run after approval, and get only their own environment", async () => {
  process.env.SECRET_OF_THE_APP = "leaked";
  const config = { command: process.execPath, args: [join(import.meta.dirname, "fixtures/mcp-server.mjs")], env: { TOKEN: "${LOCODE_TEST_TOKEN:-abc}" } };
  const calls = [["mcp__math__add", '{"a":2,"b":40}'], ["mcp__math__env", "{}"], ["mcp__math__fail", "{}"]];
  let n = 0;
  const { s, ask, requests } = await open(project(), false, "llama", { mcpServers: { math: config } }, () =>
    n < 3 ? { tool_calls: [{ index: 0, id: `c${n}`, function: { name: calls[n][0], arguments: calls[n++][1] } }] } : { content: "done" });
  await until(() => s.extensions().servers.find((x) => x.id !== "chrome")?.state === "ready");
  s.setAllowAll(true);
  await ask("go", []);
  assert.ok(requests[0].tools.some((t: any) => t.function.name === "mcp__math__add"));
  assert.deepEqual(requests.at(-1).messages.filter((m: any) => m.role === "tool").map((m: any) => m.content), ["42", "abc undefined", "Error: it broke"]);
  s.removeServer("you:math");
  assert.equal(s.extensions().servers.length, 1);
});

test("MCP servers from a project stay off until allowed, and again after they change", async () => {
  const root = project();
  const write = (arg: string) => writeFileSync(join(root, ".mcp.json"), JSON.stringify({ mcpServers: { x: { command: process.execPath, args: ["-e", arg] } } }));
  write("setTimeout(()=>{},9999)");
  const { s } = await open(root, false);
  const state = () => s.extensions().servers.find((x) => x.id !== "chrome")?.state;
  assert.equal(state(), "off");
  s.switchServer("project:x", true);
  assert.equal(state(), "starting");
  write("process.exit(1)");
  await s.diskChanged();
  assert.equal(state(), "off");
  s.switchServer("project:x", true);
  await until(() => state() === "failed");
});

test("chosen instructions are sent with every request, survive compacting, and can be switched off", async () => {
  const { s, ask, requests } = await open(project(), false);
  const system = () => requests.at(-1).messages[0].content;
  await s.changeSettings({ prompts: [{ name: "Pirate", text: "Talk like a pirate." }], activePrompt: "Pirate" });
  await ask("hi", []);
  assert.match(system(), /You are a coding assistant[\s\S]*Talk like a pirate\./);
  await s.compact();
  await ask("hi again", []);
  assert.match(system(), /pirate/);
  await s.changeSettings({ activePrompt: "" });
  await ask("bye", []);
  assert.doesNotMatch(system(), /pirate/);
  await assert.rejects(s.changeSettings({ prompts: [{ name: " ", text: "" }] }), /a name/);
  await assert.rejects(s.changeSettings({ prompts: [{ name: "a", text: "" }, { name: "a", text: "" }] }), /already/);
});
