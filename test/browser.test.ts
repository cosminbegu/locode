import "./env.ts";
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { after, test } from "node:test";
import { address, Browser, foundView, pageView } from "../src/browser.ts";
import { call, open, project } from "./helpers.ts";

const site = createServer((q, r) => {
  r.setHeader("Content-Type", "text/html");
  if (q.url === "/two") return r.end("<title>Two</title><p>second page");
  r.end(`<title>One</title><a href="/two">Next</a><select aria-label="Size" onchange="document.title='Size '+this.value"><option value="s">Small</option><option value="l">Large one</option></select><p>${"long text ".repeat(1500)}END`);
});
await new Promise<void>((r) => site.listen(0, "127.0.0.1", r));
const url = `http://127.0.0.1:${(site.address() as AddressInfo).port}`;
after(() => (site.closeAllConnections(), site.close()));

test("understands what is typed in the address bar", () => {
  assert.equal(address("localhost:3000/a"), "http://localhost:3000/a");
  assert.equal(address("192.168.1.4"), "http://192.168.1.4/");
  assert.equal(address("example.com/x?y=1"), "https://example.com/x?y=1");
  assert.equal(address(" http://example.com "), "http://example.com/");
  assert.equal(address("how to sort"), "https://duckduckgo.com/?q=how%20to%20sort");
  assert.equal(address("python"), "https://duckduckgo.com/?q=python");
  for (const bad of ["file:///etc/passwd", "javascript:alert(1)", "app://locode/index.html", "data:text/html,x", " "]) assert.throws(() => address(bad));
});

test("reads long pages in parts, chooses options, goes back and takes pictures", async () => {
  const b = new Browser(true);
  try {
    const first = await b.open(url);
    assert.match(first, /part 1 of 3/);
    assert.match(first, /\[2\] select\S* "Size" = "s" options: Small \| Large one/);
    assert.ok(!first.includes("END") && (await b.read(3)).includes("END"));
    assert.match(await b.type(2, "large", false), /^Size l/);
    await assert.rejects(b.type(2, "huge", false), /no option "huge"/);
    assert.match(await b.click(1), /second page/);
    assert.match(await b.back(), /^(One|Size)/);
    await assert.rejects(b.back(), /no earlier page/);
    const shot = await b.screenshot();
    assert.equal(Buffer.from(shot.image.split(",")[1], "base64").subarray(0, 2).toString("hex"), "ffd8");
  } finally {
    b.close();
  }
});

test("a picture of the page goes only to models that can see", async () => {
  for (const vision of [true, false]) {
    const { s, requests } = await open([call("browser_open", { url }), call("browser_screenshot", {}), { content: "ok" }]);
    (s as any).agent.backend.vision = vision;
    await s.send("look", null);
    const last = requests[2].messages.at(-1);
    if (vision) {
      assert.equal(last.role, "user");
      assert.match(last.content[1].image_url.url, /^data:image\/jpeg;base64,/);
      assert.equal(requests[2].messages.at(-2).role, "tool");
    } else assert.match(last.content, /cannot see pictures/);
    s.close();
  }
});

test("shows pictures from the project only", async () => {
  const root = project();
  writeFileSync(join(root, "a.PNG"), "x");
  const { s } = await open([], {}, root);
  assert.equal(s.readPicture("a.PNG"), "data:image/png;base64,eA==");
  assert.throws(() => s.readPicture("../b.png"), /outside/);
  assert.throws(() => s.readPicture("package.json"), /not a picture/);
});
test("a page ends after its last part, and its source can be searched", () => {
  const p = { title: "T", url: "http://x/", text: "a".repeat(13_000), items: ["[1] button \"Go\""] };
  assert.match(pageView(p, 1, "browser_read"), /\[1\] button/);
  assert.doesNotMatch(pageView(p, 3, "browser_read"), /\[1\] button/);
  assert.throws(() => pageView(p, 4, "browser_read"), /only 3 parts/);
  assert.match(foundView("api", JSON.stringify({ out: ["HTML: <form action=/api>"], forms: ["form  sends post to http://x/api"], scripts: [] })), /sends post to http:\/\/x\/api/);
});
