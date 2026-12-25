import "./env.ts";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { configPath, loadConfig } from "../src/config.ts";
import { cleanUrl, connect, isPrivate, serviceBackends } from "../src/services.ts";
import { Session, type Status } from "../src/session.ts";

/** Behaves like a strict online service: checks the key, and wants all earlier reasoning when tools are sent. */
async function service(opts: { models?: object | null; base?: string; refuse?: (body: any) => string } = {}) {
  const requests: any[] = [];
  const server = createServer((req, res) => {
    let text = "";
    req.on("data", (d) => (text += d));
    req.on("end", () => {
      const fail = (status: number, message: string) => ((res.statusCode = status), res.end(JSON.stringify({ error: { message } })));
      if (req.headers.authorization !== "Bearer good") return fail(401, "bad key");
      const path = req.url!.startsWith(opts.base ?? "") ? req.url!.slice((opts.base ?? "").length) : "";
      if (path === "/models") return opts.models === null ? fail(404, "no") : res.end(JSON.stringify(opts.models ?? { data: [{ id: "big", context_window: 1_000_000, input_modalities: ["text", "image"] }, { id: "small" }, { id: "text-embedding" }] }));
      if (path !== "/chat/completions") return fail(404, "no such path");
      const body = JSON.parse(text);
      const refusal = opts.refuse?.(body);
      if (refusal) return fail(400, refusal);
      requests.push(body);
      const n = requests.length;
      const event = (delta: object, finish?: string) => res.write(`: keep-alive\n\ndata: ${JSON.stringify({ choices: [{ delta, finish_reason: finish }] })}\n\n`);
      event({ reasoning_content: `thought ${n}` });
      if (n === 1) event({ tool_calls: [{ index: 0, id: "c1", function: { name: "read_file", arguments: '{"path":"a.txt"}' } }] }, "tool_calls");
      else event({ content: "answer" }, "stop");
      res.end("data: [DONE]\n\n");
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  after(() => server.close());
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}${opts.base ?? ""}`, requests };
}
const typed = (url: string, more = {}) => ({ name: "Test", url, key: "good", models: [] as string[], context: 100_000, vision: false, ...more });

function open(root = realpathSync(mkdtempSync(join(tmpdir(), "locode-")))) {
  writeFileSync(join(root, "a.txt"), "hello\n");
  let status = {} as Status;
  const s = new Session(root, { ...loadConfig(), chatUrls: [], startHelpers: false, autocomplete: false, modelDirs: [] }, (e) => e.type === "status" && (status = e.status));
  after(() => s.close());
  return { s, root, status: () => new Promise<Status>((r) => setTimeout(() => r(status), 80)) };
}

test("accepts addresses the way documentation writes them", () => {
  assert.equal(cleanUrl(" https://api.z.ai/api/paas/v4/chat/completions "), "https://api.z.ai/api/paas/v4");
  assert.equal(cleanUrl("https://api.deepseek.com/"), "https://api.deepseek.com");
  for (const bad of ["api.example.com", "ftp://x/y", "https://user:pw@x.com"]) assert.throws(() => cleanUrl(bad));
  assert.deepEqual(["http://localhost:1", "http://192.168.1.5", "http://172.20.0.1", "http://nas", "http://[::1]:80", "https://api.deepseek.com", "http://172.40.0.1", "http://10.evil.com", "http://localhost.evil.com"].map(isPrivate), [true, true, true, true, true, false, false, false, false]);
});

test("reads the model list, with context size and image support", async () => {
  const { url } = await service({ base: "/v1" });
  const s = await connect(typed(url.replace("/v1", "")));
  assert.equal(s.url, url);
  assert.deepEqual(serviceBackends([s]).map((b) => [b.label, b.ctx, b.vision]), [["big", 1_000_000, true], ["small", 100_000, false]]);
  await assert.rejects(connect(typed(url, { key: "wrong" })), /refused the API key\. bad key/);
  await assert.rejects(connect(typed("http://api.example.com")), /use(s)? http/i);
  const hidden = await service({ models: null });
  await assert.rejects(connect(typed(hidden.url)), /Type the model name/);
  assert.deepEqual((await connect(typed(hidden.url, { models: ["glm-x"] }))).models, [{ id: "glm-x" }]);
});

test("works through a whole task, keeps reasoning, and remembers the choice", async () => {
  const api = await service({
    refuse: (b) => (b.stream_options ? "Unknown field stream_options" : b.messages.some((m: any) => m.role === "assistant" && m.reasoning_content === undefined) ? "The reasoning_content must be passed back" : ""),
  });
  const { s, root, status } = open();
  await s.start();
  assert.equal(await s.addService(typed(api.url)), 2);
  assert.equal(statSync(configPath).mode & 0o777, 0o600);
  assert.ok(!JSON.stringify(s.settings()).includes("good"));
  await s.useModel("api:Test|big");
  await s.send("read it", null);
  await s.compact();
  await s.send("and now", null);
  const last = api.requests.at(-1);
  assert.equal(last.messages.at(-1).content.split("\n")[0], "and now");
  const second = api.requests[1].messages;
  assert.deepEqual([second[2].reasoning_content, second[3].role, second[3].tool_call_id], ["thought 1", "tool", "c1"]);
  assert.ok(!("cache_prompt" in last) && !("max_tokens" in last));
  assert.ok(!readFileSync(join(root, ".locode/conversations", `${s.conversations()[0].id}.json`), "utf8").includes('"good"'));
  s.close();
  const again = open(root);
  await again.s.start();
  assert.equal((await again.status()).model, "big");
  again.s.removeService("Test");
  assert.equal((await again.status()).model, "");
  assert.ok(!readFileSync(configPath, "utf8").includes("good"));
  await again.s.send("anyone?", null);
  assert.equal(api.requests.at(-1), last);
});

test("a changed address does not receive the saved key", async () => {
  const a = await service();
  const b = await service();
  const { s } = open();
  await s.addService(typed(a.url));
  assert.equal(await s.addService(typed(a.url, { key: "" })), 2);
  await assert.rejects(s.addService(typed(b.url, { key: "" })), /refused the API key/);
});
