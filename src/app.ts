import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join, relative } from "node:path";
import { Agent } from "./agent.ts";
import { Browser } from "./browser.ts";
import { colAt, decodeText, type Pos, TextBuffer, visualCol } from "./buffer.ts";
import { C, diffRows, type Entry, renderEntry, type Row, TOKEN, wrap } from "./chatview.ts";
import { Completer } from "./complete.ts";
import { cacheDir, type Config, configPath } from "./config.ts";
import { diffLines } from "./edit.ts";
import { type Backend, probe, type ToolCall } from "./llm.ts";
import { CodeIndex, fuzzyRank, listFiles } from "./search.ts";
import { findGgufs, Servers } from "./servers.ts";
import { fit, glyphs, type Input, Screen, type Style, textWidth } from "./term.ts";
import { type Approval, clip, resolveInside, runShell } from "./tools.ts";

type Key = Extract<Input, { type: "key" }>;
type Rect = { x: number; y: number; w: number; h: number };
type Picker = { title: string; query: string; sel: number; items: (q: string) => { label: string; run: () => void }[]; free?: (q: string) => void; live?: (q: string) => void };
type Checkpoint = Map<string, { before: string | null; after: string }>;
type TreeRow = { path: string; name: string; depth: number; dir: boolean };

const COMMANDS: [string, string][] = [
  ["/new", "start a new conversation"],
  ["/undo", "revert the files changed by the last request"],
  ["/model", "switch model or start one from disk"],
  ["/think", "turn model thinking on or off"],
  ["/compact", "trim older messages to free context"],
  ["/setup", "download the autocomplete and search models"],
  ["/help", "show keys and commands"],
];

const HELP = `**Keys**
- Ctrl+P open file, Ctrl+N new file, Ctrl+S save, Ctrl+W close, Ctrl+T next tab
- Ctrl+L switch between editor and chat, Ctrl+E file tree, Ctrl+B hide tree
- Ctrl+F find, Ctrl+G go to line, Ctrl+Z undo, Ctrl+Y redo, Ctrl+/ comment
- Ctrl+C copy, Ctrl+X cut, Ctrl+V paste, Ctrl+A select all
- Tab accept suggestion, Esc dismiss it, Ctrl+Space ask for one
- Ctrl+K ask about the selected lines, Ctrl+Q quit

**Chat**
- Enter sends, Alt+Enter adds a line, Esc stops the model
- @file adds a file, @file:10-40 adds only those lines
- !command runs a shell command and shares the output with the model
${COMMANDS.map(([c, d]) => `- ${c} ${d}`).join("\n")}`;

export class App {
  screen = new Screen();
  buffers: TextBuffer[] = [];
  active = -1;
  focus: "editor" | "chat" | "tree" = "chat";
  entries: Entry[] = [];
  chat = new TextBuffer("chat.txt");
  completer = new Completer();
  agent: Agent | null = null;
  running: AbortController | null = null;
  approval: { req: Approval; resolve: (v: { ok: boolean; reason?: string }) => void; scroll: number; shownAt: number } | null = null;
  picker: Picker | null = null;

  private root: string;
  private cfg: Config;
  private servers: Servers;
  private index: CodeIndex;
  private browser: Browser;
  private write: (s: string) => void;
  private exit: (code: number) => void;
  private files: string[] = [];
  private treeOpen = true;
  private expanded = new Set<string>();
  private treeSel = 0;
  private treeTop = 0;
  private chatScroll = 0;
  private thinkingTail = "";
  private message = "";
  private messageTimer: NodeJS.Timeout | null = null;
  private paintQueued = false;
  private quitArmed = 0;
  private lastKeyAt = 0;
  private allowed = new Set<string>();
  private checkpoints: Checkpoint[] = [];
  private shellNotes: string[] = [];
  private history: string[] = [];
  private historyAt = -1;
  private rowCache = new WeakMap<Entry, { key: string; rows: Row[] }>();
  private rects: { tree: Rect | null; editor: Rect | null; chat: Rect | null } = { tree: null, editor: null, chat: null };
  private editorRows: number[] = [];
  private lastFind = "";
  private ticker: NodeJS.Timeout;
  private closed = false;
  private helperRetryAt = 0;

  constructor(root: string, cfg: Config, io: { write: (s: string) => void; exit: (code: number) => void }) {
    this.root = root;
    this.cfg = cfg;
    this.write = io.write;
    this.exit = io.exit;
    this.servers = new Servers(cfg);
    this.browser = new Browser(cfg.headlessBrowser);
    this.index = new CodeIndex(root, join(cacheDir(root), "index.db"));
    this.index.onStatus = () => this.paint();
    this.completer.onChange = () => this.paint();
    this.completer.onFailure = () => {
      this.completer.target = null;
      this.paint();
    };
    this.ticker = setInterval(() => this.tick(), 2000);
  }

  async start(fresh: boolean) {
    this.files = await listFiles(this.root);
    this.paint();
    if (!fresh) this.restore();
    const [backends] = await Promise.all([this.servers.backends(), this.startHelpers()]);
    if (backends[0]) this.useBackend(backends[0]);
    else this.notice("No chat model is running. Type /model to start one from disk, or start llama-server or Ollama.");
    this.paint();
  }

  private async startHelpers() {
    const [fim, emb] = await Promise.all([this.cfg.autocomplete ? this.servers.helper("autocomplete") : null, this.servers.helper("embedding")]);
    if (this.closed) return this.servers.stop();
    this.completer.target = fim;
    this.index.target = emb;
    if ((this.cfg.autocomplete && !fim) || !emb) this.notice("Autocomplete or semantic search is off because its model is not installed. Type /setup to download it (about 4 GB).");
    this.paint();
    await this.index.update(this.files);
  }

  private useBackend(b: Backend) {
    if (this.agent) this.agent.backend = b;
    else this.agent = new Agent(this.root, b, this.cfg);
    if (this.restored) {
      this.agent.messages.push(...this.restored);
      this.restored = null;
    }
    this.paint();
  }

  private async tick() {
    if (this.closed) return;
    let changed = this.syncBuffers();
    if (this.cfg.autocomplete && !this.completer.target && this.helperRetryAt && Date.now() > this.helperRetryAt) {
      this.helperRetryAt = 0;
      this.completer.target = await this.servers.helper("autocomplete");
      changed = true;
    } else if (this.cfg.autocomplete && !this.completer.target && !this.helperRetryAt) this.helperRetryAt = Date.now() + 15_000;
    if (changed) this.paint();
  }

  private syncBuffers(): boolean {
    let changed = false;
    for (const b of this.buffers)
      if (b.syncFromDisk()) {
        changed = true;
        if (b.changedOnDisk) this.flash(`${this.rel(b.path)} changed on disk. Your unsaved edits are kept.`);
        else if (b === this.buf) this.completer.clear();
      }
    return changed;
  }

  // ---- session ----

  private restored: Agent["messages"] | null = null;
  private get sessionFile() {
    return join(cacheDir(this.root), "session.json");
  }

