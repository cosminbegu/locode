export type EditResult = { ok: true; text: string } | { ok: false; error: string };

const indentOf = (l: string) => l.match(/^[ \t]*/)![0];

function similarity(a: string, b: string): number {
  a = a.trim();
  b = b.trim();
  if (a === b) return 1;
  if (!a || !b) return 0;
  const words = (s: string) => new Set(s.match(/\w+|[^\w\s]/g) ?? []);
  const x = words(a);
  const y = words(b);
  let common = 0;
  for (const w of x) if (y.has(w)) common++;
  let prefix = 0;
  while (prefix < a.length && a[prefix] === b[prefix]) prefix++;
  return (0.9 * common) / Math.max(x.size, y.size) + (0.09 * prefix) / Math.max(a.length, b.length);
}

function closestRegion(lines: string[], target: string[]): string {
  let best = 0;
  let bestScore = -1;
  for (let i = 0; i < lines.length; i++) {
    let score = 0;
    for (let j = 0; j < target.length && i + j < lines.length; j++) score += similarity(lines[i + j], target[j]);
    if (score > bestScore) [best, bestScore] = [i, score];
  }
  const from = Math.max(0, best - 2);
  const to = Math.min(lines.length, best + target.length + 2);
  return lines
    .slice(from, to)
    .slice(0, 40)
    .map((l, i) => `${from + i + 1}\t${l}`)
    .join("\n");
}

function matches(lines: string[], target: string[], same: (a: string, b: string) => boolean): number[] {
  const hits: number[] = [];
  for (let i = 0; i + target.length <= lines.length; i++) {
    if (target.every((t, j) => same(lines[i + j], t))) hits.push(i);
  }
  return hits;
}

/** Replaces one occurrence of oldText, forgiving the mistakes local models make most: copied line numbers, wrong indentation, trailing spaces. */
export function applyEdit(source: string, oldText: string, newText: string): EditResult {
  const crlf = source.includes("\r\n");
  const text = source.replaceAll("\r\n", "\n");
  oldText = oldText.replaceAll("\r\n", "\n");
  newText = newText.replaceAll("\r\n", "\n");
  const done = (t: string): EditResult => ({ ok: true, text: crlf ? t.replaceAll("\n", "\r\n") : t });

  if (!oldText.trim()) return { ok: false, error: "old_text is empty. Copy the exact lines to replace from read_file." };
  if (oldText === newText) return { ok: false, error: "old_text and new_text are identical, so nothing would change." };

  const first = text.indexOf(oldText);
  if (first >= 0) {
    const all: number[] = [];
    for (let i = first; i >= 0; i = text.indexOf(oldText, i + 1)) all.push(text.slice(0, i).split("\n").length);
    if (all.length > 1)
      return { ok: false, error: `old_text appears ${all.length} times (lines ${all.slice(0, 8).join(", ")}). Include more surrounding lines so it is unique.` };
    return done(text.slice(0, first) + newText + text.slice(first + oldText.length));
  }

  const numbered = /^\s*\d+\t/;
  const oldLines = oldText.split("\n");
  if (oldLines.every((l) => numbered.test(l) || !l.trim())) {
    const strip = (s: string) => s.split("\n").map((l) => l.replace(numbered, "")).join("\n");
    return applyEdit(source, strip(oldText), strip(newText));
  }

  const target = oldText.replace(/^(?:[ \t]*\n)+|(?:\n[ \t]*)+$/g, "").split("\n");
  const replacement = newText.replace(/^(?:[ \t]*\n)+|(?:\n[ \t]*)+$/g, "").split("\n");
  const lines = text.split("\n");
  let hits = matches(lines, target, (a, b) => a.trimEnd() === b.trimEnd());
  let reindent = (l: string) => l;
  if (!hits.length) {
    hits = matches(lines, target, (a, b) => a.trim() === b.trim());
    if (hits.length) {
      const probe = target.findIndex((l) => l.trim());
      const have = indentOf(lines[hits[0] + probe]);
      const given = indentOf(target[probe]);
      reindent = (l) => {
        if (!l.trim()) return l;
        if (l.startsWith(given)) return have + l.slice(given.length);
        return have.slice(0, Math.max(0, have.length - (given.length - indentOf(l).length))) + l.trimStart();
      };
    }
  }
  if (hits.length > 1)
    return { ok: false, error: `old_text matches ${hits.length} places (lines ${hits.slice(0, 8).map((h) => h + 1).join(", ")}). Include more surrounding lines so it is unique.` };
  if (!hits.length)
    return { ok: false, error: `old_text was not found. The closest lines in the file are:\n${closestRegion(lines, target)}\nCopy the text exactly (without the line numbers) and try again.` };

  const body = newText.trim() ? replacement.map(reindent) : [];
  lines.splice(hits[0], target.length, ...body);
  return done(lines.join("\n"));
}

export type DiffLine = { kind: " " | "+" | "-" | "@"; text: string };

export function diffLines(a: string, b: string, context = 3): DiffLine[] {
  const x = a === "" ? [] : a.replaceAll("\r\n", "\n").split("\n");
  const y = b === "" ? [] : b.replaceAll("\r\n", "\n").split("\n");
  let start = 0;
  while (start < x.length && start < y.length && x[start] === y[start]) start++;
  let endX = x.length;
  let endY = y.length;
  while (endX > start && endY > start && x[endX - 1] === y[endY - 1]) endX--, endY--;

  const n = endX - start;
  const m = endY - start;
  const mid: DiffLine[] = [];
  if (n * m > 4_000_000) {
    for (let i = start; i < endX; i++) mid.push({ kind: "-", text: x[i] });
    for (let i = start; i < endY; i++) mid.push({ kind: "+", text: y[i] });
  } else {
    const w = m + 1;
    const lcs = new Uint32Array((n + 1) * w);
    for (let i = n - 1; i >= 0; i--)
      for (let j = m - 1; j >= 0; j--)
        lcs[i * w + j] = x[start + i] === y[start + j] ? lcs[(i + 1) * w + j + 1] + 1 : Math.max(lcs[(i + 1) * w + j], lcs[i * w + j + 1]);
    let i = 0;
    let j = 0;
    while (i < n || j < m) {
      if (i < n && j < m && x[start + i] === y[start + j]) mid.push({ kind: " ", text: x[start + i] }), i++, j++;
      else if (i < n && (j >= m || lcs[(i + 1) * w + j] >= lcs[i * w + j + 1])) mid.push({ kind: "-", text: x[start + i++] });
      else mid.push({ kind: "+", text: y[start + j++] });
    }
  }
  if (!mid.length) return [];

  const full: DiffLine[] = [
    ...x.slice(Math.max(0, start - context), start).map((text) => ({ kind: " ", text }) as DiffLine),
    ...mid,
    ...x.slice(endX, endX + context).map((text) => ({ kind: " ", text }) as DiffLine),
  ];
  const keep = new Uint8Array(full.length);
  full.forEach((l, i) => {
    if (l.kind !== " ") keep.fill(1, Math.max(0, i - context), i + context + 1);
  });
  const out: DiffLine[] = [{ kind: "@", text: `line ${Math.max(0, start - context) + 1}` }];
  let line = Math.max(0, start - context) + 1;
  let skipping = false;
  full.forEach((l, i) => {
    if (keep[i]) {
      if (skipping) out.push({ kind: "@", text: `line ${line}` });
      skipping = false;
      out.push(l);
    } else skipping = true;
    if (l.kind !== "+") line++;
  });
  return out;
}
