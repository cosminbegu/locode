import { execFile } from "node:child_process";
import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, sep } from "node:path";
import { promisify } from "node:util";
import { configPath } from "./config.ts";
import { parseServers, type ServerConfig } from "./mcp.ts";
import { clip, resolveInside } from "./tools.ts";

/** Something the user can start with /name. The model may also start skills by itself. */
export type Command = { name: string; description: string; kind: "command" | "skill"; file: string; folder: string; modelMayUse: boolean };
export type Plugin = { name: string; description: string; version: string; dir: string; commands: Command[]; servers: Record<string, ServerConfig>; ignored: string[]; problem: string };
export type Offer = { name: string; description: string };

export const pluginsDir = () => join(dirname(configPath), "plugins");

/** Reads the simple key: value header used by commands and skills. */
export function frontmatter(text: string): { data: Record<string, string>; body: string } {
  const m = text.replace(/^\uFEFF/, "").match(/^---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)([\s\S]*)$/);
  if (!m) return { data: {}, body: text };
  const data: Record<string, string> = {};
  let key = "";
  for (const line of m[1].split(/\r?\n/)) {
    const pair = line.match(/^([\w-]+):\s*(.*)$/);
    if (pair) {
      key = pair[1];
      data[key] = /^[|>][+-]?$/.test(pair[2]) ? "" : pair[2].replace(/^(["'])(.*)\1$/, "$2");
    } else if (key && /^\s+\S/.test(line)) data[key] = `${data[key]} ${line.trim()}`.trim();
  }
  return { data, body: m[2] };
}

function readCommand(file: string, name: string, kind: Command["kind"], folder: string): Command | null {
  try {
    const { data, body } = frontmatter(readFileSync(file, "utf8"));
    const first = body.split("\n").find((l) => l.trim())?.replace(/^#+\s*/, "") ?? "";
    return { name, kind, file, folder, description: (data.description || first).slice(0, 400), modelMayUse: kind === "skill" && data["disable-model-invocation"] !== "true" };
  } catch {
    return null;
  }
}

function commandsIn(path: string, prefix: string, folder: string): Command[] {
  if (!existsSync(path)) return [];
  const files = statSync(path).isFile() ? [path] : readdirSync(path, { recursive: true }).map((f) => join(path, String(f)));
  return files.filter((f) => f.endsWith(".md")).map((f) => readCommand(f, prefix + basename(f, ".md"), "command", folder)).filter((c) => c !== null);
}

function skillsIn(path: string, prefix: string): Command[] {
  if (!existsSync(path)) return [];
  const dirs = existsSync(join(path, "SKILL.md")) ? [path] : readdirSync(path).map((n) => join(path, n));
  return dirs.filter((d) => existsSync(join(d, "SKILL.md"))).map((d) => readCommand(join(d, "SKILL.md"), prefix + basename(d), "skill", d)).filter((c) => c !== null);
}

/** Commands and skills kept in the project itself, in the folders Claude Code uses. */
export function projectCommands(root: string): Command[] {
  const at = (p: string) => {
    try {
      return resolveInside(root, p);
    } catch {
      return "";
    }
  };
  const [commands, skills] = [at(".claude/commands"), at(".claude/skills")];
  return [...(commands ? commandsIn(commands, "", root) : []), ...(skills ? skillsIn(skills, "") : [])];
}

const list = (v: unknown): string[] => (typeof v === "string" ? [v] : Array.isArray(v) ? v.filter((x) => typeof x === "string") : []);
const readJson = (path: string) => JSON.parse(readFileSync(path, "utf8"));

export function loadPlugin(dir: string): Plugin {
  const p: Plugin = { name: basename(dir), description: "", version: "", dir, commands: [], servers: {}, ignored: [], problem: "" };
  try {
    const manifest = existsSync(join(dir, ".claude-plugin/plugin.json")) ? readJson(join(dir, ".claude-plugin/plugin.json")) : {};
    p.description = String(manifest.description ?? "");
    p.version = String(manifest.version ?? "");
    const prefix = `${p.name}:`;
    const usual = (name: string) => (manifest.locodeOnlyListed ? [] : [name]);
    const paths = (v: unknown, normal: string) => [...new Set([...usual(normal), ...list(v)].map((x) => resolveInside(dir, x)))];
    const all = [...paths(manifest.commands, "commands").flatMap((x) => commandsIn(x, prefix, dir)), ...paths(manifest.skills, "skills").flatMap((x) => skillsIn(x, prefix))];
    p.commands = [...new Map(all.map((c) => [c.name, c])).values()];
    if (manifest.mcpServers && typeof manifest.mcpServers === "object") p.servers = parseServers(manifest.mcpServers);
    else {
      const file = resolveInside(dir, typeof manifest.mcpServers === "string" ? manifest.mcpServers : ".mcp.json");
      if (existsSync(file)) p.servers = parseServers(readJson(file));
    }
    p.ignored = ["hooks", "agents"].filter((x) => manifest[x] || existsSync(join(dir, x)));
  } catch (e) {
    p.problem = (e as Error).message;
  }
  return p;
}

export function loadPlugins(): Plugin[] {
  const dir = pluginsDir();
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory() && !e.name.startsWith(".")).map((e) => loadPlugin(join(dir, e.name)));
}

/** Turns "/name some words" into the text the model receives. */
export function expandCommand(c: Command, args: string): string {
  const words = args.split(/\s+/).filter(Boolean);
  const body = frontmatter(readFileSync(c.file, "utf8")).body.trim().replaceAll("${CLAUDE_PLUGIN_ROOT}", c.folder);
  const filled = body.replace(/\$ARGUMENTS\b|\$([1-9])\b/g, (_, n) => (n ? (words[Number(n) - 1] ?? "") : args));
  const where = c.kind === "skill" ? `\n\nFiles of this skill are in ${c.folder}` : "";
  return `${filled}${where}${filled === body && args ? `\n\n${args}` : ""}`;
}

/** What the model reads when it opens a skill, or one file that belongs to it. */
export function readSkill(c: Command, file?: string): string {
  if (file) return clip(readFileSync(resolveInside(c.folder, file), "utf8"), 24_000);
  const files = readdirSync(c.folder, { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile() && e.name !== "SKILL.md")
    .map((e) => relative(c.folder, join(e.parentPath, e.name)).replaceAll(sep, "/"));
  return `${clip(expandCommand(c, ""), 24_000)}${files.length ? `\n\nOther files, readable with the file argument: ${files.slice(0, 60).join(", ")}` : ""}`;
}

// ---- installing ----

const run = promisify(execFile);
const GIT_ADDRESS = /^(https:\/\/|git@[\w.-]+:)[^\s]+$/;

async function clone(address: string, ref?: string): Promise<string> {
  const url = /^[\w.-]+\/[\w.-]+$/.test(address) ? `https://github.com/${address}.git` : address;
  if (!GIT_ADDRESS.test(url)) throw new Error("Enter a GitHub name such as owner/repo, an https address, or choose a folder.");
  if (ref && !/^[\w./-]+$/.test(ref)) throw new Error("The plugin asks for a version that is not valid.");
  const dir = mkdtempSync(join(tmpdir(), "locode-plugin-"));
  try {
    await run("git", ["clone", "--quiet", "--depth", "1", ...(ref ? [`--branch=${ref}`] : []), "--", url, dir], { timeout: 120_000, windowsHide: true, env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } });
  } catch (e) {
    rmSync(dir, { recursive: true, force: true });
    if ((e as NodeJS.ErrnoException).code === "ENOENT") throw new Error("Git is not installed, so plugins can only be added from a folder.");
    throw new Error(`Could not download ${address}. ${String((e as any).stderr ?? "").trim().split("\n").pop() ?? ""}`.trim());
  }
  return dir;
}

async function withSource<T>(source: string, work: (dir: string) => T | Promise<T>): Promise<T> {
  if (isAbsolute(source)) return work(source);
  const dir = await clone(source.trim());
  try {
    return await work(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const marketplace = (dir: string): any[] | null => {
  const file = join(dir, ".claude-plugin/marketplace.json");
  return existsSync(file) ? (readJson(file).plugins ?? []) : null;
};
const isPlugin = (dir: string) => [".claude-plugin/plugin.json", "commands", "skills", "SKILL.md", ".mcp.json"].some((f) => existsSync(join(dir, f)));

/** Lists what a repository or folder offers: one plugin, or the contents of a marketplace. */
export function findPlugins(source: string): Promise<Offer[]> {
  return withSource(source, (dir) => {
    const offers = marketplace(dir);
    if (offers) return offers.filter((o) => typeof o?.name === "string").map((o) => ({ name: o.name, description: String(o.description ?? "") }));
    if (!isPlugin(dir)) throw new Error("No plugin was found there.");
    const manifest = existsSync(join(dir, ".claude-plugin/plugin.json")) ? readJson(join(dir, ".claude-plugin/plugin.json")) : {};
    return [{ name: String(manifest.name ?? basename(source).replace(/\.git$/, "")), description: String(manifest.description ?? "") }];
  });
}

export function installPlugin(source: string, name: string): Promise<Plugin> {
  return withSource(source, async (dir) => {
    const offers = marketplace(dir);
    if (!offers) return copyIn(dir, name, null);
    const offer = offers.find((o) => o.name === name);
    if (!offer) throw new Error(`${name} is not in this marketplace.`);
    const s = offer.source;
    if (typeof s === "string") return copyIn(resolveInside(dir, s), name, offer);
    const address = s?.source === "github" ? s.repo : s?.url;
    if (typeof address !== "string") throw new Error(`${name} is distributed in a way locode does not support.`);
    if (isAbsolute(address)) throw new Error("A marketplace cannot point to a folder on your computer.");
    return withSource(address, (inner) => copyIn(s.path ? resolveInside(inner, s.path) : inner, name, offer));
  });
}

function copyIn(from: string, name: string, offer: any): Plugin {
  if (!/^[\w][\w.-]{0,63}$/.test(name)) throw new Error("This plugin's name is not valid.");
  const target = join(pluginsDir(), name);
  const fresh = join(pluginsDir(), `.new-${name}`);
  mkdirSync(pluginsDir(), { recursive: true });
  rmSync(fresh, { recursive: true, force: true });
  // Links could point anywhere on the computer, so they are left out.
  cpSync(realpathSync(from), fresh, { recursive: true, filter: (f) => basename(f) !== ".git" && !lstatSync(f).isSymbolicLink() });
  const manifest = join(fresh, ".claude-plugin/plugin.json");
  if (!existsSync(manifest)) {
    const { source: _, ...rest } = offer ?? {};
    const alone = existsSync(join(fresh, "SKILL.md"));
    mkdirSync(dirname(manifest), { recursive: true });
    writeFileSync(manifest, JSON.stringify({ ...rest, name, ...(alone ? { skills: ["./"] } : {}), ...(rest.skills || rest.commands ? { locodeOnlyListed: true } : {}) }, null, 2));
  }
  rmSync(target, { recursive: true, force: true });
  renameSync(fresh, target);
  return loadPlugin(target);
}

export function removePlugin(name: string) {
  if (!loadPlugins().some((p) => p.name === name)) throw new Error(`${name} is not installed.`);
  rmSync(join(pluginsDir(), name), { recursive: true, force: true });
}