  private saveSession() {
    if (!this.agent) return;
    try {
      writeFileSync(this.sessionFile, JSON.stringify({ entries: this.entries.slice(-300), messages: this.agent.messages.slice(1), history: this.history.slice(-100) }), { mode: 0o600 });
    } catch {}
  }

  private restore() {
    if (!existsSync(this.sessionFile)) return;
    try {
      const s = JSON.parse(readFileSync(this.sessionFile, "utf8"));
      this.history = s.history ?? [];
      if (!s.messages.length) return;
      this.entries = s.entries;
      this.restored = s.messages;
      this.notice("Continuing your last conversation in this folder. Type /new to start over.");
    } catch {}
  }

  /** Called on a crash or a closed terminal so unsaved edits survive. */
  rescue(): string[] {
    const saved: string[] = [];
    for (const b of this.buffers) {
      if (!b.dirty) continue;
      const out = join(cacheDir(this.root), `recovered-${Date.now()}-${basename(b.path)}`);
      try {
        writeFileSync(out, b.text, { mode: 0o600 });
        saved.push(out);
      } catch {}
    }
    return saved;
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    clearInterval(this.ticker);
    this.running?.abort();
    this.completer.clear();
    this.saveSession();
    this.browser.close();
    this.servers.stop();
  }

  // ---- small helpers ----

  get buf(): TextBuffer | null {
    return this.buffers[this.active] ?? null;
  }

  private rel(p: string): string {
    return relative(this.root, p) || p;
  }

  private flash(text: string) {
    this.message = text;
    if (this.messageTimer) clearTimeout(this.messageTimer);
    this.messageTimer = setTimeout(() => {
      this.message = "";
      this.paint();
    }, 5000);
    this.paint();
  }

  private push(e: Entry): Entry {
    this.entries.push(e);
    this.paint();
    return e;
  }

  private notice(text: string) {
    this.push({ kind: "notice", text });
  }

  private error(text: string) {
    this.push({ kind: "error", text });
  }

  private open(path: string, at?: Pos) {
    let i = this.buffers.findIndex((b) => b.path === path);
    if (i < 0) {
      try {
        this.buffers.push(existsSync(path) ? TextBuffer.open(path) : new TextBuffer(path));
      } catch (e) {
        return this.flash(`${this.rel(path)}: ${(e as Error).message}`);
      }
      i = this.buffers.length - 1;
    }
    this.active = i;
    this.focus = "editor";
    this.completer.clear();
    if (at) this.buffers[i].moveTo(at);
    this.paint();
  }

  private copy(text: string) {
    if (!text) return;
    if (process.platform === "darwin") spawnSync("pbcopy", { input: text });
    else this.write(`\x1b]52;c;${Buffer.from(text).toString("base64")}\x07`);
    this.clipboard = text;
    this.flash("Copied");
  }

  private clipboard = "";
  private paste(): string {
    if (process.platform !== "darwin") return this.clipboard;
    return (spawnSync("pbpaste", { encoding: "utf8" }).stdout ?? "").replace(/\r\n?/g, "\n");
  }

  // ---- agent ----

  private fileAccess(checkpoint: Checkpoint) {
    const find = (p: string) => this.buffers.find((b) => b.path === p);
    return {
      // Unsaved editor text wins over the file on disk, so the model sees what the user sees.
      read: (p: string) => {
        const b = find(p);
        if (b) {
          b.syncFromDisk();
          return b.text;
        }
        return existsSync(p) ? decodeText(readFileSync(p)) : null;
      },
      write: (p: string, text: string) => {
        const b = find(p);
        const before = b ? b.text : existsSync(p) ? decodeText(readFileSync(p)) : null;
        const isNew = !existsSync(p);
        if (b) {
          b.setText(text);
          b.save();
        } else {
          mkdirSync(dirname(p), { recursive: true });
          writeFileSync(p, text);
        }
        checkpoint.set(p, { before: checkpoint.has(p) ? checkpoint.get(p)!.before : before, after: text });
        if (isNew) void this.refreshFiles();
        this.completer.clear();
      },
    };
  }

  private async refreshFiles() {
    this.files = await listFiles(this.root);
    this.paint();
  }

  private approve(req: Approval): Promise<{ ok: boolean; reason?: string }> {
    if (this.allowed.has(this.approvalKey(req))) return Promise.resolve({ ok: true });
    return new Promise((resolve) => {
      this.approval = { req, resolve, scroll: 0, shownAt: Date.now() };
      this.write("\x07");
      this.paint();
    });
  }

  /** Edits can be allowed for the whole session, but commands only word for word and browsing only per site. */
  private approvalKey(r: Approval): string {
    return r.kind === "edit" ? "edit" : r.kind === "command" ? `command ${r.command}` : r.kind === "browser" ? `browser ${r.origin}` : `mcp ${r.server} ${r.tool}`;
  }

  private answer(ok: boolean, reason?: string) {
    const a = this.approval;
    this.approval = null;
    a?.resolve({ ok, reason });
    this.paint();
  }

  private describe(c: ToolCall): string {
    const a = c.args;
    const names: Record<string, string> = {
      list_files: `List files ${a.filter ?? ""}`,
      read_file: `Read ${a.path}${a.start_line > 1 ? ` from line ${a.start_line}` : ""}`,
      search_text: `Search for ${a.pattern}`,
      search_code: `Find code: ${a.query}`,
      edit_file: `Edit ${a.path}`,
      write_file: `Write ${a.path}`,
      run_command: `Run ${a.command}`,
      browser_open: `Open ${a.url}`,
      browser_read: "Read page",
      browser_click: `Click element ${a.element}`,
      browser_type: `Type into element ${a.element}`,
    };
    return (names[c.name] ?? c.name).trim();
  }

  private async expand(input: string): Promise<string> {
    const parts: string[] = [];
    const access = this.fileAccess(new Map());
    for (const m of input.matchAll(/(?:^|\s)@([^\s:]+)(?::(\d+)(?:-(\d+))?)?/g)) {
      try {
        const text = access.read(resolveInside(this.root, m[1]));
        if (text === null) {
          this.notice(`@${m[1]} was not found, so it was not attached.`);
          continue;
        }
        const lines = text.split("\n");
        const from = m[2] ? Number(m[2]) : 1;
        const to = m[3] ? Number(m[3]) : m[2] ? from : lines.length;
        parts.push(`${m[1]}:\n${clip(lines.slice(from - 1, to).map((l, i) => `${from + i}\t${l}`).join("\n"), 20_000)}`);
      } catch (e) {
        this.notice(`@${m[1]}: ${(e as Error).message}`);
      }
    }
    const b = this.buf;
    if (b) parts.push(`The user has ${this.rel(b.path)} open, with the cursor on line ${b.cursor.line + 1}: ${b.lines[b.cursor.line].trim().slice(0, 200)}`);
    if (input.split(/\s+/).length > 3) {
      const hits = await this.index.search(input, 5).catch(() => []);
      if (hits.length)
        parts.push(`Possibly relevant code (from a search, may be unrelated):\n${hits.map((h) => `${h.path}:${h.start}-${h.end}  ${h.text.split("\n").find((l) => l.trim())?.trim().slice(0, 100)}`).join("\n")}`);
    }
    parts.push(...this.shellNotes);
    this.shellNotes = [];
    return parts.length ? `${input}\n\n<context>\n${parts.join("\n\n")}\n</context>` : input;
  }

