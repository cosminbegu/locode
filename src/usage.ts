import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { cacheDir } from "./config.ts";

/** Tokens sent and received. Cost is in the currency of the prices that were entered. */
export type Usage = { in: number; out: number; requests: number; cost: number; /** Requests whose price is not known. */ unpriced: number };
/** Price for a million tokens. */
export type Price = { in: number; out: number };
export const noUsage = (): Usage => ({ in: 0, out: 0, requests: 0, cost: 0, unpriced: 0 });

export function addUsage(u: Usage, tokensIn: number, tokensOut: number, price?: Price): Usage {
  return { in: u.in + tokensIn, out: u.out + tokensOut, requests: u.requests + 1, cost: u.cost + (price ? (tokensIn * price.in + tokensOut * price.out) / 1e6 : 0), unpriced: u.unpriced + (price ? 0 : 1) };
}

const file = () => join(cacheDir(), "usage.json");
type Months = Record<string, Record<string, Usage>>;
const month = () => `${new Date().getFullYear()}-${String(new Date().getMonth() + 1).padStart(2, "0")}`;

function read(): Months {
  try {
    return JSON.parse(readFileSync(file(), "utf8"));
  } catch {
    return {};
  }
}

/** Keeps totals for each online model and month, on this computer only. */
export function recordUsage(key: string, tokensIn: number, tokensOut: number, price?: Price) {
  const all = read();
  const now = (all[month()] ??= {});
  now[key] = addUsage(now[key] ?? noUsage(), tokensIn, tokensOut, price);
  writeFileSync(`${file()}.partial`, JSON.stringify(all), { mode: 0o600 });
  renameSync(`${file()}.partial`, file());
}

export function monthUsage(): { key: string; usage: Usage }[] {
  return Object.entries(read()[month()] ?? {}).map(([key, usage]) => ({ key, usage })).sort((a, b) => b.usage.cost - a.usage.cost || b.usage.in - a.usage.in);
}
