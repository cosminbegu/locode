import { type FimTarget, infill } from "./llm.ts";

export type CompletionInput = { lines: string[]; line: number; col: number; path: string; extra: { filename: string; text: string }[] };

const indent = (l: string) => l.match(/^\s*/)![0].replaceAll("\t", "    ").length;

/** Returns null where a suggestion would only get in the way, such as inside a word. */
export function planCompletion(c: CompletionInput): { singleLine: boolean } | null {
  const before = c.lines[c.line].slice(0, c.col);
  const after = c.lines[c.line].slice(c.col);
  if (!/^[\s)\]}"'`;,>:]*$/.test(after)) return null;
  if (after.trim()) return { singleLine: true };
  if (!before.trim()) return c.lines.some((l) => l.trim()) ? { singleLine: false } : null;
  return { singleLine: !/([{([:]|=>)\s*$/.test(before) };
}

export function cleanCompletion(raw: string, c: CompletionInput, singleLine: boolean): string {
  const before = c.lines[c.line].slice(0, c.col);
  const after = c.lines[c.line].slice(c.col);
  let text = raw.replaceAll("\r", "").replace(/<\|[^|]*\|>[\s\S]*$/, "");
  if (singleLine) text = text.split("\n")[0];
  if (after.trim()) {
    const tail = after.trimEnd();
    for (let n = Math.min(tail.length, text.length); n > 0; n--)
      if (text.endsWith(tail.slice(0, n))) {
        text = text.slice(0, -n);
        break;
      }
  }

  const following = c.lines.slice(c.line + 1).filter((l) => l.trim()).slice(0, 1);
  const base = before.trim() ? indent(before) : Math.max(indent(before), 0);
  const kept: string[] = [];
  for (const [i, l] of text.split("\n").entries()) {
    if (i > 0 && l.trim()) {
      if (indent(l) < base) break;
      if (l.trimEnd() === following[0]?.trimEnd() || (l.trim().length > 3 && l.trim() === following[0]?.trim())) break;
    }
    if (kept.length >= 2 && l.trim() && kept.at(-1) === l && kept.at(-2) === l) break;
    kept.push(l);
    if (kept.length >= 12) break;
  }
  text = kept.join("\n").trimEnd();
  if (!text.trim()) return "";
  const whole = (before + text.split("\n")[0]).trim();
  if (whole.length > 3 && whole === following[0]?.trim()) return "";
  return text;
}

export class Completer {
  target: FimTarget | null = null;
  ghost = "";
  lastMs = 0;
  onChange: () => void = () => {};
  onFailure: (e: Error) => void = () => {};
  private timer: NodeJS.Timeout | null = null;
  private inflight: AbortController | null = null;

  clear() {
    if (this.timer) clearTimeout(this.timer);
    this.inflight?.abort();
    this.timer = this.inflight = null;
    this.ghost = "";
  }

  /** Typing the first characters of a suggestion keeps the rest of it, with no new request. */
  typed(text: string): boolean {
    if (this.ghost.length > text.length && this.ghost.startsWith(text)) {
      this.ghost = this.ghost.slice(text.length);
      return true;
    }
    return false;
  }

  request(c: CompletionInput, delay = 90) {
    this.clear();
    const target = this.target;
    const plan = target && planCompletion(c);
    if (!target || !plan) return;
    this.timer = setTimeout(async () => {
      const ctl = (this.inflight = new AbortController());
      const started = performance.now();
      try {
        const head = c.lines.slice(Math.max(0, c.line - 120), c.line);
        const prefix = [...head, c.lines[c.line].slice(0, c.col)].join("\n").slice(-6000);
        const suffix = [c.lines[c.line].slice(c.col), ...c.lines.slice(c.line + 1, c.line + 41)].join("\n").slice(0, 2000);
        const raw = await infill(target, { prefix, suffix, extra: c.extra, singleLine: plan.singleLine, signal: ctl.signal });
        if (ctl.signal.aborted) return;
        this.lastMs = Math.round(performance.now() - started);
        this.ghost = cleanCompletion(raw, c, plan.singleLine);
        this.onChange();
      } catch (e) {
        if (!ctl.signal.aborted) this.onFailure(e as Error);
      }
    }, delay);
  }
}