  async send(input: string) {
    if (!this.agent || !(await probe(this.agent.backend.url)).length) {
      const [b] = await this.servers.backends();
      if (!b) return this.error("No chat model is running. Type /model to start one.");
      this.useBackend(b);
    }
    const agent = this.agent!;
    const ctl = (this.running = new AbortController());
    const checkpoint: Checkpoint = new Map();
    let reply: Entry | null = null;
    let tool: Entry | null = null;
    this.push({ kind: "user", text: input });
    this.chatScroll = 0;
    try {
      const full = await this.expand(input);
      await agent.run(
        full,
        { root: this.root, files: this.fileAccess(checkpoint), index: this.index, browser: this.browser, approve: (r) => this.approve(r), signal: ctl.signal },
        {
          onStep: () => {
            reply = null;
            this.thinkingTail = "";
            this.paint();
          },
          onReasoning: (t) => {
            this.thinkingTail = (this.thinkingTail + t).slice(-400);
            this.paint();
          },
          onText: (t) => {
            this.thinkingTail = "";
            reply ??= this.push({ kind: "assistant", text: "" });
            reply.text += t;
            this.paint();
          },
          onToolStart: (c) => {
            if (reply && /<tool_call>|<function=/.test(reply.text)) reply.text = reply.text.replace(/<(tool_call|function=)[\s\S]*$/, "").trim();
            this.thinkingTail = "";
            tool = this.push({ kind: "tool", text: this.describe(c), state: "running" });
          },
          onToolEnd: (c, result, ok) => {
            tool!.state = ok && !/^Command (failed|stopped)/.test(result) ? "ok" : "failed";
            if (!ok) tool!.text += `\n${clip(result.replace(/^Error: /, ""), 400)}`;
            else if (c.name === "run_command") tool!.text += `\n${result.split("\n").slice(1).slice(-6).join("\n")}`;
            else if (/\nWarning:/.test(result)) tool!.text += result.slice(result.indexOf("\nWarning:"));
            this.syncBuffers();
            this.paint();
          },
          onNotice: (t) => this.notice(t),
        },
        ctl.signal,
      );
    } catch (e) {
      if (ctl.signal.aborted) this.notice("Stopped.");
      else this.error((e as Error).message === "fetch failed" ? `Lost the connection to ${agent.backend.url}.` : (e as Error).message);
    } finally {
      for (const e of this.entries) if (e.state === "running") e.state = "failed";
      if (this.approval) this.answer(false);
      if (checkpoint.size) this.checkpoints.push(checkpoint);
      this.running = null;
      this.thinkingTail = "";
      this.saveSession();
      await this.refreshFiles();
      void this.index.update(this.files);
    }
  }

  private undoTurn() {
    const cp = this.checkpoints.pop();
    if (!cp) return this.notice("There are no changes to undo in this session.");
    const done: string[] = [];
    const kept: string[] = [];
    for (const [path, { before, after }] of cp) {
      const b = this.buffers.find((x) => x.path === path);
      const now = b ? b.text : existsSync(path) ? readFileSync(path, "utf8") : null;
      if (now !== after) {
        kept.push(this.rel(path));
        continue;
      }
      if (before === null) {
        rmSync(path, { force: true });
        this.buffers = this.buffers.filter((x) => x !== b);
        this.active = Math.min(this.active, this.buffers.length - 1);
      } else if (b) {
        b.setText(before);
        b.save();
      } else writeFileSync(path, before);
      done.push(this.rel(path));
    }
    if (done.length) this.notice(`Reverted ${done.join(", ")}.`);
    if (kept.length) this.notice(`Left alone because you changed it since: ${kept.join(", ")}.`);
    void this.refreshFiles();
    if (done.length) this.shellNotes.push(`The user reverted your last changes to: ${done.join(", ")}.`);
  }

  private async shell(command: string) {
    const entry = this.push({ kind: "tool", text: `Run ${command}`, state: "running" });
    const ctl = (this.running = new AbortController());
    const r = await runShell(command, this.root, { signal: ctl.signal, timeout: 600_000 });
    this.running = null;
    entry.state = r.code === 0 ? "ok" : "failed";
    entry.text += `\n${r.output.trim().split("\n").slice(-12).join("\n") || "(no output)"}${r.note ? `\n${r.note}` : ""}`;
    this.shellNotes.push(`The user ran \`${command}\` (exit code ${r.code}):\n${clip(r.output.trim(), 6000)}`);
    this.syncBuffers();
    await this.refreshFiles();
  }

  private async submit(raw: string) {
    const input = raw.trim();
    if (!input) return;
    if (this.running) return this.flash("The model is still working. Press Esc to stop it.");
    this.chat.setText("");
    this.history.push(input);
    this.historyAt = -1;
    if (input.startsWith("!")) return this.shell(input.slice(1).trim());
    if (!/^\/[a-z]+$/.test(input)) return this.send(input);
    switch (input) {
      case "/new":
        this.agent?.reset();
        this.restored = null;
        this.entries = [];
        this.checkpoints = [];
        this.saveSession();
        return this.paint();
      case "/undo":
        return this.undoTurn();
      case "/model":
        return this.pickModel();
      case "/think":
        this.cfg.thinking = !this.cfg.thinking;
        if (this.agent) this.agent.thinking = this.cfg.thinking;
        return this.notice(`Thinking is ${this.cfg.thinking ? "on" : "off"} for this session. ${this.cfg.thinking ? "" : "Replies are faster but less careful."}`);
      case "/compact":
        return this.notice(this.agent?.compact(true) ? "Older messages were trimmed." : "There was nothing to trim.");
      case "/setup":
        return this.setup();
      case "/help":
        this.push({ kind: "assistant", text: `${HELP}\n\nSettings: ${configPath}` });
        return;
      default:
        return this.notice(`Unknown command ${input}. Type /help for the list.`);
    }
  }

  private async setup() {
    const entry = this.push({ kind: "tool", text: "Installing helper models", state: "running" });
    this.running = new AbortController();
    try {
      for (const which of ["autocomplete", "embedding"] as const) {
        const target = await this.servers.helper(which, true, (line) => {
          entry.text = `Installing the ${which} model\n${line.slice(0, 100)}`;
          this.paint();
        }, this.running.signal);
        if (which === "autocomplete") this.completer.target = target;
        else this.index.target = target;
      }
      entry.text = "Autocomplete and semantic search are ready";
      entry.state = "ok";
    } catch (e) {
      entry.state = "failed";
      entry.text += `\n${(e as Error).message}`;
    }
    this.running = null;
    this.paint();
    void this.index.update(this.files);
  }

