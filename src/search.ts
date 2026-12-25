import { isDocument } from "./documents.ts";
import { execFile } from "node:child_process";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { promisify } from "node:util";
import { embed, type EmbedTarget } from "./llm.ts";

const exec = promisify(execFile);
const SKIP_DIRS = new Set([".git", ".locode", "node_modules", "dist", "build", "target", "vendor", ".venv", "venv", "__pycache__", ".next", ".cache", "coverage", ".idea", ".DS_Store"]);
const BINARY = /\.(png|jpe?g|gif|webp|ico|icns|zip|gz|tgz|xz|7z|dmg|gguf|safetensors|bin|exe|dylib|so|o|a|class|jar|wasm|woff2?|ttf|otf|mp[34]|mov|wav|sqlite|db|xls|doc|ppt|pyc|DS_Store)$/i;
const HIDDEN = /\.(DS_Store|pyc)$/i;
const NOISE = /(^|\/)(package-lock\.json|yarn\.lock|pnpm-lock\.yaml|Cargo\.lock|poetry\.lock|uv\.lock|go\.sum)$|\.min\.(js|css)$|\.map$/;
const MAX_FILES = 20000;
const MAX_BYTES = 400_000;

/** Files the model can read as text. */
export async function listFiles(root: string): Promise<string[]> {
  return (await listAll(root)).files;
}

/** Also returns the other ones, such as pictures and programs, which are only shown. */
export async function listAll(root: string): Promise<{ files: string[]; others: string[] }> {
  const all = await listPaths(root);
  const split = (binary: boolean) => all.filter((f) => BINARY.test(f) === binary).slice(0, MAX_FILES);
  return { files: split(false), others: split(true) };
}

export async function listPaths(root: string): Promise<string[]> {
  try {
    const { stdout } = await exec("git", ["ls-files", "-co", "--exclude-standard", "-z"], { cwd: root, maxBuffer: 64 << 20 });
    const seen = [...new Set(stdout.split("\0"))].filter((f) => {
      if (!f || HIDDEN.test(f)) return false;
      try {
        return statSync(join(root, f)).isFile();
      } catch {
        return false;
      }
    });
    return seen.sort();
  } catch {}
  const out: string[] = [];
  let binaries = 0;
  const full = () => out.length - Math.min(binaries, MAX_FILES) >= MAX_FILES;
  const walk = (dir: string, depth: number) => {
    if (full() || depth > 12) return;
    let entries;
    try {
      entries = readdirSync(join(root, dir), { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (full()) return;
      const rel = dir ? `${dir}/${e.name}` : e.name;
      if (e.isDirectory()) SKIP_DIRS.has(e.name) || walk(rel, depth + 1);
      else if (e.isFile() && !HIDDEN.test(e.name) && (!BINARY.test(e.name) || ++binaries <= MAX_FILES)) out.push(rel);
    }
  };
  walk("", 0);
  return out;
}

/** Folders with nothing in them, which a list of files cannot show. */
export async function listEmptyFolders(root: string): Promise<string[]> {
  const ignored = new Set<string>();
  try {
    const { stdout } = await exec("git", ["ls-files", "-oi", "--exclude-standard", "--directory", "-z"], { cwd: root, maxBuffer: 64 << 20 });
    for (const p of stdout.split("\0")) if (p.endsWith("/")) ignored.add(p.slice(0, -1));
  } catch {}
  const out: string[] = [];
  let visited = 0;
  const walk = (dir: string, depth: number) => {
    if (depth > 12 || ++visited > 5000) return;
    let entries;
    try {
      entries = readdirSync(join(root, dir), { withFileTypes: true }).filter((e) => e.name !== ".DS_Store");
    } catch {
      return;
    }
    if (dir && !entries.length) out.push(dir);
    for (const e of entries) {
      const rel = dir ? `${dir}/${e.name}` : e.name;
      if (e.isDirectory() && !SKIP_DIRS.has(e.name) && !ignored.has(rel)) walk(rel, depth + 1);
    }
  };
  walk("", 0);
  return out;
}

export function isBinary(buf: Buffer): boolean {
  return buf.subarray(0, 8000).includes(0);
}

export type Chunk = { path: string; start: number; end: number; text: string };

/** Splits at the shallowest line near the target size so functions tend to stay whole. */
export function chunkFile(path: string, text: string): Chunk[] {
  const lines = text.split("\n").map((l) => l.slice(0, 400));
  const chunks: Chunk[] = [];
  let start = 0;
  while (start < lines.length) {
    let end = Math.min(lines.length, start + 60);
    if (end < lines.length) {
      let best = Infinity;
      for (let i = start + 60; i > start + 20; i--) {
        const l = lines[i];
        if (!l.trim() || /^\s*[)\]}]/.test(l)) continue;
        const depth = l.match(/^\s*/)![0].length + (lines[i - 1].trim() ? 0.5 : 0);
        if (depth < best) [best, end] = [depth, i];
      }
    }
    const body = lines.slice(start, end).join("\n").slice(0, 3500);
    if (body.trim()) chunks.push({ path, start: start + 1, end, text: body });
    start = end;
  }
  return chunks;
}

