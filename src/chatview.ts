import type { DiffLine } from "./edit.ts";
import { highlightLine, langFor, type TokenKind } from "./highlight.ts";
import { glyphs, type Style } from "./term.ts";

export const C = {
  bg: 0x16181d, panel: 0x1b1e24, raised: 0x262a33, line: 0x20242c, select: 0x34466b, border: 0x343a46,
  text: 0xd7dae0, muted: 0x858c9a, faint: 0x5a6170, accent: 0x7aa2f7, green: 0x8ccf7e, red: 0xe57474, yellow: 0xe5c76b,
  addBg: 0x1d3024, delBg: 0x3a2025,
};

export const TOKEN: Record<TokenKind, number> = {
  plain: C.text, keyword: 0xc792ea, string: 0xa5d6a7, comment: 0x6b7385, number: 0xf2a97f, func: 0x82aaff, type: 0xffcb6b,
};

export type Seg = { text: string; style: Style };
export type Row = Seg[];
export type Entry = { kind: "user" | "assistant" | "tool" | "notice" | "error"; text: string; state?: "running" | "ok" | "failed" };

export function wrap(row: Row, width: number, hang = 0): Row[] {
  const cells = row.flatMap((s) => glyphs(s.text).map((g) => ({ ...g, style: s.style })));
  const out: Row[] = [];
  let i = 0;
  do {
    const pad = out.length ? hang : 0;
    let w = pad;
    let end = i;
    let space = -1;
    while (end < cells.length && w + cells[end].width <= width) {
      if (cells[end].text === " ") space = end;
      w += cells[end++].width;
    }
    if (end < cells.length && space > i) end = space + 1;
    if (end === i && end < cells.length) end++;
    const line: Row = pad ? [{ text: " ".repeat(pad), style: {} }] : [];
    for (const c of cells.slice(i, end)) {
      const last = line.at(-1);
      if (last && last.style === c.style) last.text += c.text;
      else line.push({ text: c.text, style: c.style });
    }
    out.push(line);
    i = end;
  } while (i < cells.length);
  return out;
}

export function codeRow(text: string, lang: string, state: string, bg?: number): { row: Row; state: string } {
  const r = highlightLine(text, langFor(lang), state);
  const row: Row = [];
  let at = 0;
  for (const s of r.spans) {
    if (s.start > at) row.push({ text: text.slice(at, s.start), style: { fg: C.text, bg } });
    row.push({ text: text.slice(s.start, s.end), style: { fg: TOKEN[s.kind], bg } });
    at = s.end;
  }
  if (at < text.length) row.push({ text: text.slice(at), style: { fg: C.text, bg } });
  return { row, state: r.state };
}

function inline(text: string, base: Style): Row {
  return text
    .split(/(`[^`]+`|\*\*[^*]+\*\*)/)
    .filter(Boolean)
    .map((p) => {
      if (p.length > 2 && p.startsWith("`") && p.endsWith("`")) return { text: p.slice(1, -1), style: { ...base, fg: C.yellow } };
      if (p.length > 4 && p.startsWith("**") && p.endsWith("**")) return { text: p.slice(2, -2), style: { ...base, bold: true } };
      return { text: p, style: base };
    });
}

export function renderEntry(e: Entry, width: number): Row[] {
  if (e.kind === "tool") {
    const mark = { running: "◦", ok: "✓", failed: "✗" }[e.state ?? "ok"];
    const fg = { running: C.yellow, ok: C.green, failed: C.red }[e.state ?? "ok"];
    const [first, ...rest] = e.text.split("\n");
    return [
      ...wrap([{ text: `${mark} `, style: { fg } }, { text: first, style: { fg: C.muted } }], width, 2).slice(0, 3),
      ...rest.slice(0, 12).flatMap((l) => wrap([{ text: "  " + l, style: { fg: C.faint } }], width, 2).slice(0, 2)),
    ];
  }
  if (e.kind === "notice" || e.kind === "error")
    return [...e.text.split("\n").flatMap((l) => wrap([{ text: l, style: { fg: e.kind === "error" ? C.red : C.muted } }], width)), []];
  if (e.kind === "user")
    return [
      ...e.text.split("\n").flatMap((l) => wrap([{ text: l, style: { fg: C.text, bold: true } }], width - 2)).map((r) => [{ text: "▌ ", style: { fg: C.accent } }, ...r]),
      [],
    ];

  const out: Row[] = [];
  let fence: string | null = null;
  let state = "";
  for (const l of e.text.trim().split("\n")) {
    const f = l.match(/^\s*```\s*([\w.+-]*)/);
    if (f) {
      fence = fence === null ? f[1] : null;
      state = "";
      continue;
    }
    if (fence !== null) {
      const r = codeRow(l.replaceAll("\t", "    "), fence, state, C.raised);
      state = r.state;
      for (const row of wrap([{ text: " ", style: { bg: C.raised } }, ...r.row], width)) out.push(row);
      continue;
    }
    const base: Style = { fg: C.text };
    const h = l.match(/^#{1,6}\s+(.*)/);
    if (h) out.push(...wrap(inline(h[1], { fg: C.accent, bold: true }), width));
    else {
      const b = l.match(/^(\s*)(?:[-*]|(\d+\.))\s+(.*)/);
      if (b) {
        const lead = `${b[1]}${b[2] ?? "•"} `;
        out.push(...wrap([{ text: lead, style: { fg: C.accent } }, ...inline(b[3], base)], width, lead.length));
      } else out.push(...wrap(inline(l, base), width));
    }
  }
  out.push([]);
  return out;
}

export function diffRows(diff: DiffLine[], path: string, width: number): Row[] {
  return diff.flatMap((d) => {
    if (d.kind === "@") return [[{ text: `── ${d.text} `, style: { fg: C.faint } }]];
    const bg = d.kind === "+" ? C.addBg : d.kind === "-" ? C.delBg : undefined;
    const mark = { text: `${d.kind} `, style: { fg: d.kind === "+" ? C.green : d.kind === "-" ? C.red : C.faint, bg } };
    const { row } = codeRow(d.text.replaceAll("\t", "    "), path, "", bg);
    return wrap([mark, ...row], width, 2).map((r) => {
      const used = r.reduce((n, s) => n + glyphs(s.text).reduce((m, g) => m + g.width, 0), 0);
      return bg ? [...r, { text: " ".repeat(Math.max(0, width - used)), style: { bg } }] : r;
    });
  });
}
