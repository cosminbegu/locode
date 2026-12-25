import "./env.ts";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import { certain, CodeHelp, type Problem } from "../src/lsp.ts";
import { project } from "./helpers.ts";

function open(files: Record<string, string>) {
  const root = project();
  for (const [p, t] of Object.entries(files)) {
    mkdirSync(dirname(join(root, p)), { recursive: true });
    writeFileSync(join(root, p), t);
  }
  const seen = new Map<string, Problem[]>();
  const help = new CodeHelp(root, (p) => files[p] ?? (() => { try { return readFileSync(join(root, p), "utf8"); } catch { return null; } })(), (p, all) => seen.set(p, all));
  after(() => help.close());
  return { root, files, help, seen };
}

test("finds definitions, uses and mistakes in Python", async () => {
  const { files, help, seen, root } = open({
    "shop/prices.py": "def total(items):\n    return sum(items)\n",
    "main.py": "from shop.prices import total\n\nprint(total([1, 2]))\nprint(totl)\n",
    ".venv/lib/python3.13/site-packages/lamp/__init__.py": "def on() -> int:\n    return 1\n",
    "lamps.py": "import lamp\nlamp.on()\n",
  });
  assert.deepEqual(await help.definition("main.py", 3, 8), [{ path: "shop/prices.py", line: 1, column: 5, endLine: 1, endColumn: 10 }]);
  assert.deepEqual((await help.uses("shop/prices.py", 1, 6)).map((p) => `${p.path}:${p.line}`).sort(), ["main.py:1", "main.py:3", "shop/prices.py:1"]);
  assert.match(await help.hover("main.py", 3, 8), /total/);
  const { checked, found } = await help.problems(["main.py", "lamps.py", "notes.txt"]);
  assert.deepEqual(checked.sort(), ["lamps.py", "main.py"]);
  assert.deepEqual(found.filter(certain).map((p) => [p.path, p.line, p.code]), [["main.py", 4, "reportUndefinedVariable"]]);
  // A file in the editor is checked again after each change, also before it is saved.
  await help.show("main.py");
  files["main.py"] = "print(1\n";
  help.changed(["main.py"]);
  for (let i = 0; i < 100 && !seen.get("main.py")?.some((p) => !p.code); i++) await new Promise((r) => setTimeout(r, 100));
  assert.ok(seen.get("main.py")!.some(certain));
  assert.ok(root);
});

test("finds definitions, uses and mistakes in TypeScript", async () => {
  const { help } = open({
    "tsconfig.json": '{"compilerOptions":{"strict":true,"module":"esnext","moduleResolution":"bundler","target":"esnext"}}',
    "src/a.ts": "export function lamp(n: number) {\n  return n;\n}\n",
    "src/b.ts": 'import { lamp } from "./a";\nlamp("x");\nlamq(1);\n',
  });
  assert.deepEqual((await help.definition("src/b.ts", 2, 2)).map((p) => `${p.path}:${p.line}`), ["src/a.ts:1"]);
  assert.deepEqual((await help.uses("src/a.ts", 1, 18)).map((p) => `${p.path}:${p.line}`).sort(), ["src/a.ts:1", "src/b.ts:1", "src/b.ts:2"]);
  const { found } = await help.problems(["src/b.ts"]);
  assert.deepEqual(found.map((p) => [p.line, p.code, certain(p)]), [[2, "2345", false], [3, "2304", true]]);
});
