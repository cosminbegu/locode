import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { isDocument } from "./documents.ts";
import { isBinary } from "./search.ts";

export type FindOptions = { query: string; regex: boolean; matchCase: boolean; word: boolean; filter: string };
export type FoundFile = { path: string; count: number; matches: { line: number; column: number; length: number; text: string }[] };
export type FindResult = { files: FoundFile[]; total: number; more: boolean };

export function pattern(o: FindOptions): RegExp {
  if (!o.query) throw new Error("Type something to search for.");
  let source = o.regex ? o.query : o.query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  if (o.word) source = `(?<![\\p{L}\\p{N}_])(?:${source})(?![\\p{L}\\p{N}_])`;
  try {
    return new RegExp(source, `gm${o.matchCase ? "" : "i"}${o.word ? "u" : ""}`);
  } catch (e) {
    throw new Error(`This is not a valid regular expression: ${(e as Error).message}`);
  }
}

/** Reads a file only if writing it back would give the same bytes, so replacing never damages other encodings. */
function readExact(root: string, path: string): string | null {
  try {
    const abs = join(root, path);
    if (isDocument(path) || statSync(abs).size > 5_000_000) return null;
    const bytes = readFileSync(abs);
    if (isBinary(bytes)) return null;
    const text = bytes.toString("utf8");
    return Buffer.from(text).equals(bytes) ? text : null;
  } catch {
    return null;
  }
}

function wanted(path: string, filter: string): boolean {
  const parts = filter.split(",").map((p) => p.trim().toLowerCase()).filter(Boolean);
  const name = path.toLowerCase();
  const hit = (p: string) => (p.includes("*") ? new RegExp(`(^|/)${p.split("*").map((s) => s.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*")}$`).test(name) : name.includes(p));
  const no = parts.filter((p) => p.startsWith("!")).map((p) => p.slice(1));
  const yes = parts.filter((p) => !p.startsWith("!"));
  return (!yes.length || yes.some(hit)) && !no.some(hit);
}

/** Pauses regularly, so that the window stays responsive in a large project. */
export async function find(root: string, files: string[], o: FindOptions, signal?: AbortSignal): Promise<FindResult> {
  const re = pattern(o);
  const out: FindResult = { files: [], total: 0, more: false };
  let rested = Date.now();
  for (const path of files) {
    if (Date.now() - rested > 15) {
      await new Promise((r) => setImmediate(r));
      rested = Date.now();
    }
    signal?.throwIfAborted();
    if (!wanted(path, o.filter)) continue;
    const text = readExact(root, path);
    if (text === null) continue;
    const found: FoundFile = { path, count: 0, matches: [] };
    let line = 1;
    let lineStart = 0;
    for (const m of text.matchAll(re)) {
      if (!m[0]) continue;
      found.count++;
      if (found.matches.length >= 100) continue;
      for (let next = text.indexOf("\n", lineStart); next >= 0 && next < m.index; next = text.indexOf("\n", lineStart)) {
        line++;
        lineStart = next + 1;
      }
      const from = Math.max(lineStart, m.index - 60);
      const end = text.indexOf("\n", m.index);
      found.matches.push({ line, column: m.index - lineStart + 1, length: m[0].length, text: text.slice(from, Math.min(end < 0 ? text.length : end, m.index + 160)).replace(/\r$/, "") });
    }
    if (!found.count) continue;
    out.total += found.count;
    out.files.push(found);
    if (out.files.length >= 500) {
      out.more = true;
      break;
    }
  }
  return out;
}

/** The new text of a file, or null when nothing in it matches. */
export function replaceIn(root: string, path: string, o: FindOptions, replacement: string): { text: string; count: number } | null {
  const before = readExact(root, path);
  if (before === null) return null;
  let count = 0;
  const re = pattern(o);
  const text = before.replace(re, (...args) => {
    const match: string = args[0];
    if (!match) return match;
    count++;
    if (!o.regex) return replacement;
    const groups = args.slice(1, args.findIndex((a, i) => i > 0 && typeof a === "number"));
    return replacement.replace(/\$(\$|&|\d{1,2})|\\([nt])/g, (whole, g, esc) => (esc ? (esc === "n" ? "\n" : "\t") : g === "$" ? "$" : g === "&" ? match : Number(g) <= groups.length && Number(g) ? (groups[Number(g) - 1] ?? "") : whole));
  });
  return count && text !== before ? { text, count } : null;
}
