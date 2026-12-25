export type Style = { fg?: number; bg?: number; bold?: boolean; dim?: boolean; italic?: boolean; underline?: boolean };

const truecolor = /truecolor|24bit/i.test(process.env.COLORTERM ?? "");

function color(rgb: number, base: 38 | 48): string {
  const [r, g, b] = [(rgb >> 16) & 255, (rgb >> 8) & 255, rgb & 255];
  if (truecolor) return `${base};2;${r};${g};${b}`;
  const q = (v: number) => (v < 48 ? 0 : v < 115 ? 1 : Math.min(5, Math.floor((v - 35) / 40)));
  if (Math.max(r, g, b) - Math.min(r, g, b) < 14) {
    const grey = Math.round((r + g + b) / 3);
    if (grey < 238) return `${base};5;${232 + Math.max(0, Math.min(23, Math.round((grey - 8) / 10)))}`;
  }
  return `${base};5;${16 + 36 * q(r) + 6 * q(g) + q(b)}`;
}

function sgr(s: Style): string {
  const p = ["0"];
  if (s.bold) p.push("1");
  if (s.dim) p.push("2");
  if (s.italic) p.push("3");
  if (s.underline) p.push("4");
  if (s.fg !== undefined) p.push(color(s.fg, 38));
  if (s.bg !== undefined) p.push(color(s.bg, 48));
  return `\x1b[${p.join(";")}m`;
}

const segmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });
const WIDE = /^[\u1100-\u115f\u2e80-\u303e\u3041-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe30-\ufe6f\uff00-\uff60\uffe0-\uffe6]|^\p{Emoji_Presentation}|\ufe0f|^[\u{20000}-\u{3fffd}]/u;
const ZERO = /^[\p{Mn}\p{Me}\p{Cf}]+$/u;

export type Glyph = { text: string; width: number; index: number };

/** Splits text into screen cells. Control characters never reach the terminal, so file or model text cannot emit escape codes. */
export function glyphs(s: string): Glyph[] {
  const out: Glyph[] = [];
  if (/^[\x20-\x7e]*$/.test(s)) {
    for (let i = 0; i < s.length; i++) out.push({ text: s[i], width: 1, index: i });
    return out;
  }
  for (const { segment, index } of segmenter.segment(s)) {
    if (/[\x00-\x1f\x7f-\x9f]/.test(segment)) out.push({ text: "·", width: 1, index });
    else if (ZERO.test(segment)) out.push({ text: "", width: 0, index });
    else out.push({ text: segment, width: WIDE.test(segment) ? 2 : 1, index });
  }
  return out;
}

export function textWidth(s: string): number {
  if (/^[\x20-\x7e]*$/.test(s)) return s.length;
  return glyphs(s).reduce((n, g) => n + g.width, 0);
}

export function fit(s: string, width: number): string {
  if (textWidth(s) <= width) return s;
  let out = "";
  let w = 0;
  for (const g of glyphs(s)) {
    if (w + g.width > width - 1) break;
    out += g.text;
    w += g.width;
  }
  return width > 0 ? out + "…" : "";
}

export class Screen {
  w = 0;
  h = 0;
  cursor: { x: number; y: number } | null = null;
  private chars: string[] = [];
  private styles: string[] = [];
  private oldChars: string[] = [];
  private oldStyles: string[] = [];

  resize(w: number, h: number) {
    this.w = w;
    this.h = h;
    this.chars = new Array(w * h).fill(" ");
    this.styles = new Array(w * h).fill("");
    this.oldChars = new Array(w * h).fill("\0");
    this.oldStyles = new Array(w * h).fill("");
  }

  fill(x: number, y: number, w: number, h: number, style: Style) {
    const s = sgr(style);
    for (let j = Math.max(0, y); j < Math.min(this.h, y + h); j++)
      for (let i = Math.max(0, x); i < Math.min(this.w, x + w); i++) {
        this.chars[j * this.w + i] = " ";
        this.styles[j * this.w + i] = s;
      }
  }

  /** Draws text and returns the column after it. */
  put(x: number, y: number, text: string, style: Style, maxX = this.w): number {
    if (y < 0 || y >= this.h) return x;
    const s = sgr(style);
    const limit = Math.min(maxX, this.w);
    for (const g of glyphs(text)) {
      if (!g.width) continue;
      if (x + g.width > limit) break;
      if (x >= 0) {
        const at = y * this.w + x;
        this.chars[at] = g.text;
        this.styles[at] = s;
        if (g.width === 2) {
          this.chars[at + 1] = "";
          this.styles[at + 1] = s;
        }
      }
      x += g.width;
    }
    return x;
  }

  flush(): string {
    let out = "\x1b[?2026h\x1b[?25l";
    let style = "";
    for (let y = 0; y < this.h; y++) {
      let penX = -1;
      for (let x = 0; x < this.w; x++) {
        const i = y * this.w + x;
        if (this.chars[i] === this.oldChars[i] && this.styles[i] === this.oldStyles[i]) continue;
        if (this.chars[i] === "") continue;
        if (penX !== x) out += `\x1b[${y + 1};${x + 1}H`;
        if (style !== this.styles[i]) out += style = this.styles[i];
        out += this.chars[i];
        const wide = this.chars[i + 1] === "" && x + 1 < this.w;
        // Terminals disagree on emoji width, so reposition after every wide or non-ASCII cell.
        penX = wide || this.chars[i] > "~" ? -1 : x + 1;
      }
    }
    this.oldChars = this.chars.slice();
    this.oldStyles = this.styles.slice();
    if (this.cursor) out += `\x1b[${this.cursor.y + 1};${this.cursor.x + 1}H\x1b[?25h`;
    return out + "\x1b[?2026l";
  }

