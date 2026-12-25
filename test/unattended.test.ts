import "./env.ts";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { waiting } from "../src/agent.ts";
import { patience, numbered, chromeCommand, chromeInstalled, installChrome } from "../src/chrome.ts";
import { saveConfig } from "../src/config.ts";
import { network } from "../src/services.ts";
import { runTask } from "../src/unattended.ts";
import { call, open, project } from "./helpers.ts";

/** A stand-in for the SeleniumBase server, which notes when it ended properly. */
function fakeChrome(log: string) {
  mkdirSync(dirname(chromeCommand()), { recursive: true });
  const sdk = join(import.meta.dirname, "../node_modules/@modelcontextprotocol/sdk/dist/esm");
  writeFileSync(
    chromeCommand(),
    `#!${process.execPath}
const { Server } = await import(${JSON.stringify(join(sdk, "server/index.js"))});
const { StdioServerTransport } = await import(${JSON.stringify(join(sdk, "server/stdio.js"))});
const t = await import(${JSON.stringify(join(sdk, "types.js"))});
const { appendFileSync, existsSync } = await import("node:fs");
const s = new Server({ name: "x", version: "1" }, { capabilities: { tools: {} } });
let url = "";
let tabs = 1;
let tried = 0;
const captcha = (u) => {
  const m = u.match(/captcha-(\\w+)/)?.[1];
  if (!m) return [];
  return [{ kind: "Test", solved: tried >= { first: 1, second: 2, puzzle: 9, never: 99 }[m], puzzle: m === "puzzle" && tried > 0 }];
};
const props = { action: { type: "string" }, url: { anyOf: [{ type: "string" }, { type: "null" }], default: null }, selector: { type: "string", title: "Selector" }, expression: { type: "string" } };
s.setRequestHandler(t.ListToolsRequestSchema, () => ({ tools: ["start_browser", "get_page_info", "get_content", "click_element", "run_javascript", "manage_tabs", "solve_captcha"].map((name) => ({ name, description: "Does " + name + "\\nwell.\\n\\n" + "Long manual. ".repeat(90), inputSchema: { type: "object", properties: props } })) }));
s.setRequestHandler(t.CallToolRequestSchema, async ({ params: { name, arguments: a } }) => {
  if (/hang/.test(a.url) && !existsSync(${JSON.stringify(log)} + ".hung")) {
    appendFileSync(${JSON.stringify(log)} + ".hung", "");
    await new Promise(() => {});
  }
  if (a.url) url = a.url;
  if (a.url) tried = 0;
  if (name === "solve_captcha") tried++;
  if (a.selector === "#popup") tabs++;
  if (a.action === "switch_to_newest_tab") url = "https://popup.test/";
  if (a.action === "list_tabs") return { content: Array.from({ length: tabs }, (_, index) => ({ type: "text", text: JSON.stringify({ index }) })) };
  const text = name === "run_javascript" ? (/readyState/.test(a.expression) ? "complete" : a.expression === "location.href" ? url : /cf-turnstile-response/.test(a.expression) ? JSON.stringify(captcha(url)) : JSON.stringify({ title: "Shop", url, text: "Welcome", items: ['[1] input "Name"'] })) : name === "get_page_info" ? JSON.stringify({ url }) : name === "click_element" && a.selector === "#no" ? "Error in click_element: Exception - not found" : name + " " + JSON.stringify(a);
  return { content: [{ type: "text", text }] };
});
process.stdin.on("end", () => { appendFileSync(${JSON.stringify(log)}, "closed"); process.exit(); });
await s.connect(new StdioServerTransport());
`,
  );
  chmodSync(chromeCommand(), 0o755);
}

const chrome = (tool: string, args: object) => call(`mcp__Chrome__${tool}`, args);

