import "./env.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { Browser, type TabInfo, type Tabs } from "../src/browser.ts";
import { call, open, project } from "./helpers.ts";

/** Stand-in for the tabs of the app: each page only knows its address. */
function fake() {
  const pages = new Map<number, { url: string; mine: boolean }>();
  let now = 0;
  let front = 0;
  const log: string[] = [];
  const tabs: Tabs = {
    connect: async () => {
      const id = now;
      if (!pages.has(id)) return null;
      return {
        close: () => {},
        send: async (method, params: any) => {
          const p = pages.get(id)!;
          if (method === "Page.navigate") (p.url = params.url), log.push(`${id} ${params.url}`);
          if (method === "Runtime.evaluate") return { result: { value: params.expression.startsWith("(() =>") ? { title: `T${id}`, url: p.url, text: "", items: [] } : p.url } };
          return {};
        },
      };
    },
    list: (): TabInfo[] => [...pages].map(([id, p]) => ({ id, name: id === 1 ? "Admin" : "", url: p.url, title: `T${id}`, current: id === now })),
    add: async () => void pages.set((now = pages.size + 1), { url: "", mine: true }),
    choose: (id) => pages.has(id) && ((now = id), true),
    mayReplace: () => !!pages.get(now)?.mine,
    follow: () => void (now = front),
  };
  return { tabs, log, pages, user: (url: string) => (pages.set((front = pages.size + 1), { url, mine: false }), front), close: (id: number) => pages.delete(id) };
}

test("the model keeps the user's pages, and works in the tab it chose", async () => {
  const f = fake();
  const b = new Browser(true, f.tabs);
  await assert.rejects(b.read(), /not open/);
  f.user("http://admin.test/");
  b.follow();
  assert.match(await b.read(), /^T1\n/);
  assert.match(await b.open("http://a.test/"), /^Tab 2, one of 2/);
  await b.open("http://b.test/");
  await b.open("http://c.test/", true);
  assert.deepEqual(f.log, ["2 http://a.test/", "2 http://b.test/", "3 http://c.test/"]);
  assert.match(await b.switchTab(), /\[1\] "Admin" T1 http:\/\/admin\.test\/\n\[2\] T2 .*\n\[3\] T3 .*<- your tab/);
  assert.match(await b.switchTab(1), /^Tab 1/);
  await assert.rejects(b.switchTab(9), /no tab 9/);
  await b.switchTab(3);
  f.close(3);
  (b as any).link = null;
  await assert.rejects(b.read(), /tab was closed/);
});

test("all commands can be allowed for a project, or for every project", async () => {
  const root = project();
  let asked = 0;
  const run = (n: number) => call("run_command", { command: `echo ${n}` });
  const first = await open([run(1), run(2), { content: "ok" }, run(3), { content: "ok" }, run(4), { content: "ok" }], {}, root, (e, s) => {
    if (e.type === "approval") asked++, setTimeout(() => s.decide(e.id, true, asked === 1));
  });
  await first.s.send("go", null);
  assert.equal(asked, 1);
  assert.equal(first.s.settings().project.commands, true);
  first.s.close();
  const again = await open([run(5), call("write_file", { path: "x.txt", content: "x" }), { content: "ok" }, run(6), { content: "ok" }, run(7), { content: "ok" }], {}, root, (e, s) => {
    if (e.type === "approval") asked++, setTimeout(() => s.decide(e.id, true, false));
  });
  await again.s.send("go", null);
  assert.equal(asked, 2, "only the edit asks after a restart");
  again.s.changeProject({ commands: false });
  await again.s.send("go", null);
  assert.equal(asked, 3);
  await again.s.changeSettings({ commandAuto: "all" });
  await again.s.send("go", null);
  assert.equal(asked, 3);
  await again.s.changeSettings({ commandAuto: "ask" });
  await assert.rejects(again.s.changeSettings({ commandAuto: "x" }), /not available/);
});
