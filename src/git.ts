import { execFile } from "node:child_process";
import { existsSync, lstatSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { decodeText } from "./buffer.ts";

export type Change = { path: string; from?: string; state: "new" | "changed" | "deleted" | "renamed" | "conflict" };
export type GitView = { repo: boolean; branch: string; branches: string[]; ahead: number; behind: number; upstream: string; remote: boolean; changes: Change[]; log: { id: string; subject: string; author: string; when: number }[] };

/** Runs git without letting settings stored inside a project start other programs. */
export function git(cwd: string, args: string[], opts: { env?: NodeJS.ProcessEnv; timeout?: number; input?: string } = {}): Promise<string> {
  const clean = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^GIT_(DIR|WORK_TREE|INDEX_FILE|OBJECT_DIRECTORY|COMMON_DIR)$/.test(k)));
  return new Promise((done, fail) => {
    const child = execFile("git", ["--no-optional-locks", "-c", "core.fsmonitor=false", "-c", "core.quotepath=false", ...args], { cwd, env: { ...clean, GIT_TERMINAL_PROMPT: "0", GIT_PAGER: "cat", LC_ALL: "C", ...opts.env }, maxBuffer: 256 << 20, timeout: opts.timeout ?? 60_000, windowsHide: true }, (e: any, out, err) => {
      if (!e) return done(out);
      if (e.code === "ENOENT") return fail(new Error("Git is not installed on this computer."));
      fail(new Error(e.killed ? "Git took too long and was stopped." : (err || out || e.message).trim().split("\n").slice(-6).join("\n")));
    });
    child.stdin?.on("error", () => {});
    child.stdin?.end(opts.input ?? "");
  });
}

export class Git {
  private root: string;
  constructor(root: string) {
    this.root = root;
  }

  private async top(): Promise<string> {
    return (await git(this.root, ["rev-parse", "--show-toplevel"])).replace(/\r?\n$/, "");
  }

  private async run(args: string[], timeout?: number): Promise<string> {
    return git(await this.top(), ["--literal-pathspecs", ...args], { timeout });
  }

  async changes(): Promise<{ branch: string; ahead: number; behind: number; upstream: string; changes: Change[] }> {
    const parts = (await git(this.root, ["status", "--porcelain=v2", "--branch", "-uall", "-z", "--", "."])).split("\0");
    const out = { branch: "", ahead: 0, behind: 0, upstream: "", changes: [] as Change[] };
    for (let i = 0; i < parts.length; i++) {
      const p = parts[i];
      if (p.startsWith("# branch.head ")) out.branch = p.slice(14);
      else if (p.startsWith("# branch.upstream ")) out.upstream = p.slice(18);
      else if (p.startsWith("# branch.ab ")) [out.ahead, out.behind] = p.slice(12).split(" ").map((n) => Math.abs(Number(n)));
      else if (p.startsWith("? ")) out.changes.push({ path: p.slice(2), state: "new" });
      else if (p.startsWith("u ")) out.changes.push({ path: p.split(" ").slice(10).join(" "), state: "conflict" });
      else if (p.startsWith("1 ")) {
        const f = p.split(" ");
        out.changes.push({ path: f.slice(8).join(" "), state: f[1].includes("D") ? "deleted" : f[1].startsWith("A") ? "new" : "changed" });
      } else if (p.startsWith("2 ")) out.changes.push({ path: p.split(" ").slice(9).join(" "), from: parts[++i], state: "renamed" });
    }
    return out;
  }

  async view(): Promise<GitView> {
    const none: GitView = { repo: false, branch: "", branches: [], ahead: 0, behind: 0, upstream: "", remote: false, changes: [], log: [] };
    try {
      await this.top();
    } catch (e) {
      if (/not a git repository/i.test((e as Error).message)) return none;
      throw e;
    }
    const [state, branches, remotes, log] = await Promise.all([
      this.changes(),
      this.run(["for-each-ref", "--format=%(refname:short)", "--sort=-committerdate", "refs/heads"]),
      this.run(["remote"]),
      this.run(["log", "-20", "--format=%h%x00%s%x00%an%x00%ct"]).catch(() => ""),
    ]);
    return {
      repo: true,
      ...state,
      branches: branches.split("\n").filter(Boolean),
      remote: !!remotes.trim(),
      log: log.split("\n").filter(Boolean).map((l) => {
        const [id, subject, author, when] = l.split("\0");
        return { id, subject, author, when: Number(when) * 1000 };
      }),
    };
  }

