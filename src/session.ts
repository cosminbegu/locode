import type { ChildProcess } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir, totalmem } from "node:os";
import { basename, dirname, join, relative, sep } from "node:path";
import { Agent, type AgentEvents } from "./agent.ts";
import { ActivityLog } from "./activity.ts";
import { Browser, findInPage, foundView, type Page, pageView, SNAPSHOT, type Tabs } from "./browser.ts";
import { suggestCheck } from "./check.ts";
import { type Checkpoint, Checkpoints } from "./checkpoints.ts";
import { compare, type CompareRun, type Contestant, READ_ONLY, type Task } from "./compare.ts";
import { type Download, downloadModel, type ModelFile, modelFiles, searchModels } from "./downloads.ts";
import { decodeText } from "./buffer.ts";
import { cleanCompletion, type CompletionInput, planCompletion } from "./complete.ts";
import { cacheDir, type Config, configPath, type Role, saveConfig } from "./config.ts";
import { formatDuration } from "./format.ts";
import { type Change, Git, type GitView } from "./git.ts";
import { type Captcha, CAPTCHAS, patience, numbered, READ_PAGE, readPageSpec, CHROME, CHROME_HELP, chromeCommand, chromeWithProfile, closeGently, openToSignIn, profileFor, profileInUse, chromeInstalled, chromeKind, describeChrome, hasChrome, installChrome, SELENIUMBASE } from "./chrome.ts";
import { McpHub, parseServers, type ServerConfig, type ServerEntry, type ServerInfo } from "./mcp.ts";
import { type Command, expandCommand, findPlugins, installPlugin, loadPlugins, type Plugin, projectCommands, readSkill, removePlugin } from "./plugins.ts";
import { isDocument, readDocument } from "./documents.ts";
import { type FindOptions, type FindResult, find, replaceIn } from "./find.ts";
import { addUsage, monthUsage, noUsage, recordUsage, type Usage } from "./usage.ts";
import { type Backend, chat, type FimTarget, infill, meter, type Message, probe, type ToolCall } from "./llm.ts";
import type { Kept, Target } from "./parallel.ts";
import { CodeIndex, listAll, listEmptyFolders } from "./search.ts";
import { checkProfile, keyOf, type Profile, profileKey, type Score } from "./profiles.ts";
import { certain, CodeHelp, type Place, type Problem } from "./lsp.ts";
import { memoryText, readMemory, REMEMBER, remember, writeMemory } from "./memory.ts";
import { type Done, doubts, isWeb, summary } from "./proof.ts";
import { sandboxAvailable } from "./sandbox.ts";
import { outsideScope, parseScope } from "./scope.ts";
import { assertReachable, connect, isPrivate, network, serviceBackends } from "./services.ts";
import { findGgufs, Servers } from "./servers.ts";
import { type ConversationInfo, Conversations, googleDriveFolders, repair } from "./store.ts";
import { defaultResult, deleteWebTask, recordedPages, resultRequest, runPython, script, stableSelector, type WebRecord, type WebStep, webTaskPath, webTasks, writeWebTask } from "./webtasks.ts";
import { DeadEnd, type Approval, approvalKey, approvalText, clip, resolveInside, runShell, type ToolContext } from "./tools.ts";

