import { mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { Highlighter, lineComment } from "./highlight.ts";
import { isBinary } from "./search.ts";
import { glyphs } from "./term.ts";

export type Pos = { line: number; col: number };
type Op = { id: number; at: Pos; removed: string; inserted: string; before: Pos; after: Pos; typing: boolean; time: number };

const TAB = 4;
const cmp = (a: Pos, b: Pos) => a.line - b.line || a.col - b.col;

export function decodeText(buf: Buffer): string {
  if (isBinary(buf)) throw new Error("This is a binary file.");
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(buf);
  } catch {
    throw new Error("This file is not UTF-8 text.");
  }
}

export function visualCol(line: string, col: number): number {
  let v = 0;
  for (const g of glyphs(line)) {
    if (g.index >= col) break;
    v += line[g.index] === "\t" ? TAB - (v % TAB) : g.width;
  }
  return v;
}

export function colAt(line: string, visual: number): number {
  let v = 0;
  for (const g of glyphs(line)) {
    const w = line[g.index] === "\t" ? TAB - (v % TAB) : g.width;
    if (v + w > visual) return g.index;
    v += w;
  }
  return line.length;
}

export class TextBuffer {
  path: string;
  lines: string[];
  cursor: Pos = { line: 0, col: 0 };
  anchor: Pos | null = null;
  top = 0;
  left = 0;
  mtime = 0;
  changedOnDisk = false;
  highlighter: Highlighter;
  private eol = "\n";
  private undoStack: Op[] = [];
  private redoStack: Op[] = [];
  private nextId = 1;
  private savedId = 0;
  private goalCol: number | null = null;

  constructor(path: string, text = "") {
    this.path = path;
    this.highlighter = new Highlighter(path);
    this.lines = this.split(text);
  }

  static open(path: string): TextBuffer {
    const { mtimeMs, size } = statSync(path);
    if (size > 20_000_000) throw new Error("This file is too large to open.");
    const b = new TextBuffer(path, decodeText(readFileSync(path)));
    b.mtime = mtimeMs;
    return b;
  }

  private split(text: string): string[] {
    this.eol = text.includes("\r\n") ? "\r\n" : "\n";
    return text.split(this.eol);
  }

  get text(): string {
    return this.lines.join(this.eol);
  }

  get dirty(): boolean {
    return (this.undoStack.at(-1)?.id ?? 0) !== this.savedId;
  }

  save() {
    mkdirSync(dirname(this.path), { recursive: true });
    writeFileSync(this.path, this.text);
    this.markSaved();
  }

  markSaved() {
    this.savedId = this.undoStack.at(-1)?.id ?? 0;
    this.mtime = statSync(this.path).mtimeMs;
    this.changedOnDisk = false;
  }

  /** Picks up outside changes. Never touches a buffer with unsaved work. */
  syncFromDisk(): boolean {
    let mtime: number;
    try {
      mtime = statSync(this.path).mtimeMs;
    } catch {
      return false;
    }
    if (mtime === this.mtime) return false;
    if (this.dirty) {
      const was = this.changedOnDisk;
      this.changedOnDisk = true;
      return !was;
    }
    try {
      const text = decodeText(readFileSync(this.path));
      if (text !== this.text) this.setText(text);
      this.markSaved();
      return true;
    } catch {
      return false;
    }
  }

  setText(text: string) {
    const eol = text.includes("\r\n") ? "\r\n" : "\n";
    const keep = { ...this.cursor };
    this.replace({ line: 0, col: 0 }, this.end(), text.replaceAll("\r\n", "\n"));
    this.eol = eol;
    this.cursor = this.clamp(keep);
    this.anchor = null;
  }

  end(): Pos {
    return { line: this.lines.length - 1, col: this.lines.at(-1)!.length };
  }

  clamp(p: Pos): Pos {
    const line = Math.max(0, Math.min(p.line, this.lines.length - 1));
    return { line, col: Math.max(0, Math.min(p.col, this.lines[line].length)) };
  }

  slice(a: Pos, b: Pos): string {
    if (a.line === b.line) return this.lines[a.line].slice(a.col, b.col);
    return [this.lines[a.line].slice(a.col), ...this.lines.slice(a.line + 1, b.line), this.lines[b.line].slice(0, b.col)].join("\n");
  }

  private splice(a: Pos, b: Pos, text: string): Pos {
    const parts = text.split("\n");
    const tail = this.lines[b.line].slice(b.col);
    const last = parts.length - 1;
    const end = { line: a.line + last, col: (last ? 0 : a.col) + parts[last].length };
    parts[0] = this.lines[a.line].slice(0, a.col) + parts[0];
    parts[last] += tail;
    if (parts.length === 1 && a.line === b.line) this.lines[a.line] = parts[0];
    else this.lines = [...this.lines.slice(0, a.line), ...parts, ...this.lines.slice(b.line + 1)];
    return end;
  }

