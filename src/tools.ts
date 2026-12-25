import { execFile, spawn } from "node:child_process";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { Browser } from "./browser.ts";
import { isDocument, readDocument } from "./documents.ts";
import { applyEdit } from "./edit.ts";
import type { ToolSpec } from "./llm.ts";
import { sandboxed, type SandboxMode } from "./sandbox.ts";
import { type CodeIndex, isBinary, listFiles } from "./search.ts";

export type Approval =
  | { kind: "edit"; path: string; before: string; after: string }
  | { kind: "command"; command: string; /** Asked instead of the usual question. */ why?: string }
  | { kind: "browser"; action: string; origin: string; /** Only looks at a page, without clicking or typing. */ opens: boolean; /** Code that may contact other systems. */ code?: string }
  | { kind: "plan"; text: string }
  | { kind: "mcp"; server: string; tool: string; args: string };

/** What "always allow" remembers: all edits, but commands only word for word and browsing only per site. */
export function approvalKey(r: Approval): string {
  return r.kind === "edit" || r.kind === "plan" ? r.kind : r.kind === "command" ? `command ${r.command}` : r.kind === "browser" ? `browser ${r.origin}` : `mcp ${r.server} ${r.tool}`;
}
export function approvalText(r: Approval): string {
  return r.kind === "edit" ? r.path : r.kind === "plan" ? r.text : r.kind === "command" ? r.command : r.kind === "browser" ? r.action : r.args;
}

export type FileAccess = {
  /** Returns null when the file does not exist. */
  read(abs: string): string | null;
  write(abs: string, text: string): void;
};

export type ToolContext = {
  root: string;
  files: FileAccess;
  index: CodeIndex;
  browser: Browser;
  /** Shows the model a picture, if it can see. */
  show?(image: string): void;
  approve(a: Approval): Promise<{ ok: boolean; reason?: string }>;
  signal?: AbortSignal;
  /** Refuses anything that changes files, runs programs or opens pages. */
  readOnly?: boolean;
  sandbox?: { mode: SandboxMode; secrets: string[] };
  /** Looks for mistakes after the model has changed files. Returns them, or nothing if all is well. */
  check?(): Promise<string>;
  beforeCommand?(command: string): Promise<void>;
  /** Tools from MCP servers and skills. Returns null for a name it does not know. */
  external?(name: string, args: Record<string, any>): Promise<string> | null;
};

export class ToolError extends Error {}
/** Trying something else in the same place cannot help either. */
export class DeadEnd extends ToolError {}

const str = { type: "string" };
const int = { type: "integer" };
const spec = (name: string, description: string, properties: Record<string, any>, required: string[]): ToolSpec => ({
  name,
  description,
  parameters: { type: "object", properties, required },
});

export const TOOL_SPECS: ToolSpec[] = [
  spec("list_files", "List project files. Optionally only paths containing the filter text.", { filter: str }, []),
  spec("read_file", "Read a file with line numbers. Reads up to 400 lines from start_line. Also reads the text of PDF, Word, Excel and PowerPoint files.", { path: str, start_line: int }, ["path"]),
  spec("search_text", "Find an exact text or regular expression in project files. Returns path:line matches.", { pattern: str, path_filter: str }, ["pattern"]),
  spec("search_code", "Find code by meaning, for example 'where is login handled'. Returns the most relevant snippets.", { query: str }, ["query"]),
  spec(
    "edit_file",
    "Replace one piece of a file. old_text must be copied exactly from the file, without line numbers, and be unique in it.",
    { path: str, old_text: str, new_text: str },
    ["path", "old_text", "new_text"],
  ),
  spec("write_file", "Create a new file, or replace a whole small file. Prefer edit_file for existing files.", { path: str, content: str }, ["path", "content"]),
  spec("run_command", "Run a shell command in the project folder, such as tests or a build. Not for long-running servers.", { command: str }, ["command"]),
  spec("browser_open", "Open an http(s) URL in a real browser. Returns page text, numbered elements and console messages. Set new_tab to keep the current page open too.", { url: str, new_tab: { type: "boolean" } }, ["url"]),
  spec("browser_read", "Read the visible text of the current browser page, which the user may have opened. Long pages have several parts. Set find to search the page source (HTML and forms) for a text instead.", { part: int, find: str }, []),
  spec("browser_tabs", "List the open browser tabs. With a tab number, work in that tab from now on.", { tab: int }, []),
  spec("browser_back", "Go back to the previous browser page.", {}, []),
  spec("browser_screenshot", "Look at a picture of the browser page, to check layout and design.", {}, []),
  spec("browser_click", "Click a numbered element from the last browser result.", { element: int }, ["element"]),
  spec("browser_type", "Type text into a numbered field, or choose an option of a select by its name. Set submit to press Enter afterwards.", { element: int, text: str, submit: { type: "boolean" } }, ["element", "text"]),
];