  /** The committed text and the text on disk, or a note when the file cannot be shown. */
  async versions(change: Change): Promise<{ before: string; after: string; note?: string }> {
    const top = await this.top();
    const abs = join(top, change.path);
    const show = (b: string) => (b.includes("\0") ? null : b);
    const before = change.state === "new" ? "" : show(await git(top, ["cat-file", "-p", `HEAD:${change.from ?? change.path}`]).catch(() => ""));
    let after: string | null = "";
    if (existsSync(abs) && lstatSync(abs).isFile()) after = lstatSync(abs).size > 5_000_000 ? null : show(decodeText(readFileSync(abs)));
    return before === null || after === null ? { before: "", after: "", note: "This file is binary or too large to show." } : { before, after };
  }

  private paths(changes: Change[]): string[] {
    if (!changes.length) throw new Error("Choose at least one file.");
    return changes.flatMap((c) => (c.from ? [c.path, c.from] : [c.path]));
  }

  /** The chosen changes as text. New files are included in full. */
  async diff(changes: Change[]): Promise<string> {
    const known = changes.filter((c) => c.state !== "new");
    const old = known.length ? await this.run(["diff", "--no-ext-diff", "--no-textconv", "HEAD", "--", ...this.paths(known)]).catch(() => "") : "";
    const fresh = await Promise.all(changes.filter((c) => c.state === "new").map(async (c) => `New file ${c.path}:\n${(await this.versions(c)).after}`));
    return [old, ...fresh].filter(Boolean).join("\n");
  }

  async commit(message: string, changes: Change[]): Promise<string> {
    if (!message.trim()) throw new Error("Write a message that describes the change.");
    const paths = this.paths(changes);
    await this.run(["add", "-A", "--", ...paths]);
    // Files that were not chosen stay out of the commit, even if they were staged elsewhere.
    const merging = existsSync(join(await this.top(), ".git", "MERGE_HEAD"));
    await this.run(["commit", "-m", message, ...(merging ? [] : ["--only", "--", ...paths])], 180_000);
    return (await this.run(["rev-parse", "--short", "HEAD"])).trim();
  }

  async discard(changes: Change[]) {
    const top = await this.top();
    for (const c of changes) {
      if (c.state === "new") {
        await this.run(["rm", "--cached", "-q", "--ignore-unmatch", "--", c.path]);
        rmSync(join(top, c.path), { force: true });
      } else {
        await this.run(["restore", "--source=HEAD", "--staged", "--worktree", "--", c.from ?? c.path]);
        if (c.from) {
          await this.run(["rm", "--cached", "-q", "--ignore-unmatch", "--", c.path]);
          rmSync(join(top, c.path), { force: true });
        }
      }
    }
  }

  async switchTo(branch: string, create: boolean) {
    if (branch.startsWith("-")) throw new Error("A branch name cannot start with a dash.");
    await this.run(create ? ["switch", "-c", branch] : ["switch", branch]);
  }
  async init() {
    await git(this.root, ["init", "-q"]);
  }
  async pull() {
    return (await this.run(["pull", "--ff-only"], 180_000)).trim();
  }
  async push() {
    const { upstream } = await this.changes();
    if (upstream) return void (await this.run(["push"], 180_000));
    const remotes = (await this.run(["remote"])).split("\n").filter(Boolean);
    if (!remotes.length) throw new Error("This project has no remote repository yet. Add one in the terminal with: git remote add origin <address>");
    await this.run(["push", "-u", remotes.includes("origin") ? "origin" : remotes[0], "HEAD"], 180_000);
  }
}
