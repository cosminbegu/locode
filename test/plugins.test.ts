import "./env.ts";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { splitCommand } from "../src/mcp.ts";
import { expandCommand, findPlugins, frontmatter, installPlugin, loadPlugins, pluginsDir, readSkill, removePlugin } from "../src/plugins.ts";
import { googleDriveFolders } from "../src/store.ts";

function tree(files: Record<string, string>) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "locode-")));
  for (const [f, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, f)), { recursive: true });
    writeFileSync(join(root, f), text);
  }
  return root;
}

test("reads command headers, including folded text", () => {
  const { data, body } = frontmatter('---\nname: "x"\ndescription: >\n  one\n  two\n---\nBody $1');
  assert.deepEqual([data.name, data.description, body], ["x", "one two", "Body $1"]);
  assert.equal(frontmatter("no header").body, "no header");
});

test("installs a plugin from a marketplace with its commands, skills and servers", async () => {
  const market = tree({
    ".claude-plugin/marketplace.json": JSON.stringify({ plugins: [{ name: "tools", source: "./plugins/tools", description: "Handy" }, { name: "one-skill", source: "./", skills: ["./skills/b"] }, { name: "evil", source: "../../etc" }] }),
    "plugins/tools/.claude-plugin/plugin.json": JSON.stringify({ name: "tools", version: "1.2", description: "Handy" }),
    "plugins/tools/commands/fix.md": "---\ndescription: Fix it\n---\nFix $1 using $ARGUMENTS",
    "plugins/tools/skills/pdf/SKILL.md": "---\nname: pdf\ndescription: Work with PDFs\n---\nUse the script.",
    "plugins/tools/skills/pdf/ref.md": "REF",
    "plugins/tools/.mcp.json": JSON.stringify({ db: { command: "node", args: ["${CLAUDE_PLUGIN_ROOT}/s.js"] } }),
    "plugins/tools/hooks/hooks.json": "{}",
    "skills/a/SKILL.md": "A",
    "skills/b/SKILL.md": "B text",
  });
  symlinkSync("/etc/hosts", join(market, "plugins/tools/link"));
  assert.deepEqual((await findPlugins(market)).map((o) => o.name), ["tools", "one-skill", "evil"]);
  const p = await installPlugin(market, "tools");
  assert.deepEqual(p.commands.map((c) => [c.name, c.kind, c.description]), [["tools:fix", "command", "Fix it"], ["tools:pdf", "skill", "Work with PDFs"]]);
  assert.deepEqual([Object.keys(p.servers), p.ignored, p.version, p.problem], [["db"], ["hooks"], "1.2", ""]);
  assert.ok(!existsSync(join(pluginsDir(), "tools/link")));
  assert.equal(expandCommand(p.commands[0], "a.ts carefully"), "Fix a.ts using a.ts carefully");
  assert.match(readSkill(p.commands[1]), /Use the script\.[\s\S]*ref\.md/);
  assert.equal(readSkill(p.commands[1], "ref.md"), "REF");
  assert.throws(() => readSkill(p.commands[1], "../../commands/fix.md"), /outside/);
  assert.deepEqual((await installPlugin(market, "one-skill")).commands.map((c) => c.name), ["one-skill:b"]);
  await assert.rejects(installPlugin(market, "evil"), /outside/);
  removePlugin("tools");
  assert.deepEqual(loadPlugins().map((x) => x.name), ["one-skill"]);
  assert.throws(() => removePlugin("../x"), /not installed/);
});

test("refuses addresses that could run commands", async () => {
  for (const bad of ["ext::sh -c id", "--upload-pack=x", "file:///etc", "http://x/y"]) await assert.rejects(findPlugins(bad), /Enter a GitHub name/);
});

test("splits commands with quotes", () => {
  assert.deepEqual(splitCommand(`npx -y "@x/server" --dir='/a b' c`), ["npx", "-y", "@x/server", "--dir=/a b", "c"]);
});

test("finds the Google Drive folder", () => {
  const home = tree({ "Library/CloudStorage/GoogleDrive-me/My Drive/a": "", "Library/CloudStorage/GoogleDrive-me/Shared drives/b": "", "Library/CloudStorage/Dropbox/c": "" });
  assert.deepEqual(googleDriveFolders("darwin", home), [join(home, "Library/CloudStorage/GoogleDrive-me/My Drive")]);
});