const REQUIRED = new Map(TOOL_SPECS.map((t) => [t.name, t.parameters.required as string[]]));

export function clip(s: string, max: number): string {
  if (s.length <= max) return s;
  const head = Math.floor(max * 0.4);
  return `${s.slice(0, head)}\n[... ${s.length - max} characters left out ...]\n${s.slice(s.length - (max - head))}`;
}

export function resolveInside(root: string, path: string): string {
  const base = realpathSync(root);
  const abs = isAbsolute(path) ? resolve(path) : resolve(base, path);
  let existing = abs;
  while (!existsSync(existing) && dirname(existing) !== existing) existing = dirname(existing);
  const real = join(realpathSync(existing), relative(existing, abs));
  if (real !== base && !real.startsWith(base + sep)) throw new ToolError(`${path} is outside the project folder.`);
  return real;
}

const windows = process.platform === "win32";

function killTree(pid: number, signal: "SIGTERM" | "SIGKILL") {
  if (windows) return void execFile("taskkill", ["/pid", String(pid), "/T", "/F"], () => {});
  try {
    process.kill(-pid, signal);
  } catch {}
}

export function runShell(command: string, cwd: string, opts: { signal?: AbortSignal; timeout?: number; sandbox?: ToolContext["sandbox"] } = {}): Promise<{ code: number | null; output: string; note: string }> {
  return new Promise((done) => {
    const [shell, args] = windows ? ["powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", command]] : [process.env.SHELL || "/bin/sh", ["-c", command]];
    const [file, argv] = opts.sandbox ? sandboxed(shell, args, cwd, opts.sandbox.mode, opts.sandbox.secrets) : [shell, args];
    const child = spawn(file, argv, {
      cwd,
      detached: !windows,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, CI: "1", PAGER: "cat", GIT_PAGER: "cat", NO_COLOR: "1" },
    });
    let output = "";
    let note = "";
    const kill = (why: string) => {
      note = why;
      if (!child.pid) return;
      killTree(child.pid, "SIGTERM");
      if (!windows) setTimeout(() => killTree(child.pid!, "SIGKILL"), 2000).unref();
    };
    const timeout = opts.timeout ?? 120_000;
    const timer = setTimeout(() => kill(`stopped after ${timeout / 1000}s`), timeout);
    const abort = () => kill("stopped by the user");
    opts.signal?.addEventListener("abort", abort, { once: true });
    const collect = (d: string) => {
      output += d;
      if (output.length > 400_000) output = output.slice(0, 100_000) + "\n[...]\n" + output.slice(-200_000);
    };
    for (const s of [child.stdout, child.stderr]) s.setEncoding("utf8").on("data", collect);
    const finish = (code: number | null) => {
      clearTimeout(timer);
      opts.signal?.removeEventListener("abort", abort);
      done({ code, output: output.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, ""), note });
    };
    child.on("error", (e) => {
      output += e.message;
      finish(null);
    });
    child.on("close", finish);
  });
}