const PLAN_REQUEST = `

Before you change anything: look at the project with your tools, then reply with a plan and stop. Start the reply with a line that says "Plan:", then list the steps as a short numbered list that names the files you will change. You cannot change files or run commands yet. If I only asked a question, answer it instead and write no plan.`;
const UNATTENDED = "You work unattended. Nobody can answer questions or confirm steps, so never ask. Decide yourself, carry the task out to the end, and check the result. If one way fails, try another. If something is refused, go on without it. Finish with a short report of what you did, what you found and what is still open.";
const CODE_TOOLS = [
  { name: "find_definition", description: "Find where a function, class or variable is defined. More exact than searching for text.", parameters: { type: "object", properties: { name: { type: "string" }, path: { type: "string", description: "A file that uses the name" }, line: { type: "integer" } }, required: ["name"] } },
  { name: "find_uses", description: "Find every place that uses a function, class or variable. Do this before you rename or change one.", parameters: { type: "object", properties: { name: { type: "string" }, path: { type: "string", description: "A file that defines or uses the name" }, line: { type: "integer" } }, required: ["name"] } },
  { name: "list_errors", description: "List the mistakes that code analysis finds in one file, or in the whole project without a path.", parameters: { type: "object", properties: { path: { type: "string" } }, required: [] } },
];
const isPlan = (text: string) => /^[\s#*_>-]*plan\b/im.test(text);

export type Entry = { id: number; kind: "user" | "assistant" | "tool" | "notice" | "error"; text: string; detail?: string; state?: "running" | "ok" | "failed"; attached?: string[] };
export type Attachment = { name: string; text?: string; image?: string };
export type Status = {
  root: string;
  model: string;
  /** Name of the online service that receives the conversation, or empty for a local model. */
  online: string;
  running: "" | "working" | "thinking" | "approval";
  thinkingText: string;
  /** Milliseconds spent on the current request, without time spent waiting for approval. */
  workedMs: number;
  thinking: boolean;
  allowAll: boolean;
  autocomplete: boolean;
  semantic: boolean;
  vision: boolean;
  needsSetup: boolean;
  index: string;
  speed: number;
  used: number;
  window: number;
  canUndo: boolean;
  /** When the last copy went to the backup folder, or what went wrong. */
  backup: string;
  /** Name of the user's instructions in use. */
  prompt: string;
  offline: boolean;
  planFirst: boolean;
  /** What online models used in this conversation. */
  usage: Usage;
};
export type Extensions = { commands: { name: string; description: string }[]; servers: ServerInfo[]; plugins: { name: string; description: string; version: string; enabled: boolean; summary: string; problem: string }[] };
export type SettingsView = Pick<Config, "contextLimit" | "maxSteps" | "autoCompact" | "autocomplete" | "backupDir" | "chatUrls" | "modelDirs" | "prompts" | "activePrompt" | "browserAuto" | "commandAuto" | "unattended" | "sandbox" | "notify" | "checkUpdates" | "roles" | "tests"> & { usage: { key: string; usage: Usage }[];  sandboxAvailable: boolean; project: { commands: boolean; check: string; checkOn: boolean; scope: string; rules: number; signIns: boolean; hasSignIns: boolean; memory: string }; googleDrive: string[]; conversationsDir: string; services: { name: string; url: string; models: string[]; hasKey: boolean }[]; profiles: Record<string, Profile>; current: string };
export type SessionEvent =
  | { type: "entry"; entry: Entry }
  | { type: "entries"; entries: Entry[] }
  | { type: "status"; status: Status }
  | { type: "files"; files: string[]; others: string[]; emptyFolders: string[] }
  | { type: "written"; path: string; text: string | null }
  | { type: "disk" }
  | { type: "problems"; path: string; problems: Problem[] }
  | { type: "git"; repo: boolean; branch: string; changes: number }
  | { type: "compare"; runs: CompareRun[]; active: boolean; judged: string; tasks: Task[] | null }
  | { type: "download"; download: Download }
  | { type: "extensions"; extensions: Extensions }
  | { type: "approval"; id: number; request: Approval; /** Systems the request names that are not in the scope. */ outside: string[] }
  | { type: "approvalDone" };
export type ModelChoice = { id: string; label: string; detail: string; active: boolean; key: string; online: boolean; /** Size of a model that must be loaded first. */ gb: number; score?: Score };
export type OpenEditor = { path: string; line: number; lineText: string } | null;

/** Models often wrap code in extra marks even when asked not to. */
export function cleanEdit(reply: string, old: string): string {
  let t = reply.replace(/<think>[\s\S]*?<\/think>/g, "").replace(/\r\n/g, "\n");
  t = t.match(/<change>\n?([\s\S]*?)\n?<\/change>/)?.[1] ?? t;
  const fence = t.match(/^\s*```[^\n]*\n([\s\S]*?)\n?```\s*$/) ?? (/```/.test(old) ? null : t.match(/```[^\n]*\n([\s\S]*?)\n?```/));
  t = (fence ? fence[1] : t).replace(/^\n+|\s+$/g, "");
  // Some models drop the indentation of the first line only.
  const indent = old.match(/^[ \t]*/)![0];
  const [first, ...rest] = t.split("\n");
  if (indent && first && !/^\s/.test(first) && (!rest.some((l) => l.trim()) || rest.some((l) => l.startsWith(indent)))) t = indent + t;
  return t;
}

const newConversation = () => ({ id: randomUUID() as string, title: "", created: Date.now(), updated: Date.now() });

/** One open project: conversation, model servers, index and file access, with no interface of its own. */
export class Session {
  readonly root: string;
  private cfg: Config;
  private emit: (e: SessionEvent) => void;
  private servers: Servers;
  private index: CodeIndex;
  private browser: Browser;
  private agent: Agent | null = null;
  private fim: FimTarget | null = null;
  private entries: Entry[] = [];
  private restored: Message[] | null = null;
  private nextId = 1;
  private running: AbortController | null = null;
  private thinkingText = "";
  private workedMs = 0;
  private workingSince = 0;
  private approval: { id: number; request: Approval; outside: string[]; resolve: (v: { ok: boolean; reason?: string }) => void } | null = null;
  private allowed = new Set<string>();
  private allowAll = false;
  /** Unattended for as long as this session lasts. */
  private once = false;
  /** Choices for this project that stay on this computer. */
  private choices: { allowAll?: boolean; imported?: boolean; allowedServers?: string[]; serviceModel?: string; planFirst?: boolean; check?: string; checkOff?: boolean; checkAllowed?: string; /** Commands run without asking in this project. */ commands?: boolean; /** Chrome keeps its sign-ins for this project. */ signIns?: boolean; /** The local model that was last started from here. */ gguf?: string } = {};
  private store: Conversations;
  private conversation = newConversation();
  private backupState = "";
  private backupPending = false;
  private storeProblem = "";
  private hub: McpHub;
  private chromeSetup: { stop: AbortController; done: Promise<void> } | null = null;
  private chromeProblem = "";
  /** Counts the answers of the model, and notes in which one the page in Chrome changed. */
  private step = 0;
  private pageChanged = -1;
  /** The check for humans that stopped the model during this request. */
  private blocked: { why: string; url: string } | null = null;
  /** What was really done during this request, and every file changed in this conversation. */
  private done: Done[] = [];
  private touched = new Set<string>();
  private oldChat = false;
  /** The steps in Chrome that can be saved and repeated, and the files that came out of them. */
  private web: WebRecord = { request: "", steps: [], files: [] };
  private webFresh = true;
  private signingIn: ChildProcess | null = null;
  private plugins: Plugin[] = [];
  private commands: Command[] = [];
  private projectServers = "";
  private undoSteps: Map<string, { before: string | null; after: string }>[] = [];
  private shellNotes: string[] = [];
  private code: CodeHelp;
  private points: Checkpoints;
  private pointsProblem = "";
  private repo: Git;
  private activity: ActivityLog;
  private usage = noUsage();
  private quick: AbortController | null = null;
  private finding: AbortController | null = null;
  /** How the action being carried out was allowed. */
  private permission = "";
  private unsaved = new Map<string, string>();
  private files: string[] = [];
  private helpersChecked = false;
  private fimRequest: AbortController | null = null;
  private fimRetryAt = 0;
  private statusTimer: NodeJS.Timeout | null = null;
  private entryTimers = new Map<number, NodeJS.Timeout>();
  private closed = false;

  constructor(root: string, cfg: Config, emit: (e: SessionEvent) => void, tabs: Tabs | null = null) {
    this.root = root;
    this.cfg = { ...cfg };
    this.emit = (e) => this.closed || emit(e);
    this.servers = new Servers(this.cfg);
    this.browser = new Browser(cfg.headlessBrowser, tabs);
    this.index = new CodeIndex(root, join(cacheDir(root), "index.db"));
    this.index.onStatus = () => this.status();
    this.store = new Conversations(root);
    this.hub = new McpHub(() => this.extensionsChanged());
    this.points = new Checkpoints(root, cacheDir(root));
    this.repo = new Git(root);
    this.activity = new ActivityLog(root);
    this.code = new CodeHelp(root, (p) => this.current(join(root, p)), (path, problems) => this.emit({ type: "problems", path, problems }));
    network.offline = this.browser.localOnly = this.cfg.offline;
    meter.onUsage = (b, tokensIn, tokensOut) => {
      if (this.closed || b.kind !== "openai" || isPrivate(b.url)) return;
      const price = this.cfg.profiles[keyOf(b)]?.price ?? b.price;
      this.usage = addUsage(this.usage, tokensIn, tokensOut, price);
      recordUsage(keyOf(b), tokensIn, tokensOut, price);
      this.status();
    };
  }

  async start() {
    this.restore();
    this.emit({ type: "entries", entries: this.entries });
    this.loadExtensions();
    await this.refreshFiles();
    this.status();
    const [backends] = await Promise.all([this.servers.backends(), this.startHelpers()]);
    const chosen = this.serviceModel(this.choices.serviceModel);
    if (chosen ?? backends[0]) this.useBackend(chosen ?? backends[0]);
    this.status();
  }

  private async startHelpers() {
    const [fim, emb] = await Promise.all([this.cfg.autocomplete ? this.servers.helper("autocomplete") : null, this.servers.helper("embedding")]);
    if (this.closed) return this.servers.stop();
    this.fim = fim;
    this.index.target = emb;
    this.helpersChecked = true;
    this.status();
    void this.index.update(this.files);
  }

  close() {
    if (this.closed) return;
    this.running?.abort();
    this.answer(false);
    this.fimRequest?.abort();
    this.quick?.abort();
    this.downloading?.abort();
    this.chromeSetup?.stop.abort();
    this.save();
    if (this.backupPending) this.backupNow();
    this.closed = true;
    if (this.signingIn) void closeGently(this.signingIn);
    this.code.close();
    this.hub.close();
    this.browser.close();
    this.servers.stop();
  }

  // ---- events ----

  private status() {
    this.statusTimer ??= setTimeout(() => {
      this.statusTimer = null;
      const a = this.agent;
      this.emit({
        type: "status",
        status: {
          root: this.root,
          model: a?.backend.label ?? "",
          online: a?.backend.kind === "openai" && !isPrivate(a.backend.url) ? (a.backend.service ?? "") : "",
          running: !this.running ? "" : this.approval ? "approval" : this.thinkingText ? "thinking" : "working",
          thinkingText: this.thinkingText,
          workedMs: this.worked(),
          thinking: this.profile().thinking ?? this.cfg.thinking,
          allowAll: this.allowAll,
          autocomplete: !!this.fim,
          semantic: !!this.index.target,
          vision: !!a?.backend.vision,
          needsSetup: this.cfg.startHelpers && this.helpersChecked && ((this.cfg.autocomplete && !this.fim) || !this.index.target),
          index: this.index.status,
          speed: a?.lastSpeed ?? 0,
          used: a?.usedTokens ?? 0,
          window: a?.window ?? 0,
          canUndo: this.undoSteps.length > 0,
          backup: this.backupState,
          prompt: this.prompt()?.name ?? "",
          offline: this.cfg.offline,
          planFirst: !!this.choices.planFirst,
          usage: this.usage,
        },
      });
    }, 50);
  }

  private profile(b = this.agent?.backend): Profile {
    return (b && this.cfg.profiles[keyOf(b)]) || {};
  }

  private prompt(profile = this.profile()) {
    return this.cfg.prompts.find((p) => p.name === (profile.prompt ?? this.cfg.activePrompt));
  }

  /** Applies the general settings and then what is set for this model. */
  private configure(agent: Agent) {
    const p = this.profile(agent.backend);
    Object.assign(agent, { contextLimit: p.context ?? this.cfg.contextLimit, maxSteps: this.cfg.maxSteps, unattended: this.allowAll, autoCompact: this.cfg.autoCompact, thinking: p.thinking ?? this.cfg.thinking, temperature: p.temperature });
  }

  saveProfile(key: string, patch: Record<string, unknown>) {
    if (!/^[^|]{1,40}\|.{1,300}$/.test(key)) throw new Error("Choose a model first.");
    const next = checkProfile(patch);
    const { [key]: _, ...others } = this.cfg.profiles;
    this.cfg.profiles = Object.keys(next).length ? { ...others, [key]: next } : others;
    saveConfig({ profiles: this.cfg.profiles });
    if (this.agent) this.configure(this.agent);
    this.status();
  }

  /** Changes the instructions where they are set: for this model if it has its own, otherwise for all. */
  async usePrompt(name: string) {
    const p = this.profile();
    if (this.agent && p.prompt !== undefined) return this.saveProfile(keyOf(this.agent.backend), { ...p, prompt: name });
    await this.changeSettings({ activePrompt: name });
  }

  private begin(): AbortController {
    this.workedMs = 0;
    this.workingSince = Date.now();
    return (this.running = new AbortController());
  }

  private worked(): number {
    return this.workedMs + (this.workingSince ? Date.now() - this.workingSince : 0);
  }

  private add(kind: Entry["kind"], text: string, state?: Entry["state"]): Entry {
    const entry: Entry = { id: this.nextId++, kind, text, state };
    this.entries.push(entry);
    this.emit({ type: "entry", entry });
    return entry;
  }

  /** Streaming text arrives per token, so updates are grouped. */
  private changed(entry: Entry) {
    if (this.entryTimers.has(entry.id)) return;
    this.entryTimers.set(
      entry.id,
      setTimeout(() => {
        this.entryTimers.delete(entry.id);
        this.emit({ type: "entry", entry });
      }, 40),
    );
  }

  private get settingsFile() {
    return join(cacheDir(this.root), "settings.json");
  }

  private saveChoices() {
    writeFileSync(this.settingsFile, JSON.stringify(this.choices), { mode: 0o600 });
  }

  /** Called after every step, so a crash loses at most the reply being written. */
  private save() {
    if (!this.entries.some((e) => e.kind === "user" || e.kind === "assistant")) return;
    const messages = this.agent && !this.restored ? this.agent.messages.slice(1) : (this.restored ?? []);
    this.conversation.title ||= this.titleFrom(this.entries);
    this.conversation.updated = Date.now();
    try {
      this.store.save({ version: 1, ...this.conversation, root: this.root, entries: this.entries.slice(-3000), messages, usage: this.usage });
      this.storeProblem = "";
      this.backupPending = !!this.cfg.backupDir;
    } catch (e) {
      if (!this.storeProblem) this.add("error", `This conversation could not be saved: ${(e as Error).message}`);
      this.storeProblem = (e as Error).message;
    }
  }

  private titleFrom(entries: Entry[]): string {
    const first = entries.find((e) => e.kind === "user");
    return (first?.text || first?.attached?.join(", ") || "Conversation").replace(/\s+/g, " ").slice(0, 80);
  }

  private backupNow() {
    if (!this.cfg.backupDir) return void (this.backupState = "");
    try {
      this.store.backup(this.cfg.backupDir, this.conversation.id);
      this.backupPending = false;
      this.backupState = `Last copied at ${new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}`;
    } catch (e) {
      this.backupState = `Not copied: ${(e as Error).message}`;
    }
    this.status();
  }

  private restore() {
    try {
      this.choices = JSON.parse(readFileSync(this.settingsFile, "utf8"));
    } catch {}
    this.allowAll = this.once || (this.choices.allowAll ?? this.cfg.unattended);
    try {
      if (!this.choices.imported) this.importOld();
      const [last] = this.store.list();
      if (last) this.show(last.id);
    } catch (e) {
      this.add("error", `Earlier conversations could not be opened: ${(e as Error).message}`);
    }
  }

  /** Up to version 0.2 the only conversation was kept in the cache folder. */
  private importOld() {
    const old = join(cacheDir(this.root), "session.json");
    if (existsSync(old)) {
      const s = JSON.parse(readFileSync(old, "utf8"));
      const at = statSync(old).mtimeMs;
      if (s.messages?.length) this.store.save({ version: 1, id: randomUUID(), title: this.titleFrom(s.entries), created: at, updated: at, root: this.root, entries: s.entries, messages: repair(s.messages) });
    }
    this.choices.imported = true;
    this.saveChoices();
  }

  private show(id: string) {
    const c = this.store.load(id);
    this.conversation = { id: c.id, title: c.title, created: c.created, updated: c.updated };
    this.entries = c.entries.map((e) => ({ ...e, id: this.nextId++, ...(e.state === "running" ? { state: "failed" as const } : {}) }));
    this.restored = c.messages;
    this.oldChat = true;
    this.touched.clear();
    this.usage = c.usage ?? noUsage();
    this.undoSteps = [];
    this.shellNotes = [];
    if (this.agent) {
      this.agent.reset();
      this.useBackend(this.agent.backend);
    }
  }

  // ---- conversations ----

  conversations(): (ConversationInfo & { current: boolean })[] {
    return this.store.list().map((c) => ({ ...c, current: c.id === this.conversation.id }));
  }

  openConversation(id: string) {
    if (this.running) throw new Error("Wait until the model has finished, or press Stop.");
    if (id === this.conversation.id) return;
    this.show(id);
    this.emit({ type: "entries", entries: this.entries });
    this.status();
  }

  deleteConversation(id: string) {
    if (this.running) throw new Error("Wait until the model has finished, or press Stop.");
    this.store.remove(id);
    if (id === this.conversation.id) this.newChat();
  }

  restoreBackup(): number {
    if (!this.cfg.backupDir) throw new Error("Choose a backup folder first.");
    return this.store.restore(this.cfg.backupDir);
  }

  async compact(focus = "") {
    if (this.running) return;
    if (!this.agent || this.agent.messages.length < 3) {
      this.add("notice", this.agent ? "There is nothing to compact yet." : "No chat model is running, so the conversation cannot be compacted.");
      return;
    }
    const agent = this.agent;
    await this.task("Compact the conversation", async (entry, signal) => {
      agent.summarizer = await this.forRole("summary");
      entry.detail = await agent.summarize(signal, focus);
      entry.text = "Conversation compacted. The model now works from this summary";
    });
    this.save();
    this.backupSoon();
  }

  /** A slow cloud folder must not hold up the chat, so the copy waits until the reply is finished. */
  private backupSoon() {
    if (this.backupPending) setTimeout(() => !this.closed && this.backupPending && this.backupNow(), 200);
  }

  // ---- settings ----

  settings(): SettingsView {
    const { contextLimit, maxSteps, autoCompact, autocomplete, backupDir, chatUrls, modelDirs, prompts, activePrompt, browserAuto, commandAuto, unattended, sandbox, notify, checkUpdates, roles, tests } = this.cfg;
    return { contextLimit, maxSteps, autoCompact, autocomplete, backupDir, chatUrls, modelDirs, prompts, activePrompt, browserAuto, commandAuto, unattended, sandbox, notify, checkUpdates, roles, tests, usage: monthUsage(), sandboxAvailable, project: { commands: !!this.choices.commands, check: this.choices.check ?? suggestCheck(this.root), checkOn: !this.choices.checkOff, scope: this.scopeText(), rules: parseScope(this.scopeText()).rules.length, signIns: !!this.choices.signIns, hasSignIns: existsSync(profileFor(this.root)), memory: readMemory(this.root) }, googleDrive: googleDriveFolders(), conversationsDir: join(this.root, ".locode", "conversations"), // The keys stay out of the window.
      services: this.cfg.services.map((s) => ({ name: s.name, url: s.url, models: s.models.map((m) => m.id), hasKey: !!s.key })), profiles: this.cfg.profiles, current: this.agent ? keyOf(this.agent.backend) : "" };
  }

  async changeSettings(patch: Record<string, unknown>) {
    const next: Partial<Config> = {};
    const urls = (v: unknown) =>
      (v as unknown[]).map(String).map((u) => {
        if (!/^https?:\/\/[^\s/]+/.test(u)) throw new Error(`${u} is not a web address. Example: http://127.0.0.1:8080`);
        return u.replace(/\/+$/, "");
      });
    const number = (v: unknown, low: number, high: number, name: string) => {
      const n = Math.round(Number(v));
      if (!(n >= low && n <= high)) throw new Error(`${name} must be between ${low} and ${high}.`);
      return n;
    };
    if ("contextLimit" in patch) next.contextLimit = number(patch.contextLimit, 4096, 2_000_000, "The context limit");
    if ("maxSteps" in patch) next.maxSteps = number(patch.maxSteps, 1, 1000, "The step limit");
    if ("autoCompact" in patch) next.autoCompact = patch.autoCompact === true;
    if ("checkUpdates" in patch) next.checkUpdates = patch.checkUpdates === true;
    if ("roles" in patch) next.roles = Object.fromEntries((["plan", "edit", "summary"] as const).flatMap((r) => ((patch.roles as any)?.[r] ? [[r, String((patch.roles as any)[r])]] : [])));
    if ("tests" in patch) {
      next.tests = (patch.tests as any[]).slice(0, 50).map((t, i) => ({ name: String(t.name).trim() || `Task ${i + 1}`, prompt: String(t.prompt), expect: String(t.expect ?? "") }));
      for (const t of next.tests) {
        if (!t.prompt.trim()) throw new Error(`Write a prompt for "${t.name}".`);
        for (const l of t.expect.split("\n")) {
          const re = l.trim().match(/^\/(.+)\/([ims]*)$/);
          try {
            if (re) new RegExp(re[1], re[2]);
          } catch {
            throw new Error(`${l.trim()} is not a valid regular expression.`);
          }
        }
      }
    }
    if ("notify" in patch) next.notify = patch.notify === true;
    if ("autocomplete" in patch) next.autocomplete = patch.autocomplete === true;
    if ("chatUrls" in patch) next.chatUrls = urls(patch.chatUrls);
    if ("modelDirs" in patch) next.modelDirs = (patch.modelDirs as unknown[]).map(String);
    if ("prompts" in patch) {
      next.prompts = (patch.prompts as any[]).map((p) => ({ name: String(p.name).trim(), text: String(p.text) }));
      if (next.prompts.some((p) => !p.name)) throw new Error("Give the instructions a name.");
      if (new Set(next.prompts.map((p) => p.name)).size < next.prompts.length) throw new Error("There are already instructions with this name.");
      if (next.prompts.some((p) => p.text.length > 12_000)) throw new Error("Keep instructions under 12,000 characters, because they take up context in every request.");
    }
    if (next.prompts) {
      // Profiles follow renamed instructions, and let go of deleted ones.
      const [old, now] = [this.cfg.prompts, next.prompts];
      const renamed = (name: string) => (now.some((p) => p.name === name) ? name : old.length === now.length ? now[old.findIndex((p) => p.name === name)]?.name : undefined);
      next.profiles = Object.fromEntries(
        Object.entries(this.cfg.profiles)
          .map(([k, { prompt, ...rest }]): [string, Profile] => {
            const name = prompt && renamed(prompt);
            return [k, prompt === "" ? { ...rest, prompt } : name ? { ...rest, prompt: name } : rest];
          })
          .filter(([, p]) => Object.keys(p).length),
      );
    }
    const oneOf = <T extends string>(v: unknown, list: readonly T[]) => {
      if (!list.includes(v as T)) throw new Error("This choice is not available.");
      return v as T;
    };
    if ("unattended" in patch) next.unattended = patch.unattended === true;
    if ("unattended" in patch) this.allowAll = this.once || (this.choices.allowAll ?? patch.unattended === true);
    if ("commandAuto" in patch) next.commandAuto = oneOf(patch.commandAuto, ["ask", "all"] as const);
    if ("browserAuto" in patch) next.browserAuto = oneOf(patch.browserAuto, ["ask", "open", "all"] as const);
    if ("sandbox" in patch) next.sandbox = oneOf(patch.sandbox, ["off", "files", "local"] as const);
    if ("activePrompt" in patch) next.activePrompt = String(patch.activePrompt);
    if ("backupDir" in patch) {
      next.backupDir = String(patch.backupDir);
      if (next.backupDir && !existsSync(next.backupDir)) throw new Error("This folder does not exist.");
    }
    saveConfig(next);
    Object.assign(this.cfg, next);
    if (this.agent) this.configure(this.agent);
    if ("autocomplete" in next) this.fim = next.autocomplete ? await this.servers.helper("autocomplete") : null;
    if ("backupDir" in next) {
      this.backupState = "";
      if (next.backupDir) this.backupAll();
    }
    this.status();
  }

  private backupAll() {
    try {
      for (const c of this.store.list()) this.store.backup(this.cfg.backupDir, c.id);
      this.backupState = "All conversations were copied";
    } catch (e) {
      this.backupState = `Not copied: ${(e as Error).message}`;
    }
  }

  // ---- MCP servers, plugins and skills ----

  private serverHash(name: string, c: ServerConfig) {
    return createHash("sha256").update(JSON.stringify([name, c])).digest("hex").slice(0, 24);
  }

  /** Your own servers start by themselves. Ones from the project or a plugin wait until you switch them on. */
  loadExtensions() {
    this.plugins = loadPlugins();
    const on = this.plugins.filter((p) => !this.cfg.disabledPlugins.includes(p.name));
    this.commands = [...projectCommands(this.root), ...on.flatMap((p) => p.commands)];
    const servers: ServerEntry[] = Object.entries(this.cfg.mcpServers).map(([name, config]) => ({ id: `you:${name}`, name, source: "you", config, enabled: !this.cfg.disabledMcp.includes(name), cwd: this.root }));
    const guarded = (id: string, name: string, source: string, config: ServerConfig, vars?: Record<string, string>) =>
      servers.push({ id, name, source, config, vars, cwd: this.root, enabled: !!this.choices.allowedServers?.includes(this.serverHash(id, config)) });
    this.projectServers = this.readProjectServers();
    if (this.projectServers)
      try {
        for (const [name, c] of Object.entries(parseServers(JSON.parse(this.projectServers)))) guarded(`project:${name}`, name, "this project", c);
      } catch (e) {
        this.add("error", `.mcp.json could not be read: ${(e as Error).message}`);
      }
    for (const p of on) for (const [name, c] of Object.entries(p.servers)) guarded(`plugin:${p.name}:${name}`, name, `plugin ${p.name}`, c, { CLAUDE_PLUGIN_ROOT: p.dir });
    if (this.chromeOn()) {
      if (chromeInstalled()) servers.unshift({ id: CHROME, name: "Chrome", source: "locode", config: this.choices.signIns ? chromeWithProfile(profileFor(this.root)) : { command: chromeCommand(), args: [] }, enabled: true, cwd: this.root, builtin: true });
      else void this.setUpChrome();
    } else this.chromeSetup?.stop.abort();
    this.hub.sync(this.cfg.offline ? servers.map((s) => ({ ...s, enabled: false })) : servers);
  }

  private chromeOn() {
    return !this.cfg.offline && !this.cfg.disabledMcp.includes(`built-in ${CHROME}`) && !process.env.LOCODE_NO_SETUP;
  }

  /** Fetches SeleniumBase the first time. The rest of locode can be used meanwhile. */
  private setUpChrome() {
    if (this.chromeSetup || this.chromeProblem || this.closed) return;
    const stop = new AbortController();
    this.add("notice", "Getting Google Chrome ready for the model. This happens once and downloads SeleniumBase.");
    const done = installChrome(stop.signal)
      .then(() => this.add("notice", "Google Chrome is ready for the model."))
      .catch((e) => {
        if (stop.signal.aborted) return;
        this.chromeProblem = (e as Error).message;
        this.add("notice", `The model cannot use Google Chrome yet: ${this.chromeProblem} You can try again in Settings, under MCP servers.`);
      })
      .then(() => {
        this.chromeSetup = null;
        if (!this.closed) this.loadExtensions();
      });
    this.chromeSetup = { stop, done };
  }

  /** Waits until the model can use Chrome, or it is clear that it cannot. */
  async chromeReady() {
    while (this.chromeSetup) await this.chromeSetup.done;
    for (let i = 0; i < 600 && this.hub.info().some((s) => s.state === "starting"); i++) await new Promise((r) => setTimeout(r, 100));
  }

  private readProjectServers(): string {
    try {
      return readFileSync(resolveInside(this.root, ".mcp.json"), "utf8");
    } catch {
      return "";
    }
  }

  extensions(): Extensions {
    const count = (n: number, one: string) => (n ? [`${n} ${one}${n === 1 ? "" : "s"}`] : []);
    return {
      commands: this.commands.map(({ name, description }) => ({ name, description })),
      servers: [...(this.hub.info().some((s) => s.id === CHROME) ? [] : [this.chromeInfo()]), ...this.hub.info()],
      plugins: this.plugins.map((p) => ({
        name: p.name,
        description: p.description,
        version: p.version,
        enabled: !this.cfg.disabledPlugins.includes(p.name),
        problem: p.problem,
        summary: [
          ...count(p.commands.filter((c) => c.kind === "command").length, "command"),
          ...count(p.commands.filter((c) => c.kind === "skill").length, "skill"),
          ...count(Object.keys(p.servers).length, "MCP server"),
          ...(p.ignored.length ? [`${p.ignored.join(" and ")} not supported`] : []),
        ].join(", "),
      })),
    };
  }

  private chromeInfo(): ServerInfo {
    const on = this.chromeOn();
    return { id: CHROME, name: "Chrome", source: "locode", target: `SeleniumBase ${SELENIUMBASE}`, enabled: on, state: !on ? "off" : this.chromeProblem ? "failed" : "starting", error: on ? this.chromeProblem : "", tools: [], tokens: 0 };
  }

  private extensionsChanged() {
    this.emit({ type: "extensions", extensions: this.extensions() });
  }

  addServer(name: string, config: ServerConfig) {
    if (!/^[\w .-]{1,40}$/.test(name)) throw new Error("Use letters, numbers, spaces, dots or dashes in the name.");
    parseServers({ mcpServers: { [name]: config } });
    this.saveServers({ mcpServers: { ...this.cfg.mcpServers, [name]: config }, disabledMcp: this.cfg.disabledMcp.filter((n) => n !== name) });
  }

  private saveServers(next: Partial<Config>) {
    saveConfig(next);
    Object.assign(this.cfg, next);
    this.loadExtensions();
  }

  removeServer(id: string) {
    const { [id.replace(/^you:/, "")]: _, ...rest } = this.cfg.mcpServers;
    if (id.startsWith("you:")) this.saveServers({ mcpServers: rest });
  }

  switchServer(id: string, on: boolean) {
    if (id === CHROME) {
      const others = this.cfg.disabledMcp.filter((n) => n !== `built-in ${CHROME}`);
      if (on && this.cfg.offline) throw new Error("Offline is on. Switch it off to let the model use Chrome.");
      this.chromeProblem = "";
      return this.saveServers({ disabledMcp: on ? others : [...others, `built-in ${CHROME}`] });
    }
    if (id.startsWith("you:")) {
      const name = id.slice(4);
      const others = this.cfg.disabledMcp.filter((n) => n !== name);
      return this.saveServers({ disabledMcp: on ? others : [...others, name] });
    }
    const config = this.guardedConfig(id);
    if (!config) return;
    const hash = this.serverHash(id, config);
    const others = (this.choices.allowedServers ?? []).filter((h) => h !== hash);
    this.choices.allowedServers = on ? [...others, hash] : others;
    this.saveChoices();
    this.loadExtensions();
  }

  private guardedConfig(id: string): ServerConfig | undefined {
    if (id.startsWith("project:")) return this.projectServers ? parseServers(JSON.parse(this.projectServers))[id.slice(8)] : undefined;
    for (const p of this.plugins) for (const [name, c] of Object.entries(p.servers)) if (id === `plugin:${p.name}:${name}`) return c;
  }

  restartServer(id: string) {
    if (id === CHROME && !chromeInstalled()) {
      this.chromeProblem = "";
      return this.loadExtensions();
    }
    this.hub.restart(id);
  }

  findPlugins(source: string) {
    if (!existsSync(source)) assertReachable("https://github.com");
    return findPlugins(source);
  }

  async installPlugin(source: string, name: string) {
    if (!existsSync(source)) assertReachable("https://github.com");
    const p = await installPlugin(source, name);
    this.loadExtensions();
    return p.name;
  }

  removePlugin(name: string) {
    removePlugin(name);
    this.loadExtensions();
  }

  switchPlugin(name: string, on: boolean) {
    const others = this.cfg.disabledPlugins.filter((n) => n !== name);
    this.saveServers({ disabledPlugins: on ? others : [...others, name] });
  }

  /** Gives the agent the tools and skills that are available right now. */
  private equip(agent: Agent) {
    const skills = this.commands.filter((c) => c.modelMayUse).slice(0, 60);
    agent.extraTools = [
      REMEMBER,
      ...(this.files.some((f) => this.code.knows(f)) ? CODE_TOOLS : []),
      ...(this.hub.named(CHROME, "run_javascript") ? [readPageSpec] : []),
      ...this.hub.specs(),
      ...(skills.length ? [{ name: "use_skill", description: "Open a skill, which holds instructions for a kind of task. Set file to read another file of the skill.", parameters: { type: "object", properties: { name: { type: "string", enum: skills.map((s) => s.name) }, file: { type: "string" } }, required: ["name"] } }] : []),
    ];
    const own = this.prompt()?.text.trim();
    const about = skills.length ? `Skills you can open with use_skill. Open one before starting a task it covers:\n${skills.map((s) => `- ${s.name}: ${s.description}`).join("\n")}` : "";
    agent.setInstructions([own && `Instructions from the user, which apply to everything you do here:\n${own}`, this.aboutScope(), memoryText(this.root), about, this.hub.info().some((s) => s.id === CHROME && s.state === "ready") && CHROME_HELP, this.allowAll && UNATTENDED].filter(Boolean).join("\n\n"));
  }

  private external(name: string, args: Record<string, any>, signal: AbortSignal): Promise<string> | null {
    if (name === "use_skill") {
      const skill = this.commands.find((c) => c.modelMayUse && c.name === args.name);
      return skill ? (async () => readSkill(skill, args.file ? String(args.file) : undefined))() : Promise.reject(new Error(`There is no skill named ${args.name}.`));
    }
    if (name === "remember") return (async () => remember(this.root, String(args.note ?? ""), String(args.replaces ?? "")))();
    if (name === "find_definition" || name === "find_uses") return this.findCode(name, args);
    if (name === "list_errors") return this.listErrors(args.path ? String(args.path) : "");
    if (name === READ_PAGE) return this.stayOut(signal).then(async () => (args.find ? foundView(String(args.find), await this.chromeJs(findInPage(String(args.find)), signal)) : this.chromePage(signal, Number(args.part) || 1)));
    const at = this.hub.find(name);
    if (!at) return null;
    if (at.id === CHROME) return this.chrome(name, at.tool, args, signal);
    return (async () => {
      const verdict = await this.approve({ kind: "mcp", server: at.server, tool: at.tool, args: JSON.stringify(args, null, 2) });
      if (!verdict.ok) throw new Error(`The user did not allow this tool.${verdict.reason ? ` They said: ${verdict.reason}` : ""}`);
      return this.hub.call(name, args, signal);
    })();
  }

  // ---- code help ----

  /** Small models give lines and columns that are slightly off, so a name is enough. */
  private async findCode(tool: string, args: Record<string, any>): Promise<string> {
    const name = String(args.name ?? "").replace(/\(.*$/s, "").trim().split(/[.:#]+/).filter(Boolean).at(-1) ?? "";
    if (!/^[\p{L}_$][\p{L}\p{N}_$]*$/u.test(name)) throw new Error("Give the name of one function, class or variable.");
    const word = new RegExp(`(?<![\\p{L}\\p{N}_$])${name.replaceAll("$", "\\$")}(?![\\p{L}\\p{N}_$])`, "u");
    const given = args.path ? this.rel(resolveInside(this.root, String(args.path))) : "";
    let from: Place | null = null;
    // The line that defines the name is the surest place to ask about.
    const defines = new RegExp(`\\b(def|class|function|func|fn|const|let|var|type|interface|enum|struct|trait|impl)\\s+[*&]?${name.replaceAll("$", "\\$")}(?![\\p{L}\\p{N}_$])`, "u");
    for (const wanted of [defines, word]) {
      for (const path of given ? [given] : this.files) {
        if (from || !this.code.knows(path)) continue;
        const lines = (this.current(join(this.root, path)) ?? "").split("\n");
        const near = Math.max(0, (Number(args.line) || 1) - 1);
        const hits = lines.flatMap((l, i) => (l.length < 2000 && wanted.test(l) && !/^\s*(#|\/\/|\*)/.test(l) ? [i] : []));
        const at = hits.sort((a, b) => Math.abs(a - near) - Math.abs(b - near))[0];
        if (at === undefined) continue;
        const column = lines[at].search(word) + 1;
        from = { path, line: at + 1, column, endLine: at + 1, endColumn: column + name.length };
      }
    }
    if (!from) throw new Error(`${name} was not found${given ? ` in ${given}` : ""}.`);
    const found = tool === "find_uses" ? await this.code.uses(from.path, from.line, from.column, this.files) : await this.code.definition(from.path, from.line, from.column);
    if (!found.length) return `Nothing was found for ${name} at ${from.path}:${from.line}. Try search_text.`;
    const lines = found.slice(0, 80).map((p) => `${p.path}:${p.line}: ${p.outside ? "(in a library)" : (this.current(join(this.root, p.path))?.split("\n")[p.line - 1] ?? "").trim().slice(0, 200)}`);
    return `${tool === "find_uses" ? `${found.length} places use or define ${name}` : `${name} is defined here`}:\n${lines.join("\n")}${found.length > 80 ? "\n[More exist]" : ""}`;
  }

  private async listErrors(path: string): Promise<string> {
    const one = path && this.rel(resolveInside(this.root, path));
    if (one && !this.code.knows(one)) throw new Error(`There is no code help for ${one}.`);
    const { checked, found } = await this.codeErrors(one ? [one] : undefined);
    const errors = found.filter((p) => p.level === "error");
    const about = `${checked.length} ${checked.length === 1 ? "file was" : "files were"} checked`;
    return errors.length ? `${errors.length} errors, ${about}:\n${errors.slice(0, 60).map((p) => `${p.path}:${p.line}: ${p.text.split("\n")[0]}`).join("\n")}` : `No errors, ${about}.`;
  }

  codeErrors(paths = this.files.filter((f) => this.code.knows(f)).slice(0, 400)) {
    return this.code.problems(paths, 45_000);
  }
  codeShow(path: string) {
    return this.code.show(path);
  }
  codeHide(path: string) {
    this.code.hide(path);
  }
  codeAsk(what: string, path: string, line: number, column: number) {
    if (!this.code.knows(path)) return what === "hover" ? "" : [];
    return what === "hover" ? this.code.hover(path, line, column) : what === "uses" ? this.code.uses(path, line, column, this.files) : this.code.definition(path, line, column);
  }

  /** Brings the work of a parallel task into the project. */
  async keepChanges(work: (target: Target) => Promise<Kept>): Promise<Kept> {
    if (this.running) throw new Error("Wait until the model has finished, or press Stop.");
    await this.checkpoint("Before keeping a parallel task");
    const edits: (typeof this.undoSteps)[number] = new Map();
    const kept = await work({
      read: (path) => {
        const abs = resolveInside(this.root, path);
        const open = this.unsaved.get(abs);
        return open !== undefined ? Buffer.from(open) : existsSync(abs) ? readFileSync(abs) : null;
      },
      write: (path, data) => {
        const abs = resolveInside(this.root, path);
        const before = this.current(abs);
        if (data === null) {
          rmSync(abs, { force: true });
          this.unsaved.delete(abs);
          this.emit({ type: "written", path, text: null });
        } else if (data.includes(0)) {
          mkdirSync(dirname(abs), { recursive: true });
          writeFileSync(abs, data);
          return;
        } else this.put(abs, data.toString("utf8"));
        if (data) edits.set(abs, { before, after: data.toString("utf8") });
      },
    });
    if (edits.size) this.undoSteps.push(edits);
    if (kept.done.length) {
      this.add("notice", `Kept from a parallel task: ${kept.done.join(", ")}.`);
      this.shellNotes.push(`The user added changes from another task to: ${kept.done.join(", ")}.`);
    }
    this.save();
    this.status();
    await this.refreshFiles();
    return kept;
  }

  private async chrome(name: string, tool: string, given: Record<string, any>, signal: AbortSignal): Promise<string> {
    const args = numbered(given);
    // Several calls in one answer were written before the model saw the new page, where the numbers mean something else.
    if (this.pageChanged === this.step && JSON.stringify(args) !== JSON.stringify(given)) throw new Error("The page changed after your previous action, so this number may now be another element. Use the numbers from the latest result.");
    if (args.url && !/^(https?:\/\/|about:blank$)/i.test(String(args.url))) args.url = /^[\w.-]+(:\d+)?(\/|$)/.test(String(args.url)) ? `${/^(localhost|127\.)/.test(String(args.url)) ? "http" : "https"}://${args.url}` : "";
    if (given.url && !args.url) throw new Error("Only http and https addresses can be opened.");
    if (tool === "start_browser") {
      if (args.headless === undefined && this.cfg.headlessBrowser) args.headless = true;
      if (!hasChrome() && !args.browser_executable_path) args.use_chromium = true;
      await this.freeProfile(signal);
    }
    const kind = chromeKind(tool);
    if (kind === "acts" || (args.url && args.url !== "about:blank")) {
      const url = args.url || (JSON.parse(await this.hub.call(this.hub.named(CHROME, "get_page_info"), {}, signal)).url as string);
      const { origin } = new URL(url);
      const verdict = await this.approve({ kind: "browser", action: tool === "run_javascript" ? `Run this on ${origin}:\n${args.expression}` : `${describeChrome(tool, given)} ${args.text ? JSON.stringify(args.text) : ""} on ${origin}`, origin, opens: kind === "opens", ...(tool === "run_javascript" ? { code: String(args.expression) } : {}) });
      if (!verdict.ok) throw new Error(`The user did not allow this.${verdict.reason ? ` They said: ${verdict.reason}` : ""}`);
    }
    if (!["start_browser", "open_url", "manage_history", "manage_tabs", "close_browser"].includes(tool)) await this.stayOut(signal);
    if (tool === "solve_captcha") return this.passCaptcha(name, signal);
    const tabs = tool === "click_element" ? await this.chromeTabs(signal) : 0;
    const step = await this.webStep(tool, args, signal);
    const act = () => this.hub.call(name, args, tool === "start_browser" ? AbortSignal.any([signal, AbortSignal.timeout(patience.start)]) : signal);
    const out = await act().catch(async (e) => {
      signal.throwIfAborted();
      if (tool !== "start_browser" || !/abort|time/i.test(`${e}`)) throw e;
      await this.hub.revive(CHROME);
      return act().catch(() => {
        throw new Error("Chrome did not start, also not on a second try.");
      });
    });
    // SeleniumBase reports its problems as ordinary text.
    if (/^Error( (in|starting|calling) |:)/.test(out)) throw new Error(out.replace(/^Error:? ?/, ""));
    if (step) this.recordStep(step);
    if ((tool === "start_browser" && !args.url) || !["start_browser", "open_url", "click_element", "type_text", "select_option", "manage_history", "manage_tabs"].includes(tool)) return out;
    if (tool !== "type_text" && tool !== "select_option") this.pageChanged = this.step;
    let moved = "";
    if (tool === "click_element") {
      await new Promise((r) => setTimeout(r, 300));
      if ((await this.chromeTabs(signal)) > tabs) moved = "\nThis opened a new tab, and you are in it now.";
      if (moved && step) step.newTab = true;
    }
    // SeleniumBase itself stays on the old tab, or on one that is gone.
    if (moved || args.action === "close_active_tab") await this.hub.call(this.hub.named(CHROME, "manage_tabs"), { action: "switch_to_newest_tab" }, signal).catch(() => {});
    const filled = tool === "type_text" || tool === "select_option";
    const view = await this.chromePage(signal, 1, filled).catch((e) => `The page could not be read: ${(e as Error).message}`);
    if (step && !filled) step.page = await this.chromeJs("document.body.innerText", signal).catch(() => "");
    return `${out.replace(/\[data-locode-id="(\d+)"\]/g, "$1")}${moved}\n\n${view}`;
  }

  /** SeleniumBase only says that it tried. This looks whether it worked, and tries again if nothing happened. */
  private async passCaptcha(name: string, signal: AbortSignal): Promise<string> {
    const look = async (): Promise<Captcha[]> => {
      // While the page changes, it cannot be read for a moment.
      for (let i = 0; ; i++) {
        signal.throwIfAborted();
        try {
          return JSON.parse(await this.chromeJs(CAPTCHAS, signal));
        } catch (e) {
          if (i >= 20) throw e;
          await new Promise((r) => setTimeout(r, 250));
        }
      }
    };
    const open = (all: Captcha[]) => all.find((c) => !c.solved);
    const view = () => this.chromePage(signal).catch((e) => `The page could not be read: ${(e as Error).message}`);
    const first = await look();
    if (!first.length) return `There is no known check for humans on this page, so nothing was done.\n\n${await view()}`;
    if (!open(first)) return `The check for humans is passed already.\n\n${await view()}`;
    const kind = open(first)!.kind;
    // The slider of DataDome is dragged with the real mouse, so it is not repeated.
    const most = kind === "DataDome" ? 1 : 3;
    let now = open(first);
    let tries = 0;
    let problem = "";
    while (now && !now.puzzle && tries < most) {
      tries++;
      const out = await this.hub.call(name, {}, signal);
      problem = /^Error/.test(out) ? ` SeleniumBase reported: ${out.slice(0, 300)}` : "";
      const until = Date.now() + patience.captcha;
      do {
        await new Promise((r) => setTimeout(r, 400));
        now = open(await look());
      } while (now && !now.puzzle && Date.now() < until);
    }
    this.pageChanged = this.step;
    if (!now) this.blocked = null;
    if (!now) this.recordStep({ tool: "solve_captcha", args: {} });
    if (!now) return `Passed the check for humans (${kind}) on try ${tries}.\n\n${await view()}`;
    const why = now.puzzle ? `${now.kind} shows a puzzle that only a person can solve` : `${now.kind} was not passed after ${tries} ${tries === 1 ? "try" : "tries"}`;
    this.blocked = { why, url: await this.chromeJs("location.href", signal).catch(() => "") };
    throw new Error(`Not passed: ${why}.${problem} ${this.allowAll ? "Go on without this page if you can. Otherwise stop, and report that the task is blocked by this check." : "Stop here, and ask the user to solve it in the Chrome window and then tell you to go on."}`);
  }

  /** Keeps the model from trying its luck on a page where it was stopped, until it leaves or the user solves the check. */
  private async stayOut(signal: AbortSignal) {
    if (!this.blocked) return;
    const now = await this.captchaNow(signal).catch(() => null);
    if (now?.passed) this.blocked = null;
    if (!now || now.passed || now.url !== this.blocked?.url) return;
    throw new DeadEnd(`This page stays blocked, because ${this.blocked.why}. It is NOT passed. Nothing else works on this page. Open another page if that helps the task. Otherwise finish now, and report that the check for humans was not passed.`);
  }

  private async captchaNow(signal: AbortSignal) {
    const all: Captcha[] = JSON.parse(await this.chromeJs(CAPTCHAS, signal));
    const url = await this.chromeJs("location.href", signal);
    return { url, passed: url === this.blocked?.url && all.every((c) => c.solved) };
  }

  /** Small models like to report success, so locode looks for itself at the end. */
  private async reportBlocked() {
    const b = this.blocked;
    if (!b) return;
    // The user may have solved it in the window meanwhile.
    const now = await this.captchaNow(AbortSignal.timeout(5000)).catch(() => null);
    this.blocked = null;
    if (now?.passed) return;
    this.add("error", `Blocked by a check for humans: ${b.why}. locode looked at the page itself, so this holds even if the answer above says otherwise.${this.once ? "" : " If Chrome is still open, you can solve it there and then ask the model to go on."}`);
  }

  private async chromeJs(expression: string, signal: AbortSignal): Promise<string> {
    const out = await this.hub.call(this.hub.named(CHROME, "run_javascript"), { expression }, signal);
    if (/^Error in /.test(out)) throw new Error(out.replace(/^Error in /, ""));
    return out;
  }

  private async chromeTabs(signal: AbortSignal): Promise<number> {
    const list = await this.hub.call(this.hub.named(CHROME, "manage_tabs"), { action: "list_tabs" }, signal).catch(() => "");
    return list.match(/"index":/g)?.length ?? 0;
  }

  /** What the page in Chrome shows now, or only its fields and buttons. */
  private async chromePage(signal: AbortSignal, part = 1, brief = false): Promise<string> {
    const js = (expression: string) => this.chromeJs(expression, signal);
    await new Promise((r) => setTimeout(r, 400));
    for (let i = 0; i < 80 && !/complete/.test(await js("document.readyState").catch(() => "")); i++) await new Promise((r) => setTimeout(r, 100));
    signal.throwIfAborted();
    const page = JSON.parse(await js(`JSON.stringify(${SNAPSHOT})`)) as Page;
    return brief ? `Elements:\n${page.items.join("\n")}` : pageView(page, part, READ_PAGE) + (await this.captchaNote(signal));
  }

  private async captchaNote(signal: AbortSignal): Promise<string> {
    const all: Captcha[] = await this.chromeJs(CAPTCHAS, signal).then(JSON.parse).catch(() => []);
    const c = all.find((x) => !x.solved);
    return !c ? "" : c.puzzle ? `\n\nThis page has a check for humans (${c.kind}) that is NOT passed. It shows a puzzle that only a person can solve.` : `\n\nThis page has a check for humans (${c.kind}) that is not passed yet.`;
  }

  private useBackend(b: Backend) {
    if (this.agent) this.agent.backend = b;
    else this.agent = new Agent(this.root, b, this.cfg);
    if (this.restored) this.agent.messages.push(...this.restored);
    this.restored = null;
    this.configure(this.agent);
    this.status();
  }

  // ---- files ----

  private rel(abs: string) {
    return relative(this.root, abs).replaceAll(sep, "/");
  }

  async refreshFiles() {
    const [{ files, others }, emptyFolders] = await Promise.all([listAll(this.root), listEmptyFolders(this.root)]);
    this.files = files;
    this.emit({ type: "files", files, others, emptyFolders });
    void this.gitChanged();
  }

  async gitChanged() {
    try {
      const g = await this.repo.changes();
      this.emit({ type: "git", repo: true, branch: g.branch, changes: g.changes.length });
    } catch {
      this.emit({ type: "git", repo: false, branch: "", changes: 0 });
    }
  }

  /** Something outside the app changed the folder. */
  async diskChanged() {
    this.code.changed();
    await this.refreshFiles();
    this.emit({ type: "disk" });
    if (this.readProjectServers() !== this.projectServers) this.loadExtensions();
    if (!this.running) void this.index.update(this.files);
  }

  readFile(path: string): { text: string; mtime: number } {
    if (isDocument(path)) throw new Error("This document cannot be edited here. Drag it to the chat, and the model can read it.");
    const abs = resolveInside(this.root, path);
    const st = statSync(abs);
    if (st.size > 20_000_000) throw new Error("This file is too large to open.");
    return { text: decodeText(readFileSync(abs)), mtime: st.mtimeMs };
  }

  /** A picture as an address the window can show. */
  readPicture(path: string): string {
    const kind = path.match(/\.(png|jpe?g|gif|webp|bmp|ico|avif)$/i)?.[1].toLowerCase();
    if (!kind) throw new Error("This is not a picture.");
    const abs = resolveInside(this.root, path);
    if (statSync(abs).size > 40_000_000) throw new Error("This picture is too large to show.");
    return `data:image/${kind === "jpg" ? "jpeg" : kind === "ico" ? "x-icon" : kind};base64,${readFileSync(abs).toString("base64")}`;
  }

  /** Refuses to overwrite a version the editor has not seen, unless force is set. */
  writeFile(path: string, text: string, seenMtime: number | null, force: boolean): { mtime: number } | { conflict: true } {
    const abs = resolveInside(this.root, path);
    const current = existsSync(abs) ? statSync(abs).mtimeMs : null;
    if (!force && current !== null && current !== seenMtime) return { conflict: true };
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, text);
    this.unsaved.delete(abs);
    if (current === null) void this.refreshFiles();
    return { mtime: statSync(abs).mtimeMs };
  }

  async create(path: string, kind: "file" | "folder") {
    const abs = resolveInside(this.root, path);
    const rel = this.rel(abs);
    if (rel.toLowerCase().split("/").includes(".git")) throw new Error("Files inside .git cannot be created here.");
    if (existsSync(abs)) throw new Error(`${rel || "This folder"} already exists.`);
    mkdirSync(kind === "folder" ? abs : dirname(abs), { recursive: true });
    if (kind === "file") writeFileSync(abs, "", { flag: "wx" });
    await this.refreshFiles();
    return rel;
  }

  setUnsaved(path: string, text: string | null) {
    const abs = resolveInside(this.root, path);
    if (text === null) this.unsaved.delete(abs);
    else this.unsaved.set(abs, text);
    this.code.changed([this.rel(abs)]);
  }

  private current(abs: string): string | null {
    return this.unsaved.get(abs) ?? (existsSync(abs) ? decodeText(readFileSync(abs)) : null);
  }

  private put(abs: string, text: string) {
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, text);
    this.unsaved.delete(abs);
    this.code.changed([this.rel(abs)]);
    this.emit({ type: "written", path: this.rel(abs), text });
  }

  // ---- autocomplete ----

  async complete(input: CompletionInput): Promise<string> {
    this.fimRequest?.abort();
    if (!this.fim && this.helpersChecked && this.cfg.autocomplete && Date.now() > this.fimRetryAt) {
      this.fimRetryAt = Date.now() + 30_000;
      this.fim = await this.servers.helper("autocomplete");
      this.status();
    }
    const plan = planCompletion(input);
    if (!this.fim || !plan) return "";
    const ctl = (this.fimRequest = new AbortController());
    const { lines, line, col } = input;
    try {
      const raw = await infill(this.fim, {
        prefix: [...lines.slice(Math.max(0, line - 120), line), lines[line].slice(0, col)].join("\n").slice(-6000),
        suffix: [lines[line].slice(col), ...lines.slice(line + 1, line + 41)].join("\n").slice(0, 2000),
        extra: input.extra,
        singleLine: plan.singleLine,
        signal: ctl.signal,
      });
      return cleanCompletion(raw, input, plan.singleLine);
    } catch {
      if (!ctl.signal.aborted) {
        this.fim = null;
        this.status();
      }
      return "";
    }
  }

  // ---- approvals ----

  private approve(request: Approval): Promise<{ ok: boolean; reason?: string }> {
    if (request.kind === "browser" && this.cfg.offline && !isPrivate(request.origin)) return Promise.resolve({ ok: false, reason: "Offline mode is on, so only pages on this computer or network can be opened." });
    const outside = request.kind === "edit" || request.kind === "plan" ? [] : outsideScope(request.kind === "browser" ? `${request.origin}\n${request.code ?? ""}` : approvalText(request), parseScope(this.scopeText()));
    const browsing = request.kind === "browser" && (this.cfg.browserAuto === "all" || (this.cfg.browserAuto === "open" && request.opens));
    const command = request.kind === "command" && (this.cfg.commandAuto === "all" || !!this.choices.commands);
    // Leaving the scope always needs a person to agree, so without one the answer is no.
    if (this.allowAll && outside.length) {
      this.permission = "Refused, not in scope";
      return Promise.resolve({ ok: false, reason: `${outside.join(", ")} is not in the scope of this project.` });
    }
    // A plan is a question to the user.
    if (!outside.length && (request.kind !== "plan" || this.allowAll) && (this.allowAll || browsing || command || this.allowed.has(approvalKey(request)))) {
      this.permission = "Automatic";
      return Promise.resolve({ ok: true });
    }
    return new Promise((resolve) => {
      const id = this.nextId++;
      this.workedMs = this.worked();
      this.workingSince = 0;
      this.approval = { id, request, outside, resolve };
      this.emit({ type: "approval", id, request, outside });
      this.status();
    });
  }

  /** For a task started from outside the window. Not remembered. */
  unattendedNow() {
    this.once = this.allowAll = true;
  }

  /** Remembered for this project only, so other projects still ask. */
  setAllowAll(on: boolean) {
    this.allowAll = this.choices.allowAll = on;
    this.saveChoices();
    if (this.agent) this.configure(this.agent);
    if (on && this.approval) this.answer(!this.approval.outside.length);
    this.status();
  }

  decide(id: number, ok: boolean, always: boolean, reason?: string) {
    if (this.approval?.id !== id) return;
    if (ok && always && this.approval.request.kind === "command") {
      // Small models rarely write the same command twice, so allowing only this one would not help.
      this.choices.commands = true;
      this.saveChoices();
    } else if (ok && always) this.allowed.add(approvalKey(this.approval.request));
    this.answer(ok, reason);
  }

  private answer(ok: boolean, reason?: string) {
    const a = this.approval;
    if (!a) return;
    this.approval = null;
    this.permission = ok ? "You allowed it" : "You refused";
    this.workingSince = Date.now();
    a.resolve({ ok, reason });
    this.emit({ type: "approvalDone" });
    this.status();
  }

  // ---- project options ----

  setPlanFirst(on: boolean) {
    this.choices.planFirst = on;
    this.saveChoices();
    this.status();
  }

  setOffline(on: boolean) {
    saveConfig({ offline: on });
    network.offline = this.cfg.offline = this.browser.localOnly = on;
    if (on) this.downloading?.abort();
    // A page that is already open could still load things from the internet.
    this.browser.close();
    this.loadExtensions();
    this.status();
  }

  private scopeText(): string {
    try {
      return readFileSync(resolveInside(this.root, ".locode/scope.txt"), "utf8");
    } catch {
      return "";
    }
  }

  private aboutScope(): string {
    const { rules, notes } = parseScope(this.scopeText());
    if (!rules.length && !notes) return "";
    return [`Scope of this project, set by the user:`, rules.length ? `The user is authorized to test and connect to these systems: ${rules.join(", ")}. Do not contact any other system without asking.` : "", notes].filter(Boolean).join("\n");
  }

  changeProject(patch: { memory?: unknown; signIns?: unknown; commands?: unknown; check?: unknown; checkOn?: unknown; scope?: unknown }) {
    if (typeof patch.commands === "boolean") this.choices.commands = patch.commands || undefined;
    if (typeof patch.memory === "string") writeMemory(this.root, patch.memory);
    if (typeof patch.signIns === "boolean") {
      if (this.running) throw new Error("Wait until the model has finished, or press Stop.");
      this.choices.signIns = patch.signIns || undefined;
      this.loadExtensions();
    }
    if (typeof patch.check === "string") this.choices.check = patch.check.trim() || undefined;
    // Someone who types a command here has agreed to it.
    if (typeof patch.check === "string") this.choices.checkAllowed = this.choices.check;
    if (typeof patch.checkOn === "boolean") this.choices.checkOff = !patch.checkOn;
    if (typeof patch.scope === "string") {
      this.activity.add({ by: "you", what: "Changed scope", detail: patch.scope, result: "Saved", allowed: "", model: "" });
      writeFileSync(resolveInside(this.root, ".locode/scope.txt"), patch.scope, { mode: 0o600 });
    }
    this.saveChoices();
  }

  activityReport(): string {
    return this.activity.report();
  }

  private get sandbox(): ToolContext["sandbox"] {
    return { mode: this.cfg.offline ? "local" : this.cfg.sandbox, secrets: [configPath, cacheDir()] };
  }

  /** Runs the project's own check after the model has changed files. */
  private async check(signal: AbortSignal): Promise<string> {
    return (await this.projectCheck(signal)) || (await this.certainErrors());
  }

  /** Wrong syntax and unknown names are found at once, also in projects without a check of their own. */
  private async certainErrors(): Promise<string> {
    const edited = [...new Set(this.done.filter((d) => d.ok && (d.tool === "edit_file" || d.tool === "write_file")).map((d) => this.rel(resolveInside(this.root, d.detail))))];
    const { found } = await this.code.problems(edited, 12_000);
    const wrong = found.filter(certain);
    if (!wrong.length) return "";
    const text = wrong.slice(0, 15).map((p) => `${p.path}:${p.line}: ${p.text.split("\n")[0]}`).join("\n");
    const entry = this.add("tool", `Code help: ${wrong.length} ${wrong.length === 1 ? "mistake" : "mistakes"} in changed files`, "failed");
    entry.detail = text;
    this.changed(entry);
    return text;
  }

  private async projectCheck(signal: AbortSignal): Promise<string> {
    const command = this.choices.check ?? suggestCheck(this.root);
    if (this.choices.checkOff || !command) return "";
    if (this.choices.checkAllowed !== command && !this.allowAll) {
      const verdict = await this.approve({ kind: "command", command, why: "Check the project with this command after the model changes files?" });
      if (signal.aborted) return "";
      this.choices[verdict.ok ? "checkAllowed" : "checkOff"] = (verdict.ok ? command : true) as never;
      this.saveChoices();
      if (!verdict.ok) return this.add("notice", "Automatic checks are off for this project. You can change this in Settings."), "";
    }
    const entry = this.add("tool", `Check: ${command}`, "running");
    const r = await runShell(command, this.root, { signal, sandbox: this.sandbox });
    this.done.push({ tool: "run_command", detail: command, ok: r.code === 0 });
    const output = clip([r.output.trim(), r.note].filter(Boolean).join("\n") || "(no output)", 6000);
    entry.state = r.code === 0 ? "ok" : "failed";
    entry.detail = output;
    this.changed(entry);
    // A check that cannot run says nothing about the model's work.
    return r.code === 0 || r.note || r.code === 127 ? "" : output;
  }

  // ---- search and quick edit ----

  async find(o: FindOptions): Promise<FindResult> {
    this.finding?.abort();
    const ctl = (this.finding = new AbortController());
    return find(this.root, this.files, o, ctl.signal);
  }

  async replace(o: FindOptions, replacement: string, paths: string[]): Promise<{ count: number; files: number }> {
    this.idle();
    const known = new Set(this.files);
    const changes = paths.filter((p) => known.has(p)).flatMap((path) => {
      const r = replaceIn(this.root, path, o, replacement);
      return r ? [{ path, ...r }] : [];
    });
    if (!changes.length) throw new Error("There was nothing to replace.");
    await this.checkpoint(`Before replacing "${o.query}"`);
    if (this.pointsProblem && changes.length > 1) throw new Error(`Nothing was replaced, because no checkpoint could be made first: ${this.pointsProblem}`);
    for (const c of changes) this.put(resolveInside(this.root, c.path), c.text);
    const count = changes.reduce((n, c) => n + c.count, 0);
    this.activity.add({ by: "you", what: "Replaced text", detail: `${o.query} → ${replacement}`, result: `${count} in ${changes.length} files`, allowed: "", model: "" });
    void this.index.update(this.files);
    return { count, files: changes.length };
  }

  /** Rewrites some lines as asked. The caller shows the result, and nothing is saved here. */
  async quickEdit(q: { path: string; before: string; lines: string; after: string; request: string }): Promise<string> {
    if (this.running) throw new Error("Wait until the model has finished, or press Stop.");
    if (!this.agent) throw new Error("Choose a model first.");
    if (!q.request.trim()) throw new Error("Say what should change.");
    const b = (await this.forRole("edit")) ?? this.agent.backend;
    if (q.lines.length > this.agent.window * 1.2) throw new Error("This selection is too long for the model. Select fewer lines.");
    this.quick?.abort();
    const ctl = (this.quick = new AbortController());
    const around = Math.min(6000, this.agent.window);
    const r = await chat(b, [
      { role: "system", content: ["You edit code. You get part of a file with the lines to change between <change> and </change>. Reply only with the new version of those lines, in full, with the same indentation. No explanation, no code fence, and do not repeat the lines around them.", this.prompt()?.text.trim() && `The user also wants: ${this.prompt()!.text.trim()}`].filter(Boolean).join("\n\n") },
      { role: "user", content: `File ${q.path}:\n\n${q.before.slice(-around)}\n<change>\n${q.lines}\n</change>\n${q.after.slice(0, around)}\n\nWhat to do: ${q.request}` },
    ], { thinking: false, temperature: this.profile(b).temperature, maxTokens: Math.min(8192, Math.ceil(q.lines.length / 2) + 2000), numCtx: this.agent.window, signal: ctl.signal });
    ctl.signal.throwIfAborted();
    if (r.truncated) throw new Error("The new version was too long and got cut off, so nothing was changed. Select fewer lines.");
    return cleanEdit(r.content, q.lines);
  }

  stopQuickEdit() {
    this.quick?.abort();
  }

  // ---- checkpoints and Git ----

  private async checkpoint(label: string): Promise<string> {
    if (this.pointsProblem) return "";
    try {
      return await this.points.save(label);
    } catch (e) {
      this.pointsProblem = (e as Error).message;
      this.add("notice", `No checkpoints can be made in this project: ${this.pointsProblem}`);
      return "";
    }
  }

  checkpointList(): Promise<Checkpoint[]> {
    return this.points.list();
  }

  checkpointDifference(id: string): Promise<string[]> {
    return this.points.difference(id);
  }

  private idle() {
    if (this.running) throw new Error("Wait until the model has finished, or press Stop.");
    if (this.unsaved.size) throw new Error("Save your open files first.");
  }

  async restoreCheckpoint(id: string): Promise<number> {
    this.idle();
    const files = await this.points.restore(id);
    this.undoSteps = [];
    if (files.length) this.shellNotes.push(`The user returned the project to an earlier state. These files changed, so read them again before using them: ${files.slice(0, 60).join(", ")}`);
    this.activity.add({ by: "you", what: "Went back to a checkpoint", detail: files.join(", "), result: `${files.length} files`, allowed: "", model: "" });
    await this.diskChanged();
    return files.length;
  }

  gitView(): Promise<GitView> {
    return this.repo.view();
  }
  gitVersions(change: Change) {
    return this.repo.versions(change);
  }

  /** Every action that changes the repository goes through here. */
  async gitDo(action: string, args: { changes?: Change[]; message?: string; branch?: string } = {}): Promise<string> {
    this.idle();
    const done = async (what: string, detail: string, result: string) => {
      this.activity.add({ by: "you", what, detail, result, allowed: "", model: "" });
      await this.diskChanged();
      return result;
    };
    const names = (args.changes ?? []).map((c) => c.path).join(", ");
    switch (action) {
      case "commit":
        return done("Commit", `${args.message}: ${names}`, `Committed as ${await this.repo.commit(args.message ?? "", args.changes ?? [])}.`);
      case "discard":
        await this.checkpoint("Before discarding changes");
        if (this.pointsProblem) throw new Error(`Nothing was discarded, because no checkpoint could be made first: ${this.pointsProblem}`);
        await this.repo.discard(args.changes ?? []);
        return done("Discarded changes", names, "Discarded. A checkpoint from just before is in the list.");
      case "switch":
      case "branch":
        await this.checkpoint(`Before switching to ${args.branch}`);
        await this.repo.switchTo(args.branch ?? "", action === "branch");
        return done("Switched branch", args.branch ?? "", `Now on ${args.branch}.`);
      case "init":
        await this.repo.init();
        return done("Created a repository", "", "This project now has a Git repository.");
      case "pull":
        assertReachable("https://github.com");
        await this.checkpoint("Before pulling");
        return done("Pull", "", (await this.repo.pull()).split("\n").pop()!);
      case "push":
        assertReachable("https://github.com");
        await this.repo.push();
        return done("Push", "", "Pushed.");
    }
    throw new Error(`Unknown action ${action}.`);
  }

  /** Lets the current model propose a commit message. */
  async commitMessage(changes: Change[]): Promise<string> {
    if (this.running) throw new Error("Wait until the model has finished, or press Stop.");
    if (!this.agent) throw new Error("Choose a model first.");
    const text = clip(await this.repo.diff(changes), Math.min(24_000, this.agent.window * 1.5));
    if (!text) throw new Error("There is nothing to describe.");
    const r = await chat((await this.forRole("edit")) ?? this.agent.backend, [
      { role: "system", content: "You write Git commit messages. Reply with the message only: one line of at most 70 characters in the imperative mood, such as \"Fix median for even lengths\". Add a blank line and a short explanation only if the change is not obvious." },
      { role: "user", content: `Write the message for this change:\n\n${text}` },
    ], { thinking: false, maxTokens: 300, numCtx: this.agent.window, signal: AbortSignal.timeout(120_000) });
    return r.content.replace(/<think>[\s\S]*?<\/think>/g, "").replace(/^\s*```\w*\n?|```\s*$/g, "").trim();
  }

  // ---- conversation ----

  private describe(c: ToolCall): string {
    const a = c.args;
    const names: Record<string, string> = {
      remember: `Note for later: ${a.note}`,
      find_definition: `Find where ${a.name} is defined`,
      find_uses: `Find uses of ${a.name}`,
      list_errors: `Look for mistakes ${a.path ? `in ${a.path}` : ""}`,
      list_files: `List files ${a.filter ?? ""}`,
      read_file: `Read ${a.path}${a.start_line > 1 ? ` from line ${a.start_line}` : ""}`,
      search_text: `Search for ${a.pattern}`,
      search_code: `Find code: ${a.query}`,
      edit_file: `Edit ${a.path}`,
      write_file: `Write ${a.path}`,
      run_command: `Run ${a.command}`,
      browser_open: `Open ${a.url}`,
      browser_read: `Read page${a.part > 1 ? `, part ${a.part}` : ""}`,
      browser_tabs: a.tab ? `Go to tab ${a.tab}` : "List tabs",
      browser_back: "Go back",
      browser_screenshot: "Look at page",
      browser_click: `Click element ${a.element}`,
      browser_type: `Type into element ${a.element}`,
    };
    if (c.name === READ_PAGE) return "Read page in Chrome";
    const at = this.hub.find(c.name);
    if (at) return at.id === CHROME ? describeChrome(at.tool, a) : `${at.server}: ${at.tool}`;
    if (c.name === "use_skill") return `Open skill ${a.name}`;
    return (names[c.name] ?? c.name).trim();
  }

  /** Reads the files mentioned with @. */
  private async mentions(input: string, problem: (text: string) => void): Promise<string[]> {
    const parts: string[] = [];
    for (const m of input.matchAll(/(?:^|\s)@([^\s:]+)(?::(\d+)(?:-(\d+))?)?/g)) {
      try {
        const abs = resolveInside(this.root, m[1]);
        const text = isDocument(m[1]) && existsSync(abs) ? await readDocument(m[1], readFileSync(abs)) : this.current(abs);
        if (text === null) {
          problem(`@${m[1]} was not found, so it was not attached.`);
          continue;
        }
        const lines = text.split("\n");
        const from = m[2] ? Number(m[2]) : 1;
        const to = m[3] ? Number(m[3]) : m[2] ? from : lines.length;
        parts.push(`${m[1]}:\n${clip(lines.slice(from - 1, to).map((l, i) => `${from + i}\t${l}`).join("\n"), 20_000)}`);
      } catch (e) {
        problem(`@${m[1]}: ${(e as Error).message}`);
      }
    }
    return parts;
  }

  private async expand(input: string, editor: OpenEditor, attachments: Attachment[]): Promise<string> {
    const parts: string[] = [];
    const texts = attachments.filter((a) => a.text !== undefined);
    // Together, attached files may take about 40% of the context window.
    const room = Math.floor(((this.agent?.window ?? 8192) * 1.2) / Math.max(1, texts.length));
    for (const a of texts) {
      if (a.text!.length > room) this.add("notice", `${a.name} is too long for this model, so its middle part was left out.`);
      parts.push(`Attached file ${a.name}:\n${clip(a.text!, room)}`);
    }
    parts.push(...(await this.mentions(input, (t) => this.add("notice", t))));
    if (editor) parts.push(`The user has ${editor.path} open, with the cursor on line ${editor.line}: ${editor.lineText.trim().slice(0, 200)}`);
    if (input.split(/\s+/).length > 3) {
      const hits = await this.index.search(input, 5).catch(() => []);
      if (hits.length)
        parts.push(`Possibly relevant code (from a search, may be unrelated):\n${hits.map((h) => `${h.path}:${h.start}-${h.end}  ${h.text.split("\n").find((l) => l.trim())?.trim().slice(0, 100)}`).join("\n")}`);
    }
    parts.push(...this.shellNotes);
    this.shellNotes = [];
    return parts.length ? `${input}\n\n<context>\n${parts.join("\n\n")}\n</context>` : input;
  }

  stop() {
    this.running?.abort();
    this.answer(false);
  }

  async send(input: string, editor: OpenEditor, attachments: Attachment[] = []): Promise<void> {
    if (this.running) return;
    const ctl = this.begin();
    this.status();
    if (input.startsWith("!")) return this.shell(input.slice(1).trim(), ctl);
    let wanted = input;
    const slash = input.match(/^\/([\w:.-]+)(?:\s+([\s\S]*))?$/);
    const command = slash && this.commands.find((c) => c.name === slash[1]);
    const sent = this.add("user", input);
    if (attachments.length) {
      sent.attached = attachments.map((a) => a.name);
      this.changed(sent);
    }
    this.save();
    this.browser.follow();
    this.blocked = null;
    this.done = [];
    this.webFresh = true;
    const began = Date.now();
    let start = "";
    let proof = "";
    const edits: (typeof this.undoSteps)[number] = new Map();
    let reply: Entry | null = null;
    let tool: Entry | null = null;
    let worker: Backend | null = null;
    try {
      // A local model that is gone may be replaced by another local one, but never by an online service.
      if (!this.agent || (this.agent.backend.kind !== "openai" && !(await probe(this.agent.backend.url)).length)) {
        const b = (await this.servers.backends())[0] ?? (this.once ? await this.wake(ctl.signal) : null);
        if (!b) throw new Error("No chat model is running. Choose one from the model menu above the chat.");
        this.useBackend(b);
      }
      if (command) wanted = expandCommand(command, slash![2]?.trim() ?? "");
      this.equip(this.agent!);
      let pictures = attachments.filter((a) => a.image);
      if (pictures.length && !this.agent!.backend.vision) {
        this.add("notice", `${this.agent!.backend.label} cannot read images, so ${pictures.map((a) => a.name).join(", ")} was not sent.`);
        pictures = [];
      }
      const files = {
        read: (p: string) => this.current(p),
        write: (p: string, text: string) => {
          const before = edits.has(p) ? edits.get(p)!.before : this.current(p);
          this.put(p, text);
          edits.set(p, { before, after: text });
        },
      };
      const events: AgentEvents = {
        onStep: () => {
          this.step++;
          reply = null;
          this.thinkingText = "";
          this.status();
        },
        onReasoning: (t) => {
          this.thinkingText = (this.thinkingText + t).slice(-600);
          this.status();
        },
        onText: (t) => {
          if (this.thinkingText) {
            this.thinkingText = "";
            this.status();
          }
          reply ??= this.add("assistant", "");
          reply.text += t;
          this.changed(reply);
        },
        onToolStart: (c) => {
          if (reply && /<tool_call>|<function=/.test(reply.text)) {
            reply.text = reply.text.replace(/<(tool_call|function=)[\s\S]*$/, "").trim();
            this.changed(reply);
          }
          this.thinkingText = "";
          this.permission = "";
          tool = this.add("tool", this.describe(c), "running");
          this.status();
        },
        onToolEnd: (c, result, ok) => {
          tool!.state = ok && !/^Command (failed|stopped)/.test(result) ? "ok" : "failed";
          tool!.detail = clip(result, 6000);
          this.changed(tool!);
          this.record(c, result, ok);
          this.note(c, tool!.state === "ok");
          if (c.name === "run_command" || c.name.startsWith("mcp__")) this.emit({ type: "disk" });
          this.save();
        },
        onNotice: (t) => this.add("notice", t),
        onCompact: (phase, summary) => {
          if (phase === "start") tool = this.add("tool", "Compact the conversation", "running");
          else {
            tool!.state = phase === "done" ? "ok" : "failed";
            tool!.detail = summary;
            if (phase === "done") tool!.text = "Conversation compacted. The model now works from this summary";
            this.changed(tool!);
            reply = null;
          }
        },
      };
      start = await this.checkpoint(`Before: ${input || "attached files"}`);
      const agent = this.agent!;
      const planning = !!this.choices.planFirst;
      const chosen = planning ? await this.forRole("plan") : null;
      const planner = chosen && (!pictures.length || chosen.vision) ? chosen : null;
      agent.summarizer = await this.forRole("summary");
      if (planner) this.add("notice", `${planner.label} makes the plan.`);
      else if (planning && this.cfg.roles.plan && this.cfg.roles.plan !== keyOf(agent.backend)) this.add("notice", "The model you chose for plans is not available, so the model in the chat makes the plan.");
      worker = agent.backend;
      const turn = (text: string, looking: boolean, images: string[] = []) => {
        agent.onlyTools = looking ? READ_ONLY : null;
        agent.backend = (looking && planner) || worker!;
        this.configure(agent);
        reply = null;
        const context: ToolContext = {
          root: this.root,
          files,
          index: this.index,
          browser: this.browser,
          approve: (r) => this.approve(r),
          signal: ctl.signal,
          readOnly: looking,
          sandbox: this.sandbox,
          check: looking ? undefined : () => this.check(ctl.signal),
          beforeCommand: async (command) => void (await this.checkpoint(`Before command: ${command}`)),
          external: (name, args) => this.external(name, args, ctl.signal),
        };
        return agent.run(text, context, events, ctl.signal, images);
      };
      await turn((await this.expand(wanted || "Look at what I attached.", editor, attachments)) + (planning ? PLAN_REQUEST : ""), planning, pictures.map((a) => a.image!));
      while (planning) {
        const plan = agent.messages.at(-1)!.content.replace(/<think>[\s\S]*?<\/think>/g, "").trim();
        if (!isPlan(plan)) break;
        const verdict = await this.approve({ kind: "plan", text: plan });
        ctl.signal.throwIfAborted();
        if (verdict.ok) {
          const changed = verdict.reason && verdict.reason.trim() !== plan;
          this.add("notice", this.allowAll ? "Carrying out the plan." : changed ? "You approved the plan with changes." : "You approved the plan.");
          await turn(changed ? `I changed the plan. Carry out this version now, step by step:\n${verdict.reason}` : "The plan is approved. Carry it out now, step by step.", false);
          break;
        }
        if (!verdict.reason) {
          this.add("notice", "The plan was not approved, so nothing was changed.");
          break;
        }
        this.add("user", verdict.reason);
        await turn(`Change the plan: ${verdict.reason}\nReply with the whole new plan, starting with "Plan:". Do not change any files yet.`, true);
      }
      const last = () => agent.messages.at(-1)?.content ?? "";
      const look = async () => doubts(last(), this.done, await this.fileStates(start, began, edits));
      // A plan that was not carried out claims nothing.
      let open = agent.onlyTools ? [] : await look();
      if (open.length) {
        this.add("notice", `The answer does not match what was done, so the model checks it again. ${open.join(" ")}`);
        await turn(`locode compared your answer with its record of what was really done:\n${open.map((d) => `- ${d}`).join("\n")}\nIf this work is missing, do it now with your tools. If you did not do it, correct your answer and say plainly what was not done.`, false);
        open = await look();
      }
      proof = open.join(" ");
    } catch (e) {
      if (ctl.signal.aborted) this.add("notice", "Stopped.");
      else this.add("error", (e as Error).message === "fetch failed" ? `Lost the connection to ${this.agent?.backend.service ?? "the model server"}.` : (e as Error).message);
    }
    if (this.agent) {
      this.agent.onlyTools = null;
      if (worker) {
        this.agent.backend = worker;
        this.configure(this.agent);
      }
    }
    await this.reportBlocked();
    await this.reportProof(start, proof);
    this.add("notice", `Worked for ${formatDuration(this.worked())}`);
    if (edits.size) this.undoSteps.push(edits);
    await this.finish();
  }

  /** Notes everything that changed something or went somewhere. Reading the project is not noted. */
  private record(c: ToolCall, result: string, ok: boolean) {
    const what: Record<string, string> = { edit_file: "Edited file", write_file: "Wrote file", run_command: "Ran command", browser_open: "Opened page", browser_click: "Clicked on page", browser_type: "Typed on page" };
    const at = this.hub.find(c.name);
    if (!what[c.name] && !at) return;
    const detail = at ? `${at.server}: ${at.tool} ${JSON.stringify(c.args)}` : String(c.args.command ?? c.args.path ?? c.args.url ?? this.describe(c));
    this.activity.add({ by: "model", what: what[c.name] ?? "Used MCP tool", detail, result: ok ? (c.name === "run_command" ? result.split("\n")[0] : "Done") : result.split("\n")[0].slice(0, 200), allowed: this.permission, model: this.agent?.backend.label ?? "" });
  }

  private note(c: ToolCall, ok: boolean) {
    const a = c.args;
    this.done.push({ tool: c.name, detail: String(a.command ?? a.path ?? (isWeb(c.name) ? a.url : "") ?? ""), ok });
  }

  /** Tells whether a file the answer names was changed during this conversation. */
  private async fileStates(start: string, began: number, edits: Map<string, unknown>) {
    for (const f of await this.changedSince(start)) this.touched.add(f);
    for (const f of edits.keys()) this.touched.add(this.rel(f));
    const all = await Promise.resolve(listAll(this.root)).catch(() => null);
    const known = all ? [...all.files, ...all.others] : this.files;
    return (path: string) => {
      const clean = path.replace(/^\.\//, "");
      const places = [clean, ...known.filter((f) => f.endsWith(`/${clean}`))].filter((f) => existsSync(join(this.root, f)));
      if (!places.length) return [...this.touched].some((f) => f === clean || f.endsWith(`/${clean}`)) ? "changed" : "missing";
      // An older conversation may speak of work that was done before locode kept this record.
      return this.oldChat || places.some((f) => this.touched.has(f) || statSync(join(this.root, f)).mtimeMs >= began) ? "changed" : "same";
    };
  }

  private async changedSince(start: string): Promise<string[]> {
    return start ? this.points.difference(start).catch(() => []) : [];
  }

  /** Says what was recorded, whatever the model says about it. */
  private async reportProof(start: string, open: string) {
    const changed = await this.changedSince(start);
    for (const f of changed) this.touched.add(f);
    // Git ignores some files, but an edit by the model is known anyway.
    const edited = this.done.filter((d) => d.ok && (d.tool === "edit_file" || d.tool === "write_file")).map((d) => d.detail.replace(/^\.\//, ""));
    const line = summary(this.done, [...new Set([...changed, ...edited.filter((f) => existsSync(join(this.root, f)))])]);
    if (line) this.add("notice", line);
    if (open) this.add("error", `Not proven: ${open} Check this yourself before you rely on it.`);
    if (!this.webFresh)
      this.web.files = changed.slice(0, 5).flatMap((path) => {
        try {
          const text = readFileSync(join(this.root, path), "utf8");
          return text.length < 20_000 && !text.includes("\0") ? [{ path, content: text }] : [];
        } catch {
          return [];
        }
      });
  }

  // ---- web tasks ----

  /** Must be called before the action, because a click can remove the element it needs. */
  private async webStep(tool: string, args: Record<string, any>, signal: AbortSignal): Promise<WebStep | null> {
    if (tool === "run_javascript") return { tool, args };
    if (!["start_browser", "open_url", "click_element", "type_text", "select_option", "manage_history", "manage_tabs"].includes(tool)) return null;
    if ((tool === "start_browser" && !args.url) || args.action === "list" || args.action === "list_tabs") return null;
    const key = tool === "select_option" ? "dropdown_selector" : "selector";
    if (!args[key]) return { tool, args };
    const found = await this.chromeJs(stableSelector(String(args[key])), signal).then((t) => JSON.parse(t) as { sel: string; secret: boolean }).catch(() => null);
    return { tool, args: found && !args.nth ? { ...args, [key]: found.sel } : args, ...(found?.secret ? { secret: true } : {}) };
  }

  private recordStep(step: WebStep) {
    if (this.webFresh) {
      const request = this.entries.findLast((e) => e.kind === "user")?.text ?? "";
      // Going on in the same window continues the steps of the request before.
      if (step.tool === "start_browser" || !this.web.steps.length) this.web = { request, steps: [], files: [] };
      else this.web.request += `; then: ${request}`;
      this.webFresh = false;
    }
    this.web.steps.push(step);
  }

  webView() {
    return { tasks: webTasks(this.root), steps: this.running ? 0 : this.web.steps.length, request: this.web.request.slice(0, 200) };
  }

  private get secretsFile() {
    return join(dirname(configPath), "web-secrets.json");
  }
  private webSecrets(): Record<string, string[]> {
    try {
      return JSON.parse(readFileSync(this.secretsFile, "utf8"));
    } catch {
      return {};
    }
  }
  private keepSecrets(name: string, values: string[]) {
    const all = this.webSecrets();
    delete all[webTaskPath(this.root, name)];
    if (values.length) all[webTaskPath(this.root, name)] = values;
    mkdirSync(dirname(configPath), { recursive: true });
    writeFileSync(this.secretsFile, JSON.stringify(all), { mode: 0o600 });
  }

  /** Writes the steps as a script. The model only adds the part that makes files out of the pages, and that part is tested first. */
  async saveWebTask(name: string) {
    webTaskPath(this.root, name);
    if (this.running) throw new Error("Wait until the model has finished, or press Stop.");
    if (!this.web.steps.length) throw new Error("There are no steps in Chrome to save yet.");
    const secrets = this.web.steps.filter((s) => s.secret).map((s) => String(s.args.text ?? ""));
    const record: WebRecord = { ...this.web, request: secrets.reduce((t, s) => (s ? t.replaceAll(s, "(password)") : t), this.web.request) };
    await this.task(`Save web task ${name}`, async (entry, signal) => {
      let result = defaultResult(name);
      let said = "It saves the text of the last page.";
      if (record.files.length && this.agent) {
        const made = await this.resultPart(record, signal, (t) => {
          entry.detail = t;
          this.changed(entry);
        });
        if (made) result = made;
        said = made ? `It makes ${record.files.map((f) => f.path).join(", ")} from the pages, which was tested with the recorded pages.` : `The model could not write a part that makes ${record.files.map((f) => f.path).join(", ")} correctly. Instead, ${said.replace("It", "it")}`;
      }
      writeWebTask(this.root, name, script(record, result));
      this.keepSecrets(name, secrets);
      entry.detail = `${record.steps.length} steps in .locode/web/${name}.py. ${said}`;
    });
  }

  private async resultPart(record: WebRecord, signal: AbortSignal, say: (t: string) => void): Promise<string | null> {
    const dir = mkdtempSync(join(tmpdir(), "locode-web-"));
    const messages: Message[] = [{ role: "system", content: "You write short, exact Python scripts." }, { role: "user", content: resultRequest(record) }];
    try {
      writeFileSync(join(dir, "pages.json"), JSON.stringify(recordedPages(record)));
      for (let i = 1; i <= 3; i++) {
        say(`Writing the part that makes the files, try ${i}`);
        const r = await chat(this.agent!.backend, messages, { thinking: false, maxTokens: 2500, numCtx: this.agent!.window, signal });
        const code = r.content.match(/```(?:python|py)?\s*\n([\s\S]*?)```/)?.[1]?.trim();
        let problem = "Reply with one Python code block.";
        if (code) {
          const verdict = await this.approve({ kind: "command", command: `python (test of the new web task)\n${code}`, why: "Test this code with the recorded pages?" });
          if (!verdict.ok) return null;
          const out = join(dir, `try${i}`);
          mkdirSync(out);
          for (const f of record.files) mkdirSync(dirname(resolveInside(out, f.path)), { recursive: true });
          writeFileSync(join(out, "task.py"), script({ ...record, steps: [] }, code));
          const ran = await runPython(join(out, "task.py"), out, { LOCODE_PAGES: join(dir, "pages.json") }, signal, undefined, 30_000);
          signal.throwIfAborted();
          const flat = (t: string) => t.replace(/\s+/g, " ").trim();
          const wrong = record.files.find((f) => !existsSync(join(out, f.path)) || flat(readFileSync(join(out, f.path), "utf8")) !== flat(f.content));
          if (ran.ok && !wrong) return code;
          problem = !ran.ok ? `The code failed:\n${ran.output.slice(-1500)}` : `${wrong!.path} is not right. It contains:\n${existsSync(join(out, wrong!.path)) ? readFileSync(join(out, wrong!.path), "utf8").slice(0, 1500) : "(it was not created)"}\n\nIt must contain:\n${wrong!.content.slice(0, 1500)}`;
        }
        messages.push({ role: "assistant", content: r.content }, { role: "user", content: `${problem}\nReply with the whole corrected code in one block.` });
      }
      return null;
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  deleteWebTask(name: string) {
    deleteWebTask(this.root, name);
    this.keepSecrets(name, []);
  }

  /** Repeats a saved task without a model. */
  async runWebTask(name: string): Promise<boolean> {
    const path = webTaskPath(this.root, name);
    if (this.running) throw new Error("Wait until the model has finished, or press Stop.");
    if (!existsSync(path)) throw new Error(`There is no web task named ${name}.`);
    if (this.cfg.offline) throw new Error("Offline is on. Switch it off to use web pages.");
    if (!chromeInstalled()) throw new Error("Chrome is not ready yet. Wait until its setup has finished.");
    const outside = outsideScope(readFileSync(path, "utf8").match(/^ {4}step\(.*$/gm)?.join("\n") ?? "", parseScope(this.scopeText()));
    if (outside.length) throw new Error(`This task uses ${outside.join(", ")}, which is not in the scope of this project.`);
    let ok = false;
    await this.checkpoint(`Before web task: ${name}`);
    await this.task(`Web task ${name}`, async (entry, signal) => {
      const env: Record<string, string> = Object.fromEntries((this.webSecrets()[path] ?? []).map((s, i) => [`LOCODE_SECRET_${i + 1}`, s]));
      if (this.cfg.headlessBrowser) env.LOCODE_HEADLESS = "1";
      if (!hasChrome()) env.LOCODE_CHROMIUM = "1";
      if (this.choices.signIns) {
        await this.freeProfile(signal);
        env.LOCODE_PROFILE = profileFor(this.root);
      }
      const r = await runPython(path, this.root, env, signal, (all) => {
        entry.detail = all;
        this.changed(entry);
      });
      ok = r.ok;
      entry.detail = r.output;
      this.activity.add({ by: "you", what: "Ran web task", detail: name, result: ok ? "Done" : r.output.split("\n").findLast((l) => l.startsWith("FAILED")) ?? "Failed", allowed: "", model: "" });
      this.emit({ type: "disk" });
      this.broken = ok ? null : { name, output: r.output.slice(-1500) };
      if (!ok) throw new Error(signal.aborted ? "Stopped." : r.output || "The script failed without a message.");
    });
    this.save();
    await this.refreshFiles();
    return ok;
  }
  private broken: { name: string; output: string } | null = null;

  /** Lets the model look at the page and correct the script. It does not repeat the whole task, which could order something twice. */
  repairWebTask(name: string) {
    const path = webTaskPath(this.root, name);
    if (!existsSync(path)) throw new Error(`There is no web task named ${name}.`);
    if (this.running) throw new Error("Wait until the model has finished, or press Stop.");
    const why = this.broken?.name === name ? this.broken.output : "It does not work any more.";
    void this.send(`Repair the saved web task .locode/web/${name}.py. It drives Chrome with SeleniumBase, and a step in it stopped working:\n\n${why}\n\n1. Read the script.\n2. Use the Chrome tools to open the page where it failed, and find out what changed. Do not submit, order, pay or send anything.\n3. Change only the broken step in the script, and use a CSS selector that you saw on the page. Do not use the numbers in brackets, because the script does not know them.\nDo not run the script. I will do that myself.`, null);
  }

  // ---- saved sign-ins ----

  /** Only one Chrome at a time can use a profile. */
  private async freeProfile(signal: AbortSignal) {
    if (!this.choices.signIns) return;
    const profile = profileFor(this.root);
    mkdirSync(profile, { recursive: true, mode: 0o700 });
    if (this.signingIn) await closeGently(this.signingIn);
    const close = this.hub.named(CHROME, "close_browser");
    if (close && profileInUse(profile)) await this.hub.call(close, {}, signal).catch(() => {});
    for (let i = 0; i < 40 && profileInUse(profile); i++) await new Promise((r) => setTimeout(r, 100));
    if (profileInUse(profile)) throw new Error("Another Chrome window is using the saved sign-ins of this project. Close that window first.");
  }

  async openSignIn() {
    if (this.running) throw new Error("Wait until the model has finished, or press Stop.");
    if (!this.choices.signIns) throw new Error("Switch on saved sign-ins first.");
    if (this.signingIn && this.signingIn.exitCode === null && this.signingIn.signalCode === null) throw new Error("The Chrome window for signing in is already open.");
    await this.freeProfile(AbortSignal.timeout(10_000));
    const child = openToSignIn(profileFor(this.root));
    child.on("error", (e) => this.add("error", `Chrome could not be opened: ${e.message}`));
    child.on("exit", () => this.signingIn === child && (this.signingIn = null));
    this.signingIn = child;
  }

  async forgetSignIns() {
    if (this.running) throw new Error("Wait until the model has finished, or press Stop.");
    await this.freeProfile(AbortSignal.timeout(10_000));
    rmSync(profileFor(this.root), { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }

  private async finish() {
    this.running = null;
    this.thinkingText = "";
    for (const e of this.entries)
      if (e.state === "running") {
        e.state = "failed";
        this.changed(e);
      }
    this.save();
    this.backupSoon();
    this.status();
    await this.refreshFiles();
    void this.index.update(this.files);
  }

  private async shell(command: string, ctl: AbortController) {
    const entry = this.add("tool", `Run ${command}`, "running");
    await this.checkpoint(`Before command: ${command}`);
    const r = await runShell(command, this.root, { signal: ctl.signal, timeout: 600_000 });
    this.activity.add({ by: "you", what: "Ran command", detail: command, result: r.note || `Exit code ${r.code}`, allowed: "", model: "" });
    entry.state = r.code === 0 ? "ok" : "failed";
    entry.detail = clip([r.output.trim(), r.note].filter(Boolean).join("\n") || "(no output)", 20_000);
    this.changed(entry);
    this.shellNotes.push(`The user ran \`${command}\` (exit code ${r.code}):\n${clip(r.output.trim(), 6000)}`);
    this.emit({ type: "disk" });
    await this.finish();
  }

  newChat() {
    if (this.running) return;
    this.agent?.reset();
    this.restored = null;
    this.entries = [];
    this.undoSteps = [];
    this.shellNotes = [];
    this.conversation = newConversation();
    this.oldChat = false;
    this.touched.clear();
    this.usage = noUsage();
    this.emit({ type: "entries", entries: [] });
    this.status();
  }

  undo() {
    if (this.running) return;
    const cp = this.undoSteps.pop();
    if (!cp) return;
    const done: string[] = [];
    const kept: string[] = [];
    for (const [abs, { before, after }] of cp) {
      if (this.current(abs) !== after) kept.push(this.rel(abs));
      else {
        if (before === null) {
          rmSync(abs, { force: true });
          this.unsaved.delete(abs);
          this.emit({ type: "written", path: this.rel(abs), text: null });
        } else this.put(abs, before);
        done.push(this.rel(abs));
      }
    }
    if (done.length) {
      this.add("notice", `Reverted ${done.join(", ")}.`);
      this.shellNotes.push(`The user reverted your last changes to: ${done.join(", ")}.`);
    }
    if (kept.length) this.add("notice", `Left alone because it changed since: ${kept.join(", ")}.`);
    this.status();
    void this.refreshFiles();
  }

  setThinking(on: boolean) {
    if (this.agent) return this.saveProfile(keyOf(this.agent.backend), { ...this.profile(), thinking: on });
    this.cfg.thinking = on;
    this.status();
  }

  async models(): Promise<ModelChoice[]> {
    const live = await this.servers.backends();
    const now = this.agent?.backend;
    const about = (b: Backend) => ({ label: b.label, key: keyOf(b), score: this.cfg.scores[keyOf(b)], active: b.url === now?.url && b.model === now.model, gb: 0 });
    return [
      ...live.map((b) => ({ ...about(b), id: `live:${b.url}|${b.model}`, detail: `Running in ${b.kind === "ollama" ? "Ollama" : "llama.cpp"}`, online: false })),
      ...serviceBackends(this.cfg.services).map((b) => ({ ...about(b), id: `api:${b.service}|${b.model}`, detail: `${b.service}, ${isPrivate(b.url) ? "your network" : "online"}`, online: !isPrivate(b.url) })),
      ...findGgufs(this.cfg.modelDirs)
        .filter((g) => !live.some((b) => b.label === g.name || b.label === basename(g.path, ".gguf")))
        .map((g) => ({ id: `file:${g.path}`, label: g.name, detail: `Start it, needs about ${Math.ceil(g.gb * 1.1)} GB of memory`, active: false, online: false, key: profileKey(g.name), score: this.cfg.scores[profileKey(g.name)], gb: g.gb })),
    ];
  }

  /** The model chosen for a job, if it is available right now. Otherwise the model in the chat does it. */
  private async forRole(role: Role): Promise<Backend | null> {
    const key = this.cfg.roles[role];
    if (!key || (this.agent && keyOf(this.agent.backend) === key)) return null;
    const online = serviceBackends(this.cfg.services).find((b) => keyOf(b) === key);
    if (online) return this.cfg.offline && !isPrivate(online.url) ? null : online;
    return (await this.servers.backends()).find((b) => keyOf(b) === key) ?? null;
  }

  // ---- downloading models ----

  private downloading: AbortController | null = null;

  findModels(query: string) {
    return searchModels(query);
  }

  /** Lists the versions of a model with whether each fits in memory. */
  async modelVersions(id: string): Promise<{ files: (ModelFile & { fits: boolean })[]; dir: string; memory: number }> {
    const memory = totalmem() / 1e9;
    return { files: (await modelFiles(id)).map((f) => ({ ...f, fits: (f.size / 1e9) * 1.1 + 4 < memory })), dir: this.modelDir, memory: Math.round(totalmem() / 2 ** 30) };
  }

  private get modelDir(): string {
    const dirs = this.cfg.modelDirs;
    const dir = dirs.find((d) => basename(d) === "models") ?? dirs[0];
    if (!dir) throw new Error("Add a folder for models in Settings first.");
    return dir;
  }

  async downloadModel(id: string, name: string, size: number): Promise<void> {
    if (this.downloading) throw new Error("Another model is still being downloaded.");
    const ctl = (this.downloading = new AbortController());
    try {
      const file = (await modelFiles(id)).find((f) => f.name === name && f.size === size);
      if (!file) throw new Error("This version is no longer available.");
      await downloadModel(id, file, this.modelDir, ctl.signal, (download) => this.emit({ type: "download", download }));
    } finally {
      this.downloading = null;
    }
  }

  stopDownload() {
    this.downloading?.abort();
  }

  // ---- comparing ----

  private runs: CompareRun[] = [];
  private judged = "";
  private tasks: Task[] | null = null;
  private compareTimer: NodeJS.Timeout | null = null;

  private showRuns() {
    this.compareTimer ??= setTimeout(() => {
      this.compareTimer = null;
      this.emit({ type: "compare", runs: this.runs, active: !!this.running, judged: this.judged, tasks: this.tasks });
    }, 60);
  }

  /** Models that will not fit beside each other: an estimate, since other programs need memory too. */
  async memoryNeeded(ids: string[]): Promise<{ need: number; total: number }> {
    const files = findGgufs(this.cfg.modelDirs);
    const running = (await this.servers.backends()).reduce((sum, b) => sum + (files.find((g) => profileKey(g.name) === keyOf(b))?.gb ?? 0), 0);
    const largest = Math.max(0, ...files.filter((g) => ids.includes(`file:${g.path}`)).map((g) => g.gb));
    return { need: largest ? Math.ceil((running + largest) * 1.1 + 4) : 0, total: Math.round(totalmem() / 2 ** 30) };
  }

  /** Runs all saved tasks on each model and checks the answers. */
  async runTests(ids: string[], canRead: boolean) {
    if (!this.cfg.tests.length) throw new Error("Add a task first.");
    await this.compareAll(ids, this.cfg.tests, canRead, true);
  }

  async compare(ids: string[], prompt: string, canRead: boolean) {
    if (!prompt.trim()) throw new Error("Write a prompt first.");
    await this.compareAll(ids, [{ name: "", prompt, expect: "" }], canRead, false);
  }

  private async compareAll(ids: string[], tasks: Task[], canRead: boolean, testing: boolean) {
    if (this.running) throw new Error("Wait until the model has finished, or press Stop.");
    if (ids.length < (testing ? 1 : 2) || ids.length > 4) throw new Error(testing ? "Choose one to four models." : "Choose two to four models.");
    const ctl = this.begin();
    try {
      const choices = await this.models();
      const live = await this.servers.backends();
      const files = findGgufs(this.cfg.modelDirs);
      const problems: string[] = [];
      const full: Task[] = [];
      for (const t of tasks) {
        const attached = await this.mentions(t.prompt, (p) => problems.push(testing ? `${t.name}: ${p}` : p));
        full.push(attached.length ? { ...t, prompt: `${t.prompt}\n\n<context>\n${attached.join("\n\n")}\n</context>` } : t);
      }
      if (problems.length) throw new Error(problems.join(" "));
      const contestants = ids.map((id): Contestant => {
        const m = choices.find((x) => x.id === id);
        if (!m) throw new Error("One of the chosen models is no longer available.");
        const profile = this.cfg.profiles[m.key] ?? {};
        const own = this.prompt(profile);
        const context = profile.context ?? Math.min(this.cfg.contextLimit, 32768);
        const backend = this.serviceModel(id) ?? live.find((b) => `live:${b.url}|${b.model}` === id);
        const file = files.find((g) => `file:${g.path}` === id);
        return {
          online: m.online,
          runs: tasks.map((_, task) => ({ task, passed: null, id, key: m.key, label: m.label, detail: file ? "Loaded for this comparison" : m.detail, instructions: own?.name ?? "", state: "waiting", text: "", activity: "", lookups: 0, loadMs: 0, firstMs: 0, totalMs: 0, speed: 0, error: "" })),
          ready: async (signal) => (backend ? { backend, release: async () => {} } : this.servers.startTemporary(file!, context, signal)),
          configure: (agent) => {
            this.configure(agent);
            agent.contextLimit = context;
            agent.maxSteps = 15;
            agent.setInstructions([own?.text.trim() && `Instructions from the user, which apply to everything you do here:\n${own.text.trim()}`, this.aboutScope(), canRead ? "You can read this project but not change it. Show any code you suggest in your answer." : "You have no tools here. Answer directly, and show any code you suggest in your answer."].filter(Boolean).join("\n\n"));
          },
        };
      });
      this.runs = contestants.flatMap((c) => c.runs);
      this.tasks = testing ? tasks : null;
      this.judged = "";
      this.status();
      this.showRuns();
      const ctx = { root: this.root, files: { read: (p: string) => this.current(p), write: () => {} }, index: this.index, browser: this.browser, approve: async () => ({ ok: false }), signal: ctl.signal, readOnly: true };
      await compare(contestants, full, this.root, ctx, canRead, ctl.signal, () => this.showRuns());
    } finally {
      this.running = null;
      this.status();
      this.showRuns();
    }
  }

  /** Counts one comparison for every model that answered, and a win for the chosen one. */
  judge(id: string) {
    const done = this.runs.filter((r) => r.state === "done");
    const best = done.find((r) => r.id === id);
    if (this.running || this.judged || !best || this.tasks) return;
    const scores = { ...this.cfg.scores };
    for (const r of done) {
      const s = scores[r.key] ?? { best: 0, runs: 0 };
      scores[r.key] = { best: s.best + (r === best ? 1 : 0), runs: s.runs + 1 };
    }
    saveConfig({ scores });
    this.cfg.scores = scores;
    this.judged = id;
    this.showRuns();
  }

  private async task(title: string, work: (entry: Entry, signal: AbortSignal) => Promise<void>) {
    if (this.running) return;
    const ctl = this.begin();
    const entry = this.add("tool", title, "running");
    this.status();
    try {
      await work(entry, ctl.signal);
      entry.state = "ok";
    } catch (e) {
      entry.state = "failed";
      entry.detail = (e as Error).message;
    }
    this.changed(entry);
    this.running = null;
    this.status();
  }

  private serviceModel(id?: string): Backend | undefined {
    return id ? serviceBackends(this.cfg.services).find((b) => `api:${b.service}|${b.model}` === id) : undefined;
  }

  async addService(typed: Parameters<typeof connect>[0]): Promise<number> {
    if (!/^[^|\n]{1,40}$/.test(typed.name)) throw new Error("Give the service a short name.");
    const old = this.cfg.services.find((s) => s.name === typed.name);
    // An empty key field keeps the saved key, but only for the same address.
    const made = await connect({ ...typed, key: typed.key || (old && new URL(old.url).origin === new URL(typed.url).origin ? old.key : "") });
    this.saveServices([...this.cfg.services.filter((s) => s !== old), made]);
    return made.models.length;
  }

  removeService(name: string) {
    this.saveServices(this.cfg.services.filter((s) => s.name !== name));
  }

  private saveServices(services: Config["services"]) {
    saveConfig({ services });
    this.cfg.services = services;
    const now = this.agent?.backend;
    if (now?.kind !== "openai" || this.running) return;
    const next = this.serviceModel(`api:${now.service}|${now.model}`);
    if (next) return this.useBackend(next);
    this.keepMessages();
    this.agent = null;
    this.status();
  }

  /** Holds on to the conversation while no model is chosen. */
  private keepMessages() {
    this.restored = this.agent?.messages.slice(1) ?? this.restored;
  }

  /** A scheduled task may start when no model is running. Then the one last used here is started for it. */
  private async wake(signal: AbortSignal): Promise<Backend | null> {
    const all = findGgufs(this.cfg.modelDirs);
    const gguf = all.find((g) => g.path === this.choices.gguf) ?? (all.length === 1 ? all[0] : null);
    if (!gguf) return null;
    this.add("notice", `Starting ${gguf.name}.`);
    return this.servers.startChat(gguf, signal);
  }

  async useModel(id: string) {
    if (this.running) return;
    const online = this.serviceModel(id);
    this.choices.serviceModel = online ? id : undefined;
    this.saveChoices();
    if (online) return this.useBackend(online);
    if (id.startsWith("live:")) {
      const b = (await this.servers.backends()).find((x) => `live:${x.url}|${x.model}` === id);
      if (b) this.useBackend(b);
      return;
    }
    const gguf = findGgufs(this.cfg.modelDirs).find((g) => `file:${g.path}` === id);
    if (gguf) {
      this.choices.gguf = gguf.path;
      this.saveChoices();
    }
    if (gguf) await this.task(`Start ${gguf.name}`, async (_, signal) => this.useBackend(await this.servers.startChat(gguf, signal)));
  }

  async setup() {
    assertReachable("https://huggingface.co");
    await this.task("Install the autocomplete and search models", async (entry, signal) => {
      const progress = (line: string) => {
        entry.detail = line.slice(0, 200);
        this.changed(entry);
      };
      this.fim = await this.servers.helper("autocomplete", true, progress, signal);
      this.index.target = await this.servers.helper("embedding", true, progress, signal);
      entry.detail = undefined;
    });
    void this.index.update(this.files);
  }
}