  private async pickModel() {
    const live = await this.servers.backends();
    const disk = findGgufs(this.cfg.modelDirs);
    const items = [
      ...live.map((b) => ({ label: `${b === this.agent?.backend || b.label === this.agent?.backend.label ? "● " : "  "}${b.label}  (running, ${b.kind})`, run: () => this.useBackend(b) })),
      ...disk
        .filter((g) => !live.some((b) => b.label === basename(g.path, ".gguf") || b.label === g.name))
        .map((g) => ({
          label: `  ${g.name}  (start, needs about ${Math.ceil(g.gb * 1.1)} GB of memory)`,
          run: async () => {
            const entry = this.push({ kind: "tool", text: `Starting ${g.name}`, state: "running" });
            this.running = new AbortController();
            try {
              this.useBackend(await this.servers.startChat(g, this.running.signal));
              entry.state = "ok";
            } catch (e) {
              entry.state = "failed";
              entry.text += `\n${(e as Error).message}`;
            }
            this.running = null;
            this.paint();
          },
        })),
    ];
    this.picker = {
      title: "Model",
      query: "",
      sel: 0,
      items: (q) => fuzzyRank(q, items.map((i) => i.label)).map((l) => items.find((i) => i.label === l)!),
    };
    this.paint();
  }

  // ---- input ----

  handle(i: Input) {
    if (i.type === "mouse") this.mouse(i);
    else if (i.type === "paste") this.pasteText(i.text);
    else {
      this.key(i);
      this.lastKeyAt = Date.now();
    }
    this.paint();
  }

  private pasteText(text: string) {
    if (this.picker) {
      this.picker.query += text.replace(/\n[\s\S]*/, "");
      this.picker.live?.(this.picker.query);
    } else if (this.focus === "chat") !this.approval && this.chat.insert(text);
    else if (this.buf) {
      this.buf.insert(text);
      this.completer.clear();
    }
  }

  private key(k: Key) {
    if (k.ctrl && k.name === "q") return this.quit();
    if (this.picker) return this.pickerKey(k);
    if (k.ctrl && !k.alt) {
      switch (k.name) {
        case "p":
          return this.pickFile();
        case "l":
          this.focus = this.focus === "chat" ? "editor" : "chat";
          return;
        case "e":
          this.treeOpen = true;
          this.focus = this.focus === "tree" ? "editor" : "tree";
          return;
        case "b":
          this.treeOpen = !this.treeOpen;
          if (this.focus === "tree") this.focus = "editor";
          return;
        case "n":
          this.picker = {
            title: "New file name",
            query: "",
            sel: 0,
            items: () => [],
            free: (q) => {
              try {
                this.open(resolveInside(this.root, q));
              } catch (e) {
                this.flash((e as Error).message);
              }
            },
          };
          return;
        case "s":
          return this.save();
        case "w":
          return this.closeTab();
        case "t":
          if (this.buffers.length) this.active = (this.active + 1) % this.buffers.length;
          this.completer.clear();
          return;
      }
    }
    if (this.focus === "chat") return this.approval ? this.approvalKeyPress(k) : this.chatKey(k);
    if (this.focus === "tree") return this.treeKey(k);
    if (this.buf) this.editorKey(k, this.buf);
  }

  private quit() {
    const dirty = this.buffers.filter((b) => b.dirty);
    if (dirty.length && Date.now() - this.quitArmed > 4000) {
      this.quitArmed = Date.now();
      return this.flash(`Unsaved: ${dirty.map((b) => this.rel(b.path)).join(", ")}. Press Ctrl+Q again to quit without saving.`);
    }
    this.close();
    this.exit(0);
  }

  private save() {
    const b = this.buf;
    if (!b) return;
    b.syncFromDisk();
    if (b.changedOnDisk && !this.overwriteArmed) {
      this.overwriteArmed = true;
      setTimeout(() => (this.overwriteArmed = false), 4000);
      return this.flash("This file changed on disk. Press Ctrl+S again to overwrite it.");
    }
    try {
      const isNew = !existsSync(b.path);
      b.save();
      this.flash(`Saved ${this.rel(b.path)}`);
      if (isNew) void this.refreshFiles();
    } catch (e) {
      this.flash(`Could not save: ${(e as Error).message}`);
    }
  }
  private overwriteArmed = false;
  private closeArmed: TextBuffer | null = null;

  private closeTab() {
    const b = this.buf;
    if (!b) return;
    if (b.dirty && this.closeArmed !== b) {
      this.closeArmed = b;
      setTimeout(() => (this.closeArmed = null), 4000);
      return this.flash("Unsaved changes. Press Ctrl+W again to close without saving.");
    }
    this.buffers.splice(this.active, 1);
    this.active = Math.min(this.active, this.buffers.length - 1);
    this.completer.clear();
  }

  private pickFile() {
    this.picker = {
      title: "Open file",
      query: "",
      sel: 0,
      items: (q) => fuzzyRank(q, this.files, 100).map((f) => ({ label: f, run: () => this.open(join(this.root, f)) })),
    };
    void this.refreshFiles();
  }

  private pickerKey(k: Key) {
    const p = this.picker!;
    const items = p.items(p.query);
    if (k.name === "escape" || (k.ctrl && k.name === "c")) this.picker = null;
    else if (k.name === "up") p.sel = Math.max(0, p.sel - 1);
    else if (k.name === "down") p.sel = Math.min(Math.max(0, items.length - 1), p.sel + 1);
    else if (k.name === "enter") {
      if (p.free) {
        if (!p.live) this.picker = null;
        if (p.query) p.free(p.query);
      } else {
        this.picker = null;
        items[p.sel]?.run();
      }
    } else {
      if (k.name === "backspace") p.query = [...p.query].slice(0, -1).join("");
      else if (k.text) p.query += k.text;
      else return;
      p.sel = 0;
      p.live?.(p.query);
    }
  }

  private approvalKeyPress(k: Key) {
    const a = this.approval!;
    if (k.name === "up") a.scroll = Math.max(0, a.scroll - 1);
    else if (k.name === "down") a.scroll++;
    else if (k.name === "pageup") a.scroll = Math.max(0, a.scroll - 15);
    else if (k.name === "pagedown") a.scroll += 15;
    else if (k.name === "escape") this.running?.abort(), this.answer(false);
    // Ignore letters from someone who was mid-sentence when the prompt appeared.
    else if (Date.now() - a.shownAt < 500 || Date.now() - this.lastKeyAt < 150) return;
    else if (k.text === "y") this.answer(true);
    else if (k.text === "a") {
      this.allowed.add(this.approvalKey(a.req));
      this.answer(true);
    } else if (k.text === "n") this.answer(false);
    else if (k.text === "r")
      this.picker = { title: "Tell the model what to do instead", query: "", sel: 0, items: () => [], free: (q) => this.answer(false, q) };
  }