export function identifierTerms(s: string): string[] {
  const out = new Set<string>();
  for (const w of s.match(/[\p{L}\p{N}_]+/gu) ?? []) {
    out.add(w.toLowerCase());
    for (const p of w.split(/_|(?<=[a-z0-9])(?=[A-Z])|(?<=[A-Z])(?=[A-Z][a-z])/)) if (p.length > 1) out.add(p.toLowerCase());
  }
  return [...out];
}

export type Hit = Chunk & { score: number };

export class CodeIndex {
  root: string;
  db: DatabaseSync;
  target: EmbedTarget | null = null;
  status = "not indexed";
  onStatus: () => void = () => {};
  private running: Promise<void> | null = null;
  private vectors: { id: number; v: Float32Array }[] | null = null;

  constructor(root: string, dbPath: string) {
    this.root = root;
    this.db = new DatabaseSync(dbPath);
    this.db.exec(`
      pragma journal_mode = wal;
      pragma busy_timeout = 3000;
      create table if not exists files (path text primary key, mtime real, size integer);
      create table if not exists chunks (id integer primary key, path text, start integer, end integer, text text, vec blob);
      create index if not exists chunks_path on chunks(path);
      create virtual table if not exists fts using fts5(terms, path_terms, content='');
      create table if not exists meta (k text primary key, v text);
    `);
  }

  private setStatus(s: string) {
    this.status = s;
    this.onStatus();
  }

  update(files: string[]): Promise<void> {
    this.running ??= this.doUpdate(files)
      .catch((e) => this.setStatus(`index error: ${e.message}`))
      .finally(() => (this.running = null));
    return this.running;
  }

  private remove(path: string) {
    const rows = this.db.prepare("select id, text, path from chunks where path = ?").all(path) as any[];
    const del = this.db.prepare("insert into fts(fts, rowid, terms, path_terms) values ('delete', ?, ?, ?)");
    for (const r of rows) del.run(r.id, identifierTerms(r.text).join(" "), identifierTerms(r.path).join(" "));
    this.db.prepare("delete from chunks where path = ?").run(path);
    this.db.prepare("delete from files where path = ?").run(path);
  }

  private async doUpdate(files: string[]) {
    const known = new Map((this.db.prepare("select path, mtime, size from files").all() as any[]).map((r) => [r.path, r]));
    const current = new Set<string>();
    const changed: { path: string; mtime: number; size: number }[] = [];
    for (const path of files) {
      if (NOISE.test(path) || isDocument(path)) continue;
      try {
        const st = statSync(join(this.root, path));
        if (st.size > MAX_BYTES) continue;
        current.add(path);
        const k = known.get(path);
        if (!k || k.mtime !== st.mtimeMs || k.size !== st.size) changed.push({ path, mtime: st.mtimeMs, size: st.size });
      } catch {}
    }
    const gone = [...known.keys()].filter((p) => !current.has(p));
    if (gone.length || changed.length) this.vectors = null;

    const addChunk = this.db.prepare("insert into chunks (path, start, end, text) values (?, ?, ?, ?)");
    const addFts = this.db.prepare("insert into fts (rowid, terms, path_terms) values (?, ?, ?)");
    const addFile = this.db.prepare("insert or replace into files values (?, ?, ?)");
    const batches = Math.max(1, Math.ceil(changed.length / 50));
    for (let b = 0; b < batches; b++) {
      this.db.exec("begin immediate");
      try {
        if (b === 0) gone.forEach((p) => this.remove(p));
        for (const f of changed.slice(b * 50, b * 50 + 50)) {
          this.remove(f.path);
          let buf: Buffer;
          try {
            buf = readFileSync(join(this.root, f.path));
          } catch {
            continue;
          }
          if (!isBinary(buf))
            for (const c of chunkFile(f.path, buf.toString("utf8"))) {
              const { lastInsertRowid } = addChunk.run(c.path, c.start, c.end, c.text);
              addFts.run(lastInsertRowid, identifierTerms(c.text).join(" "), identifierTerms(c.path).join(" "));
            }
          addFile.run(f.path, f.mtime, f.size);
        }
        this.db.exec("commit");
      } catch (e) {
        this.db.exec("rollback");
        throw e;
      }
      this.setStatus(`indexing ${Math.min(changed.length, b * 50 + 50)}/${changed.length} files`);
      await new Promise((r) => setImmediate(r));
    }
    await this.embedPending();
    this.setStatus(`${current.size} files indexed${this.target ? "" : " (keywords only)"}`);
  }

