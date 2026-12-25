import type { Backend } from "./llm.ts";
import type { Price } from "./usage.ts";

/** Settings for one model. Anything left out follows the general settings. */
export type Profile = { temperature?: number; context?: number; thinking?: boolean; /** Name of the instructions, or "" for none. */ prompt?: string; /** For a million tokens. */ price?: Price };
export type Score = { best: number; runs: number };

/** The same model keeps its profile whether it is running already or started from its file. */
export function profileKey(label: string, service?: string): string {
  return `${service ?? "local"}|${label.replace(/\.gguf$/i, "").replace(/-\d{5}-of-\d{5}$/, "")}`;
}
export const keyOf = (b: Backend) => profileKey(b.label, b.service);

export function checkProfile(p: Record<string, unknown>): Profile {
  const out: Profile = {};
  const given = (v: unknown) => v !== undefined && v !== null && v !== "";
  if (given(p.temperature)) {
    const t = Number(p.temperature);
    if (!(t >= 0 && t <= 2)) throw new Error("Temperature must be between 0 and 2.");
    out.temperature = t;
  }
  if (given(p.context)) {
    const c = Math.round(Number(p.context));
    if (!(c >= 4096 && c <= 2_000_000)) throw new Error("The context limit must be between 4096 and 2000000.");
    out.context = c;
  }
  if (given(p.priceIn) || given(p.priceOut)) {
    const price = { in: Number(p.priceIn || 0), out: Number(p.priceOut || 0) };
    if (!(price.in >= 0 && price.out >= 0)) throw new Error("A price must be a number, such as 0.28.");
    out.price = price;
  } else if (p.price) out.price = p.price as Price;
  if (typeof p.thinking === "boolean") out.thinking = p.thinking;
  if (typeof p.prompt === "string") out.prompt = p.prompt;
  return out;
}
