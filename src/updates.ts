import { assertReachable } from "./services.ts";

const RELEASES = "https://api.github.com/repos/cosminbegu/locode/releases?per_page=20";
export type Update = { version: string; url: string };

export function newer(a: string, b: string): boolean {
  const [x, y] = [a, b].map((v) => v.replace(/^v/, "").split(".").map(Number));
  for (let i = 0; i < 3; i++) if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) > (y[i] || 0);
  return false;
}

/** Asks GitHub for the latest version. Nothing about the user or the project is sent. */
export async function findUpdate(current: string, url = RELEASES): Promise<Update | null> {
  assertReachable(url);
  const res = await fetch(url, { headers: { Accept: "application/vnd.github+json", "User-Agent": "locode" }, signal: AbortSignal.timeout(15_000) });
  if (!res.ok) throw new Error(`GitHub answered with error ${res.status}. Try again later.`);
  let best: Update | null = null;
  for (const r of (await res.json()) as any[]) {
    if (r.draft || !/^v\d+\.\d+\.\d+$/.test(r.tag_name)) continue;
    if (newer(r.tag_name, best?.version ?? current)) best = { version: r.tag_name.slice(1), url: `https://github.com/cosminbegu/locode/releases/tag/${r.tag_name}` };
  }
  return best;
}
