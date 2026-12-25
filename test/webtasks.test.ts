import "./env.ts";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { defaultResult, deleteWebTask, script, webTaskPath, webTasks, type WebRecord, writeWebTask } from "../src/webtasks.ts";
import { project } from "./helpers.ts";

const record: WebRecord = {
  request: "Order a lamp\nand note the 'price'",
  files: [],
  steps: [
    { tool: "start_browser", args: { url: "http://shop.test/?a=\"1\"" }, page: "Lamp 12 EUR" },
    { tool: "type_text", args: { selector: "#user", text: "ana\"); evil(\"" } },
    { tool: "type_text", args: { selector: "#pw", text: "hunter2" }, secret: true },
    { tool: "click_element", args: { selector: 'button:contains("Buy")' }, newTab: true, page: "Thanks" },
  ],
};
let python = "";
for (const p of ["python3", "python"]) if (!python) try { execFileSync(p, ["--version"]); python = p; } catch {}

test("steps become a script that holds no password", { skip: !python }, () => {
  const root = project();
  const text = script(record, defaultResult("lamp"));
  assert.ok(!text.includes("hunter2"));
  assert.match(text, /os\.environ\["LOCODE_SECRET_1"\]/);
  assert.match(text, /switch_to_newest_tab/);
  writeWebTask(root, "lamp", text);
  execFileSync(python, ["-c", "import ast,sys; ast.parse(open(sys.argv[1],encoding='utf-8').read())", webTaskPath(root, "lamp")]);
  assert.deepEqual(webTasks(root).map((t) => [t.name, t.request]), [["lamp", "Order a lamp and note the 'price'"]]);
  // A stand-in browser shows that the steps run in order, with the texts as they were typed.
  const lib = join(root, "lib", "seleniumbase");
  mkdirSync(lib, { recursive: true });
  writeFileSync(join(lib, "__init__.py"), "class C:\n    def __init__(s, **k): s.log = []\n    def __getattr__(s, n):\n        def f(*a, **k):\n            if n == 'evaluate': return 'complete' if 'readyState' in a[0] else 'page text'\n            s.log.append([n, list(a)])\n            if n == 'quit':\n                import json; open('log.json', 'w').write(json.dumps(s.log))\n        return f\nclass sb_cdp:\n    Chrome = C\n");
  execFileSync(python, [webTaskPath(root, "lamp")], { cwd: root, env: { ...process.env, PYTHONPATH: join(root, "lib"), LOCODE_SECRET_1: "hunter2" } });
  const log = JSON.parse(readFileSync(join(root, "log.json"), "utf8"));
  assert.deepEqual(log.map((l: any) => l[0]), ["get", "type", "type", "click", "switch_to_newest_tab", "quit"]);
  assert.deepEqual([log[1][1][1], log[2][1][1]], ["ana\"); evil(\"", "hunter2"]);
  assert.equal(readFileSync(join(root, "lamp.txt"), "utf8"), "page text");
  deleteWebTask(root, "lamp");
  assert.deepEqual(webTasks(root), []);
});

test("names cannot leave the folder", () => {
  for (const n of ["../x", "a/b", "", ".hidden", "a\\b"]) assert.throws(() => webTaskPath(project(), n), /name/);
});
