import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import type { Message } from "./llm.ts";
import type { Entry } from "./session.ts";
import { resolveInside } from "./tools.ts";
import type { Usage } from "./usage.ts";

export type Conversation = { version: 1; id: string; title: string; created: number; updated: number; root: string; entries: Entry[]; messages: Message[]; /** What online models used in this conversation. */ usage?: Usage };
export type ConversationInfo = { id: string; title: string; updated: number; requests: number };

const ID = /^[\w-]{1,80}$/;

function parse(text: string): Conversation | null {
  try {
    const c = JSON.parse(text);
    if (!ID.test(c.id) || typeof c.title !== "string" || typeof c.updated !== "number" || !Array.isArray(c.entries) || !Array.isArray(c.messages)) return null;
    return { ...c, messages: repair(c.messages) };
  } catch {
    return null;
  }
}

/** A chat saved in the middle of a step can lack tool answers, which model servers reject. */
export function repair(messages: Message[]): Message[] {
  const out: Message[] = [];
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i];
    out.push(m);
    if (!m.toolCalls?.length) continue;
    const answered = new Set<string | undefined>();
    while (messages[i + 1]?.role === "tool") {
      out.push(messages[++i]);
      answered.add(messages[i].toolCallId);
    }
    for (const c of m.toolCalls) if (!answered.has(c.id)) out.push({ role: "tool", content: "The app closed before this finished.", toolCallId: c.id, toolName: c.name });
  }
  return out;
}

function writeWhole(path: string, text: string) {
  const partial = `${path}.partial`;
  writeFileSync(partial, text, { mode: 0o600 });
  renameSync(partial, path);
}

/** Conversations of one project, kept in its .locode folder and optionally copied to a backup folder. */
export class Conversations {
  private root: string;
  private seen = new Map<string, { mtime: number; info: ConversationInfo }>();

  constructor(root: string) {
    this.root = root;
  }

  private get dir() {
    return resolveInside(this.root, ".locode/conversations");
  }

  private file(dir: string, id: string) {
    if (!ID.test(id)) throw new Error("This conversation name is not valid.");
    return join(dir, `${id}.json`);
  }

  list(): ConversationInfo[] {
    const dir = this.dir;
    if (!existsSync(dir)) return [];
    const out: ConversationInfo[] = [];
    for (const name of readdirSync(dir)) {
      if (!name.endsWith(".json")) continue;
      const path = join(dir, name);
      const mtime = statSync(path).mtimeMs;
      let known = this.seen.get(name);
      if (known?.mtime !== mtime) {
        const c = parse(readFileSync(path, "utf8"));
        if (!c || `${c.id}.json` !== name) continue;
        known = { mtime, info: { id: c.id, title: c.title, updated: c.updated, requests: c.entries.filter((e) => e.kind === "user").length } };
        this.seen.set(name, known);
      }
      out.push(known.info);
    }
    return out.sort((a, b) => b.updated - a.updated);
  }

  load(id: string): Conversation {
    const c = parse(readFileSync(this.file(this.dir, id), "utf8"));
    if (!c) throw new Error("This conversation file is damaged.");
    return c;
  }

  save(c: Conversation) {
    const dir = this.dir;
    mkdirSync(dir, { recursive: true });
    // Chats can hold private code and command output, so git should not pick them up.
    const ignore = resolveInside(this.root, ".locode/.gitignore");
    if (!existsSync(ignore)) writeFileSync(ignore, "*\n");
    writeWhole(this.file(dir, c.id), JSON.stringify(c));
  }

  remove(id: string) {
    rmSync(this.file(this.dir, id), { force: true });
  }

  private backupDir(base: string) {
    return join(base, "locode conversations", basename(this.root));
  }

  backup(base: string, id: string) {
    if (!existsSync(base)) throw new Error(`The backup folder ${base} is not available.`);
    const from = this.file(this.dir, id);
    if (!existsSync(from)) return;
    const dir = this.backupDir(base);
    mkdirSync(dir, { recursive: true });
    writeWhole(this.file(dir, id), readFileSync(from, "utf8"));
  }

  /** Copies conversations that are missing or older in the project. Never overwrites a newer one. */
  restore(base: string): number {
    const dir = this.backupDir(base);
    if (!existsSync(dir)) throw new Error(`There is no backup of ${basename(this.root)} in that folder.`);
    const have = new Map(this.list().map((c) => [c.id, c.updated]));
    let count = 0;
    for (const name of readdirSync(dir)) {
      if (!name.endsWith(".json")) continue;
      const c = parse(readFileSync(join(dir, name), "utf8"));
      if (!c || (have.get(c.id) ?? 0) >= c.updated) continue;
      this.save({ ...c, root: this.root });
      count++;
    }
    return count;
  }
}

/** Folders that Google Drive for desktop keeps in sync. */
export function googleDriveFolders(platform = process.platform, home = homedir()): string[] {
  const out: string[] = [];
  const pick = (mount: string) => {
    try {
      const names = readdirSync(mount, { withFileTypes: true })
        .filter((e) => !e.name.startsWith(".") && !e.isFile())
        .map((e) => e.name);
      const mine = names.find((n) => n === "My Drive") ?? names.find((n) => !/^(Shared drives|Other computers)$/.test(n));
      if (mine) out.push(join(mount, mine));
    } catch {}
  };
  if (platform === "darwin") {
    const cloud = join(home, "Library", "CloudStorage");
    try {
      for (const n of readdirSync(cloud)) if (n.startsWith("GoogleDrive-")) pick(join(cloud, n));
    } catch {}
  } else if (platform === "win32") {
    for (const letter of "GHIJKLMNOPQRSTUVWXYZDEF") if (existsSync(`${letter}:\\My Drive`)) out.push(`${letter}:\\My Drive`);
    if (existsSync(join(home, "My Drive"))) out.push(join(home, "My Drive"));
  }
  return out;
}