  private suggestions(): { label: string; insert: string }[] {
    const c = this.chat;
    const before = c.lines[c.cursor.line].slice(0, c.cursor.col);
    if (c.lines.length === 1 && /^\/[a-z]*$/.test(before)) return COMMANDS.filter(([n]) => n.startsWith(before) && n !== before).map(([n, d]) => ({ label: `${n}  ${d}`, insert: n }));
    const m = before.match(/(?:^|\s)@([^\s:]*)$/);
    if (!m) return [];
    return fuzzyRank(m[1], this.files, 6)
      .filter((f) => f !== m[1])
      .map((f) => ({ label: f, insert: `@${f}` }));
  }

  private chatKey(k: Key) {
    const c = this.chat;
    const sugg = this.suggestions();
    if (k.name === "escape") {
      if (this.running) this.running.abort();
      else this.focus = this.buf ? "editor" : "chat";
      return;
    }
    if (k.ctrl && k.name === "c") {
      if (c.selectedText) return this.copy(c.selectedText);
      if (this.running) return this.running.abort();
      return c.setText("");
    }
    if (k.name === "tab" && sugg.length) {
      const line = c.lines[c.cursor.line];
      const start = line.slice(0, c.cursor.col).search(/[@/][^\s]*$/);
      return c.replace({ line: c.cursor.line, col: start }, { ...c.cursor }, sugg[0].insert + (sugg[0].insert[0] === "@" ? " " : ""));
    }
    if (k.name === "enter") {
      if (k.alt) return c.insert("\n");
      void this.submit(c.text);
      return;
    }
    if (k.name === "pageup") return void (this.chatScroll += 10);
    if (k.name === "pagedown") return void (this.chatScroll = Math.max(0, this.chatScroll - 10));
    if ((k.name === "up" && c.cursor.line === 0) || (k.name === "down" && c.cursor.line === c.lines.length - 1)) {
      if (!this.history.length) return;
      const last = this.history.length;
      const at = (this.historyAt < 0 ? last : this.historyAt) + (k.name === "up" ? -1 : 1);
      this.historyAt = at >= last ? -1 : Math.max(0, at);
      c.setText(this.historyAt < 0 ? "" : this.history[this.historyAt]);
      return c.moveTo(c.end());
    }
    this.textKey(k, c);
  }

  /** Keys that behave the same in the editor and the chat box. Returns true if the text changed. */
  private textKey(k: Key, b: TextBuffer): boolean {
    if (k.text) {
      b.insert(k.text, true);
      return true;
    }
    const nav = { left: k.ctrl || k.alt ? "wordleft" : "left", right: k.ctrl || k.alt ? "wordright" : "right", up: "up", down: "down", home: k.ctrl ? "start" : "home", end: k.ctrl ? "finish" : "end" } as const;
    if (k.name in nav) {
      b.move(nav[k.name as keyof typeof nav], k.shift);
      return false;
    }
    // macOS terminals send Option+arrow as Alt+b and Alt+f.
    if (k.alt && (k.name === "b" || k.name === "f")) {
      b.move(k.name === "b" ? "wordleft" : "wordright", k.shift);
      return false;
    }
    if (k.name === "backspace") b.backspace(k.alt || k.ctrl);
    else if (k.name === "delete") b.delete();
    else if (k.ctrl && k.name === "z") b.undo();
    else if (k.ctrl && k.name === "y") b.redo();
    else if (k.ctrl && k.name === "v") b.insert(this.paste());
    else if (k.ctrl && k.name === "x") {
      if (!b.selection) return false;
      this.copy(b.selectedText);
      b.insert("");
    } else if (k.ctrl && k.name === "a") {
      b.anchor = { line: 0, col: 0 };
      b.cursor = b.end();
      return false;
    } else return false;
    return true;
  }

  private suggest(delay?: number) {
    const b = this.buf;
    if (!b || !this.completer.target || b.selection) return this.completer.clear();
    const extra = this.buffers
      .filter((o) => o !== b)
      .slice(-2)
      .map((o) => ({ filename: this.rel(o.path), text: o.lines.slice(Math.max(0, o.cursor.line - 30), o.cursor.line + 30).join("\n").slice(0, 2500) }));
    this.completer.request({ lines: b.lines, line: b.cursor.line, col: b.cursor.col, path: b.path, extra }, delay);
  }

  private editorKey(k: Key, b: TextBuffer) {
    const ghost = this.completer.ghost;
    if (k.name === "escape") {
      this.completer.clear();
      b.anchor = null;
      return;
    }
    if (k.name === "tab" && !k.shift) {
      if (ghost && !b.selection) {
        this.completer.clear();
        b.insert(ghost);
        return this.suggest();
      }
      this.completer.clear();
      return b.indent();
    }
    if (k.name === "tab") return b.dedent();
    if (k.name === "enter") {
      b.newline();
      return this.suggest();
    }
    if (k.name === "pageup" || k.name === "pagedown") {
      this.completer.clear();
      return b.move(k.name === "pageup" ? "up" : "down", k.shift, Math.max(1, (this.rects.editor?.h ?? 20) - 3));
    }
    if (k.name === "f3") return this.findNext(this.lastFind, true);
    if (k.ctrl) {
      if (k.name === "space") return this.suggest(0);
      if (k.name === "c") return this.copy(b.selectedText || b.lines[b.cursor.line] + "\n");
      if (k.name === "/") return b.toggleComment();
      if (k.name === "f") {
        const origin = { ...b.cursor };
        this.picker = {
          title: "Find (Enter for next, Esc to close)",
          query: b.selectedText.split("\n")[0],
          sel: 0,
          items: () => [],
          live: (q) => {
            b.moveTo(origin);
            this.findNext(q, false);
          },
          free: (q) => this.findNext(q, true),
        };
        return;
      }
      if (k.name === "g") {
        this.picker = { title: "Go to line", query: "", sel: 0, items: () => [], free: (q) => Number(q) && b.moveTo({ line: Number(q) - 1, col: 0 }) };
        return;
      }
      if (k.name === "k") {
        const s = b.selection;
        const range = s ? `${s[0].line + 1}-${s[1].line + 1}` : `${b.cursor.line + 1}`;
        this.chat.insert(`@${this.rel(b.path)}:${range} `);
        this.focus = "chat";
        return;
      }
    }
    if (k.text && !b.selection && this.completer.typed(k.text)) return b.insert(k.text, true);
    const changed = this.textKey(k, b);
    if (changed && (k.text || k.name === "backspace")) this.suggest();
    else this.completer.clear();
  }

  private findNext(q: string, advance: boolean) {
    const b = this.buf;
    if (!b || !q) return;
    this.lastFind = q;
    const from = advance ? { line: b.cursor.line, col: b.cursor.col } : (b.selection?.[0] ?? b.cursor);
    const at = b.find(q, from);
    if (!at) return this.flash(`"${q}" was not found`);
    b.anchor = at;
    b.cursor = { line: at.line, col: at.col + q.length };
  }

