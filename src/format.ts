import type { Usage } from "./usage.ts";

export function formatDuration(ms: number): string {
  const s = Math.floor(ms / 1000);
  if (s < 1) return "less than 1s";
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  return m < 60 ? `${m}m ${s % 60}s` : `${Math.floor(m / 60)}h ${m % 60}m`;
}

/** Tokens and, where prices are known, an estimated cost. */
export function usageText(u: Usage): string {
  const n = (x: number) => (x < 1000 ? String(x) : x < 999_500 ? `${(x / 1000).toFixed(x < 10_000 ? 1 : 0)}k` : `${(x / 1e6).toFixed(1)}M`);
  const cost = u.requests > u.unpriced ? ` · about ${u.cost < 0.01 ? u.cost.toFixed(4) : u.cost.toFixed(2)}${u.unpriced ? ` plus ${u.unpriced} without a price` : ""}` : "";
  return `${n(u.in)} tokens sent, ${n(u.out)} received${cost}`;
}
