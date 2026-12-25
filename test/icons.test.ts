import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { test } from "node:test";
import { listAll, listFiles } from "../src/search.ts";
import { project } from "./helpers.ts";

test("every kind of file and folder gets its own picture", async () => {
  const theme = JSON.parse(readFileSync("node_modules/material-icon-theme/dist/material-icons.json", "utf8"));
  (globalThis as any).__ICONS__ = { names: theme.fileNames, endings: theme.fileExtensions, folders: theme.folderNames, opened: theme.folderNamesExpanded };
  const { iconName } = await import("../gui/icons.ts");
  const kinds = ["a.pdf", "a.xlsx", "a.docx", "a.pptx", "a.py", "a.exe", "a.zip", "a.PNG", "a.ts", "a.json", "unknown.zzz"].map((f) => iconName(`x/${f}`));
  assert.equal(new Set(kinds).size, kinds.length, kinds.join(" "));
  assert.deepEqual([iconName("constructor"), iconName("a.toString"), iconName("x/constructor", true)], ["file", "file", "folder"]);
  assert.deepEqual([iconName("zebra", true), iconName("zebra", true, true), iconName("x/src", true), iconName("a.d.ts"), iconName(".gitignore")], ["folder", "folder-open", "folder-src", "typescript-def", "git"]);
  for (const k of kinds) assert.ok(existsSync(`node_modules/material-icon-theme/icons/${k}.svg`), k);
});

test("pictures and programs are listed, but kept away from the model", async () => {
  for (const git of [false, true]) {
    const root = project();
    mkdirSync(join(root, "img"));
    for (const f of ["a.py", "setup.exe", "img/x.png", "old.xls", "c.pyc", ".DS_Store"]) writeFileSync(join(root, f), "x");
    if (git) execFileSync("git", ["init", "-q"], { cwd: root });
    const { files, others } = await listAll(root);
    assert.deepEqual(others.sort(), ["img/x.png", "old.xls", "setup.exe"]);
    assert.ok(files.includes("a.py") && !files.some((f) => /pyc|DS_Store|exe/.test(f)));
    assert.deepEqual(await listFiles(root), files);
  }
});
