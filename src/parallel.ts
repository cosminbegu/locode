import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { constants, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { promisify } from "node:util";
import { cacheDir } from "./config.ts";
import type { Start } from "./schedules.ts";
import { listPaths } from "./search.ts";

export type Attempt = { id: string; root: string; what: string; state: "waiting" | "running" | "ok" | "failed" | "stopped"; start: number; end: number; output: string; changes: string[] };
export type Kept = { done: string[]; conflicts: string[] };
/** How the project reads and changes a file, including text that is not saved yet. Null means there is no such file. */
export type Target = { read(path: string): Buffer | null; write(path: string, data: Buffer | null): void };

const MOST = 3;
const run = promisify(execFile);
const base = () => join(cacheDir(), "parallel");
const get = (path: string) => (existsSync(path) ? readFileSync(path) : null);
const same = (a: Buffer | null, b: Buffer | null) => (a && b ? a.equals(b) : a === b);

function copy(from: string, to: string, paths: string[]) {
  for (const p of paths) {
    // A link could lead back into the project, or anywhere else.
    if (!lstatSync(join(from, p), { throwIfNoEntry: false })?.isFile()) continue;
    mkdirSync(dirname(join(to, p)), { recursive: true });
    copyFileSync(join(from, p), join(to, p), constants.COPYFILE_FICLONE);
  }
}

/** Installed packages and local settings are ignored by Git, but the work needs them. */
async function extras(from: string, to: string) {
  for (const e of readdirSync(from)) if (/^\.env/.test(e)) copy(from, to, [e]);
  for (const f of ["scope.txt", "memory.md"]) if (existsSync(join(from, ".locode", f))) copy(from, to, [`.locode/${f}`]);
  // On a Mac such a copy takes no space and hardly any time. Elsewhere the model has to install the packages.
  if (process.platform === "darwin") for (const d of ["node_modules", ".venv", "venv"]) if (existsSync(join(from, d)) && !existsSync(join(to, d))) await run("/bin/cp", ["-Rc", join(from, d), join(to, d)]).catch(() => rmSync(join(to, d), { recursive: true, force: true }));
}

/** Tasks that run at the same time, each in its own copy of the project. Nothing reaches the project until the user keeps it. */
export class Parallel {
  private all = new Map<string, Attempt>();
  private stops = new Map<string, () => void>();
  private start: Start;
  private changed: () => void;

  constructor(start: Start, changed: () => void) {
    this.start = start;
    this.changed = changed;
    try {
      for (const id of readdirSync(base())) {
        try {
          const a: Attempt = JSON.parse(readFileSync(join(base(), id, "about.json"), "utf8"));
          this.all.set(id, a.state === "running" || a.state === "waiting" ? { ...a, state: "stopped", end: a.start } : a);
        } catch {
          rmSync(join(base(), id), { recursive: true, force: true });
        }
      }
    } catch {}
  }

  private dir(id: string, part: "work" | "before") {
    return join(base(), id, part, basename(this.all.get(id)!.root));
  }
  private save(a: Attempt) {
    writeFileSync(join(base(), a.id, "about.json"), JSON.stringify(a), { mode: 0o600 });
    this.changed();
  }

  list(root: string) {
    return [...this.all.values()].filter((a) => a.root === root).sort((a, b) => b.start - a.start);
  }
  get busy() {
    return this.stops.size > 0;
  }

  async add(root: string, what: string) {
    if (!what.trim()) throw new Error("Say what the model should do.");
    const a: Attempt = { id: randomUUID(), root, what: what.trim(), state: "waiting", start: Date.now(), end: 0, output: "", changes: [] };
    mkdirSync(join(base(), a.id), { recursive: true, mode: 0o700 });
    this.all.set(a.id, a);
    this.save(a);
    void this.next();
  }

  private async next() {
    const a = [...this.all.values()].filter((x) => x.state === "waiting").sort((x, y) => x.start - y.start)[0];
    if (!a || this.stops.size >= MOST) return;
    a.state = "running";
    a.start = Date.now();
    let stopped = false;
    this.stops.set(a.id, () => (stopped = true));
    this.save(a);
    void this.next();
    try {
      const [work, before] = [this.dir(a.id, "work"), this.dir(a.id, "before")];
      mkdirSync(work, { recursive: true });
      mkdirSync(before, { recursive: true });
      // Without its own repository, Git would look for one in the folders above.
      for (const d of [work, before]) await run("git", ["init", "-q"], { cwd: d }).catch(() => {});
      copy(a.root, before, await listPaths(a.root));
      copy(before, work, await listPaths(before));
      await extras(a.root, work);
      this.settings(a.root, realpathSync(work));
      let told = 0;
      if (!stopped) {
        const job = this.start({ kind: "task", what: a.what, root: realpathSync(work) }, (all) => {
          a.output = all.slice(-20_000);
          if (Date.now() - told > 700) (told = Date.now()), this.changed();
        });
        this.stops.set(a.id, () => ((stopped = true), job.stop()));
        const r = await job.done;
        a.output = r.output.slice(-20_000);
        a.state = stopped ? "stopped" : r.ok ? "ok" : "failed";
      } else a.state = "stopped";
      a.changes = await this.differences(a.id);
    } catch (e) {
      a.state = "failed";
      a.output += `\n${(e as Error).message}`;
    }
    a.end = Date.now();
    this.stops.delete(a.id);
    if (this.all.has(a.id)) this.save(a);
    void this.next();
  }

  /** The copy uses the same model and check as the project. Sign-ins stay with the project, because two Chromes cannot share them. */
  private settings(from: string, to: string) {
    try {
      const { signIns: _, imported: __, ...choices } = JSON.parse(readFileSync(join(cacheDir(from), "settings.json"), "utf8"));
      writeFileSync(join(cacheDir(to), "settings.json"), JSON.stringify({ ...choices, imported: true }), { mode: 0o600 });
    } catch {}
  }

  private async differences(id: string): Promise<string[]> {
    const [work, before] = [this.dir(id, "work"), this.dir(id, "before")];
    const paths = new Set([...(await listPaths(work)), ...(await listPaths(before))]);
    return [...paths].filter((p) => lstatSync(join(work, p), { throwIfNoEntry: false })?.isSymbolicLink() !== true && !same(get(join(work, p)), get(join(before, p)))).sort();
  }

  private one(id: string) {
    const a = this.all.get(id);
    if (!a) throw new Error("This task is gone.");
    return a;
  }
  private file(id: string, path: string) {
    if (!this.one(id).changes.includes(path)) throw new Error("This file did not change.");
    return path;
  }

  versions(id: string, path: string): { before: string; after: string } {
    this.file(id, path);
    const text = (b: Buffer | null) => (b?.includes(0) ? "(not a text file)" : (b?.toString("utf8") ?? ""));
    return { before: text(get(join(this.dir(id, "before"), path))), after: text(get(join(this.dir(id, "work"), path))) };
  }

  /** Brings the changes into the project. A file that was changed there too is merged, or left alone if both changed the same lines. */
  async keep(id: string, target: Target): Promise<Kept> {
    const a = this.one(id);
    if (this.stops.has(id)) throw new Error("Wait until this task has finished.");
    const out: Kept = { done: [], conflicts: [] };
    for (const path of a.changes) {
      const [old, mine, now] = [get(join(this.dir(id, "before"), path)), get(join(this.dir(id, "work"), path)), target.read(path)];
      if (same(now, mine)) out.done.push(path);
      else if (same(now, old)) {
        target.write(path, mine);
        out.done.push(path);
      } else {
        const merged = old && mine && now && ![old, mine, now].some((b) => b.includes(0)) ? await merge(now, old, mine) : null;
        if (merged) {
          target.write(path, merged);
          out.done.push(path);
        } else out.conflicts.push(path);
      }
    }
    if (out.conflicts.length) {
      a.changes = out.conflicts;
      this.save(a);
    } else this.discard(id);
    return out;
  }

  stop(id: string) {
    const a = this.one(id);
    if (a.state === "waiting") {
      a.state = "stopped";
      this.save(a);
    } else this.stops.get(id)?.();
  }

  discard(id: string) {
    if (this.stops.has(id)) throw new Error("Stop this task first.");
    const work = this.dir(id, "work");
    if (existsSync(work)) rmSync(cacheDir(realpathSync(work)), { recursive: true, force: true });
    this.all.delete(id);
    rmSync(join(base(), id), { recursive: true, force: true, maxRetries: 3 });
    this.changed();
  }

  close() {
    for (const a of this.all.values()) if (a.state === "waiting") a.state = "stopped";
    for (const s of this.stops.values()) s();
  }
}

/** Null when both sides changed the same lines. */
async function merge(now: Buffer, old: Buffer, mine: Buffer): Promise<Buffer | null> {
  const dir = mkdtempSync(join(tmpdir(), "locode-merge-"));
  try {
    for (const [n, b] of [["now", now], ["old", old], ["mine", mine]] as const) writeFileSync(join(dir, n), b);
    const { stdout } = await run("git", ["merge-file", "-p", "now", "old", "mine"], { cwd: dir, encoding: "buffer", maxBuffer: 64 << 20 });
    return stdout;
  } catch {
    return null;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
