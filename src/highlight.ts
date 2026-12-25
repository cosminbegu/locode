export type TokenKind = "plain" | "keyword" | "string" | "comment" | "number" | "func" | "type";
export type Span = { start: number; end: number; kind: TokenKind };

type Lang = { line: string[]; block?: [string, string]; quotes: string[]; multi: string[]; keywords: Set<string> };

const kw = (s: string) => new Set(s.split(" "));
const C_LIKE = "if else for while do switch case default break continue return new delete try catch finally throw class struct enum interface extends implements public private protected static const void int long float double bool boolean char this super null true false import package using namespace typeof instanceof final abstract unsigned signed sizeof auto";
const JS = "if else for while do switch case default break continue return new delete try catch finally throw class interface extends implements public private protected static const let var function async await yield this super null undefined true false import export from as type enum of in typeof instanceof void keyof readonly declare namespace satisfies";

const LANGS: Record<string, Lang> = {
  js: { line: ["//"], block: ["/*", "*/"], quotes: ['"', "'"], multi: ["`"], keywords: kw(JS) },
  c: { line: ["//"], block: ["/*", "*/"], quotes: ['"', "'"], multi: [], keywords: kw(C_LIKE) },
  go: { line: ["//"], block: ["/*", "*/"], quotes: ['"', "'"], multi: ["`"], keywords: kw("break case chan const continue default defer else fallthrough for func go goto if import interface map package range return select struct switch type var nil true false string int error bool byte") },
  rust: { line: ["//"], block: ["/*", "*/"], quotes: ['"'], multi: [], keywords: kw("as async await break const continue crate dyn else enum extern false fn for if impl in let loop match mod move mut pub ref return self Self static struct super trait true type unsafe use where while") },
  swift: { line: ["//"], block: ["/*", "*/"], quotes: ['"'], multi: ['"""'], keywords: kw("actor as async await break case catch class continue default defer do else enum extension false for func guard if import in init is let nil private public protocol return self static struct super switch throw throws true try var where while") },
  py: { line: ["#"], quotes: ['"', "'"], multi: ['"""', "'''"], keywords: kw("and as assert async await break class continue def del elif else except False finally for from global if import in is lambda None nonlocal not or pass raise return True try while with yield match case self") },
  sh: { line: ["#"], quotes: ['"', "'"], multi: [], keywords: kw("if then else elif fi for while do done case esac function in return exit export local set source echo cd") },
  rb: { line: ["#"], quotes: ['"', "'"], multi: [], keywords: kw("def end if elsif else unless while until do class module return yield self nil true false require begin rescue ensure raise then case when") },
  sql: { line: ["--"], block: ["/*", "*/"], quotes: ["'", '"'], multi: [], keywords: kw("select from where join left right inner outer on group by order having limit insert into values update set delete create table index view as and or not null is in like between distinct union all case when then else end with primary key references") },
  css: { line: [], block: ["/*", "*/"], quotes: ['"', "'"], multi: [], keywords: kw("important media import keyframes supports") },
  html: { line: [], block: ["<!--", "-->"], quotes: ['"'], multi: [], keywords: new Set() },
  data: { line: ["#"], quotes: ['"', "'"], multi: [], keywords: kw("true false null yes no") },
  none: { line: [], quotes: [], multi: [], keywords: new Set() },
};

const EXT: Record<string, string> = {
  js: "js", jsx: "js", ts: "js", tsx: "js", mjs: "js", cjs: "js", mts: "js", json: "data", yaml: "data", yml: "data", toml: "data", ini: "data", env: "data",
  c: "c", h: "c", cc: "c", cpp: "c", hpp: "c", java: "c", cs: "c", kt: "c", php: "c", m: "c", go: "go", rs: "rust", swift: "swift", py: "py", pyi: "py",
  sh: "sh", bash: "sh", zsh: "sh", command: "sh", dockerfile: "sh", makefile: "sh", rb: "rb", sql: "sql", css: "css", scss: "css", html: "html", xml: "html", svg: "html", vue: "html",
};
const ALIAS: Record<string, string> = { python: "py", javascript: "js", typescript: "js", shell: "sh", rust: "rust", ruby: "rb", go: "go", golang: "go" };

