import "./env.ts";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { Parallel } from "../src/parallel.ts";
import type { Start } from "../src/schedules.ts";
import { open, project } from "./helpers.ts";

const lines = (...change: [number, string][]) => Array.from({ length: 20 }, (_, i) => change.find(([n]) => n === i)?.[1] ?? `line ${i}`).join("\n") + "\n";
async function until(ok: () => boolean) {
  for (let i = 0; i < 400 && !ok(); i++) await new Promise((r) => setTimeout(r, 20));
  assert.ok(ok(), "took too long");
}

test("each task works in its own copy, and only kept changes reach the project", async () => {
  const root = project();
  const put = (dir: string, files: Record<string, string>) => {
    for (const [p, t] of Object.entries(files)) {
      mkdirSync(join(dir, p, ".."), { recursive: true });
      writeFileSync(join(dir, p), t);
    }
  };
  put(root, { "a.txt": lines(), "b.txt": lines(), "gone.txt": "x", ".gitignore": "node_modules\n.env\n", "node_modules/lib/index.js": "1", ".env": "A=1" });
  execFileSync("git", ["init", "-q"], { cwd: root });
  let running = 0;
  let most = 0;
  const folders: string[] = [];
  const work: Start = ({ what, root: dir }, onOutput) => {
    folders.push(dir);
    most = Math.max(most, ++running);
    onOutput("- working");
    const done = new Promise<{ ok: boolean; output: string }>((r) =>
      setTimeout(() => {
        running--;
        assert.equal(readFileSync(join(dir, ".env"), "utf8"), "A=1");
        if (process.platform === "darwin") assert.ok(existsSync(join(dir, "node_modules/lib/index.js")));
        if (what === "one") {
          put(dir, { "a.txt": lines([2, "from the task"]), "b.txt": lines([5, "from the task"]), "new/c.txt": "new" });
          rmSync(join(dir, "gone.txt"));
        }
        r({ ok: true, output: "all done" });
      }, 150),
    );
    return { stop: () => {}, done };
  };
  const p = new Parallel(work, () => {});
  for (const w of ["one", "two", "three", "four"]) await p.add(root, w);
  await until(() => p.list(root).every((a) => a.state === "ok"));
  assert.equal(most, 3);
  assert.equal(new Set(folders).size, 4);
  const one = p.list(root).find((a) => a.what === "one")!;
  assert.deepEqual(one.changes, ["a.txt", "b.txt", "gone.txt", "new/c.txt"]);
  assert.deepEqual(p.list(root).find((a) => a.what === "two")!.changes, []);
  assert.equal(readFileSync(join(root, "a.txt"), "utf8"), lines());
  assert.equal(p.versions(one.id, "new/c.txt").after, "new");
  assert.throws(() => p.versions(one.id, "../../about.json"), /did not change/);

  // Meanwhile the user changes other lines of one file, and the same line of another.
  put(root, { "a.txt": lines([15, "from the user"]), "b.txt": lines([5, "from the user"]) });
  const { s, entries } = await open([], {}, root);
  const kept = await s.keepChanges((t) => p.keep(one.id, t));
  assert.deepEqual(kept, { done: ["a.txt", "gone.txt", "new/c.txt"], conflicts: ["b.txt"] });
  assert.equal(readFileSync(join(root, "a.txt"), "utf8"), lines([2, "from the task"], [15, "from the user"]));
  assert.equal(readFileSync(join(root, "b.txt"), "utf8"), lines([5, "from the user"]));
  assert.ok(!existsSync(join(root, "gone.txt")));
  assert.ok(entries().some((e) => /Kept from a parallel task/.test(e.text)));
  // The file that could not be merged stays in the list, also after a restart.
  assert.deepEqual(new Parallel(work, () => {}).list(root).find((a) => a.what === "one")!.changes, ["b.txt"]);
  for (const a of p.list(root)) p.discard(a.id);
  assert.ok(folders.every((f) => !existsSync(f)));
  assert.ok(existsSync(join(root, "node_modules/lib/index.js")));
});