  private treeRows(): TreeRow[] {
    const rows: TreeRow[] = [];
    const seen = new Set<string>();
    const sorted = [...this.files].sort((a, b) => {
      const x = a.split("/");
      const y = b.split("/");
      for (let i = 0; ; i++) {
        if (x[i] === y[i]) {
          if (x[i] === undefined) return 0;
          continue;
        }
        const dirs = Number(y.length - 1 > i) - Number(x.length - 1 > i);
        return dirs || (x[i] ?? "").localeCompare(y[i] ?? "");
      }
    });
    for (const f of sorted) {
      const parts = f.split("/");
      let hidden = false;
      for (let d = 1; d < parts.length && !hidden; d++) {
        const dir = parts.slice(0, d).join("/");
        if (!seen.has(dir)) {
          seen.add(dir);
          rows.push({ path: dir, name: parts[d - 1], depth: d - 1, dir: true });
        }
        hidden = !this.expanded.has(dir);
      }
      if (!hidden) rows.push({ path: f, name: parts.at(-1)!, depth: parts.length - 1, dir: false });
    }
    return rows;
  }

  private treeActivate(row?: TreeRow) {
    if (!row) return;
    if (!row.dir) return this.open(join(this.root, row.path));
    this.expanded.has(row.path) ? this.expanded.delete(row.path) : this.expanded.add(row.path);
  }

  private treeKey(k: Key) {
    const rows = this.treeRows();
    const row = rows[this.treeSel];
    if (k.name === "up") this.treeSel = Math.max(0, this.treeSel - 1);
    else if (k.name === "down") this.treeSel = Math.min(rows.length - 1, this.treeSel + 1);
    else if (k.name === "enter") this.treeActivate(row);
    else if (k.name === "right" && row?.dir) this.expanded.add(row.path);
    else if (k.name === "left" && row?.dir) this.expanded.delete(row.path);
    else if (k.name === "escape") this.focus = this.buf ? "editor" : "chat";
  }

  private mouse(m: Extract<Input, { type: "mouse" }>) {
    const hit = (r: Rect | null) => !!r && m.x >= r.x && m.x < r.x + r.w && m.y >= r.y && m.y < r.y + r.h;
    const { tree, editor, chat } = this.rects;
    if (m.action === "wheel") {
      if (this.approval && this.focus === "chat" && hit(editor ?? chat)) this.approval.scroll = Math.max(0, this.approval.scroll + m.delta * 3);
      else if (hit(chat)) this.chatScroll = Math.max(0, this.chatScroll - m.delta * 3);
      else if (hit(tree)) this.treeTop = Math.max(0, Math.min(this.treeRows().length - 1, this.treeTop + m.delta * 3));
      else if (hit(editor) && this.buf) {
        this.buf.top = Math.max(0, Math.min(this.buf.lines.length - 1, this.buf.top + m.delta * 3));
        this.freeScroll = true;
      }
      return;
    }
    if (this.picker || m.action === "up") return;
    if (m.action === "down" && hit(chat)) this.focus = "chat";
    if (m.action === "down" && hit(tree)) {
      this.focus = "tree";
      const at = this.treeTop + m.y - tree!.y - 1;
      const rows = this.treeRows();
      if (m.y > tree!.y && rows[at]) {
        this.treeSel = at;
        this.treeActivate(rows[at]);
      }
      return;
    }
    if (!hit(editor) || !this.buf || (this.approval && this.focus === "chat")) return;
    if (m.y === editor!.y) {
      if (m.action === "down") {
        const tab = this.tabSpans.findIndex((t) => m.x >= t[0] && m.x < t[1]);
        if (tab >= 0) this.active = tab;
        this.focus = "editor";
        this.completer.clear();
      }
      return;
    }
    const line = this.editorRows[m.y - editor!.y - 1];
    if (line === undefined) return;
    this.focus = "editor";
    this.completer.clear();
    const col = colAt(this.buf.lines[line], Math.max(0, m.x - editor!.x - this.gutter(this.buf)) + this.buf.left);
    this.buf.moveTo({ line, col }, m.action === "drag" || m.shift);
  }

  private freeScroll = false;
  private tabSpans: [number, number][] = [];
  private gutter(b: TextBuffer): number {
    return String(b.lines.length).length + 3;
  }

  // ---- drawing ----

  resize(w: number, h: number) {
    this.screen.resize(Math.max(20, w), Math.max(6, h));
    this.paint();
  }

  paint() {
    if (this.paintQueued || this.closed) return;
    this.paintQueued = true;
    setTimeout(() => {
      this.paintQueued = false;
      if (this.closed) return;
      this.draw();
      this.write(this.screen.flush());
    }, 16);
  }

  draw() {
    const s = this.screen;
    if (!s.w) return;
    s.cursor = null;
    s.fill(0, 0, s.w, s.h, { bg: C.bg });
    const h = s.h - 1;
    const wide = s.w >= 90;
    const treeW = this.treeOpen && s.w >= 110 ? 26 : 0;
    const chatW = wide ? Math.max(38, Math.floor((s.w - treeW) * 0.4)) : s.w;
    const editW = wide ? s.w - treeW - chatW : s.w;
    const showTree = treeW > 0 || this.focus === "tree";
    this.rects.tree = showTree ? { x: 0, y: 0, w: treeW || s.w, h } : null;
    this.rects.editor = wide || this.focus === "editor" ? { x: treeW, y: 0, w: editW, h } : null;
    this.rects.chat = wide || this.focus === "chat" ? { x: wide ? treeW + editW : 0, y: 0, w: chatW, h } : null;
    if (!treeW && this.focus === "tree") this.rects.editor = this.rects.chat = null;

    if (this.rects.tree) this.drawTree(this.rects.tree);
    const review = this.approval && this.focus === "chat";
    if (this.rects.editor) review ? this.drawApproval(this.rects.editor) : this.drawEditor(this.rects.editor);
    if (this.rects.chat) !this.rects.editor && review ? this.drawApproval(this.rects.chat) : this.drawChat(this.rects.chat);
    this.drawStatus(h);
    if (this.picker) this.drawPicker();
  }

  private title(r: Rect, text: string, active: boolean) {
    this.screen.fill(r.x, r.y, r.w, 1, { bg: C.panel });
    this.screen.put(r.x + 1, r.y, fit(text, r.w - 2), { fg: active ? C.accent : C.muted, bg: C.panel, bold: active }, r.x + r.w);
  }

  private drawTree(r: Rect) {
    const s = this.screen;
    s.fill(r.x, r.y, r.w, r.h, { bg: C.panel });
    this.title(r, basename(this.root), this.focus === "tree");
    const rows = this.treeRows();
    const h = r.h - 1;
    this.treeSel = Math.max(0, Math.min(this.treeSel, rows.length - 1));
    if (this.focus === "tree") this.treeTop = Math.max(this.treeSel - h + 1, Math.min(this.treeTop, this.treeSel));
    const open = this.buf && this.rel(this.buf.path);
    rows.slice(this.treeTop, this.treeTop + h).forEach((row, i) => {
      const sel = this.focus === "tree" && this.treeTop + i === this.treeSel;
      const bg = sel ? C.select : C.panel;
      const icon = row.dir ? (this.expanded.has(row.path) ? "▾ " : "▸ ") : "  ";
      s.fill(r.x, r.y + 1 + i, r.w, 1, { bg });
      const x = r.x + 1 + row.depth * 2;
      s.put(x, r.y + 1 + i, icon + fit(row.name, r.w - 4 - row.depth * 2), { fg: row.path === open ? C.accent : row.dir ? C.text : C.muted, bg }, r.x + r.w - 1);
    });
  }

