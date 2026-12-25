import { loadConfig } from "./config.ts";
import { type Entry, Session } from "./session.ts";

/** Does one task from start to end without asking anything, and prints what happens. Returns the exit code. */
export const runTask = (root: string, task: string, print: (line: string) => void, onStop?: (stop: () => void) => void) => inSession(root, print, onStop, (s) => s.send(task, null));

/** Repeats a saved web task. This needs no model. */
export const runSavedTask = (root: string, name: string, print: (line: string) => void, onStop?: (stop: () => void) => void) =>
  inSession(root, print, onStop, async (s) => {
    if (!(await s.runWebTask(name))) throw new Error("The web task failed. Open locode and choose Repair to let the model correct it.");
  });

async function inSession(root: string, print: (line: string) => void, onStop: (stop: () => void) => void = () => {}, work: (s: Session) => Promise<unknown>): Promise<number> {
  const entries = new Map<number, Entry>();
  const printed = new Set<number>();
  let failed = false;
  /** An entry is complete once the next one has begun, except for actions, which say so themselves. */
  const flush = (all: boolean) => {
    const list = [...entries.values()];
    for (const [i, e] of list.entries()) {
      if (printed.has(e.id)) continue;
      if (!all && (e.state === "running" || (e.kind === "assistant" && i === list.length - 1))) return;
      printed.add(e.id);
      if (e.kind === "error") failed = true;
      const text = e.text.replace(/<think>[\s\S]*?<\/think>/g, "").replace(/[\x00-\x08\x0b-\x1f\x7f]/g, "").trim();
      if (e.kind === "tool") print(`${e.state === "failed" ? "x" : "-"} ${text}${/^Web task /.test(text) && e.detail ? `\n${e.detail}` : ""}`);
      else if (text && e.kind !== "user") print(e.kind === "assistant" ? `\n${text}\n` : text);
    }
  };
  const s = new Session(root, loadConfig(), (e) => {
    if (e.type !== "entry") return;
    entries.set(e.entry.id, e.entry);
    flush(false);
  });
  onStop(() => s.stop());
  try {
    s.unattendedNow();
    await s.start();
    s.newChat();
    await s.chromeReady();
    await work(s);
    await new Promise((r) => setTimeout(r, 200));
    flush(true);
  } finally {
    s.close();
  }
  return failed ? 1 : 0;
}

/** Leaving at once would cut off output that is still on its way to the reader. */
export const printed = () => Promise.all([process.stdout, process.stderr].map((s) => new Promise<void>((done) => void s.write("", () => done()))));