export function langFor(pathOrTag: string): Lang {
  const name = pathOrTag.split("/").pop()!.toLowerCase();
  const key = name.split(".").pop()!;
  return LANGS[EXT[key] ?? ALIAS[key] ?? "none"];
}

export function lineComment(path: string): string {
  return langFor(path).line[0] ?? "";
}

/** state is the closing delimiter of a construct left open by the previous line, or "". */
export function highlightLine(line: string, lang: Lang, state: string): { spans: Span[]; state: string } {
  const spans: Span[] = [];
  const add = (start: number, end: number, kind: TokenKind) => end > start && spans.push({ start, end, kind });
  let i = 0;
  if (state) {
    const end = line.indexOf(state);
    const kind = state === lang.block?.[1] ? "comment" : "string";
    if (end < 0) {
      add(0, line.length, kind);
      return { spans, state };
    }
    i = end + state.length;
    add(0, i, kind);
  }
  const word = /[\p{L}_$][\p{L}\p{N}_$]*/uy;
  const number = /0[xXbBoO][\da-fA-F_]+|\d[\d_]*(?:\.\d+)?(?:[eE][+-]?\d+)?/y;
  scan: while (i < line.length) {
    for (const c of lang.line)
      if (line.startsWith(c, i) && (c !== "#" || i === 0 || /\s/.test(line[i - 1]))) {
        add(i, line.length, "comment");
        return { spans, state: "" };
      }
    if (lang.block && line.startsWith(lang.block[0], i)) {
      const end = line.indexOf(lang.block[1], i + lang.block[0].length);
      if (end < 0) {
        add(i, line.length, "comment");
        return { spans, state: lang.block[1] };
      }
      add(i, end + lang.block[1].length, "comment");
      i = end + lang.block[1].length;
      continue;
    }
    for (const q of lang.multi)
      if (line.startsWith(q, i)) {
        const end = line.indexOf(q, i + q.length);
        if (end < 0) {
          add(i, line.length, "string");
          return { spans, state: q };
        }
        add(i, end + q.length, "string");
        i = end + q.length;
        continue scan;
      }
    if (lang.quotes.includes(line[i])) {
      let j = i + 1;
      while (j < line.length && line[j] !== line[i]) j += line[j] === "\\" ? 2 : 1;
      j = Math.min(line.length, j + 1);
      add(i, j, "string");
      i = j;
      continue;
    }
    word.lastIndex = i;
    const w = word.exec(line);
    if (w) {
      const end = i + w[0].length;
      if (lang.keywords.has(w[0]) || (lang === LANGS.sql && lang.keywords.has(w[0].toLowerCase()))) add(i, end, "keyword");
      else if (lang !== LANGS.none && line[end] === "(") add(i, end, "func");
      else if (lang !== LANGS.none && lang !== LANGS.data && /^[A-Z][a-z]/.test(w[0])) add(i, end, "type");
      i = end;
      continue;
    }
    number.lastIndex = i;
    const n = lang !== LANGS.none && number.exec(line);
    if (n) {
      add(i, i + n[0].length, "number");
      i += n[0].length;
      continue;
    }
    i++;
  }
  return { spans, state: "" };
}

export class Highlighter {
  private lang: Lang;
  private cache: { line: string; before: string; after: string; spans: Span[] }[] = [];

  constructor(path: string) {
    this.lang = langFor(path);
  }

  /** Lines whose text and starting state are unchanged come from the cache. */
  upTo(lines: string[], last: number): (line: number) => Span[] {
    let state = "";
    for (let i = 0; i <= Math.min(last, lines.length - 1); i++) {
      const c = this.cache[i];
      if (c && c.line === lines[i] && c.before === state) state = c.after;
      else {
        const text = lines[i].length > 2000 ? "" : lines[i];
        const r = highlightLine(text, this.lang, state);
        this.cache[i] = { line: lines[i], before: state, after: r.state, spans: r.spans };
        state = r.state;
      }
    }
    return (line) => this.cache[line]?.spans ?? [];
  }
}
