import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { existsSync, readdirSync, realpathSync } from "node:fs";
import { delimiter, extname, isAbsolute, join, relative, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { cacheDir } from "./config.ts";

/** Lines and columns start at 1, as in the editor. */
export type Place = { path: string; line: number; column: number; endLine: number; endColumn: number; /** Not part of the project, for example a library. */ outside?: boolean };
export type Problem = { path: string; line: number; column: number; endLine: number; endColumn: number; level: "error" | "warning"; text: string; code: string };
type Range = { start: { line: number; character: number }; end: { line: number; character: number } };

const PYTHON = new Set([".py", ".pyi"]);
const SCRIPT: Record<string, string> = { ".ts": "typescript", ".mts": "typescript", ".cts": "typescript", ".tsx": "typescriptreact", ".js": "javascript", ".mjs": "javascript", ".cjs": "javascript", ".jsx": "javascriptreact" };
const C = new Set([".c", ".h", ".cc", ".cpp", ".cxx", ".hpp", ".hh"]);

type Kind = "python" | "script" | "go" | "rust" | "c";
export const NAMES: Record<Kind, string> = { python: "Python", script: "JavaScript and TypeScript", go: "Go", rust: "Rust", c: "C and C++" };
function kindOf(path: string): Kind | null {
  const e = extname(path).toLowerCase();
  return PYTHON.has(e) ? "python" : SCRIPT[e] ? "script" : e === ".go" ? "go" : e === ".rs" ? "rust" : C.has(e) ? "c" : null;
}
const languageOf = (path: string, kind: Kind) => (kind === "script" ? SCRIPT[extname(path).toLowerCase()] : kind === "c" ? (/\.(c|h)$/i.test(path) ? "c" : "cpp") : kind);

/** The servers for Python and JavaScript come with locode. The others must be on the computer already. */
const bundled = () => [join(import.meta.dirname, "servers").replace(/app\.asar(?=[\\/])/, "app.asar.unpacked"), join(import.meta.dirname, "..", "node_modules")].find((d) => existsSync(join(d, "pyright"))) ?? "";
function onPath(name: string): string {
  const exe = process.platform === "win32" ? `${name}.exe` : name;
  // A folder like "." in PATH could make a program of the project run.
  const found = (process.env.PATH ?? "").split(delimiter).filter(isAbsolute).map((d) => join(d, exe)).find((f) => existsSync(f)) ?? "";
  // On a Mac without developer tools, these are stand-ins that open an installer.
  if (process.platform === "darwin" && found.startsWith("/usr/bin/"))
    try {
      execFileSync("/usr/bin/xcode-select", ["-p"], { stdio: "ignore" });
    } catch {
      return "";
    }
  return found;
}

type Command = { command: string; args: string[]; node?: boolean };
const commands = new Map<Kind, Command | null>();
function commandFor(kind: Kind): Command | null {
  if (!commands.has(kind)) commands.set(kind, lookUp(kind));
  return commands.get(kind)!;
}
function lookUp(kind: Kind): Command | null {
  const own = bundled();
  if (kind === "python") return own ? { command: process.execPath, args: [join(own, "pyright", "langserver.index.js"), "--stdio"], node: true } : null;
  if (kind === "script") return own && existsSync(join(own, "typescript5", "lib", "tsserver.js")) ? { command: process.execPath, args: [join(own, "typescript-language-server", "lib", "cli.mjs"), "--stdio"], node: true } : null;
  const command = onPath({ go: "gopls", rust: "rust-analyzer", c: "clangd" }[kind]);
  return command ? { command, args: [] } : null;
}

/** Packages in the project's own Python folder. Its Python is never started, because the project may come from anyone. */
function sitePackages(root: string): string[] {
  for (const v of [".venv", "venv"]) {
    const win = join(root, v, "Lib", "site-packages");
    if (existsSync(win)) return [win];
    try {
      const lib = join(root, v, "lib");
      return readdirSync(lib).filter((d) => d.startsWith("python")).map((d) => join(lib, d, "site-packages"));
    } catch {}
  }
  return [];
}

type Doc = { version: number; text: string; problems: Problem[] | null; waiting: (() => void)[] };

/** One language server, spoken to over its input and output. */
class Server {
  readonly kind: Kind;
  private root: string;
  private child: ChildProcess;
  private buffer = Buffer.alloc(0);
  private nextId = 1;
  private version = 0;
  private calls = new Map<number, { done: (v: any) => void; fail: (e: Error) => void }>();
  private onProblems: (path: string, all: Problem[]) => void;
  readonly docs = new Map<string, Doc>();
  readonly ready: Promise<void>;
  dead = false;

  constructor(kind: Kind, root: string, cmd: NonNullable<ReturnType<typeof commandFor>>, onProblems: (path: string, all: Problem[]) => void) {
    this.kind = kind;
    this.root = root;
    this.onProblems = onProblems;
    // Not started inside the project, because Windows would look there for programs first.
    this.child = spawn(cmd.command, cmd.args, { cwd: cacheDir(), stdio: ["pipe", "pipe", "ignore"], windowsHide: true, env: { ...process.env, ...(cmd.node ? { ELECTRON_RUN_AS_NODE: "1" } : {}) } });
    const end = () => {
      this.dead = true;
      for (const c of this.calls.values()) c.fail(new Error(`The code help for ${NAMES[kind]} stopped.`));
      this.calls.clear();
      for (const d of this.docs.values()) for (const w of d.waiting.splice(0)) w();
    };
    this.child.on("error", end);
    this.child.on("exit", end);
    this.child.stdin!.on("error", () => {});
    this.child.stdout!.on("data", (d) => this.read(d));
    this.ready = this.begin();
    this.ready.catch(() => {});
  }

  private settings(section: string): any {
    if (section === "python.analysis" || section === "python") {
      const analysis = { typeCheckingMode: "basic", diagnosticMode: "openFilesOnly", autoSearchPaths: true, extraPaths: sitePackages(this.root) };
      return section === "python" ? { analysis } : analysis;
    }
    return null;
  }

  private async begin() {
    const uri = pathToFileURL(this.root).href;
    const options: Record<Kind, any> = {
      python: {},
      script: { tsserver: { path: join(bundled(), "typescript5", "lib", "tsserver.js"), useSyntaxServer: "never" }, disableAutomaticTypingAcquisition: true, hostInfo: "locode" },
      go: {},
      // These would run code of the project just because it was opened.
      rust: { cargo: { buildScripts: { enable: false } }, procMacro: { enable: false }, checkOnSave: false },
      c: {},
    };
    await this.request("initialize", {
      processId: process.pid,
      rootUri: uri,
      rootPath: this.root,
      workspaceFolders: [{ uri, name: "project" }],
      initializationOptions: options[this.kind],
      capabilities: {
        general: { positionEncodings: ["utf-16"] },
        workspace: { configuration: true, workspaceFolders: true, didChangeWatchedFiles: { dynamicRegistration: true } },
        textDocument: { synchronization: {}, definition: { linkSupport: false }, references: {}, hover: { contentFormat: ["markdown", "plaintext"] }, publishDiagnostics: { versionSupport: true } },
      },
    }, 45_000);
    this.notify("initialized", {});
    this.notify("workspace/didChangeConfiguration", { settings: { python: this.settings("python") } });
  }

  private read(d: Buffer) {
    this.buffer = Buffer.concat([this.buffer, d]);
    for (;;) {
      const at = this.buffer.indexOf("\r\n\r\n");
      if (at < 0) return;
      const size = Number(this.buffer.subarray(0, at).toString().match(/Content-Length: *(\d+)/i)?.[1]);
      if (this.buffer.length < at + 4 + size) return;
      const text = this.buffer.subarray(at + 4, at + 4 + size).toString("utf8");
      this.buffer = this.buffer.subarray(at + 4 + size);
      try {
        this.take(JSON.parse(text));
      } catch {}
    }
  }

  private take(m: any) {
    if (m.method && m.id !== undefined) {
      const result = m.method === "workspace/configuration" ? m.params.items.map((i: any) => this.settings(i.section)) : m.method === "workspace/workspaceFolders" ? [{ uri: pathToFileURL(this.root).href, name: "project" }] : m.method === "workspace/applyEdit" ? { applied: false } : null;
      return this.write({ id: m.id, result });
    }
    if (m.id !== undefined) {
      const c = this.calls.get(m.id);
      this.calls.delete(m.id);
      return m.error ? c?.fail(new Error(m.error.message)) : c?.done(m.result);
    }
    if (m.method !== "textDocument/publishDiagnostics") return;
    const { path, outside } = where(this.root, m.params.uri);
    const doc = this.docs.get(path);
    const version = m.params.version;
    // Pyright also empties the list of a file that was just closed. Such a message has no version.
    if (outside || !doc || (version === undefined ? this.kind === "python" : version < doc.version)) return;
    doc.problems = m.params.diagnostics
      .filter((x: any) => (x.severity ?? 1) <= 2)
      .map((x: any) => ({ path, ...range(x.range), level: (x.severity ?? 1) === 1 ? "error" : "warning", text: String(x.message).trim(), code: String(x.code ?? "") }));
    for (const w of doc.waiting.splice(0)) w();
    this.onProblems(path, doc.problems!);
  }

  private write(m: object) {
    if (this.dead) return;
    const body = Buffer.from(JSON.stringify({ jsonrpc: "2.0", ...m }));
    this.child.stdin!.write(Buffer.concat([Buffer.from(`Content-Length: ${body.length}\r\n\r\n`), body]));
  }

  notify(method: string, params: object) {
    this.write({ method, params });
  }

  request(method: string, params: object, limit = 20_000): Promise<any> {
    if (this.dead) return Promise.reject(new Error(`The code help for ${NAMES[this.kind]} stopped.`));
    const id = this.nextId++;
    return new Promise((done, fail) => {
      const timer = setTimeout(() => (this.calls.delete(id), fail(new Error(`The code help for ${NAMES[this.kind]} took too long.`))), limit);
      this.calls.set(id, { done: (v) => (clearTimeout(timer), done(v)), fail: (e) => (clearTimeout(timer), fail(e)) });
      this.write({ id, method, params });
    });
  }

  uri(path: string) {
    return pathToFileURL(join(this.root, path)).href;
  }

  put(path: string, text: string) {
    const old = this.docs.get(path);
    if (old?.text === text) return;
    if (old) {
      Object.assign(old, { version: ++this.version, text, problems: null });
      return this.notify("textDocument/didChange", { textDocument: { uri: this.uri(path), version: old.version }, contentChanges: [{ text }] });
    }
    this.docs.set(path, { version: ++this.version, text, problems: null, waiting: [] });
    this.notify("textDocument/didOpen", { textDocument: { uri: this.uri(path), languageId: languageOf(path, this.kind), version: this.version, text } });
  }

  drop(path: string) {
    if (this.docs.delete(path)) this.notify("textDocument/didClose", { textDocument: { uri: this.uri(path) } });
  }

  /** Servers send mistakes when they are ready, so this waits for them. */
  async problems(path: string, limit: number): Promise<Problem[] | null> {
    const doc = this.docs.get(path);
    if (!doc) return null;
    if (!doc.problems)
      await new Promise<void>((r) => {
        const timer = setTimeout(r, limit);
        doc.waiting.push(() => (clearTimeout(timer), r()));
      });
    return doc.problems;
  }

  close() {
    if (this.dead) return;
    void this.request("shutdown", {}, 1000).catch(() => {}).then(() => {
      this.notify("exit", {});
      setTimeout(() => this.child.kill(), 300).unref();
    });
  }
}

const range = (r: Range) => ({ line: r.start.line + 1, column: r.start.character + 1, endLine: r.end.line + 1, endColumn: r.end.character + 1 });
function where(root: string, uri: string): { path: string; outside: boolean } {
  let abs = fileURLToPath(uri);
  try {
    abs = realpathSync(abs);
  } catch {}
  const rel = relative(root, abs);
  return rel.startsWith("..") || isAbsolute(rel) ? { path: abs, outside: true } : { path: rel.replaceAll(sep, "/"), outside: false };
}

/** Definitions, uses and mistakes for the code of one project. Servers start when a file of their language is first needed. */
export class CodeHelp {
  private root: string;
  private servers = new Map<Kind, Server | null>();
  private read: (path: string) => string | null;
  private onProblems: (path: string, all: Problem[]) => void;
  /** Files that are open in the editor. Others are closed again after use. */
  private shown = new Set<string>();
  private closed = false;

  constructor(root: string, read: (path: string) => string | null, onProblems: (path: string, all: Problem[]) => void) {
    this.root = root;
    this.read = read;
    this.onProblems = onProblems;
  }

  knows(path: string): boolean {
    const kind = kindOf(path);
    return !!kind && (this.servers.has(kind) ? !!this.servers.get(kind) : !!commandFor(kind));
  }

  private async server(path: string): Promise<Server> {
    const kind = kindOf(path);
    if (!kind) throw new Error(`There is no code help for ${path}.`);
    let s = this.servers.get(kind);
    if (s?.dead) s = undefined;
    if (s === undefined && !this.closed) {
      const cmd = commandFor(kind);
      s = cmd ? new Server(kind, this.root, cmd, (p, all) => this.shown.has(p) && this.onProblems(p, all)) : null;
      this.servers.set(kind, s);
      if (s) for (const p of this.shown) if (kindOf(p) === kind) this.sync(s, p);
    }
    if (!s) throw new Error(`Code help for ${NAMES[kind]} needs ${{ python: "a full installation of locode", script: "a full installation of locode", go: "gopls", rust: "rust-analyzer", c: "clangd" }[kind]} on this computer.`);
    await s.ready;
    return s;
  }

  private sync(s: Server, path: string) {
    const text = this.read(path);
    if (text === null) s.drop(path);
    else void s.ready.then(() => s.put(path, text)).catch(() => {});
  }

  async show(path: string) {
    if (!this.knows(path)) return;
    this.shown.add(path);
    const s = await this.server(path);
    const text = this.read(path);
    if (text !== null) s.put(path, text);
  }

  hide(path: string) {
    this.shown.delete(path);
    this.live(path)?.drop(path);
  }

  private live(path: string): Server | null {
    const kind = kindOf(path);
    const s = kind && this.servers.get(kind);
    return s && !s.dead ? s : null;
  }

  /** The text of files changed, in the editor or on the disk. */
  changed(paths?: string[]) {
    for (const s of this.servers.values()) {
      if (!s || s.dead) continue;
      for (const p of s.docs.keys()) if (!paths || paths.includes(p)) this.sync(s, p);
      const others = (paths ?? []).filter((p) => kindOf(p) === s.kind && !s.docs.has(p));
      if (others.length) void s.ready.then(() => s.notify("workspace/didChangeWatchedFiles", { changes: others.map((p) => ({ uri: s.uri(p), type: this.read(p) === null ? 3 : 2 })) })).catch(() => {});
    }
  }

  private async at<T>(path: string, work: (s: Server) => Promise<T>): Promise<T> {
    const s = await this.server(path);
    const text = this.read(path);
    if (text === null) throw new Error(`${path} does not exist.`);
    s.put(path, text);
    try {
      return await work(s);
    } finally {
      if (!this.shown.has(path)) s.drop(path);
    }
  }

  private places(result: any): Place[] {
    const all = (Array.isArray(result) ? result : result ? [result] : []).map((l: any) => ({ ...where(this.root, l.uri ?? l.targetUri), ...range(l.range ?? l.targetSelectionRange) }));
    return [...new Map(all.map((p) => [`${p.path}:${p.line}:${p.column}`, p])).values()].map(({ outside, ...p }) => (outside ? { ...p, outside } : p));
  }

  definition(path: string, line: number, column: number): Promise<Place[]> {
    return this.at(path, async (s) => this.places(await s.request("textDocument/definition", { textDocument: { uri: s.uri(path) }, position: { line: line - 1, character: column - 1 } })));
  }

  /** Servers may not know all files yet, so those that contain the name are shown to them first. */
  uses(path: string, line: number, column: number, files: string[] = []): Promise<Place[]> {
    return this.at(path, async (s) => {
      const text = this.read(path)!.split("\n")[line - 1] ?? "";
      const name = [...text.matchAll(/[\p{L}_$][\p{L}\p{N}_$]*/gu)].find((m) => m.index < column && m.index + m[0].length >= column - 1)?.[0];
      const more: string[] = [];
      for (const f of name ? files : []) {
        if (more.length >= 200) break;
        if (kindOf(f) !== s.kind || s.docs.has(f)) continue;
        const other = this.read(f);
        if (other?.includes(name!) && other.length < 1_000_000) s.put(f, other), more.push(f);
      }
      try {
        return this.places(await s.request("textDocument/references", { textDocument: { uri: s.uri(path) }, position: { line: line - 1, character: column - 1 }, context: { includeDeclaration: true } }));
      } finally {
        for (const f of more) if (!this.shown.has(f)) s.drop(f);
      }
    });
  }

  hover(path: string, line: number, column: number): Promise<string> {
    return this.at(path, async (s) => {
      const r = await s.request("textDocument/hover", { textDocument: { uri: s.uri(path) }, position: { line: line - 1, character: column - 1 } });
      const c = r?.contents;
      return (Array.isArray(c) ? c : [c]).filter(Boolean).map((x: any) => (typeof x === "string" ? x : x.language ? `\`\`\`${x.language}\n${x.value}\n\`\`\`` : x.value)).join("\n\n");
    });
  }

  /** Mistakes in the given files. Files without code help, or without an answer in time, are left out of "checked". */
  async problems(paths: string[], limit = 20_000): Promise<{ checked: string[]; found: Problem[] }> {
    const until = Date.now() + limit;
    const checked: string[] = [];
    const found: Problem[] = [];
    const todo = paths.filter((p) => this.knows(p));
    const work = async () => {
      for (let p = todo.shift(); p && Date.now() < until && !this.closed; p = todo.shift()) {
        const path = p;
        const all = await this.at(path, (s) => s.problems(path, Math.max(500, until - Date.now()))).catch(() => null);
        if (all) checked.push(path), found.push(...all);
      }
    };
    await Promise.all(Array.from({ length: 6 }, work));
    return { checked, found };
  }

  close() {
    this.closed = true;
    for (const s of this.servers.values()) s?.close();
  }
}

/** Mistakes that are certain, unlike complaints about types: wrong syntax and names that do not exist. */
export const certain = (p: Problem) => p.level === "error" && (/\.pyi?$/.test(p.path) ? !p.code || p.code === "reportUndefinedVariable" : /\.[cm]?[jt]sx?$/.test(p.path) ? /^(1\d{3}|2304|2552)$/.test(p.code) : false);
