import * as monaco from "monaco-editor";
import type { Place, Problem } from "../src/lsp.ts";

type Tools = { call<T = any>(name: string, ...args: unknown[]): Promise<T>; toast(text: string): void; goTo(path: string, line: number, column: number): void; pick(title: string, source: (q: string) => { label: string; detail?: string; run: () => void }[]): void };
const LANGUAGES = ["python", "typescript", "javascript", "go", "rust", "c", "cpp"];
export const uriOf = (path: string) => monaco.Uri.from({ scheme: "file", path: `/${path}` });
const pathOf = (uri: monaco.Uri) => uri.path.slice(1);
const range = (p: { line: number; column: number; endLine: number; endColumn: number }) => new monaco.Range(p.line, p.column, p.endLine, p.endColumn);

/** Definitions, uses and mistakes in the editor, from the language servers in the main process. */
export function createCode({ call, toast, goTo, pick }: Tools) {
  const problems = new Map<string, Problem[]>();
  /** Files that are only loaded so that the editor can show a piece of them. */
  const previews = new Set<monaco.editor.ITextModel>();

  // The checker inside the editor sees only open files, so the language server replaces it.
  for (const d of [monaco.typescript.typescriptDefaults, monaco.typescript.javascriptDefaults]) d.setModeConfiguration({ ...d.modeConfiguration, definitions: false, references: false, hovers: false, diagnostics: false });

  async function locations(places: Place[]): Promise<monaco.languages.Location[]> {
    const inside = places.filter((p) => !p.outside);
    if (!inside.length && places.length) toast(`This is defined in a library: ${places[0].path}`);
    for (const path of new Set(inside.map((p) => p.path))) {
      if (monaco.editor.getModel(uriOf(path))) continue;
      const file = await call("read", path).catch(() => null);
      if (file && !monaco.editor.getModel(uriOf(path))) previews.add(monaco.editor.createModel(file.text, undefined, uriOf(path)));
    }
    while (previews.size > 60) {
      const [old] = previews;
      previews.delete(old);
      old.dispose();
    }
    return inside.filter((p) => monaco.editor.getModel(uriOf(p.path))).map((p) => ({ uri: uriOf(p.path), range: range(p) }));
  }
  const ask = <T>(what: string, m: monaco.editor.ITextModel, at: monaco.Position) => call<T>("codeAsk", what, pathOf(m.uri), at.lineNumber, at.column);
  const quiet = (e: Error) => (toast(e.message), []);
  monaco.languages.registerDefinitionProvider(LANGUAGES, { provideDefinition: async (m, at) => locations(await ask<Place[]>("definition", m, at).catch(quiet)) });
  monaco.languages.registerReferenceProvider(LANGUAGES, { provideReferences: async (m, at) => locations(await ask<Place[]>("uses", m, at).catch(quiet)) });
  monaco.languages.registerHoverProvider(LANGUAGES, {
    provideHover: async (m, at) => {
      const value = await ask<string>("hover", m, at).catch(() => "");
      return value ? { contents: [{ value }] } : null;
    },
  });
  monaco.editor.registerEditorOpener({
    openCodeEditor(_, resource, at) {
      const p = at && ("startLineNumber" in at ? { line: at.startLineNumber, column: at.startColumn } : { line: at.lineNumber, column: at.column });
      goTo(pathOf(resource), p?.line ?? 1, p?.column ?? 1);
      return true;
    },
  });

  const button = document.getElementById("problems") as HTMLButtonElement;
  function draw() {
    const all = [...problems.values()].flat();
    const errors = all.filter((p) => p.level === "error").length;
    const warnings = all.length - errors;
    button.textContent = errors ? `${errors} ${errors === 1 ? "error" : "errors"}` : warnings ? `${warnings} ${warnings === 1 ? "warning" : "warnings"}` : "No errors";
    button.classList.toggle("bad", errors > 0);
  }
  function show(all: Problem[], project: boolean) {
    const list = [...all].sort((a, b) => Number(a.level === "warning") - Number(b.level === "warning") || a.path.localeCompare(b.path) || a.line - b.line);
    pick(project ? "Errors in the project" : "Errors in open files", (q) => [
      ...list.filter((p) => `${p.path} ${p.text}`.toLowerCase().includes(q.toLowerCase())).slice(0, 300).map((p) => ({ label: `${p.level === "error" ? "✕" : "!"} ${p.text.split("\n")[0]}`, detail: `${p.path}:${p.line}`, run: () => goTo(p.path, p.line, p.column) })),
      ...(project ? [] : [{ label: "Check the whole project", detail: "Can take a minute", run: () => void check() }]),
    ]);
  }
  async function check() {
    button.textContent = "Checking…";
    try {
      const { checked, found } = await call<{ checked: string[]; found: Problem[] }>("codeErrors");
      if (!checked.length) toast("There is no code here that locode can check.");
      else if (!found.length) toast(`No errors in ${checked.length} ${checked.length === 1 ? "file" : "files"}.`);
      else show(found, true);
    } catch (e) {
      toast((e as Error).message);
    }
    draw();
  }
  button.onclick = () => show([...problems.values()].flat(), false);
  draw();

  return {
    /** Gives a file that was only shown in part to a tab. */
    adopt(path: string, text: string): monaco.editor.ITextModel {
      const model = monaco.editor.getModel(uriOf(path));
      if (!model) return monaco.editor.createModel(text, undefined, uriOf(path));
      previews.delete(model);
      if (model.getValue() !== text) model.setValue(text);
      return model;
    },
    opened: (path: string) => void call("codeShow", path).catch(() => {}),
    closed(path: string) {
      problems.delete(path);
      draw();
      void call("codeHide", path).catch(() => {});
    },
    problems(path: string, all: Problem[]) {
      const model = monaco.editor.getModel(uriOf(path));
      if (!model || previews.has(model)) return;
      problems.set(path, all);
      monaco.editor.setModelMarkers(model, "code", all.map((p) => ({ startLineNumber: p.line, startColumn: p.column, endLineNumber: p.endLine, endColumn: p.endColumn, message: p.text, code: p.code, severity: p.level === "error" ? monaco.MarkerSeverity.Error : monaco.MarkerSeverity.Warning })));
      draw();
    },
    reset() {
      problems.clear();
      for (const m of previews) m.dispose();
      previews.clear();
      draw();
    },
  };
}
