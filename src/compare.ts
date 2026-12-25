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
};
export type Contestant = {
  run: CompareRun;
  online: boolean;
  /** Gets the model ready, and releases it again if it was started only for this. */
  ready(signal: AbortSignal): Promise<{ backend: Backend; release(): Promise<void> }>;
  configure(agent: Agent): void;
};

export const READ_ONLY = ["list_files", "read_file", "search_text", "search_code"];

async function answer(c: Contestant, prompt: string, root: string, ctx: ToolContext, canRead: boolean, signal: AbortSignal, changed: () => void) {
  const { run } = c;
  let release = async () => {};
  let began = 0;
  try {
    run.state = "loading";
    changed();
    const asked = Date.now();
    const ready = await c.ready(signal);
    release = ready.release;
    run.loadMs = Date.now() - asked;
    run.state = "running";
    began = Date.now();
    changed();
    const agent = new Agent(root, ready.backend, { contextLimit: 32768, thinking: true, maxSteps: 15, autoCompact: true });
    c.configure(agent);
    agent.onlyTools = canRead ? READ_ONLY : [];
    await agent.run(
      prompt,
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
    run.state = "done";
  } catch (e) {
    run.state = signal.aborted ? "stopped" : "failed";
    run.error = signal.aborted ? "" : (e as Error).message;
  } finally {
    if (began) run.totalMs = Date.now() - began;
    run.activity = "";
    await release();
    changed();
  }
}

/** Local models take turns, because sharing one graphics chip would distort their speed. Online ones run alongside. */
export async function compare(contestants: Contestant[], prompt: string, root: string, ctx: ToolContext, canRead: boolean, signal: AbortSignal, changed: () => void) {
  const go = (c: Contestant) => answer(c, prompt, root, ctx, canRead, signal, changed);
  const local = contestants.filter((c) => !c.online);
  await Promise.all([
    ...contestants.filter((c) => c.online).map(go),
    (async () => {
      for (const c of local) {
        if (signal.aborted) c.run.state = "stopped";
        else await go(c);
      }
      changed();
    })(),
  ]);
}
