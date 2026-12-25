import "./env.ts";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { after, test } from "node:test";
import { passes } from "../src/compare.ts";
import { type Download, downloadModel, modelFiles, searchModels } from "../src/downloads.ts";
import { findUpdate, newer } from "../src/updates.ts";
import { call, open, project } from "./helpers.ts";

const sha = (b: Buffer) => createHash("sha256").update(b).digest("hex");

/** A stand-in for Hugging Face that can cut a download short. */
async function hub(files: Record<string, Buffer>, opts: { cut?: number; lie?: boolean; slow?: boolean } = {}) {
  const ranges: (string | undefined)[] = [];
  let cut = opts.cut ?? 0;
  const server = createServer((req, res) => {
    const url = new URL(req.url!, "http://x");
    const json = (v: unknown) => res.end(JSON.stringify(v));
    if (url.pathname === "/api/models") return json([{ id: "a/open", downloads: 5, likes: 1 }, { id: "a/gated", gated: "manual" }]);
    if (url.pathname.startsWith("/api/models/")) return json(Object.entries(files).map(([path, b]) => ({ type: "file", path, size: b.length, lfs: { oid: opts.lie ? sha(Buffer.from("other")) : sha(b) } })));
    const body = files[decodeURIComponent(url.pathname.split("/resolve/main/")[1] ?? "")];
    if (!body) return (res.statusCode = 404), res.end();
    ranges.push(req.headers.range);
    const from = Number(req.headers.range?.match(/(\d+)-/)?.[1] ?? 0);
    if (from) res.statusCode = 206;
    if (opts.slow) return void res.write(body.subarray(from, from + 10));
    if (cut) {
      res.setHeader("Content-Length", body.length - from);
      res.write(body.subarray(from, from + cut), () => setTimeout(() => res.destroy(), 20));
      cut = 0;
      return;
    }
    res.end(body.subarray(from));
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  after(() => (server.closeAllConnections(), server.close()));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, ranges };
}
const [one, two] = [Buffer.alloc(50_000, "1"), Buffer.alloc(30_000, "2")];

test("lists usable versions and joins the parts of large ones", async () => {
  const h = await hub({ "M-Q4.gguf": one, "big/M-Q8-00002-of-00002.gguf": two, "big/M-Q8-00001-of-00002.gguf": one, "mmproj-M.gguf": one, "README.md": two });
  assert.deepEqual((await searchModels("x", h.url)).map((m) => m.id), ["a/open"]);
  const files = await modelFiles("a/open", h.url);
  assert.deepEqual(files.map((f) => [f.name, f.size, f.parts.length]), [["M-Q4.gguf", 50_000, 1], ["M-Q8.gguf", 80_000, 2]]);
  await assert.rejects(modelFiles("../../x", h.url), /not a model name/);
  const dir = join(project(), "models");
  const seen: Download[] = [];
  const path = await downloadModel("a/open", files[1], dir, new AbortController().signal, (d) => seen.push(d), h.url);
  assert.equal(path, join(dir, "M-Q8-00001-of-00002.gguf"));
  assert.deepEqual(readdirSync(dir).sort(), ["M-Q8-00001-of-00002.gguf", "M-Q8-00002-of-00002.gguf"]);
  assert.deepEqual([seen.at(-1)!.state, seen.at(-1)!.done], ["done", 80_000]);
  await downloadModel("a/open", files[1], dir, new AbortController().signal, (d) => seen.push(d), h.url);
  assert.match(seen.at(-1)!.error, /already in/);
});

test("continues after a lost connection and after a restart", async () => {
  const h = await hub({ "M.gguf": one }, { cut: 20_000 });
  const [file] = await modelFiles("a/b", h.url);
  const dir = project();
  await downloadModel("a/b", file, dir, new AbortController().signal, () => {}, h.url);
  assert.deepEqual(readFileSync(join(dir, "M.gguf")), one);
  assert.deepEqual(h.ranges, [undefined, "bytes=20000-"]);
  const again = project();
  writeFileSync(join(again, `M.gguf.${file.parts[0].sha256.slice(0, 8)}.partial`), one.subarray(0, 7));
  await downloadModel("a/b", file, again, new AbortController().signal, () => {}, h.url);
  assert.deepEqual(readFileSync(join(again, "M.gguf")), one);
  assert.equal(h.ranges.at(-1), "bytes=7-");
});

test("removes damaged files and keeps what a stopped download has", async () => {
  const bad = await hub({ "M.gguf": one }, { lie: true });
  const dir = project();
  let last: Download | undefined;
  await downloadModel("a/b", (await modelFiles("a/b", bad.url))[0], dir, new AbortController().signal, (d) => (last = d), bad.url);
  assert.deepEqual([last!.state, readdirSync(dir)], ["failed", []]);
  assert.match(last!.error, /damaged/);
  const slow = await hub({ "M.gguf": one }, { slow: true });
  const ctl = new AbortController();
  setTimeout(() => ctl.abort(), 300);
  await downloadModel("a/b", (await modelFiles("a/b", slow.url))[0], dir, ctl.signal, (d) => (last = d), slow.url);
  assert.equal(last!.state, "stopped");
  assert.ok(readdirSync(dir)[0].endsWith(".partial") && !existsSync(join(dir, "M.gguf")));
});

test("checks answers against what was expected", () => {
  assert.equal(passes("anything", " \n"), null);
  assert.equal(passes("The  answer\nis 42.", "answer is 42"), true);
  assert.equal(passes("only one", "only\ntwo"), false);
  assert.equal(passes("def f():\n  return 1", "/^def \\w+/\n/RETURN/i"), true);
});

test("runs a test set, loading each model once, and keeps going after a failure", async () => {
  const root = project();
  writeFileSync(join(root, "n.txt"), "seven\n");
  const { s, url, requests, events } = await open([{ content: "it is seven" }, { content: "" }, { content: "" }, { content: "" }, { content: "wrong" }, { content: "free text" }], {}, root);
  await assert.rejects(s.runTests([`live:${url}|m`], true), /Add a task/);
  await assert.rejects(s.changeSettings({ tests: [{ name: "a", prompt: " ", expect: "" }] }), /Write a prompt/);
  await assert.rejects(s.changeSettings({ tests: [{ name: "a", prompt: "x", expect: "/(/" }] }), /not a valid/);
  await s.changeSettings({ tests: [{ name: "file", prompt: "read @n.txt", expect: "seven" }, { name: "", prompt: "silent", expect: "x" }, { name: "wrong", prompt: "w", expect: "right" }, { name: "open", prompt: "o", expect: "" }] });
  await s.runTests([`live:${url}|m`], true);
  await new Promise((r) => setTimeout(r, 90));
  const last = events.filter((e) => e.type === "compare").at(-1)!;
  assert.deepEqual(last.runs.map((r) => [r.state, r.passed]), [["done", true], ["failed", false], ["done", false], ["done", null]]);
  assert.deepEqual(last.tasks!.map((t) => t.name), ["file", "Task 2", "wrong", "open"]);
  assert.match(requests[0].messages.at(-1).content, /seven/);
  s.judge(last.runs[0].id);
  assert.deepEqual(s.settings().tests.length, 4);
  await s.changeSettings({ tests: [] });
});

test("another model plans, edits and summarizes, and the chat model does the work", async () => {
  const helper = await open([{ content: "Plan:\n1. write a.txt" }, { content: "x = 2" }, { content: "## Goal\nshort" }]);
  const root = project();
  const main = await open([call("write_file", { path: "a.txt", content: "x" }), { content: "done" }, { content: "main again" }], {}, root, (e, s) => e.type === "approval" && setTimeout(() => s.decide(e.id, true, false)));
  // Two stand-ins need different names, so the helper is added as a service on this computer.
  (main.s as any).cfg.services = [{ name: "Helper", url: `${helper.url}/v1`, key: "", models: [{ id: "smart" }], context: 32768 }];
  const { s } = main;
  await s.changeSettings({ roles: { plan: "Helper|smart", edit: "Helper|smart", summary: "Helper|smart", other: "x" } });
  assert.deepEqual(Object.keys(s.settings().roles), ["plan", "edit", "summary"]);
  s.setPlanFirst(true);
  await s.send("write", null);
  assert.ok(existsSync(join(root, "a.txt")));
  assert.deepEqual([helper.requests.length, main.requests.length], [1, 2]);
  assert.equal(helper.requests[0].model, "smart");
  assert.ok(main.requests[0].tools.length > 4);
  assert.equal((await main.status()).model, "m");
  assert.equal(await s.quickEdit({ path: "a", before: "", lines: "x = 1", after: "", request: "two" }), "x = 2");
  await s.compact();
  assert.equal(helper.requests.length, 3);
  await s.changeSettings({ roles: { plan: "local|gone" } });
  s.setPlanFirst(true);
  await s.send("again", null);
  assert.ok(main.entries().some((e) => /is not available, so the model in the chat/.test(e.text)));
  await s.changeSettings({ roles: {} });
});

test("finds only newer versions", async () => {
  assert.deepEqual([newer("0.10.0", "0.9.9"), newer("v1.0.0", "1.0.0"), newer("0.8.0", "0.9.0")], [true, false, false]);
  const h = createServer((_, res) => res.end(JSON.stringify([{ tag_name: "v0.9.1" }, { tag_name: "v0.10.0" }, { tag_name: "v2.0.0", draft: true }, { tag_name: "nightly" }])));
  await new Promise<void>((r) => h.listen(0, "127.0.0.1", r));
  after(() => (h.closeAllConnections(), h.close()));
  const url = `http://127.0.0.1:${(h.address() as AddressInfo).port}`;
  assert.equal((await findUpdate("0.9.0", url))!.version, "0.10.0");
  assert.equal(await findUpdate("0.10.0", url), null);
});