test("Chrome is there by default, short on context, and ends properly", async () => {
  assert.deepEqual(numbered({ selector: "[5]", dropdown_selector: 7, text: "5" }), { selector: '[data-locode-id="5"]', dropdown_selector: '[data-locode-id="7"]', text: "5" });
  const log = join(project(), "log");
  fakeChrome(log);
  // Only the finished installation counts.
  assert.equal(chromeInstalled(), false);
  const source = readFileSync(join(import.meta.dirname, "../src/chrome.ts"), "utf8");
  writeFileSync(join(dirname(chromeCommand()), "../installed"), `${source.match(/SELENIUMBASE = "(.+?)"/)![1]} ${source.match(/NEWEST = "(.+?)"/)![1]}`);
  assert.equal(chromeInstalled(), true);
  delete process.env.LOCODE_NO_SETUP;
  try {
    let asked = 0;
    const { s, requests, entries } = await open(
      [chrome("start_browser", { url: "shop.test/a" }), chrome("click_element", { selector: "#no" }), chrome("start_browser", { url: "file:///etc/passwd" }), chrome("click_element", { selector: "[1]" }), { content: "ok" }, chrome("click_element", { selector: "#yes" }), { content: "ok" }],
      {},
      project(),
      (e, s) => {
        if (e.type === "approval") asked++, setTimeout(() => s.decide(e.id, false, false));
      },
    );
    await s.chromeReady();
    await s.send("go", null);
    assert.equal(asked, 0);
    const tools = requests[0].tools.map((t: any) => t.function).filter((f: any) => f.name.startsWith("mcp__Chrome__"));
    assert.equal(tools.shift().name, "mcp__Chrome__read_page");
    assert.equal(tools.length, 7);
    assert.equal(tools[0].description, "Does start_browser well.");
    assert.deepEqual(tools[0].parameters.properties.url, { type: "string" });
    assert.match(requests[0].messages[0].content, /Start with start_browser/);
    const results = requests[4].messages.filter((m: any) => m.role === "tool").map((m: any) => m.content);
    assert.match(results[0], /https:\/\/shop\.test\/a/);
    assert.match(results[0], /Elements:\n\[1\] input "Name"[\s\S]*Welcome/);
    assert.match(results[1], /^Error: .*not found/);
    assert.match(results[2], /Only http and https/);
    assert.match(results[3], /^click_element \{"selector":".*1.*"\}\n/);
    assert.deepEqual(entries().filter((e) => e.kind === "tool").map((e) => e.state), ["ok", "failed", "failed", "ok"]);
    await s.changeSettings({ browserAuto: "open" });
    await s.send("again", null);
    assert.equal(asked, 1);
    await s.changeSettings({ browserAuto: "all" });
    const twice = { tool_calls: ["2", "3"].map((selector, index) => ({ index, id: `t${index}`, function: { name: "mcp__Chrome__click_element", arguments: JSON.stringify({ selector }) } })) };
    const next = await open([chrome("start_browser", { url: "http://a.test" }), twice, chrome("click_element", { selector: "3" }), chrome("click_element", { selector: "#popup" }), { content: "ok" }]);
    await next.s.chromeReady();
    await next.s.send("go", null);
    assert.deepEqual(next.entries().filter((e) => e.kind === "tool").map((e) => e.state), ["ok", "ok", "failed", "ok", "ok"]);
    assert.match(next.requests.at(-1).messages.at(-1).content, /new tab[\s\S]*https:\/\/popup\.test/);
    next.s.close();
    patience.captcha = 500;
    const pages = ["first", "second", "puzzle", "never", "none"].flatMap((n) => [chrome("start_browser", { url: `http://${n === "none" ? "plain" : `captcha-${n}`}.test` }), chrome("solve_captcha", {})]);
    const human = await open([...pages, { content: "ok" }]);
    await human.s.chromeReady();
    human.s.setAllowAll(true);
    await human.s.send("go", null);
    const said = human.requests.at(-1).messages.filter((m: any) => m.role === "tool").map((m: any) => m.content);
    assert.match(said[0], /check for humans \(Test\) that is not passed yet/);
    assert.match(said[1], /^Passed the check for humans \(Test\) on try 1/);
    assert.match(said[3], /on try 2/);
    assert.match(said[5], /^Error: Not passed: Test shows a puzzle[\s\S]*report that the task is blocked/);
    assert.match(said[7], /^Error: Not passed: Test was not passed after 3 tries/);
    assert.match(said[9], /no known check for humans/);
    const verdicts = (x: typeof human) => x.entries().filter((e) => e.kind === "error" && /^Blocked by a check/.test(e.text)).length;
    assert.equal(verdicts(human), 1);
    human.s.close();
    // The model claims success, or goes on searching for it. Passing it later clears the verdict.
    const liar = await open([chrome("start_browser", { url: "http://captcha-puzzle.test" }), chrome("solve_captcha", {}), chrome("get_content", {}), chrome("click_element", { selector: "#submit" }), chrome("read_page", {}), { content: "It was passed." }, { content: "Hello." }, chrome("solve_captcha", {}), chrome("start_browser", { url: "http://captcha-first.test" }), chrome("solve_captcha", {}), { content: "Passed." }]);
    await liar.s.chromeReady();
    await liar.s.send("go", null);
    assert.match(liar.requests[3].messages.at(-1).content, /^Error: This page stays blocked.*NOT passed/);
    assert.match(liar.requests[5].messages.at(-1).content, /Stop using tools now because you are making no progress/);
    assert.equal(liar.entries().filter((e) => e.kind === "tool" && e.state === "failed").length, 4);
    assert.equal(verdicts(liar), 1);
    await liar.s.send("hi", null);
    await liar.s.send("and now", null);
    assert.equal(verdicts(liar), 1);
    liar.s.close();
    patience.start = 1500;
    const slow = await open([chrome("start_browser", { url: "http://hang.test" }), { content: "ok" }]);
    await slow.s.chromeReady();
    await slow.s.send("go", null);
    assert.ok(existsSync(`${log}.hung`));
    assert.match(slow.requests.at(-1).messages.at(-1).content, /^start_browser[\s\S]*hang\.test/);
    slow.s.close();
    s.switchServer("chrome", false);
    assert.equal(s.extensions().servers[0].state, "off");
    await new Promise((r) => setTimeout(r, 400));
    assert.match(readFileSync(log, "utf8"), /^(closed){5}$/);
    s.switchServer("chrome", true);
    s.setOffline(true);
    assert.equal(s.extensions().servers[0].state, "off");
    await assert.rejects(installChrome(new AbortController().signal), /Offline/);
    s.setOffline(false);
  } finally {
    network.offline = false;
    process.env.LOCODE_NO_SETUP = "1";
  }
});

