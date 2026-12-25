import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { runCommand } from "../src/run.ts";

test("picks a command for each kind of file and quotes odd names", () => {
  const root = mkdtempSync(join(tmpdir(), "locode-"));
  const on = (p: NodeJS.Platform, f: string) => runCommand(root, f, p);
  assert.equal(on("darwin", "src/a.py"), "python3 ./src/a.py");
  assert.equal(on("win32", "src/a.py"), "python ./src/a.py");
  assert.equal(on("darwin", "a.ts"), "node ./a.ts");
  assert.equal(on("darwin", "it's; rm x.sh"), `bash './it'\\''s; rm x.sh'`);
  assert.equal(on("win32", "it's $x.ps1"), "& './it''s $x.ps1'");
  assert.equal(on("darwin", "-c.py"), "python3 ./-c.py");
  assert.equal(on("darwin", "notes.txt"), null);
  assert.equal(on("darwin", "a.constructor"), null);
  mkdirSync(join(root, ".venv/bin"), { recursive: true });
  writeFileSync(join(root, ".venv/bin/python"), "");
  assert.equal(on("darwin", "a.py"), "./.venv/bin/python ./a.py");
});