  private drawEditor(r: Rect) {
    const s = this.screen;
    const b = this.buf;
    s.fill(r.x, r.y, r.w, 1, { bg: C.panel });
    this.tabSpans = [];
    let x = r.x;
    const names = this.buffers.map((t) => ` ${basename(t.path)}${t.dirty ? " ●" : ""} `);
    let first = 0;
    while (first < this.active && names.slice(first, this.active + 1).reduce((n, t) => n + textWidth(t), 0) > r.w) first++;
    names.forEach((name, i) => {
      const from = x;
      if (i >= first) x = s.put(x, r.y, name, i === this.active ? { fg: C.text, bg: C.bg, bold: this.focus === "editor" } : { fg: C.muted, bg: C.panel }, r.x + r.w);
      this.tabSpans.push([from, x]);
    });

    if (!b) {
      const tips = ["locode", "", "Ctrl+P  open a file", "Ctrl+L  chat with the model", "Ctrl+E  browse files", "Ctrl+Q  quit", "", "/help in chat lists everything"];
      tips.forEach((t, i) => s.put(r.x + Math.max(2, Math.floor(r.w / 2) - 14), r.y + Math.max(1, Math.floor(r.h / 2) - 5) + i, t, { fg: i ? C.muted : C.accent, bg: C.bg, bold: !i }, r.x + r.w));
      return;
    }

    const h = r.h - 1;
    const gutter = this.gutter(b);
    const width = r.w - gutter - 1;
    const cur = b.cursor;
    const ghost = this.focus === "editor" && !b.selection ? this.completer.ghost.split("\n") : [""];
    if (this.freeScroll && (cur.line < b.top || cur.line >= b.top + h)) {
      // The wheel moved the view away from the cursor, so leave it there until a key is pressed.
    } else {
      if (cur.line < b.top) b.top = Math.max(0, cur.line - 2);
      const need = Math.min(ghost.length, h - 1);
      if (cur.line + need > b.top + h) b.top = Math.min(cur.line, cur.line + need - h);
    }
    this.freeScroll = false;
    const vcol = visualCol(b.lines[cur.line], cur.col);
    if (vcol < b.left) b.left = Math.max(0, vcol - 8);
    if (vcol >= b.left + width) b.left = vcol - width + 8;

    const spans = b.highlighter.upTo(b.lines, b.top + h);
    const sel = b.selection;
    this.editorRows = [];
    let y = 0;
    for (let line = b.top; line < b.lines.length && y < h; line++) {
      const text = b.lines[line];
      const sy = r.y + 1 + y;
      const here = line === cur.line;
      const bg = here && this.focus === "editor" ? C.line : C.bg;
      s.fill(r.x, sy, r.w, 1, { bg });
      s.put(r.x, sy, `${String(line + 1).padStart(gutter - 2)}  `, { fg: here ? C.muted : C.faint, bg });
      this.editorRows.push(line);

      const from = sel && line >= sel[0].line && line <= sel[1].line ? (line === sel[0].line ? sel[0].col : 0) : -1;
      const to = from < 0 ? -1 : line === sel![1].line ? sel![1].col : text.length + 1;
      const lineSpans = spans(line);
      let si = 0;
      let v = 0;
      const x0 = r.x + gutter - b.left;
      const ghostHere = here && ghost[0] ? ghost[0] : "";
      const drawGhost = () => {
        s.put(x0 + v, sy, ghostHere.replaceAll("\t", "    "), { fg: C.faint, bg, italic: true }, r.x + r.w);
        v += textWidth(ghostHere.replaceAll("\t", "    "));
      };
      for (const g of glyphs(text)) {
        if (ghostHere && g.index === cur.col) drawGhost();
        const tab = text[g.index] === "\t";
        const w = tab ? 4 - (v % 4) : g.width;
        if (v - b.left >= width) break;
        while (si < lineSpans.length && lineSpans[si].end <= g.index) si++;
        const kind = si < lineSpans.length && lineSpans[si].start <= g.index ? lineSpans[si].kind : "plain";
        const selected = g.index >= from && g.index < to;
        const style: Style = { fg: TOKEN[kind], bg: selected ? C.select : bg, italic: kind === "comment" };
        if (v >= b.left) s.put(x0 + v, sy, tab ? " ".repeat(w) : g.text, style, r.x + r.w);
        v += w;
      }
      if (ghostHere && cur.col === text.length) drawGhost();
      if (to > text.length && v >= b.left) s.put(x0 + v, sy, " ", { bg: C.select }, r.x + r.w);
      if (here && this.focus === "editor" && !this.picker && vcol >= b.left) s.cursor = { x: Math.min(r.x + r.w - 1, x0 + vcol), y: sy };
      y++;
      if (here)
        for (const extra of ghost.slice(1)) {
          if (y >= h) break;
          this.editorRows.push(line);
          s.put(r.x + gutter, r.y + 1 + y, extra.replaceAll("\t", "    ").slice(b.left), { fg: C.faint, bg: C.bg, italic: true }, r.x + r.w);
          y++;
        }
    }
  }

  private putRow(x: number, y: number, row: Row, bg: number, maxX: number) {
    for (const seg of row) x = this.screen.put(x, y, seg.text, { bg, ...seg.style, ...(seg.style.bg === undefined ? { bg } : {}) }, maxX);
  }