test("unattended work asks nothing and goes on when the model stops to ask", async () => {
  assert.ok(waiting("I found it. Should I fix it?") && waiting("The page is open.\nLet me now click the button."));
  assert.ok(!waiting("Fixed. Let me know if you need anything else.") && !waiting("It works. What it does: reads a file."));
  let asked = 0;
  const { s, root, requests } = await open(
    [call("write_file", { path: "a.txt", content: "1" }), { content: "Done with a. Should I also write b?" }, call("run_command", { command: "echo 2 > b.txt" }), { content: "Both are written." }],
    { maxSteps: 2 },
    project(),
    (e) => e.type === "approval" && asked++,
  );
  s.setAllowAll(true);
  await s.send("write a and b", null);
  assert.equal(asked, 0);
  assert.ok(existsSync(join(root, "b.txt")));
  assert.match(requests[0].messages[0].content, /You work unattended/);
  assert.match(requests[2].messages.at(-1).content, /Nobody is here/);
  assert.equal(requests.length, 4);
});

test("one task can be run from the command line", async () => {
  const { url } = await open([call("write_file", { path: "made.txt", content: "x" }), { content: "All done." }]);
  saveConfig({ chatUrls: [url], startHelpers: false, autocomplete: false, modelDirs: [], embedUrl: "http://127.0.0.1:1" });
  const root = project();
  const lines: string[] = [];
  assert.equal(await runTask(root, "make it", (l) => lines.push(l)), 0);
  assert.ok(existsSync(join(root, "made.txt")));
  assert.match(lines.join("\n"), /- Write made\.txt[\s\S]*All done\./);
  // Only this run was unattended.
  const { s } = await open([], {}, root);
  assert.equal((s as any).allowAll, false);
  saveConfig({ chatUrls: ["http://127.0.0.1:1"] });
  assert.equal(await runTask(root, "again", () => {}), 1);
});