  replace(a: Pos, b: Pos, text: string, typing = false) {
    const removed = this.slice(a, b);
    if (!removed && !text) return;
    const before = { ...this.cursor };
    const end = this.splice(a, b, text);
    this.cursor = { ...end };
    this.anchor = null;
    this.goalCol = null;
    this.redoStack = [];
    const last = this.undoStack.at(-1);
    const now = Date.now();
    if (typing && last?.typing && !removed && !text.includes("\n") && last.id !== this.savedId && now - last.time < 1500 && cmp(last.after, a) === 0) {
      last.inserted += text;
      last.after = end;
      last.time = now;
      return;
    }
    this.undoStack.push({ id: this.nextId++, at: a, removed, inserted: text, before, after: end, typing: typing && !removed, time: now });
  }

  undo(): boolean {
    const op = this.undoStack.pop();
    if (!op) return false;
    this.splice(op.at, op.after, op.removed);
    this.redoStack.push(op);
    this.cursor = { ...op.before };
    this.anchor = null;
    return true;
  }

  redo(): boolean {
    const op = this.redoStack.pop();
    if (!op) return false;
    const removedLines = op.removed.split("\n");
    const end = { line: op.at.line + removedLines.length - 1, col: (removedLines.length > 1 ? 0 : op.at.col) + removedLines.at(-1)!.length };
    this.splice(op.at, end, op.inserted);
    this.undoStack.push(op);
    this.cursor = { ...op.after };
    this.anchor = null;
    return true;
  }

  get selection(): [Pos, Pos] | null {
    if (!this.anchor || cmp(this.anchor, this.cursor) === 0) return null;
    return cmp(this.anchor, this.cursor) < 0 ? [this.anchor, this.cursor] : [this.cursor, this.anchor];
  }

  get selectedText(): string {
    const s = this.selection;
    return s ? this.slice(...s) : "";
  }

  insert(text: string, typing = false) {
    const [a, b] = this.selection ?? [this.cursor, this.cursor];
    this.replace({ ...a }, { ...b }, text, typing);
  }

  private step(p: Pos, dir: 1 | -1): Pos {
    const line = this.lines[p.line];
    if (dir < 0) {
      if (p.col === 0) return p.line ? { line: p.line - 1, col: this.lines[p.line - 1].length } : p;
      let prev = 0;
      for (const g of glyphs(line)) {
        if (g.index >= p.col) break;
        prev = g.index;
      }
      return { line: p.line, col: prev };
    }
    if (p.col >= line.length) return p.line < this.lines.length - 1 ? { line: p.line + 1, col: 0 } : p;
    const next = glyphs(line).find((g) => g.index > p.col);
    return { line: p.line, col: next ? next.index : line.length };
  }

  private wordStep(p: Pos, dir: 1 | -1): Pos {
    const line = this.lines[p.line];
    if (dir < 0 ? p.col === 0 : p.col === line.length) return this.step(p, dir);
    if (dir < 0) return { line: p.line, col: line.slice(0, p.col).search(/([\p{L}\p{N}_]+|[^\s\p{L}\p{N}_]+)\s*$|\s+$/u) };
    return { line: p.line, col: p.col + line.slice(p.col).match(/^\s*([\p{L}\p{N}_]+|[^\s\p{L}\p{N}_]+)?/u)![0].length };
  }

  backspace(word = false) {
    if (this.selection) return this.insert("");
    const before = this.lines[this.cursor.line].slice(0, this.cursor.col);
    const unit = this.indentUnit();
    let from = word ? this.wordStep(this.cursor, -1) : this.step(this.cursor, -1);
    if (!word && before && !before.trim() && unit !== "\t" && before.length % unit.length === 0 && before.endsWith(unit)) from = { line: this.cursor.line, col: before.length - unit.length };
    this.replace(from, { ...this.cursor }, "");
  }

  delete() {
    if (this.selection) return this.insert("");
    this.replace({ ...this.cursor }, this.step(this.cursor, 1), "");
  }

  private unitCache: { count: number; unit: string } | null = null;
  indentUnit(): string {
    if (this.unitCache && Math.abs(this.unitCache.count - this.lines.length) < 20) return this.unitCache.unit;
    let unit = /\.(py|go|rs|java|c|cpp|cs|swift|php)$/.test(this.path) ? "    " : "  ";
    if (/\.go$|makefile$/i.test(this.path)) unit = "\t";
    for (const l of this.lines.slice(0, 500)) {
      const m = l.match(/^(\t| {2,8})\S/);
      if (m) {
        unit = m[1] === "\t" ? "\t" : m[1].length % 4 === 0 ? "    " : "  ";
        break;
      }
    }
    this.unitCache = { count: this.lines.length, unit };
    return unit;
  }