  private drawChat(r: Rect) {
    const s = this.screen;
    const active = this.focus === "chat";
    s.fill(r.x, r.y, r.w, r.h, { bg: C.panel });
    this.title(r, this.agent ? `Chat · ${this.agent.backend.label}` : "Chat", active);
    const w = r.w - 3;

    const input = this.chat.lines.flatMap((l, li) => {
      const cells = wrap([{ text: l, style: { fg: C.text } }], w - 2);
      let used = 0;
      return cells.map((row, i) => {
        const text = row.map((x) => x.text).join("");
        const at = { row, line: li, from: used, to: used + text.length, last: i === cells.length - 1 };
        used += text.length;
        return at;
      });
    });
    const inputH = Math.min(input.length, Math.max(3, Math.floor(r.h / 3)));
    const curRow = Math.max(0, input.findIndex((x) => x.line === this.chat.cursor.line && this.chat.cursor.col >= x.from && (this.chat.cursor.col < x.to || x.last)));
    const top = Math.max(0, Math.min(curRow - inputH + 1, input.length - inputH));
    const sugg = active && !this.approval ? this.suggestions().slice(0, 7) : [];
    const boxY = r.y + r.h - inputH - 1;
    const logH = boxY - sugg.length - r.y - 2;

    const rows: Row[] = [];
    for (const e of this.entries) {
      const key = `${w}:${e.text.length}:${e.state}`;
      let c = this.rowCache.get(e);
      if (c?.key !== key) this.rowCache.set(e, (c = { key, rows: renderEntry(e, w) }));
      rows.push(...c.rows);
    }
    if (this.running) {
      const label = this.approval ? "Waiting for your approval" : this.thinkingTail ? "Thinking" : "Working";
      rows.push([{ text: `${label}… `, style: { fg: C.yellow } }, { text: "Esc to stop", style: { fg: C.faint } }]);
      if (this.thinkingTail) rows.push(...wrap([{ text: this.thinkingTail.replace(/\s+/g, " ").trim(), style: { fg: C.faint, italic: true } }], w).slice(-3));
    }
    if (this.approval && !active) rows.push([{ text: "Press Ctrl+L to review it", style: { fg: C.accent, bold: true } }]);
    this.chatScroll = Math.max(0, Math.min(this.chatScroll, rows.length - logH));
    const end = rows.length - this.chatScroll;
    rows.slice(Math.max(0, end - logH), end).forEach((row, i) => this.putRow(r.x + 1, r.y + 1 + i, row, C.panel, r.x + r.w - 1));

    sugg.forEach((g, i) => s.put(r.x + 1, boxY - 1 - sugg.length + i, fit(`${i ? "    " : "Tab "}${g.label}`, w), { fg: i ? C.muted : C.accent, bg: C.panel }));
    s.put(r.x + 1, boxY - 1, "─".repeat(w), { fg: active ? C.accent : C.border, bg: C.panel });
    if (!this.chat.text) s.put(r.x + 3, boxY, fit("Ask, or describe a change. @ adds a file", w - 2), { fg: C.faint, bg: C.panel });
    s.put(r.x + 1, boxY, "›", { fg: C.accent, bg: C.panel });
    input.slice(top, top + inputH).forEach((x, i) => this.putRow(r.x + 3, boxY + i, x.row, C.panel, r.x + r.w));
    if (active && !this.approval && !this.picker) {
      const c = input[curRow];
      const before = this.chat.lines[c.line].slice(c.from, this.chat.cursor.col);
      s.cursor = { x: Math.min(r.x + r.w - 1, r.x + 3 + textWidth(before)), y: boxY + curRow - top };
    }
  }

  private drawApproval(r: Rect) {
    const s = this.screen;
    const a = this.approval!;
    const q = a.req;
    s.fill(r.x, r.y, r.w, r.h, { bg: C.bg });
    const heading = q.kind === "edit" ? `Apply this change to ${q.path}?` : q.kind === "command" ? "Run this command?" : q.kind === "browser" ? "Allow this browser action?" : `Allow ${q.tool} from ${q.server}?`;
    s.fill(r.x, r.y, r.w, 1, { bg: C.raised });
    s.put(r.x + 1, r.y, fit(heading, r.w - 2), { fg: C.yellow, bg: C.raised, bold: true });
    const w = r.w - 2;
    const rows =
      q.kind === "edit"
        ? diffRows(diffLines(q.before, q.after), q.path, w)
        : (q.kind === "command" ? q.command : q.kind === "browser" ? q.action : q.args).split("\n").flatMap((l) => wrap([{ text: l, style: { fg: C.text } }], w));
    const h = r.h - 4;
    a.scroll = Math.max(0, Math.min(a.scroll, rows.length - h));
    rows.slice(a.scroll, a.scroll + h).forEach((row, i) => this.putRow(r.x + 1, r.y + 1 + i, row, C.bg, r.x + r.w - 1));
    const more = rows.length - a.scroll - h;
    if (more > 0) s.put(r.x + 1, r.y + r.h - 3, `↓ ${more} more lines`, { fg: C.yellow, bg: C.bg });
    const always = q.kind === "edit" ? "all edits this session" : q.kind === "command" ? "this exact command" : q.kind === "browser" ? `all actions on ${q.origin}` : "this tool";
    s.fill(r.x, r.y + r.h - 2, r.w, 2, { bg: C.raised });
    s.put(r.x + 1, r.y + r.h - 2, fit(`y yes   n no   r no, and say why   Esc stop`, w), { fg: C.text, bg: C.raised, bold: true });
    s.put(r.x + 1, r.y + r.h - 1, fit(`a always allow ${always}`, w), { fg: C.muted, bg: C.raised });
  }

  private drawStatus(y: number) {
    const s = this.screen;
    s.fill(0, y, s.w, 1, { bg: C.raised });
    const b = this.buf;
    const left = this.message || (b ? `${this.rel(b.path)}${b.dirty ? " ●" : ""}  Ln ${b.cursor.line + 1}, Col ${visualCol(b.lines[b.cursor.line], b.cursor.col) + 1}` : "Ctrl+P open   Ctrl+L chat   /help");
    const a = this.agent;
    const right = [
      this.index.status,
      this.cfg.autocomplete && (this.completer.target ? `autocomplete${this.completer.lastMs ? ` ${this.completer.lastMs}ms` : ""}` : "autocomplete off"),
      a?.lastSpeed && `${a.lastSpeed.toFixed(0)} tok/s`,
      a && `${Math.round(a.usedTokens / 1000)}k/${Math.round(a.window / 1000)}k`,
    ]
      .filter(Boolean)
      .join("  ·  ");
    const room = s.w - textWidth(left) - 4;
    s.put(1, y, fit(left, s.w - 2), { fg: this.message ? C.yellow : C.text, bg: C.raised });
    if (textWidth(right) <= room) s.put(s.w - textWidth(right) - 1, y, right, { fg: C.muted, bg: C.raised });
  }

  private drawPicker() {
    const s = this.screen;
    const p = this.picker!;
    const items = p.items(p.query);
    const w = Math.min(s.w - 4, 90);
    const x = Math.floor((s.w - w) / 2);
    const rows = p.free ? 0 : Math.min(14, s.h - 6);
    const y = p.live ? s.h - 4 : 2;
    s.fill(x, y, w, rows + 2, { bg: C.raised });
    s.put(x + 1, y, fit(p.title, w - 2), { fg: C.accent, bg: C.raised, bold: true });
    const end = s.put(x + 1, y + 1, `› ${p.query}`, { fg: C.text, bg: C.raised }, x + w - 1);
    s.cursor = { x: end, y: y + 1 };
    const top = Math.max(0, p.sel - rows + 1);
    items.slice(top, top + rows).forEach((it, i) => {
      const bg = top + i === p.sel ? C.select : C.raised;
      s.fill(x, y + 2 + i, w, 1, { bg });
      s.put(x + 1, y + 2 + i, fit(it.label, w - 2), { fg: C.text, bg });
    });
    if (rows && !items.length) s.put(x + 1, y + 2, "No matches", { fg: C.muted, bg: C.raised });
  }
}
