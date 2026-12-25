import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { resolveInside } from "./tools.ts";

export type Activity = { at: string; by: "model" | "you"; what: string; detail: string; result: string; allowed: string; model: string };

/** A lasting record of what was done in this project, kept in its .locode folder. */
export class ActivityLog {
  private root: string;
  constructor(root: string) {
    this.root = root;
  }
  private path(name: string) {
    const dir = resolveInside(this.root, ".locode");
    mkdirSync(dir, { recursive: true });
    if (!existsSync(join(dir, ".gitignore"))) writeFileSync(join(dir, ".gitignore"), "*\n");
    return resolveInside(this.root, `.locode/${name}`);
  }

  add(a: Omit<Activity, "at">) {
    try {
      appendFileSync(this.path("activity.jsonl"), `${JSON.stringify({ at: new Date().toISOString(), ...a, detail: a.detail.slice(0, 4000) })}\n`, { mode: 0o600 });
    } catch {}
  }

  read(): Activity[] {
    try {
      return readFileSync(this.path("activity.jsonl"), "utf8").split("\n").flatMap((l) => {
        try {
          return l ? [JSON.parse(l)] : [];
        } catch {
          return [];
        }
      });
    } catch {
      return [];
    }
  }

  /** Writes a readable copy and returns its path in the project. */
  report(): string {
    const cell = (s: string) => s.replace(/\s+/g, " ").replaceAll("|", "\\|").replaceAll("`", "'").trim();
    const rows = this.read().map((a) => `| ${a.at.replace("T", " ").slice(0, 19)} | ${a.by === "you" ? "You" : `Model (${cell(a.model)})`} | ${a.what} | \`${cell(a.detail).slice(0, 500) || "-"}\` | ${cell(a.result)} | ${a.allowed} |`);
    writeFileSync(this.path("activity.md"), `# Activity in this project\n\nTimes are in UTC.\n\n| Time | Who | Action | Detail | Result | Permission |\n|---|---|---|---|---|---|\n${rows.join("\n")}\n`, { mode: 0o600 });
    return ".locode/activity.md";
  }
}