  dump(): string {
    const rows: string[] = [];
    for (let y = 0; y < this.h; y++) rows.push(this.chars.slice(y * this.w, (y + 1) * this.w).join("").trimEnd());
    return rows.join("\n");
  }
}

export type Input =
  | { type: "key"; name: string; ctrl: boolean; alt: boolean; shift: boolean; text: string }
  | { type: "paste"; text: string }
  | { type: "mouse"; action: "down" | "up" | "drag" | "wheel"; x: number; y: number; delta: number; shift: boolean };

const CSI_KEYS: Record<string, string> = { A: "up", B: "down", C: "right", D: "left", H: "home", F: "end", Z: "tab", P: "f1", Q: "f2", R: "f3", S: "f4" };
const TILDE_KEYS: Record<string, string> = { 1: "home", 3: "delete", 4: "end", 5: "pageup", 6: "pagedown", 7: "home", 8: "end", 13: "f3" };

export class InputParser {
  private buf = "";
  private timer: NodeJS.Timeout | null = null;
  private emit: (i: Input) => void;

  constructor(emit: (i: Input) => void) {
    this.emit = emit;
  }

  private key(name: string, text = "", mods: Partial<{ ctrl: boolean; alt: boolean; shift: boolean }> = {}) {
    this.emit({ type: "key", name, text, ctrl: false, alt: false, shift: false, ...mods });
  }

  feed(data: string) {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.buf += data;
    while (this.buf && this.step());
    // A lone ESC and the start of an escape sequence look the same until a moment passes.
    if (this.buf && !this.buf.startsWith("\x1b[200~"))
      this.timer = setTimeout(() => {
        const rest = this.buf;
        this.buf = "";
        this.key("escape");
        if (rest.length > 1 && !rest.startsWith("\x1b[")) this.feed(rest.slice(1));
      }, 40);
  }

  private step(): boolean {
    const b = this.buf;
    const take = (n: number) => (this.buf = b.slice(n));
    if (b[0] !== "\x1b") {
      const cp = String.fromCodePoint(b.codePointAt(0)!);
      take(cp.length);
      this.plain(cp, false);
      return true;
    }
    if (b.startsWith("\x1b[200~")) {
      const end = b.indexOf("\x1b[201~");
      if (end < 0) return false;
      take(end + 6);
      this.emit({ type: "paste", text: b.slice(6, end).replace(/\r\n?/g, "\n") });
      return true;
    }
    let m = b.match(/^\x1b\[<(\d+);(\d+);(\d+)([Mm])/);
    if (m) {
      take(m[0].length);
      const code = Number(m[1]);
      const at = { x: Number(m[2]) - 1, y: Number(m[3]) - 1, shift: !!(code & 4) };
      if (code & 64) this.emit({ type: "mouse", action: "wheel", delta: code & 1 ? 1 : -1, ...at });
      else if ((code & 3) === 0) this.emit({ type: "mouse", action: m[4] === "m" ? "up" : code & 32 ? "drag" : "down", delta: 0, ...at });
      return true;
    }
    m = b.match(/^\x1b\[([0-9;]*)([A-Za-z~])/) ?? b.match(/^\x1bO()([A-Z])/);
    if (m) {
      take(m[0].length);
      const p = m[1].split(";");
      const name = m[2] === "~" ? TILDE_KEYS[p[0]] : CSI_KEYS[m[2]];
      const mod = Number(p[1] ?? 1) - 1;
      if (name) this.key(name, "", { shift: !!(mod & 1) || m[2] === "Z", alt: !!(mod & 2), ctrl: !!(mod & 4) });
      return true;
    }
    if (b.length === 1 || /^\x1b(\[[<0-9;]*|O)$/.test(b)) return false;
    if (b[1] === "\x1b") {
      take(1);
      this.key("escape");
      return true;
    }
    if (b[1] === "[") {
      take(2);
      return true;
    }
    const cp = String.fromCodePoint(b.codePointAt(1)!);
    take(1 + cp.length);
    this.plain(cp, true);
    return true;
  }

  private plain(ch: string, alt: boolean) {
    if (ch === "\r") return this.key("enter", "", { alt });
    if (ch === "\t") return this.key("tab", "", { alt });
    if (ch === "\x7f" || ch === "\b") return this.key("backspace", "", { alt });
    if (ch === "\0") return this.key("space", "", { ctrl: true, alt });
    if (ch === "\n") return this.key("j", "", { ctrl: true, alt });
    if (ch === "\x1f") return this.key("/", "", { ctrl: true, alt });
    if (ch < " ") return this.key(String.fromCharCode(ch.charCodeAt(0) + 96), "", { ctrl: true, alt });
    this.key(ch, alt ? "" : ch, { alt });
  }
}

export const ENTER = "\x1b[?1049h\x1b[?1002h\x1b[?1006h\x1b[?2004h\x1b[2J";
export const LEAVE = "\x1b[?2026l\x1b[?2004l\x1b[?1006l\x1b[?1002l\x1b[0m\x1b[?25h\x1b[?1049l";
