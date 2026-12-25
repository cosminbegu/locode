import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { configPath } from "./config.ts";

/** When: at a time on some days, or again and again after a number of minutes. */
export type When = { time: string; /** 0 is Sunday. */ days: number[] } | { every: number };
export type Schedule = { id: string; root: string; kind: "task" | "web"; /** What the model should do, or the name of a saved web task. */ what: string; when: When; on: boolean; /** Times before this are not made up for. */ since: number };
export type Run = { id: string; schedule: string; root: string; what: string; start: number; end: number; state: "running" | "ok" | "failed" | "stopped"; output: string };

const path = (name: string) => join(dirname(configPath), name);
function load<T>(name: string): T[] {
  try {
    return JSON.parse(readFileSync(path(name), "utf8"));
  } catch {
    return [];
  }
}
function save(name: string, all: unknown[]) {
  mkdirSync(dirname(configPath), { recursive: true });
  writeFileSync(`${path(name)}.partial`, JSON.stringify(all, null, 1), { mode: 0o600 });
  renameSync(`${path(name)}.partial`, path(name));
}

export function checkWhen(w: any): When {
  if (w && "every" in w) {
    const every = Math.round(Number(w.every));
    if (!(every >= 5 && every <= 10_080)) throw new Error("Choose between 5 minutes and 7 days.");
    return { every };
  }
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(w?.time)) throw new Error("Choose a time.");
  const days = [...new Set((Array.isArray(w.days) ? w.days : []).map(Number))].filter((d: any) => d >= 0 && d <= 6).sort() as number[];
  if (!days.length) throw new Error("Choose at least one day.");
  return { time: w.time, days };
}

/** The latest planned time that is not after now. */
export function lastTime(s: Schedule, now: number): number {
  if ("every" in s.when) {
    const step = s.when.every * 60_000;
    return s.since + Math.floor((now - s.since) / step) * step;
  }
  const [h, m] = s.when.time.split(":").map(Number);
  for (let back = 0; back <= 7; back++) {
    const d = new Date(now);
    d.setDate(d.getDate() - back);
    d.setHours(h, m, 0, 0);
    if (d.getTime() <= now && s.when.days.includes(d.getDay())) return d.getTime();
  }
  return 0;
}

export function nextTime(s: Schedule, now: number): number {
  if ("every" in s.when) return lastTime(s, now) + s.when.every * 60_000;
  const [h, m] = s.when.time.split(":").map(Number);
  for (let on = 0; on <= 7; on++) {
    const d = new Date(now);
    d.setDate(d.getDate() + on);
    d.setHours(h, m, 0, 0);
    if (d.getTime() > now && s.when.days.includes(d.getDay())) return d.getTime();
  }
  return 0;
}

export type Start = (job: { kind: "task" | "web"; what: string; root: string }, onOutput: (all: string) => void) => { stop(): void; done: Promise<{ ok: boolean; output: string }> };

/** Starts tasks at their times, one after another, and keeps what they printed. */
export class Scheduler {
  private all = load<Schedule>("schedules.json");
  private past = load<Run>("runs.json").map((r) => (r.state === "running" ? { ...r, state: "stopped" as const, end: r.start } : r));
  private queue: Schedule[] = [];
  private now: { run: Run; stop(): void } | null = null;
  private timer: NodeJS.Timeout | null = null;
  private start: Start;
  private changed: () => void;
  private finished: (r: Run) => void;

  constructor(start: Start, changed: () => void, finished: (r: Run) => void) {
    this.start = start;
    this.changed = changed;
    this.finished = finished;
  }

  watch() {
    this.timer ??= setInterval(() => this.look(), 15_000);
    this.look();
  }

  /** A time that was missed, because the computer slept or locode was closed, is made up for once. */
  look(now = Date.now()) {
    for (const s of this.all) {
      const due = s.on ? lastTime(s, now) : 0;
      if (due <= s.since || this.queue.includes(s) || this.now?.run.schedule === s.id) continue;
      s.since = due;
      this.queue.push(s);
      this.keep();
    }
    void this.next();
  }

  private async next() {
    if (this.now || !this.queue.length) return;
    const s = this.queue.shift()!;
    const run: Run = { id: randomUUID(), schedule: s.id, root: s.root, what: s.what, start: Date.now(), end: 0, state: "running", output: "" };
    this.past = [run, ...this.past].slice(0, 100);
    let told = 0;
    try {
      if (!existsSync(s.root)) throw new Error(`The folder ${s.root} is gone.`);
      const job = this.start(s, (all) => {
        run.output = all.slice(-20_000);
        if (Date.now() - told > 700) (told = Date.now()), this.changed();
      });
      this.now = { run, stop: job.stop };
      this.changed();
      const r = await job.done;
      run.output = r.output.slice(-20_000);
      if (run.state === "running") run.state = r.ok ? "ok" : "failed";
    } catch (e) {
      run.state = "failed";
      run.output = (e as Error).message;
    }
    run.end = Date.now();
    this.now = null;
    this.keep();
    this.finished(run);
    void this.next();
  }

  private keep() {
    save("schedules.json", this.all);
    save("runs.json", this.past);
    this.changed();
  }

  view(now = Date.now()) {
    return { schedules: this.all.map((s) => ({ ...s, next: s.on ? nextTime(s, now) : 0, waiting: this.queue.includes(s) })), runs: this.past };
  }

  /** Without an id, adds one. */
  put(s: { id?: string; root: string; kind: string; what: string; when: unknown }) {
    const what = String(s.what ?? "").trim();
    if (!what) throw new Error(s.kind === "web" ? "Choose a saved web task." : "Say what the model should do.");
    const next: Schedule = { id: s.id ?? randomUUID(), root: s.root, kind: s.kind === "web" ? "web" : "task", what, when: checkWhen(s.when), on: true, since: Date.now() };
    this.all = [...this.all.filter((x) => x.id !== next.id), next];
    this.keep();
  }

  switch(id: string, on: boolean) {
    const s = this.all.find((x) => x.id === id);
    if (!s) return;
    Object.assign(s, { on, since: Date.now() });
    this.keep();
  }

  remove(id: string) {
    this.all = this.all.filter((x) => x.id !== id);
    this.queue = this.queue.filter((x) => x.id !== id);
    this.keep();
  }

  runNow(id: string) {
    const s = this.all.find((x) => x.id === id);
    if (!s || this.queue.includes(s) || this.now?.run.schedule === id) return;
    this.queue.push(s);
    this.changed();
    void this.next();
  }

  stop() {
    if (!this.now) return;
    this.now.run.state = "stopped";
    this.now.stop();
  }

  clear() {
    this.past = this.past.filter((r) => r.state === "running");
    this.keep();
  }

  get active() {
    return this.all.some((s) => s.on);
  }
  get busy() {
    return !!this.now;
  }

  close() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.queue = [];
    this.stop();
  }
}
