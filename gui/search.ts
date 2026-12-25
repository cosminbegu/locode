import type { FindOptions, FindResult } from "../src/find.ts";

type Tools = { call<T = any>(name: string, ...args: unknown[]): Promise<T>; toast(text: string): void; opened(): void; goTo(path: string, line: number, column: number, length: number): void };
const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
function el(tag: string, cls = "", text = ""): HTMLElement {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text) e.textContent = text;
  return e;
}
const count = (n: number, one: string) => `${n} ${n === 1 ? one : one.endsWith("ch") ? `${one}es` : `${one}s`}`;

/** The page that searches and replaces text in the whole project. */
export function createSearch({ call, toast, opened, goTo }: Tools) {
  const box = (id: string) => $<HTMLInputElement>(id);
  let result: FindResult = { files: [], total: 0, more: false };
  let timer = 0;
  let latest = 0;
  const options = (): FindOptions => ({ query: box("findText").value, regex: box("findRegex").checked, matchCase: box("findCase").checked, word: box("findWord").checked, filter: box("findFilter").value });

  async function search() {
    const mine = ++latest;
    if (!box("findText").value) {
      result = { files: [], total: 0, more: false };
      return draw("");
    }
    try {
      const r = await call<FindResult>("find", options());
      if (mine !== latest) return;
      result = r;
      draw(r.total ? `${count(r.total, "match")} in ${count(r.files.length, "file")}${r.more ? ". There are more files, so narrow the search" : ""}` : "No matches");
    } catch (e) {
      if (mine === latest) {
        result = { files: [], total: 0, more: false };
        draw((e as Error).message);
      }
    }
  }

  async function replace(paths: string[], total: number) {
    const to = box("replaceText").value;
    if (paths.length > 1 && !confirm(`Replace ${count(total, "match")} in ${count(paths.length, "file")}${to ? "" : " with nothing"}?\n\nA checkpoint is made first, so you can go back.`)) return;
    try {
      const done = await call<{ count: number; files: number }>("replace", options(), to, paths);
      toast(`Replaced ${count(done.count, "match")} in ${count(done.files, "file")}.`);
    } catch (e) {
      toast((e as Error).message);
    }
    await search();
  }

  function draw(state: string) {
    $("findState").textContent = state;
    $<HTMLButtonElement>("replaceAll").disabled = !result.total || result.more;
    $("findResults").replaceChildren(
      ...result.files.map((f) => {
        const group = el("section", "found");
        const head = el("header");
        const one = el("button", "", "Replace in this file");
        one.onclick = () => void replace([f.path], f.count);
        head.append(el("strong", "", f.path), el("small", "", String(f.count)), one);
        group.append(
          head,
          ...f.matches.map((m) => {
            const row = el("button", "match");
            const start = Math.min(m.column - 1, 60);
            const code = el("code");
            code.append(m.text.slice(0, start).trimStart(), el("mark", "", m.text.slice(start, start + m.length)), m.text.slice(start + m.length));
            row.append(el("small", "", String(m.line)), code);
            row.onclick = () => (hide(), goTo(f.path, m.line, m.column, m.length));
            return row;
          }),
        );
        if (f.count > f.matches.length) group.append(el("p", "hint", `${f.count - f.matches.length} more in this file`));
        return group;
      }),
    );
  }

  const soon = () => (clearTimeout(timer), (timer = window.setTimeout(() => void search(), 200)));
  box("findText").oninput = box("findFilter").oninput = soon;
  for (const id of ["findRegex", "findCase", "findWord"]) box(id).onchange = soon;
  $("replaceAll").onclick = () => void replace(result.files.map((f) => f.path), result.total);
  const hide = () => void ($("find").hidden = true);
  $("closeFind").onclick = hide;
  $("find").onkeydown = (e) => void (e.key === "Escape" && hide());
  return {
    show(selected = "") {
      opened();
      $("find").hidden = false;
      if (selected && !selected.includes("\n")) box("findText").value = selected;
      box("findText").select();
      void search();
    },
    hide,
    reset() {
      hide();
      box("findText").value = box("replaceText").value = "";
      result = { files: [], total: 0, more: false };
      draw("");
    },
  };
}
