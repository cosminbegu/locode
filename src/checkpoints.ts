import { appendFileSync, existsSync, lstatSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { git } from "./git.ts";

export type Checkpoint = { id: string; when: number; label: string };
const KEEP = 100;
const LARGE = 20_000_000;

/**
 * Copies of the whole project from before each step, including changes made by commands.
 * They live in a separate repository in the cache folder, so the project's own Git history is never touched.
 */
export class Checkpoints {
  private root: string;
  private dir: string;
  private queue: Promise<unknown> = Promise.resolve();
  private lastTree = "";
  private lastId = "";
  private count = 0;

  constructor(root: string, cache: string) {
    this.root = root;
    this.dir = join(cache, "checkpoints.git");
  }

  private git(args: string[], timeout = 60_000): Promise<string> {
    const who = { GIT_AUTHOR_NAME: "locode", GIT_AUTHOR_EMAIL: "locode@localhost", GIT_COMMITTER_NAME: "locode", GIT_COMMITTER_EMAIL: "locode@localhost" };
    return git(this.root, ["-c", "core.autocrlf=false", "-c", "core.hooksPath=/dev/null", "-c", "advice.addEmbeddedRepo=false", "-c", "gc.auto=0", ...args], { timeout, env: { ...who, GIT_DIR: this.dir, GIT_WORK_TREE: this.root, GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null", GIT_CONFIG_NOSYSTEM: "1" } });
  }

  /** One at a time, because they share an index. */
  private inTurn<T>(work: () => Promise<T>): Promise<T> {
    const next = this.queue.then(work, work);
    this.queue = next.catch(() => {});
    return next;
  }

  private async prepare() {
    if (existsSync(join(this.dir, "info", "attributes"))) return;
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    await git(this.root, ["init", "-q", "--bare", this.dir]);
    await this.git(["config", "core.bare", "false"]);
    mkdirSync(join(this.dir, "info"), { recursive: true });
    writeFileSync(join(this.dir, "info", "exclude"), ["node_modules/", ".venv/", "venv/", "__pycache__/", ".locode/", ".DS_Store", ""].join("\n"));
    // Keeps every byte as it is, whatever the project's own rules say about line endings or filters.
    writeFileSync(join(this.dir, "info", "attributes"), "* -text -filter -ident\n");
  }

  private async tree(): Promise<string> {
    await this.prepare();
    const fresh = (await this.git(["ls-files", "-o", "--exclude-standard", "-z"])).split("\0").filter(Boolean);
    const large = fresh.filter((f) => {
      try {
        return lstatSync(join(this.root, f)).size > LARGE;
      } catch {
        return false;
      }
    });
    if (large.length) appendFileSync(join(this.dir, "info", "exclude"), large.map((f) => `/${f.replace(/[\\*?[\]! #]/g, "\\$&")}\n`).join(""));
    await this.git(["add", "-A", "--ignore-errors", "."]);
    return (await this.git(["write-tree"])).trim();
  }

  /** Saves the project as it is now. Nothing new is stored when nothing changed. */
  save(label: string): Promise<string> {
    return this.inTurn(() => this.store(label));
  }

  private async store(label: string): Promise<string> {
    const tree = await this.tree();
    if (tree === this.lastTree) return this.lastId;
    const now = Date.now();
    const commit = (await this.git(["commit-tree", tree, "-m", label.replace(/\s+/g, " ").slice(0, 120) || "Checkpoint"])).trim();
    const id = `${now}-${String(this.count++).padStart(4, "0")}`;
    await this.git(["update-ref", `refs/checkpoints/${id}`, commit]);
    this.lastTree = tree;
    this.lastId = id;
    const all = await this.read();
    if (all.length > KEEP + 20) {
      for (const c of all.slice(KEEP)) await this.git(["update-ref", "-d", `refs/checkpoints/${c.id}`]);
      await this.git(["gc", "-q", "--prune=now"], 120_000).catch(() => {});
    }
    return id;
  }

  private async read(): Promise<Checkpoint[]> {
    if (!existsSync(join(this.dir, "info", "attributes"))) return [];
    const out = await this.git(["for-each-ref", "--sort=-refname", "--format=%(refname:lstrip=2)%00%(subject)", "refs/checkpoints"]);
    return out.split("\n").filter(Boolean).map((l) => {
      const [id, label] = l.split("\0");
      return { id, label, when: Number(id.split("-")[0]) };
    });
  }

  list(): Promise<Checkpoint[]> {
    return this.inTurn(() => this.read());
  }

  private ref(id: string) {
    if (!/^\d+-\d+$/.test(id)) throw new Error("This checkpoint does not exist.");
    return `refs/checkpoints/${id}`;
  }

  private async compare(from: string, to: string): Promise<string[]> {
    return (await this.git(["diff", "--no-renames", "--name-only", "-z", from, to])).split("\0").filter(Boolean);
  }

  /** The files that going back would change. */
  difference(id: string): Promise<string[]> {
    return this.inTurn(async () => this.compare(await this.tree(), this.ref(id)));
  }

  /** Saves the present state first, so that going back can itself be reversed. */
  restore(id: string): Promise<string[]> {
    return this.inTurn(async () => {
      const ref = this.ref(id);
      const [target] = (await this.read()).filter((c) => c.id === id);
      if (!target) throw new Error("This checkpoint does not exist.");
      await this.store(`Before going back to: ${target.label}`);
      const files = await this.compare(this.lastTree, ref);
      await this.git(["read-tree", "--reset", "-u", ref]);
      this.lastTree = "";
      return files;
    });
  }
}
