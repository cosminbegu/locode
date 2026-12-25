import { Agent } from "./agent.ts";
import type { Backend } from "./llm.ts";
import type { ToolContext } from "./tools.ts";

export type CompareRun = {
  id: string;
  key: string;
  label: string;
  detail: string;
  instructions: string;
  state: "waiting" | "loading" | "running" | "done" | "failed" | "stopped";
  text: string;
  /** What the model is doing right now, shown until it answers. */
  activity: string;
  lookups: number;
  loadMs: number;
  firstMs: number;
  totalMs: number;
  speed: number;
  error: string;
  /** Position of the task in the test set. */
  task: number;
  /** Whether the answer was as expected. Null when nothing was expected. */
  passed: boolean | null;
};
export type Task = { name: string; prompt: string; /** Every line must appear in the answer. A line written as /…/ is a regular expression. */ expect: string };
export type Contestant = {
  /** One for each task, in order. */
  runs: CompareRun[];
  online: boolean;
  /** Gets the model ready, and releases it again if it was started only for this. */
  ready(signal: AbortSignal): Promise<{ backend: Backend; release(): Promise<void> }>;
  configure(agent: Agent): void;
};

/** Whether an answer holds everything that was expected, or null when nothing was. */
export function passes(answer: string, expect: string): boolean | null {
  const lines = expect.split("\n").map((l) => l.trim()).filter(Boolean);
  if (!lines.length) return null;
  const text = answer.replace(/\s+/g, " ").toLowerCase();
  return lines.every((l) => {
    const re = l.match(/^\/(.+)\/([ims]*)$/);
    return re ? new RegExp(re[1], re[2]).test(answer) : text.includes(l.replace(/\s+/g, " ").toLowerCase());
  });
}

export const READ_ONLY = ["find_definition", "find_uses", "list_errors", "list_files", "read_file", "search_text", "search_code"];

async function answer(run: CompareRun, c: Contestant, backend: Backend, task: Task, root: string, ctx: ToolContext, canRead: boolean, signal: AbortSignal, changed: () => void) {
  const began = Date.now();
  run.state = "running";
  changed();
  try {
    const agent = new Agent(root, backend, { contextLimit: 32768, thinking: true, maxSteps: 15, autoCompact: true });
    c.configure(agent);
    agent.onlyTools = canRead ? READ_ONLY : [];
    await agent.run(
      task.prompt,
      ctx,
      {
        // Only the last reply is the answer. Earlier ones announce the next lookup.
        onStep: () => void ((run.text = ""), (run.activity = "Working…"), changed()),
        onReasoning: () => run.activity !== "Thinking…" && ((run.activity = "Thinking…"), changed()),
        onText: (t) => {
          run.firstMs ||= Date.now() - began;
          run.text += t;
          changed();
        },
        onToolStart: (call) => void (run.lookups++, (run.activity = `Using ${call.name.replaceAll("_", " ")}`), changed()),
        onToolEnd: () => {},
        onNotice: () => {},
      },
      signal,
    );
    run.speed = agent.lastSpeed;
    if (!run.text.trim()) throw new Error("The model gave no answer.");
    run.passed = passes(run.text, task.expect);
    run.state = "done";
  } catch (e) {
    run.state = signal.aborted ? "stopped" : "failed";
    run.error = signal.aborted ? "" : (e as Error).message;
    if (!signal.aborted && task.expect.trim()) run.passed = false;
  }
  run.totalMs = Date.now() - began;
  run.activity = "";
  changed();
}

async function all(c: Contestant, tasks: Task[], root: string, ctx: ToolContext, canRead: boolean, signal: AbortSignal, changed: () => void) {
  let release = async () => {};
  try {
    signal.throwIfAborted();
    c.runs[0].state = "loading";
    changed();
    const asked = Date.now();
    const ready = await c.ready(signal);
    release = ready.release;
    c.runs[0].loadMs = Date.now() - asked;
    for (const [i, task] of tasks.entries()) {
      if (signal.aborted) break;
      await answer(c.runs[i], c, ready.backend, task, root, ctx, canRead, signal, changed);
    }
  } catch (e) {
    for (const r of c.runs) {
      if (signal.aborted) break;
      r.state = "failed";
      r.error = (e as Error).message;
    }
  } finally {
    for (const r of c.runs) if (r.state === "waiting" || r.state === "loading" || r.state === "running") r.state = "stopped";
    await release();
    changed();
  }
}

/** Local models take turns, because sharing one graphics chip would distort their speed. Online ones run alongside. */
export async function compare(contestants: Contestant[], tasks: Task[], root: string, ctx: ToolContext, canRead: boolean, signal: AbortSignal, changed: () => void) {
  const go = (c: Contestant) => all(c, tasks, root, ctx, canRead, signal, changed);
  await Promise.all([
    ...contestants.filter((c) => c.online).map(go),
    (async () => {
      for (const c of contestants.filter((c) => !c.online)) await go(c);
    })(),
  ]);
}