  private async embedPending() {
    if (!this.target) return;
    const key = `${this.target.kind}:${this.target.kind === "ollama" ? this.target.model : "helper"}`;
    const prev = this.db.prepare("select v from meta where k = 'embedder'").get() as any;
    if (prev?.v !== key) {
      this.db.exec("update chunks set vec = null");
      this.db.prepare("insert or replace into meta values ('embedder', ?)").run(key);
      this.vectors = null;
    }
    const total = (this.db.prepare("select count(*) n from chunks where vec is null").get() as any).n;
    const next = this.db.prepare("select id, path, text from chunks where vec is null limit 16");
    const save = this.db.prepare("update chunks set vec = ? where id = ?");
    for (let done = 0; ; ) {
      const rows = next.all() as any[];
      if (!rows.length) break;
      let vecs: Float32Array[];
      try {
        vecs = await embed(this.target, rows.map((r) => `title: ${r.path} | text: ${r.text}`), AbortSignal.timeout(60_000));
      } catch {
        this.target = null;
        break;
      }
      rows.forEach((r, i) => save.run(new Uint8Array(vecs[i].buffer), r.id));
      this.vectors = null;
      done += rows.length;
      this.setStatus(`embedding ${done}/${total}`);
    }
  }

  async search(query: string, limit = 8): Promise<Hit[]> {
    const ranks = new Map<number, number>();
    const fuse = (ids: number[], weight: number) => ids.forEach((id, i) => ranks.set(id, (ranks.get(id) ?? 0) + weight / (20 + i)));

    const terms = identifierTerms(query).slice(0, 32);
    if (terms.length) {
      const match = terms.map((t) => `"${t}"`).join(" OR ");
      const rows = this.db.prepare("select rowid id from fts where fts match ? order by bm25(fts, 1.0, 2.0) limit 40").all(match) as any[];
      fuse(rows.map((r) => r.id), 1);
    }
    if (this.target) {
      try {
        const [q] = await embed(this.target, [`task: code retrieval | query: ${query}`], AbortSignal.timeout(10_000));
        this.vectors ??= (this.db.prepare("select id, vec from chunks where vec is not null").all() as any[]).map((r) => ({
          id: r.id,
          v: new Float32Array(r.vec.buffer.slice(r.vec.byteOffset, r.vec.byteOffset + r.vec.byteLength)),
        }));
        const scored = this.vectors
          .filter((x) => x.v.length === q.length)
          .map(({ id, v }) => {
            let s = 0;
            for (let i = 0; i < q.length; i++) s += q[i] * v[i];
            return { id, s };
          });
        scored.sort((a, b) => b.s - a.s);
        fuse(scored.slice(0, 40).map((x) => x.id), 1.3);
      } catch {}
    }
    const get = this.db.prepare("select path, start, end, text from chunks where id = ?");
    return [...ranks]
      .sort((a, b) => b[1] - a[1])
      .slice(0, limit)
      .map(([id, score]) => ({ ...(get.get(id) as any), score }))
      .filter((h) => h.path);
  }

  close() {
    this.db.close();
  }
}

export function fuzzyRank(query: string, items: string[], limit = 50): string[] {
  const q = query.toLowerCase().replace(/\s+/g, "");
  if (!q) return items.slice(0, limit);
  const scored: { item: string; s: number }[] = [];
  for (const item of items) {
    const t = item.toLowerCase();
    const base = t.lastIndexOf("/") + 1;
    let s = 0;
    const whole = t.indexOf(q, base);
    if (whole >= 0) s = 1000 - (whole - base) * 5 - (t.length - base);
    else {
      let pos = 0;
      let last = -2;
      for (const ch of q) {
        const at = t.indexOf(ch, pos);
        if (at < 0) {
          s = -1;
          break;
        }
        s += at === last + 1 ? 8 : at === base || "/_-.".includes(t[at - 1] ?? "/") ? 6 : 1;
        last = at;
        pos = at + 1;
      }
      if (s < 0) continue;
      s -= t.length / 20;
    }
    scored.push({ item, s });
  }
  return scored
    .sort((a, b) => b.s - a.s)
    .slice(0, limit)
    .map((x) => x.item);
}