/** Reports a syntax error right after an edit, so the model fixes it while the change is fresh. */
async function syntaxCheck(abs: string, text: string): Promise<string> {
  const ext = extname(abs);
  if (ext === ".json") {
    try {
      JSON.parse(text);
      return "";
    } catch (e) {
      return `\nWarning: the file is no longer valid JSON: ${(e as Error).message}`;
    }
  }
  let run: [string, string[]] | null = null;
  if ([".js", ".mjs", ".cjs"].includes(ext) && !/<\w+[^>]*>[\s\S]*<\//.test(text)) run = [process.execPath, ["--check", abs]];
  if (ext === ".py") run = [windows ? "python" : "python3", ["-I", "-c", "import ast,sys; ast.parse(open(sys.argv[1], encoding='utf-8').read(), sys.argv[1])", abs]];
  if (!run) return "";
  const [cmd, args] = run;
  // In the desktop app process.execPath is Electron, which needs this flag to act as Node.
  const env = { ...process.env, ELECTRON_RUN_AS_NODE: "1" };
  const output = await new Promise<string>((done) => execFile(cmd, args, { timeout: 10_000, env, windowsHide: true }, (e, out, err) => done(e ? out + err : "")));
  return /SyntaxError|IndentationError|TabError/.test(output) ? `\nWarning: this file now has a syntax error, fix it:\n${clip(output, 1200)}` : "";
}

async function save(ctx: ToolContext, abs: string, rel: string, before: string | null, after: string): Promise<string> {
  if (rel.toLowerCase().split("/").includes(".git")) throw new ToolError("Files inside .git cannot be edited.");
  if (before === after) throw new ToolError("The file already has exactly this content.");
  const verdict = await ctx.approve({ kind: "edit", path: rel, before: before ?? "", after });
  if (!verdict.ok) throw new ToolError(`The user rejected this edit.${verdict.reason ? ` They said: ${verdict.reason}` : ""} Do not repeat it unchanged.`);
  if (ctx.files.read(abs) !== before) throw new ToolError(`${rel} changed while waiting for approval. Read it again before editing.`);
  ctx.files.write(abs, after);
  return `${before === null ? "Created" : "Edited"} ${rel}.${await syntaxCheck(abs, after)}`;
}

export async function runTool(name: string, args: Record<string, any>, ctx: ToolContext): Promise<string> {
  if (ctx.readOnly && !["list_files", "read_file", "search_text", "search_code", "find_definition", "find_uses", "list_errors"].includes(name)) throw new ToolError("Only reading is possible right now, so nothing was changed. Answer without this tool.");
  const external = REQUIRED.has(name) ? null : ctx.external?.(name, args);
  if (external) return clip(await external, 20_000);
  const required = REQUIRED.get(name);
  if (!required) throw new ToolError(`There is no tool named ${name}. Available: ${[...REQUIRED.keys()].join(", ")}.`);
  const missing = required.filter((k) => args[k] === undefined || args[k] === null);
  if (missing.length) throw new ToolError(`Missing argument: ${missing.join(", ")}.`);
  for (const key of ["path", "old_text", "new_text", "content", "command", "url", "text", "query", "pattern"])
    if (args[key] !== undefined && typeof args[key] !== "string") args[key] = typeof args[key] === "object" ? JSON.stringify(args[key], null, 2) : String(args[key]);

  const open = () => {
    const abs = resolveInside(ctx.root, args.path);
    return { abs, rel: relative(realpathSync(ctx.root), abs).replaceAll(sep, "/") || "." };
  };

  if ((name === "edit_file" || name === "write_file") && isDocument(args.path)) throw new ToolError("This kind of document can only be read. Write a text file, or use a script to create it.");

  switch (name) {
    case "list_files": {
      const filter = String(args.filter ?? "").toLowerCase().replace(/^\.?\/|\*+/g, "");
      const files = (await listFiles(ctx.root)).filter((f) => f.toLowerCase().includes(filter));
      return files.length ? files.slice(0, 300).join("\n") + (files.length > 300 ? `\n[${files.length - 300} more, use a filter]` : "") : "No matching files.";
    }
    case "read_file": {
      const { abs, rel } = open();
      const text = isDocument(rel) && existsSync(abs) ? await readDocument(rel, readFileSync(abs)) : ctx.files.read(abs);
      if (text === null) {
        const name = rel.split("/").pop()!.toLowerCase();
        const near = (await listFiles(ctx.root)).filter((f) => f.toLowerCase().endsWith(name)).slice(0, 5);
        throw new ToolError(`${rel} does not exist.${near.length ? ` Did you mean: ${near.join(", ")}?` : ""}`);
      }
      const lines = text.split("\n");
      const start = Math.max(1, Number(args.start_line) || 1);
      if (start > lines.length) throw new ToolError(`${rel} has only ${lines.length} lines.`);
      let end = Math.min(lines.length, start + 399);
      let size = 0;
      for (let i = start; i <= end; i++) if ((size += Math.min(lines[i - 1].length, 500) + 6) > 24_000) end = Math.max(start, i - 1);
      const body = lines.slice(start - 1, end).map((l, i) => `${start + i}\t${l.length > 500 ? l.slice(0, 500) + " [line cut]" : l}`);
      const more = end < lines.length ? `\n[File continues. Read from start_line ${end + 1} for more of its ${lines.length} lines.]` : "";
      return body.join("\n") + more;
    }
    case "search_text": {
      let re: RegExp;
      try {
        re = new RegExp(args.pattern, "i");
      } catch {
        re = new RegExp(args.pattern.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i");
      }
      const filter = String(args.path_filter ?? "").replace(/^\.?\/|\*+/g, "");
      const out: string[] = [];
      for (const f of await listFiles(ctx.root)) {
        if (!f.includes(filter) || isDocument(f)) continue;
        let buf: Buffer;
        try {
          buf = readFileSync(join(ctx.root, f));
        } catch {
          continue;
        }
        if (buf.length > 1_000_000 || isBinary(buf)) continue;
        for (const [i, l] of buf.toString("utf8").split("\n").entries()) {
          if (!re.test(l.slice(0, 2000))) continue;
          out.push(`${f}:${i + 1}: ${l.trim().slice(0, 200)}`);
          if (out.length >= 80) return out.join("\n") + "\n[More matches exist, narrow the search]";
        }
      }
      return out.join("\n") || "No matches.";
    }
    case "search_code": {
      await ctx.index.update(await listFiles(ctx.root));
      const hits = await ctx.index.search(args.query, 6);
      return hits.map((h) => `${h.path}:${h.start}-${h.end}\n${clip(h.text, 1800)}`).join("\n\n---\n\n") || "Nothing relevant found.";
    }
    case "edit_file": {
      const { abs, rel } = open();
      const before = ctx.files.read(abs);
      if (before === null) throw new ToolError(`${rel} does not exist. Use write_file to create it.`);
      const r = applyEdit(before, args.old_text, args.new_text);
      if (!r.ok) throw new ToolError(r.error);
      return save(ctx, abs, rel, before, r.text);
    }
    case "write_file": {
      const { abs, rel } = open();
      return save(ctx, abs, rel, ctx.files.read(abs), args.content);
    }
    case "run_command": {
      const verdict = await ctx.approve({ kind: "command", command: args.command });
      if (!verdict.ok) throw new ToolError(`The user did not allow this command.${verdict.reason ? ` They said: ${verdict.reason}` : ""}`);
      await ctx.beforeCommand?.(args.command);
      const r = await runShell(args.command, ctx.root, { signal: ctx.signal, sandbox: ctx.sandbox });
      const status = r.note || (r.code === 0 ? "succeeded" : `failed with exit code ${r.code}`);
      const blocked = ctx.sandbox && ctx.sandbox.mode !== "off" && r.code !== 0 && /operation not permitted|could not resolve host|ENOTFOUND|EPERM/i.test(r.output);
      const hint = blocked ? `\nCommands run in a sandbox here: they can only write inside the project${ctx.sandbox!.mode === "local" ? " and cannot use the internet" : ""}. If the task needs more, tell the user.` : "";
      return `Command ${status}.\n${clip(r.output.trim(), 10_000) || "(no output)"}${hint}`;
    }
    case "browser_open": {
      let url: URL;
      try {
        url = new URL(/^[a-z][a-z0-9+.-]*:/i.test(args.url) && !/^localhost:/i.test(args.url) ? args.url : `http://${args.url}`);
      } catch {
        throw new ToolError(`${args.url} is not a valid URL.`);
      }
      if (!/^https?:$/.test(url.protocol)) throw new ToolError("Only http and https URLs can be opened.");
      await approveBrowser(ctx, `Open ${url.href}`, url.origin, true);
      return clip(await ctx.browser.open(url.href, args.new_tab === true || args.new_tab === "true"), 9000);
    }
    case "browser_read":
      return clip(args.find ? await ctx.browser.find(String(args.find)) : await ctx.browser.read(Number(args.part ?? 1)), 9000);
    case "browser_tabs":
      return clip(await ctx.browser.switchTab(args.tab === undefined || args.tab === null || args.tab === "" ? undefined : Number(args.tab)), 9000);
    case "browser_back":
      return clip(await ctx.browser.back(), 9000);
    case "browser_screenshot": {
      if (!ctx.show) throw new ToolError("You cannot see pictures. Use browser_read instead.");
      const { image, about } = await ctx.browser.screenshot();
      ctx.show(image);
      return `${about}. It follows in the next message.`;
    }
    case "browser_click": {
      const origin = new URL(await ctx.browser.currentUrl()).origin;
      await approveBrowser(ctx, `Click element ${args.element} on ${origin}`, origin);
      await sameSite(ctx, origin);
      return clip(await ctx.browser.click(Number(args.element)), 9000);
    }
    case "browser_type": {
      const origin = new URL(await ctx.browser.currentUrl()).origin;
      await approveBrowser(ctx, `Type ${JSON.stringify(args.text)} on ${origin}`, origin);
      await sameSite(ctx, origin);
      return clip(await ctx.browser.type(Number(args.element), args.text, args.submit === true || args.submit === "true"), 9000);
    }
  }
  throw new ToolError(`Unhandled tool ${name}.`);
}

/** The user may have gone elsewhere in this tab while the question was open. */
async function sameSite(ctx: ToolContext, origin: string) {
  if (new URL(await ctx.browser.currentUrl()).origin !== origin) throw new ToolError("The page has changed in the meantime. Call browser_read to see it.");
}

async function approveBrowser(ctx: ToolContext, action: string, origin: string, opens = false) {
  const verdict = await ctx.approve({ kind: "browser", action, origin, opens });
  if (!verdict.ok) throw new ToolError(`The user did not allow this browser action.${verdict.reason ? ` They said: ${verdict.reason}` : ""}`);
}