  newline() {
    const [a] = this.selection ?? [this.cursor];
    const before = this.lines[a.line].slice(0, a.col);
    const after = this.lines[a.line].slice(a.col);
    const base = before.match(/^\s*/)![0];
    const opens = /[{([]\s*$/.test(before) || (/\.(py|ya?ml)$/.test(this.path) && /:\s*$/.test(before));
    if (opens && /^[)\]}]/.test(after)) {
      this.insert(`\n${base}${this.indentUnit()}\n${base}`);
      this.cursor = { line: this.cursor.line - 1, col: base.length + this.indentUnit().length };
    } else this.insert(`\n${base}${opens ? this.indentUnit() : ""}`);
  }

  private mapLines(fn: (l: string) => string) {
    const [a, b] = this.selection ?? [this.cursor, this.cursor];
    const last = b.line > a.line && b.col === 0 ? b.line - 1 : b.line;
    const hadSelection = !!this.selection;
    const col = this.cursor.col;
    const oldLength = this.lines[a.line].length;
    const text = this.lines.slice(a.line, last + 1).map(fn).join("\n");
    this.replace({ line: a.line, col: 0 }, { line: last, col: this.lines[last].length }, text);
    if (hadSelection) this.anchor = { line: a.line, col: 0 };
    else this.cursor = this.clamp({ line: a.line, col: col + this.lines[a.line].length - oldLength });
  }

  indent() {
    const s = this.selection;
    const unit = this.indentUnit();
    if (s && s[0].line !== s[1].line) this.mapLines((l) => (l ? unit + l : l));
    else this.insert(unit === "\t" ? "\t" : " ".repeat(unit.length - (this.cursor.col % unit.length)));
  }

  dedent() {
    const unit = this.indentUnit();
    this.mapLines((l) => (l.startsWith("\t") ? l.slice(1) : l.slice(Math.min(unit.length, l.match(/^ */)![0].length))));
  }

  toggleComment() {
    const c = lineComment(this.path);
    if (!c) return;
    const [a, b] = this.selection ?? [this.cursor, this.cursor];
    const all = this.lines.slice(a.line, b.line + 1).filter((l) => l.trim());
    const commented = all.length > 0 && all.every((l) => l.trimStart().startsWith(c));
    this.mapLines((l) => {
      if (!l.trim()) return l;
      const pad = l.match(/^\s*/)![0];
      const body = l.slice(pad.length);
      return commented ? pad + body.slice(c.length).replace(/^ /, "") : `${pad}${c} ${body}`;
    });
  }

  moveTo(p: Pos, select = false) {
    if (select) this.anchor ??= { ...this.cursor };
    else this.anchor = null;
    this.cursor = this.clamp(p);
    this.goalCol = null;
  }

  move(dir: "left" | "right" | "up" | "down" | "home" | "end" | "wordleft" | "wordright" | "start" | "finish", select = false, count = 1) {
    const s = this.selection;
    if (s && !select && (dir === "left" || dir === "right")) return this.moveTo(dir === "left" ? s[0] : s[1]);
    const c = this.cursor;
    if (dir === "up" || dir === "down") {
      const goal = this.goalCol ?? visualCol(this.lines[c.line], c.col);
      const line = c.line + (dir === "up" ? -count : count);
      if (line < 0) this.moveTo({ line: 0, col: 0 }, select);
      else if (line >= this.lines.length) this.moveTo(this.end(), select);
      else this.moveTo({ line, col: colAt(this.lines[line], goal) }, select);
      this.goalCol = goal;
      return;
    }
    const first = this.lines[c.line].match(/^\s*/)![0].length;
    const target = {
      left: () => this.step(c, -1),
      right: () => this.step(c, 1),
      wordleft: () => this.wordStep(c, -1),
      wordright: () => this.wordStep(c, 1),
      home: () => ({ line: c.line, col: c.col === first ? 0 : first }),
      end: () => ({ line: c.line, col: this.lines[c.line].length }),
      start: () => ({ line: 0, col: 0 }),
      finish: () => this.end(),
    }[dir]();
    this.moveTo(target, select);
  }

  find(query: string, from: Pos): Pos | null {
    if (!query) return null;
    const q = query.toLowerCase();
    for (let n = 0; n <= this.lines.length; n++) {
      const line = (from.line + n) % this.lines.length;
      const at = this.lines[line].toLowerCase().indexOf(q, n === 0 ? from.col : 0);
      if (at >= 0) return { line, col: at };
    }
    return null;
  }
}
