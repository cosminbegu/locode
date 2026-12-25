import type { PaneState } from "./browser.ts";
import { icon } from "./icons.ts";
import { FitAddon } from "@xterm/addon-fit";
import { Terminal } from "@xterm/xterm";
import "@xterm/xterm/css/xterm.css";
import * as monaco from "monaco-editor";
import { formatDuration, usageText } from "../src/format.ts";
import { createCompare, scoreText } from "./compare.ts";
import { createGit } from "./git.ts";
import { createSearch } from "./search.ts";
import { createTasks } from "./tasks.ts";
import { createCode } from "./code.ts";
import { createVoice } from "./voice.ts";
import { createSettings } from "./settings.ts";
import type { TerminalEvent, TerminalId } from "./terminal.ts";
import type { Attachment, Entry, ModelChoice, SessionEvent, SettingsView, Status } from "../src/session.ts";

declare const __VERSION__: string;
type Bridge = { platform: string; call(name: string, ...args: unknown[]): Promise<{ value?: any; error?: string }>; onEvent(fn: (e: any) => void): void; onCommand(fn: (id: string) => void): void };
const bridge = (window as any).locode as Bridge;
const mac = bridge.platform === "darwin";
const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;

const WORKERS: Record<string, string> = { typescript: "ts", javascript: "ts", json: "json", css: "css", scss: "css", less: "css", html: "html" };
(self as any).MonacoEnvironment = { getWorker: (_: string, label: string) => new Worker(`${WORKERS[label] ?? "editor"}.worker.js`) };

async function call<T = any>(name: string, ...args: unknown[]): Promise<T> {
  const r = await bridge.call(name, ...args);
  if (r.error !== undefined) throw new Error(r.error);
  return r.value;
}
const run = (p: Promise<unknown>) => void p.catch((e) => toast(e.message));

function el(tag: string, cls = "", text = ""): HTMLElement {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text) e.textContent = text;
  return e;
}

let toastTimer = 0;
function toast(text: string) {
  $("toast").textContent = text;
  $("toast").hidden = false;
  clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => ($("toast").hidden = true), 5000);
}

// ---- editor ----

monaco.editor.defineTheme("locode", {
  base: "vs-dark",
  inherit: true,
  rules: [],
  colors: { "editor.background": "#16181d", "editorGutter.background": "#16181d", "editor.lineHighlightBackground": "#20242c", "editorGhostText.foreground": "#7c8596" },
});
// Without the project's installed packages the checker would underline every import.
for (const d of [monaco.typescript.typescriptDefaults, monaco.typescript.javascriptDefaults]) {
  d.setDiagnosticsOptions({ noSemanticValidation: true });
  d.setCompilerOptions({ allowNonTsExtensions: true, allowJs: true, jsx: monaco.typescript.JsxEmit.Preserve, target: monaco.typescript.ScriptTarget.ESNext });
}

const editor = monaco.editor.create($("editor"), {
  model: null,
  theme: "locode",
  automaticLayout: true,
  fontSize: 13,
  minimap: { enabled: false },
  scrollBeyondLastLine: false,
  inlineSuggest: { enabled: true },
  quickSuggestions: false,
  wordBasedSuggestions: "off",
  fixedOverflowWidgets: true,
  dropIntoEditor: { enabled: false },
});
const diff = monaco.editor.createDiffEditor($("diff"), { theme: "locode", automaticLayout: true, readOnly: true, fontSize: 13, minimap: { enabled: false }, hideUnchangedRegions: { enabled: true }, useInlineViewWhenSpaceIsLimited: true });

type Tab = { path: string; model: monaco.editor.ITextModel; mtime: number | null; saved: number; view: monaco.editor.ICodeEditorViewState | null; timer: number; forceNext: boolean };
let tabs: Tab[] = [];
let active: Tab | null = null;
let files: string[] = [];
/** Pictures, programs and the like: shown, but not opened or read. */
let others: string[] = [];
let emptyFolders: string[] = [];
let root = "";
const isDirty = (t: Tab) => t.model.getAlternativeVersionId() !== t.saved;

function pushUnsaved(t: Tab) {
  clearTimeout(t.timer);
  t.timer = 0;
  return call("unsaved", t.path, isDirty(t) ? t.model.getValue() : null);
}

async function openFile(path: string) {
  if (PICTURE.test(path)) return showPicture(path);
  if (others.includes(path)) return toast(`${path.split("/").pop()} is not a text file, so it cannot be shown here.`);
  let t = tabs.find((x) => x.path === path);
  if (!t) {
    let file: { text: string; mtime: number | null };
    try {
      file = await call("read", path);
    } catch (e) {
      return toast(`${path}: ${(e as Error).message}`);
    }
    t = tabs.find((x) => x.path === path);
    if (!t) {
      const model = code.adopt(path, file.text);
      const made: Tab = { path, model, mtime: file.mtime, saved: model.getAlternativeVersionId(), view: null, timer: 0, forceNext: false };
      model.onDidChangeContent(() => {
        clearTimeout(made.timer);
        made.timer = window.setTimeout(() => run(pushUnsaved(made)), 150);
        drawTabs();
      });
      tabs.push(made);
      code.opened(path);
      t = made;
    }
  }
  activate(t);
}

const PICTURE = /\.(png|jpe?g|gif|webp|bmp|ico|avif)$/i;
/** Lets the user type a new name in place of a label. Lists are not redrawn meanwhile, because that would remove the field. */
let renaming = false;
function rename(label: HTMLElement, now: string, done: (name: string) => void, redraw: () => void) {
  if (renaming) return;
  renaming = true;
  const field = el("input", "rename") as HTMLInputElement;
  field.value = now;
  field.maxLength = 60;
  field.setAttribute("aria-label", "New name");
  let open = true;
  const end = (keep: boolean) => {
    if (!open) return;
    open = renaming = false;
    if (keep && field.value.trim() !== now) done(field.value.trim());
    redraw();
  };
  field.onkeydown = (e) => {
    e.stopPropagation();
    if (e.isComposing) return;
    if (e.key === "Enter") end(true);
    if (e.key === "Escape") end(false);
  };
  // The field lies in a button, which must not react to clicks and spaces meant for the field.
  for (const type of ["keyup", "click", "dblclick"])
    field.addEventListener(type, (e) => {
      e.preventDefault();
      e.stopPropagation();
    });
  field.onblur = () => end(true);
  label.replaceWith(field);
  field.focus();
  field.select();
}

/** What covers the editor: a browser tab as "browser:<number>", a picture by its path, or nothing. */
let view = "";
let pictures: string[] = [];
const webs = new Map<number, PaneState>();
/** The browser tab that was shown last. */
let web: PaneState | null = null;
const webId = (v: string) => Number(v.match(/^browser:(\d+)$/)?.[1] ?? 0);

function setView(v: string) {
  view = v;
  $("browser").hidden = !webId(v);
  $("picture").hidden = !v || !!webId(v);
  if (v) closeQuick(true);
  $("quickButton").hidden = !!v || !active;
  $("run").hidden = !!v || !active || !RUNNABLE.test(active.path);
  drawTabs();
  drawTree();
}

async function showPicture(path: string) {
  let data: string;
  try {
    data = await call<string>("picture", path);
  } catch (e) {
    return toast(`${path}: ${(e as Error).message}`);
  }
  const img = $<HTMLImageElement>("pictureImage");
  img.src = data;
  img.alt = path;
  if (!pictures.includes(path)) pictures.push(path);
  setView(path);
  await img.decode().catch(() => {});
  if (view !== path) return;
  const bytes = Math.round((data.length - data.indexOf(",")) * 0.75);
  $("pictureAbout").textContent = img.naturalWidth ? `${path} · ${img.naturalWidth} × ${img.naturalHeight} · ${bytes >= 1e6 ? `${(bytes / 1e6).toFixed(1)} MB` : `${Math.ceil(bytes / 1000)} kB`}` : `${path} is damaged, so it cannot be shown.`;
}

function closeView(v: string) {
  const id = webId(v);
  if (id) return run(call("browserDo", id, "close"));
  pictures = pictures.filter((p) => p !== v);
  setView(view === v ? "" : view);
}

function showBrowser(id: number) {
  web = webs.get(id)!;
  setView(`browser:${id}`);
  drawBrowser();
  placeBrowser();
}

let urlOf = 0;
function drawBrowser() {
  if (!web) return;
  const url = $<HTMLInputElement>("browserUrl");
  if (document.activeElement !== url || urlOf !== web.id) url.value = web.url;
  urlOf = web.id;
  $<HTMLButtonElement>("browserBack").disabled = !web.back;
  $<HTMLButtonElement>("browserForward").disabled = !web.forward;
  $<HTMLButtonElement>("browserReload").disabled = $<HTMLButtonElement>("browserOutside").disabled = !web.url;
  $("browserReload").title = web.loading ? "Stop loading" : "Reload";
  $("browserBar").classList.toggle("loading", web.loading);
  $("browserBusy").hidden = !web.busy;
}

let placed = "";
let placing = false;
/** The page lies above everything else, so it must give way to dialogs, questions and messages. */
function placeBrowser() {
  if (placing) return;
  placing = true;
  const step = () => {
    let box: { x: number; y: number; width: number; height: number } | null = null;
    if (webId(view) && web?.url) {
      const r = $("browserPage").getBoundingClientRect();
      const free = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 3);
      const note = $("toast").hidden ? r.bottom : Math.min(r.bottom, $("toast").getBoundingClientRect().top - 6);
      if (free && $("browserPage").contains(free) && !document.querySelector(".split.active, dialog[open]")) box = { x: r.x, y: r.y, width: r.width, height: note - r.y };
    }
    const now = `${web?.id} ${JSON.stringify(box)}`;
    if (now !== placed) {
      placed = now;
      if (web) run(call("browserPlace", web.id, box));
    }
    if (webId(view)) return void requestAnimationFrame(step);
    placing = false;
  };
  step();
}

$("browserBar").onsubmit = (e) => {
  e.preventDefault();
  const url = $<HTMLInputElement>("browserUrl");
  const typed = url.value;
  url.blur();
  if (web) run(call("browserGo", web.id, typed));
};
$("browserUrl").onfocus = () => $<HTMLInputElement>("browserUrl").select();
$("browserBack").onclick = () => run(call("browserDo", web?.id, "back"));
$("browserForward").onclick = () => run(call("browserDo", web?.id, "forward"));
$("browserReload").onclick = () => run(call("browserDo", web?.id, web?.loading ? "stop" : "reload"));
$("browserOutside").onclick = () => run(call("browserDo", web?.id, "outside"));
/** Goes to the browser tab shown last, or makes the first one. */
function openBrowser() {
  if (!root) return toast("Open a folder first.");
  const id = web?.id ?? [...webs.keys()].at(-1);
  if (!id) return newBrowserTab();
  showBrowser(id);
  if (!web!.url) $("browserUrl").focus();
}
/** The keyboard goes to the address bar only when the user made the tab, not when the model did. */
let wantsTab = false;
function newBrowserTab() {
  if (!root) return toast("Open a folder first.");
  wantsTab = true;
  run(call("browserNew").finally(() => (wantsTab = false)));
}
$("browserNew").onclick = () => newBrowserTab();
$("browserButton").onclick = () => openBrowser();

function activate(t: Tab | null) {
  if (view) setView("");
  if (t !== active) closeQuick(true);
  if (active) active.view = editor.saveViewState();
  active = t;
  editor.setModel(t?.model ?? null);
  if (t?.view) editor.restoreViewState(t.view);
  if (t) editor.focus();
  $("quickButton").hidden = !t;
  $("run").hidden = !t || !RUNNABLE.test(t.path);
  $("welcome").hidden = !!t;
  drawTabs();
  drawTree();
  drawWhere();
}

const RUNNABLE = /(^|\/)package\.json$|\.(py|[cm]?[jt]s|rb|php|pl|lua|go|java|swift|r|dart|rs|sh|bash|zsh|fish|ps1|bat|cmd|html?)$/i;

let reportedUnsaved = 0;
function drawTabs() {
  const count = tabs.filter(isDirty).length;
  if (count !== reportedUnsaved) run(call("unsavedCount", (reportedUnsaved = count)));
  if (renaming) return;
  $("tabs").replaceChildren(
    ...tabs.map((t) => {
      const box = el("div", `tab${t === active && !view ? " active" : ""}`);
      const name = el("button");
      name.append(icon(t.path), el("span", "", t.path.split("/").pop()));
      name.title = t.path;
      name.onclick = () => activate(t);
      box.onauxclick = (e) => void (e.button === 1 && closeTab(t));
      const close = el("button", "close", isDirty(t) ? "●" : "×");
      close.setAttribute("aria-label", `Close ${t.path}`);
      close.onclick = () => closeTab(t);
      box.append(name, close);
      return box;
    }),
    ...[...pictures, ...[...webs.keys()].map((id) => `browser:${id}`)].map((v) => {
      const page = webs.get(webId(v));
      const box = el("div", `tab${v === view ? " active" : ""}${page?.busy ? " busy" : ""}`);
      const name = el("button");
      const label = page ? page.name || (page.title || page.url || "New tab").slice(0, 30) : v.split("/").pop()!;
      const text = el("span", "", label);
      name.append(icon(page ? "page.url" : v), text);
      name.title = page ? `${page.title || "Browser"}\n${page.url}\nDouble-click to rename` : v;
      name.onclick = () => {
        if (!page) run(showPicture(v));
        else if (v !== view) showBrowser(page.id);
      };
      if (page) name.ondblclick = () => rename(name.querySelector("span")!, page.name || label, (n) => run(call("browserName", page.id, n)), drawTabs);
      box.onauxclick = (e) => void (e.button === 1 && closeView(v));
      const close = el("button", "close", "×");
      close.setAttribute("aria-label", `Close ${label}`);
      close.onclick = () => closeView(v);
      box.append(name, close);
      return box;
    }),
  );
}

function closeTab(t: Tab | null, force = false) {
  if (!t) return;
  if (!force && isDirty(t) && !confirm(`Close ${t.path} without saving your changes?`)) return;
  clearTimeout(t.timer);
  run(call("unsaved", t.path, null));
  const at = tabs.indexOf(t);
  tabs = tabs.filter((x) => x !== t);
  if (t === active) activate(tabs[Math.min(at, tabs.length - 1)] ?? null);
  t.model.dispose();
  code.closed(t.path);
  drawTabs();
}

async function save(t: Tab | null) {
  if (!t) return;
  const version = t.model.getAlternativeVersionId();
  const r = await call("write", t.path, t.model.getValue(), t.mtime, t.forceNext);
  t.forceNext = false;
  if (r.conflict) {
    t.forceNext = true;
    return toast("This file changed on disk since you opened it. Save again to overwrite it.");
  }
  t.mtime = r.mtime;
  t.saved = version;
  await pushUnsaved(t);
  drawTabs();
}

function replaceText(t: Tab, text: string) {
  if (t.model.getValue() !== text) {
    t.model.pushStackElement();
    t.model.pushEditOperations([], [{ range: t.model.getFullModelRange(), text }], () => null);
    t.model.pushStackElement();
  }
  t.saved = t.model.getAlternativeVersionId();
}

async function syncFromDisk() {
  for (const t of [...tabs]) {
    if (isDirty(t) || t.mtime === null) continue;
    const version = t.model.getAlternativeVersionId();
    const file = await call("read", t.path).catch(() => null);
    if (!file || file.mtime === t.mtime || t.model.isDisposed() || t.model.getAlternativeVersionId() !== version) continue;
    t.mtime = file.mtime;
    replaceText(t, file.text);
  }
  drawTabs();
}

// ---- quick edit ----

let quick: { model: monaco.editor.ITextModel; from: number; to: number; old: string; marks: monaco.editor.IEditorDecorationsCollection | null; zone: string; busy: boolean; done: boolean } | null = null;
function openQuick() {
  if (!active) return toast("Open a file first.");
  if (quick?.done) closeQuick(true);
  const s = editor.getSelection()!;
  // A selection that ends at the start of a line does not include that line.
  const to = s.endLineNumber > s.startLineNumber && s.endColumn === 1 ? s.endLineNumber - 1 : s.endLineNumber;
  const model = active.model;
  quick = { model, from: s.startLineNumber, to, old: "", marks: null, zone: "", busy: false, done: false };
  quick.marks = editor.createDecorationsCollection([{ range: new monaco.Range(quick.from, 1, to, 1), options: { isWholeLine: true, className: "quick-lines" } }]);
  $("quick").hidden = false;
  $("quickGo").hidden = false;
  $("quickKeep").hidden = true;
  $("quickClose").textContent = "Cancel";
  $("quickState").textContent = quick.from === to ? `Line ${to}` : `Lines ${quick.from} to ${to}`;
  $<HTMLInputElement>("quickText").value = "";
  $<HTMLInputElement>("quickText").disabled = false;
  $("quickText").focus();
}

async function runQuick() {
  const q = quick;
  if (!q || q.busy || q.done) return;
  const text = (a: number, b: number) => (a > b ? "" : q.model.getValueInRange(new monaco.Range(a, 1, b, q.model.getLineMaxColumn(b))));
  const version = q.model.getAlternativeVersionId();
  q.old = text(q.from, q.to);
  q.busy = true;
  $("quickState").textContent = "Working…";
  $<HTMLInputElement>("quickText").disabled = true;
  try {
    const made = await call<string>("quickEdit", { path: active!.path, before: text(Math.max(1, q.from - 150), q.from - 1), lines: q.old, after: text(q.to + 1, Math.min(q.model.getLineCount(), q.to + 150)), request: $<HTMLInputElement>("quickText").value });
    if (quick !== q) return;
    if (q.model.getAlternativeVersionId() !== version) throw new Error("The file changed in the meantime, so the edit was not applied.");
    if (made === q.old) throw new Error("The model made no change. Try saying it differently.");
    q.model.pushStackElement();
    q.model.pushEditOperations([], [{ range: new monaco.Range(q.from, 1, q.to, q.model.getLineMaxColumn(q.to)), text: made }], () => null);
    q.model.pushStackElement();
    const end = q.from + made.split("\n").length - 1;
    q.marks!.set([{ range: new monaco.Range(q.from, 1, end, 1), options: { isWholeLine: true, className: "quick-new" } }]);
    editor.changeViewZones((z) => {
      const node = el("pre", "quick-old", q.old);
      node.style.fontSize = "13px";
      node.style.lineHeight = `${editor.getOption(monaco.editor.EditorOption.lineHeight)}px`;
      q.zone = z.addZone({ afterLineNumber: q.from - 1, heightInLines: Math.min(20, q.old.split("\n").length), domNode: node });
    });
    q.done = true;
    $("quickState").textContent = "Red is before, green is after";
    $("quickGo").hidden = true;
    $("quickKeep").hidden = false;
    $("quickClose").textContent = "Undo";
    $("quickKeep").focus();
  } catch (e) {
    if (quick === q) {
      toast((e as Error).message);
      $("quickState").textContent = "";
      $<HTMLInputElement>("quickText").disabled = false;
      $("quickText").focus();
    }
  } finally {
    q.busy = false;
  }
}

function closeQuick(keep: boolean) {
  const q = quick;
  if (!q) return;
  quick = null;
  if (q.busy) run(call("stopQuickEdit"));
  if (q.zone) editor.changeViewZones((z) => z.removeZone(q.zone));
  const at = q.marks?.getRange(0);
  if (q.done && !keep && at && !q.model.isDisposed()) {
    q.model.pushStackElement();
    q.model.pushEditOperations([], [{ range: new monaco.Range(at.startLineNumber, 1, at.endLineNumber, q.model.getLineMaxColumn(at.endLineNumber)), text: q.old }], () => null);
    q.model.pushStackElement();
  }
  q.marks?.clear();
  $("quick").hidden = true;
  editor.focus();
}
$("quick").onsubmit = (e) => (e.preventDefault(), run(runQuick()));
$("quickKeep").onclick = () => closeQuick(true);
$("quickClose").onclick = () => closeQuick(false);
$("quick").onkeydown = (e) => void (e.key === "Escape" && (e.stopPropagation(), closeQuick(false)));
$("quickButton").onclick = () => openQuick();

monaco.languages.registerInlineCompletionsProvider({ pattern: "**" }, {
  debounceDelayMs: 80,
  async provideInlineCompletions(model, pos, _ctx, token) {
    if (!status?.autocomplete || model !== active?.model) return { items: [] };
    const extra = tabs
      .filter((t) => t !== active)
      .slice(-2)
      .map((t) => {
        const line = t.view?.cursorState[0]?.position.lineNumber ?? 1;
        const last = t.model.getLineCount();
        return { filename: t.path, text: t.model.getValueInRange({ startLineNumber: Math.max(1, line - 30), startColumn: 1, endLineNumber: Math.min(last, line + 30), endColumn: 1 }).slice(0, 2500) };
      });
    const text = await call<string>("complete", { lines: model.getLinesContent(), line: pos.lineNumber - 1, col: pos.column - 1, path: active.path, extra });
    if (!text || token.isCancellationRequested) return { items: [] };
    return { items: [{ insertText: text, range: new monaco.Range(pos.lineNumber, pos.column, pos.lineNumber, pos.column) }] };
  },
  disposeInlineCompletions() {},
});

function drawWhere() {
  const p = editor.getPosition();
  $("where").textContent = active && p ? `${active.path}   Ln ${p.lineNumber}, Col ${p.column}` : root;
}
editor.onDidChangeCursorPosition(drawWhere);

// ---- file tree ----

const expanded = new Set<string>();
/** The folder last clicked, "" for the project itself, or null to follow the open file. */
let selected: string | null = null;
let creating: { kind: "file" | "folder"; base: string; row: HTMLElement; input: HTMLInputElement } | null = null;
let drawing = false;

function startCreate(kind: "file" | "folder") {
  if (!root) return toast("Open a folder first.");
  $("tree").hidden = false;
  const base = selected ?? active?.path.split("/").slice(0, -1).join("/") ?? "";
  const parts = base.split("/").filter(Boolean);
  parts.forEach((_, i) => expanded.add(parts.slice(0, i + 1).join("/")));
  const row = el("div", "row naming");
  row.style.paddingLeft = `${10 + parts.length * 13}px`;
  const name = el("input") as HTMLInputElement;
  name.placeholder = kind === "file" ? "File name" : "Folder name";
  name.setAttribute("aria-label", `${name.placeholder} in ${base || "the project"}`);
  name.spellcheck = false;
  row.append(name);
  const mine = (creating = { kind, base, row, input: name });
  const end = () => {
    if (creating !== mine) return;
    creating = null;
    drawTree();
  };
  name.onkeydown = (e) => {
    if (e.isComposing) return;
    if (e.key === "Escape") end();
    if (e.key === "Enter") run(finishCreate(mine));
  };
  name.onblur = () => void (!drawing && document.hasFocus() && end());
  drawTree();
  row.scrollIntoView({ block: "nearest" });
}

async function finishCreate(c: NonNullable<typeof creating>) {
  const typed = c.input.value.trim().replaceAll("\\", "/").replace(/^\/+|\/+$/g, "");
  if (!typed || c.input.readOnly) return;
  c.input.readOnly = true;
  let path: string;
  try {
    path = await call<string>("create", c.base ? `${c.base}/${typed}` : typed, c.kind);
  } catch (e) {
    c.input.readOnly = false;
    throw e;
  }
  if (creating === c) creating = null;
  const parts = path.split("/");
  parts.slice(0, -1).forEach((_, i) => expanded.add(parts.slice(0, i + 1).join("/")));
  if (c.kind === "file") {
    selected = null;
    return openFile(path);
  }
  selected = path;
  expanded.add(path);
  drawTree();
  if (!emptyFolders.includes(path)) toast(`Created ${path}. Folders with this name are hidden from the list.`);
}

function drawTree() {
  type Dir = { dirs: Map<string, Dir>; files: string[] };
  const top: Dir = { dirs: new Map(), files: [] };
  for (const f of [...files, ...others]) {
    const parts = f.split("/");
    let d = top;
    for (const p of parts.slice(0, -1)) {
      if (!d.dirs.has(p)) d.dirs.set(p, { dirs: new Map(), files: [] });
      d = d.dirs.get(p)!;
    }
    d.files.push(parts.at(-1)!);
  }
  for (const f of emptyFolders) {
    let d = top;
    for (const p of f.split("/")) {
      if (!d.dirs.has(p)) d.dirs.set(p, { dirs: new Map(), files: [] });
      d = d.dirs.get(p)!;
    }
  }
  const rows: HTMLElement[] = [];
  const add = (label: string, path: string, depth: number, dir: boolean) => {
    const open = expanded.has(path);
    const row = el("button", `row${dir ? " dir" : ""}${(dir ? path === selected : path === (view && !webId(view) ? view : active?.path)) ? " active" : ""}`);
    row.style.paddingLeft = `${10 + depth * 13}px`;
    row.append(el("span", "icon", dir ? (open ? "▾" : "▸") : ""), icon(path, dir, open), el("span", "", label));
    row.setAttribute("role", "treeitem");
    if (dir) row.setAttribute("aria-expanded", String(open));
    row.onclick = () => {
      selected = dir ? path : null;
      if (!dir) return run(openFile(path));
      open ? expanded.delete(path) : expanded.add(path);
      drawTree();
    };
    if (!dir) {
      row.draggable = true;
      row.ondragstart = (e) => e.dataTransfer!.setData(TREE_FILE, path);
    }
    rows.push(row);
  };
  const walk = (d: Dir, base: string, depth: number) => {
    if (creating && base === (creating.base && `${creating.base}/`)) rows.push(creating.row);
    for (const [name, sub] of [...d.dirs].sort((a, b) => a[0].localeCompare(b[0]))) {
      add(name, base + name, depth, true);
      if (expanded.has(base + name)) walk(sub, `${base}${name}/`, depth + 1);
    }
    for (const f of d.files.sort((a, b) => a.localeCompare(b))) add(f, base + f, depth, false);
  };
  walk(top, "", 0);
  drawing = true;
  $("files").replaceChildren(...rows);
  if (creating) creating.input.focus();
  drawing = false;
}
$("files").onclick = (e) => {
  if (e.target !== $("files")) return;
  selected = "";
  drawTree();
};

// ---- chat ----

let status: Status | null = null;
const shown = new Map<number, HTMLElement>();

function inline(parent: HTMLElement, text: string) {
  for (const p of text.split(/(`[^`]+`|\*\*[^*]+\*\*)/)) {
    if (p.length > 2 && p.startsWith("`") && p.endsWith("`")) parent.append(el("code", "", p.slice(1, -1)));
    else if (p.length > 4 && p.startsWith("**") && p.endsWith("**")) parent.append(el("strong", "", p.slice(2, -2)));
    else if (p) parent.append(p);
  }
}

/** Builds elements from text and never parses HTML, so model output cannot inject markup. */
function markdown(text: string): HTMLElement[] {
  const out: HTMLElement[] = [];
  const lines = text.trim().split("\n");
  for (let i = 0; i < lines.length; i++) {
    const fence = lines[i].match(/^\s*```\s*([\w+-]*)/);
    if (fence) {
      const body: string[] = [];
      while (++i < lines.length && !/^\s*```/.test(lines[i])) body.push(lines[i]);
      const pre = el("pre");
      const code = el("code", "", body.join("\n"));
      pre.append(code);
      const tag = fence[1].toLowerCase();
      const lang = monaco.languages.getLanguages().find((l) => l.id === tag || l.aliases?.some((a) => a.toLowerCase() === tag) || l.extensions?.includes(`.${tag}`));
      if (lang) {
        code.dataset.lang = lang.id;
        void monaco.editor.colorizeElement(code, { theme: "locode", mimeType: lang.id });
      }
      out.push(pre);
      continue;
    }
    if (!lines[i].trim()) continue;
    const heading = lines[i].match(/^#{1,6}\s+(.*)/);
    const item = lines[i].match(/^\s*(?:[-*]|(\d+)\.)\s+(.*)/);
    if (item) {
      const tag = item[1] ? "OL" : "UL";
      let list = out.at(-1);
      if (list?.tagName !== tag) {
        out.push((list = el(tag)));
        if (item[1]) (list as HTMLOListElement).start = Number(item[1]);
      }
      const li = el("li");
      inline(li, item[2]);
      list.append(li);
      continue;
    }
    const block = el(heading ? "h4" : "p");
    inline(block, heading ? heading[1] : lines[i]);
    out.push(block);
  }
  return out;
}

function renderEntry(e: Entry) {
  const log = $("log");
  const stick = log.scrollHeight - log.scrollTop - log.clientHeight < 60;
  let box = shown.get(e.id);
  if (!box) {
    box = el(e.kind === "tool" ? "details" : "div");
    shown.set(e.id, box);
    log.append(box);
  }
  box.className = `${e.kind} ${e.state ?? ""}`;
  if (e.kind === "assistant") box.replaceChildren(...markdown(e.text));
  else if (e.kind === "tool") {
    const summary = el("summary");
    summary.append(el("span", "mark", { running: "◦", ok: "✓", failed: "✗" }[e.state ?? "ok"]), el("span", "title", e.text));
    box.replaceChildren(summary, ...(e.detail ? [el("pre", "", e.detail)] : []));
    if (e.state === "failed" && !box.dataset.opened) {
      box.dataset.opened = "1";
      (box as HTMLDetailsElement).open = true;
    }
  } else {
    box.textContent = e.text;
    if (e.attached) {
      const list = el("div", "chips");
      list.append(...e.attached.map((name) => el("span", "chip", name)));
      box.append(list);
    }
  }
  if (stick || e.kind === "user") log.scrollTop = log.scrollHeight;
}

function drawStatus(s: Status) {
  const finished = !!status?.running && !s.running;
  status = s;
  if (finished) setTimeout(sendNext);
  $("cost").textContent = s.usage.requests ? usageText(s.usage) : "";
  $("model").textContent = s.model || "Choose a model";
  $("online").textContent = s.online && `Online: ${s.online}`;
  $("model").title = s.model ? `${s.model} (click to change)` : "No model is running";
  $<HTMLInputElement>("think").checked = s.thinking;
  $<HTMLInputElement>("plan").checked = s.planFirst;
  $("offline").textContent = s.offline ? "Offline on" : "Offline off";
  $("offline").setAttribute("aria-pressed", String(s.offline));
  $("offline").title = s.offline ? `Online models, web pages, MCP servers and downloads are blocked.${mac ? " Commands from the model have no internet either." : " Commands from the model can still use the internet."} Click to switch off` : "Block everything that leaves this computer or its network";
  $<HTMLInputElement>("allowAll").checked = s.allowAll;
  $("allowLabel").classList.toggle("on", s.allowAll);
  $<HTMLButtonElement>("undo").disabled = !s.canUndo || !!s.running;
  $<HTMLButtonElement>("new").disabled = !!s.running;
  $("send").textContent = s.running ? "Stop" : "Send";
  $("send").classList.toggle("primary", !s.running);
  $("setup").hidden = !s.needsSetup || !!s.running;
  $("live").hidden = !s.running;
  $("context").hidden = !s.window;
  $("context").textContent = `Context ${Math.round(s.used / 1000)}k of ${Math.round(s.window / 1000)}k · Compact`;
  $<HTMLButtonElement>("context").disabled = $<HTMLButtonElement>("history").disabled = !!s.running;
  settings.backup(s.backup);
  statusAt = performance.now();
  drawElapsed();
  $("liveText").textContent = s.thinkingText.replace(/\s+/g, " ").slice(-260);
  $("info").textContent = [s.index, s.autocomplete ? "autocomplete on" : "autocomplete off", s.speed ? `${s.speed.toFixed(0)} tokens/s` : "", s.backup.startsWith("Not") ? "backup failed" : "", s.prompt ? `instructions: ${s.prompt}` : ""].filter(Boolean).join("   ·   ");
}

let statusAt = 0;
function drawElapsed() {
  if (!status?.running) return;
  const waiting = status.running === "approval";
  const label = { working: "Working…", thinking: "Thinking…", approval: "Waiting for your approval" }[status.running];
  $("liveLabel").textContent = label;
  $("liveTime").textContent = formatDuration(status.workedMs + (waiting ? 0 : performance.now() - statusAt));
}
setInterval(drawElapsed, 1000);

const input = $<HTMLTextAreaElement>("input");
const history: string[] = [];
let historyAt = 0;

// ---- attachments ----

const TREE_FILE = "application/x-locode-file";
let attached: (Attachment & { id: number })[] = [];
let attachId = 0;

function drawAttached() {
  $("attached").hidden = !attached.length;
  $("attached").replaceChildren(
    ...attached.map((a) => {
      const chip = el("span", "chip");
      if (a.image) {
        const img = el("img") as HTMLImageElement;
        img.src = a.image;
        img.alt = "";
        chip.append(img);
      }
      const remove = el("button", "", "×");
      remove.setAttribute("aria-label", `Remove ${a.name}`);
      remove.onclick = () => {
        attached = attached.filter((x) => x !== a);
        drawAttached();
      };
      chip.append(el("span", "", a.name), remove);
      return chip;
    }),
  );
}

/** Shrinks pictures and converts them to JPEG, which every vision model server accepts. */
async function readImage(file: File): Promise<string> {
  const bitmap = await createImageBitmap(file);
  const scale = Math.min(1, 1536 / Math.max(bitmap.width, bitmap.height));
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(bitmap.width * scale));
  canvas.height = Math.max(1, Math.round(bitmap.height * scale));
  const g = canvas.getContext("2d")!;
  g.fillStyle = "#fff";
  g.fillRect(0, 0, canvas.width, canvas.height);
  g.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  bitmap.close();
  return canvas.toDataURL("image/jpeg", 0.92);
}

async function readAttachment(file: File): Promise<Attachment> {
  if (/^image\/(png|jpeg|gif|webp|bmp)$/.test(file.type)) {
    if (status?.model && !status.vision) throw new Error(`${status.model} cannot read images. Choose a model with vision to attach ${file.name}.`);
    return { name: file.name, image: await readImage(file).catch(() => Promise.reject(new Error(`${file.name} could not be opened as an image.`))) };
  }
  if (/\.(pdf|docx|xlsx|pptx)$/i.test(file.name)) {
    if (file.size > 50_000_000) throw new Error(`${file.name} is larger than 50 MB.`);
    return { name: file.name, text: await call<string>("readDocument", file.name, new Uint8Array(await file.arrayBuffer())) };
  }
  if (file.size > 5_000_000) throw new Error(`${file.name} is larger than 5 MB.`);
  const bytes = new Uint8Array(await file.arrayBuffer());
  try {
    if (bytes.subarray(0, 8000).includes(0)) throw new Error();
    return { name: file.name, text: new TextDecoder("utf-8", { fatal: true }).decode(bytes) };
  } catch {
    throw new Error(`${file.name} is not a text file or image, so the model cannot read it.`);
  }
}

async function attachFiles(list: File[], failed: string[] = []) {
  for (const file of list) {
    try {
      if (attached.length >= 10) throw new Error("You can attach up to 10 files.");
      attached.push({ ...(await readAttachment(file)), id: ++attachId });
    } catch (e) {
      failed.push((e as Error).message);
    }
  }
  drawAttached();
  input.focus();
  if (failed.length) toast([...new Set(failed)].join(" "));
}

async function attachFromTree(path: string) {
  if (PICTURE.test(path)) {
    const data = await call<string>("picture", path);
    const bytes = Uint8Array.from(atob(data.slice(data.indexOf(",") + 1)), (c) => c.charCodeAt(0));
    return attachFiles([new File([bytes], path.split("/").pop()!, { type: data.slice(5, data.indexOf(";")) })]);
  }
  if (others.includes(path)) return toast("From this list you can add text, pictures, PDF and Office files.");
  // An @mention ends at a space, so such paths are attached as a copy instead.
  if (/[\s:]/.test(path) && !/\.(pdf|docx|xlsx|pptx)$/i.test(path)) return attachFiles([new File([(await call("read", path)).text], path, { type: "text/plain" })]);
  input.value += `${input.value && !/\s$/.test(input.value) ? " " : ""}@${path} `;
  input.focus();
}

$("attach").onclick = () => $("picker").click();
$<HTMLInputElement>("picker").onchange = () => {
  const list = [...$<HTMLInputElement>("picker").files!];
  $<HTMLInputElement>("picker").value = "";
  run(attachFiles(list));
};
input.onpaste = (e) => {
  const list = [...e.clipboardData!.files];
  // Copied text can carry a picture of itself, and then the text is what was meant.
  if (!list.length || e.clipboardData!.types.includes("text/plain")) return;
  e.preventDefault();
  run(attachFiles(list));
};
const chatPane = $("chat");
const carriesFile = (e: DragEvent) => e.dataTransfer!.types.includes("Files") || e.dataTransfer!.types.includes(TREE_FILE);
chatPane.ondragover = (e) => {
  if (!carriesFile(e)) return;
  e.preventDefault();
  e.stopPropagation();
  e.dataTransfer!.dropEffect = "copy";
  chatPane.classList.add("drop");
};
chatPane.ondragleave = (e) => void (!chatPane.contains(e.relatedTarget as Node | null) && chatPane.classList.remove("drop"));
chatPane.ondrop = (e) => {
  chatPane.classList.remove("drop");
  if (!carriesFile(e)) return;
  e.preventDefault();
  e.stopPropagation();
  const path = e.dataTransfer!.getData(TREE_FILE);
  if (path) return run(attachFromTree(path));
  const items = [...e.dataTransfer!.items].filter((i) => i.kind === "file");
  const folders = items.filter((i) => i.webkitGetAsEntry()?.isDirectory);
  const list = items.filter((i) => !folders.includes(i)).map((i) => i.getAsFile()!);
  run(attachFiles(list, folders.length ? ["Folders cannot be attached. Drop the files inside instead."] : []));
};
// Without this, a file dropped outside the chat would try to open in place of the app.
for (const type of ["dragover", "drop"] as const)
  window.addEventListener(type, (e) => {
    if (!e.dataTransfer?.types.includes("Files")) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = "none";
  });

/** Messages written while the model works. They are sent one by one when it is free. */
let queue: { text: string; files: typeof attached }[] = [];
function enqueue() {
  const text = input.value.trim();
  if (!text && !attached.length) return;
  if (/^\/\w+/.test(text) && OWN[text.match(/^\/(\w+)/)![1]]) return toast("The model is still working. Try this command when it has finished.");
  queue.push({ text, files: attached });
  input.value = "";
  attached = [];
  drawAttached();
  drawSuggest();
  drawQueue();
}
function drawQueue() {
  $("queued").hidden = !queue.length;
  $("queued").replaceChildren(
    ...queue.map((q) => {
      const chip = el("div", "chip");
      const drop = el("button", "", "×");
      drop.title = "Do not send this message";
      drop.setAttribute("aria-label", drop.title);
      drop.onclick = () => ((queue = queue.filter((x) => x !== q)), drawQueue());
      chip.append(el("span", "", `Next: ${q.text || q.files.map((f) => f.name).join(", ")}`), drop);
      return chip;
    }),
  );
}
function sendNext() {
  const next = queue.shift();
  if (!next) return;
  drawQueue();
  run(submit(next));
}
/** Stopping also holds back the waiting messages, and puts them where they can be edited. */
function stopWork() {
  if (queue.length) {
    input.value = [...queue.map((q) => q.text), input.value].filter(Boolean).join("\n");
    attached = [...queue.flatMap((q) => q.files), ...attached].slice(0, 10);
    queue = [];
    drawQueue();
    drawAttached();
  }
  return call("stop");
}

/** Sends what is in the box, or a message that waited. Then the box, which may be in use, is left alone. */
async function submit(waited?: (typeof queue)[number]) {
  if (status?.running) return waited ? void queue.unshift(waited) : stopWork();
  const text = waited?.text ?? input.value.trim();
  // Shell commands do not go to the model, so attachments wait for the next message.
  const sending = text.startsWith("!") ? [] : (waited?.files ?? attached);
  if (!text && !sending.length) return;
  if (!root) return toast("Open a folder first.");
  const own = text.match(/^\/(\w+)(?:\s+([\s\S]*))?$/);
  if (own && OWN[own[1]]) {
    input.value = "";
    drawSuggest();
    return OWN[own[1]].run(own[2] ?? "");
  }
  await Promise.all(tabs.filter((t) => t.timer).map(pushUnsaved));
  const p = editor.getPosition();
  const at = active && p ? { path: active.path, line: p.lineNumber, lineText: active.model.getLineContent(p.lineNumber) } : null;
  if (!waited) {
    input.value = "";
    if (sending.length) {
      attached = [];
      drawAttached();
    }
  }
  if (text) history.push(text);
  historyAt = history.length;
  drawSuggest();
  await call("send", text, at, sending.map(({ name, text, image }) => ({ name, text, image })));
}

function rank(query: string, list: string[], limit: number): string[] {
  const q = query.toLowerCase().replace(/\s+/g, "");
  if (!q) return list.slice(0, limit);
  const score = (item: string) => {
    const t = item.toLowerCase();
    const base = t.lastIndexOf("/") + 1;
    const whole = t.indexOf(q, base);
    if (whole >= 0) return 1000 - (whole - base) * 5 - (t.length - base);
    let s = 0;
    let last = -2;
    for (const ch of q) {
      const i = t.indexOf(ch, last < 0 ? 0 : last + 1);
      if (i < 0) return -Infinity;
      s += i === last + 1 ? 8 : 1;
      last = i;
    }
    return s - t.length / 20;
  };
  return list
    .map((item) => ({ item, s: score(item) }))
    .filter((x) => x.s > -Infinity)
    .sort((a, b) => b.s - a.s)
    .slice(0, limit)
    .map((x) => x.item);
}

const OWN: Record<string, { description: string; run: (rest: string) => unknown }> = {
  compact: { description: "Summarize the conversation to free up context. Add words to say what to keep", run: (rest) => call("compact", rest) },
  tasks: { description: "Open web tasks and schedules", run: () => tasksPage.show() },
  search: { description: "Search and replace in the whole project", run: (rest) => searchPage.show(rest) },
  changes: { description: "See and commit changes, or go back to a checkpoint", run: () => gitPage.show() },
  compare: { description: "Send one prompt to several models and see the answers side by side", run: () => comparison.show() },
  history: { description: "Open an earlier conversation", run: () => showHistory() },
  new: { description: "Start a new conversation", run: () => call("newChat") },
  prompt: { description: "Choose which instructions the model follows", run: () => choosePrompt() },
  settings: { description: "Open the settings page", run: () => settings.show() },
};

async function choosePrompt() {
  const { prompts, activePrompt: general, profiles, current } = await call<SettingsView>("settings");
  const activePrompt = profiles[current]?.prompt ?? general;
  const all = [{ name: "", text: "Use the model without extra instructions" }, ...prompts];
  openPalette("Choose instructions for the model", (q) => [
    ...all
      .filter((p) => (p.name || "None").toLowerCase().includes(q.toLowerCase()))
      .map((p) => ({ label: `${p.name === activePrompt ? "● " : ""}${p.name || "None"}`, detail: p.text.slice(0, 70), run: () => run(call("usePrompt", p.name)) })),
    { label: "Edit instructions…", run: () => settings.show("promptPick") },
  ]);
}

async function showHistory() {
  if (!root) return toast("Open a folder first.");
  const list = await call<{ id: string; title: string; updated: number; current: boolean }[]>("conversations");
  if (!list.length) return toast("There are no saved conversations in this project yet.");
  openPalette("Search conversations", (q) =>
    list
      .filter((c) => c.title.toLowerCase().includes(q.toLowerCase()))
      .map((c) => ({ label: `${c.current ? "● " : ""}${c.title}`, detail: new Date(c.updated).toLocaleString([], { dateStyle: "medium", timeStyle: "short" }), run: () => run(call("openConversation", c.id)) })),
  );
}

let suggestions: string[] = [];
let suggestAt = 0;
function drawSuggest(keep = false) {
  const m = input.value.slice(0, input.selectionStart).match(/(?:^|\s)@([^\s:]*)$/);
  const slash = input.value.slice(0, input.selectionStart).match(/^\/([\w:.-]*)$/);
  const known = slash ? new Map([...Object.entries(OWN).map(([n, o]) => [n, o.description] as const), ...settings.commands.map((c) => [c.name, c.description] as const)]) : null;
  suggestions = known ? rank(slash![1], [...known.keys()], 9).filter((n) => n !== slash![1]).map((n) => `/${n}`) : m ? rank(m[1], files, 7).filter((f) => f !== m[1]) : [];
  if (!keep) suggestAt = 0;
  $("suggest").hidden = !suggestions.length;
  $("suggest").replaceChildren(
    ...suggestions.map((f, i) => {
      const b = el("button", `option${i === suggestAt ? " active" : ""}`);
      b.append(el("span", "", f));
      if (known) b.append(el("small", "", known.get(f.slice(1))!.slice(0, 80)));
      b.onmousedown = (e) => (e.preventDefault(), pickSuggestion(f));
      return b;
    }),
  );
}
function pickSuggestion(f: string) {
  const end = input.selectionStart;
  const start = f.startsWith("/") ? 0 : input.value.slice(0, end).lastIndexOf("@");
  input.setRangeText(f.startsWith("/") ? `${f} ` : `@${f} `, start, end, "end");
  input.focus();
  drawSuggest();
}
input.oninput = () => drawSuggest();
input.onkeydown = (e) => {
  if (e.isComposing) return;
  if (suggestions.length) {
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      suggestAt = (suggestAt + (e.key === "ArrowDown" ? 1 : suggestions.length - 1)) % suggestions.length;
      return drawSuggest(true);
    }
    if (e.key === "Tab" || e.key === "Enter") return e.preventDefault(), pickSuggestion(suggestions[suggestAt]);
    if (e.key === "Escape") return (suggestions = []), void ($("suggest").hidden = true);
  }
  if (e.key === "Enter" && !e.shiftKey) {
    e.preventDefault();
    if (status?.running) enqueue();
    else run(submit());
  } else if (e.key === "Escape" && status?.running) run(stopWork());
  else if (e.key === "ArrowUp" && history.length && (!input.value || input.value === history[historyAt])) {
    e.preventDefault();
    historyAt = Math.max(0, historyAt - 1);
    input.value = history[historyAt];
  }
};
$("form").onsubmit = (e) => (e.preventDefault(), run(submit()));

// ---- terminal ----

type Screen = { id: TerminalId; name: string; term: Terminal; fit: FitAddon; box: HTMLElement; live: boolean };
const screens = new Map<TerminalId, Screen>();
let screen: TerminalId = "t1";
let lastTerminal = 0;

function addScreen(id: TerminalId, name: string): Screen {
  const term = new Terminal({ fontSize: 12, fontFamily: getComputedStyle(document.documentElement).getPropertyValue("--mono"), cursorBlink: true, scrollback: 5000, theme: { background: "#16181d", foreground: "#d7dae0", cursor: "#7aa2f7", selectionBackground: "#2b3854" } });
  const fit = new FitAddon();
  term.loadAddon(fit);
  const box = el("div", "screen");
  box.hidden = true;
  $("screens").append(box);
  term.open(box);
  const s: Screen = { id, name, term, fit, box, live: false };
  screens.set(id, s);
  term.onData((data) => {
    if (s.live) run(call("terminalWrite", id, data));
    else if (id !== "run" && data === "\r") run(startShell(s));
  });
  term.attachCustomKeyEventHandler((e) => {
    if (e.ctrlKey && (e.key === "`" || e.key === "~")) return false;
    // Ctrl+C copies when text is selected, as in other Windows terminals.
    const key = e.key.toLowerCase();
    if (mac || !e.ctrlKey || (key !== "c" && key !== "v")) return true;
    if (key === "v") return false;
    if (!term.hasSelection()) return true;
    if (e.type === "keydown") {
      document.execCommand("copy");
      term.clearSelection();
    }
    return false;
  });
  return s;
}

const shells = () => [...screens.values()].filter((s) => s.id !== "run");
/** The names come back the next time the project is opened. What ran in the terminals does not. */
const keepNames = () => localStorage.setItem(`terminals:${root}`, JSON.stringify(shells().map((s) => s.name)));

function resetTerminals() {
  for (const s of screens.values()) {
    s.term.dispose();
    s.box.remove();
  }
  screens.clear();
  let names: unknown = null;
  try {
    names = JSON.parse(localStorage.getItem(`terminals:${root}`) ?? "null");
  } catch {}
  for (const n of Array.isArray(names) && names.length ? names.slice(0, 20) : ["Terminal"]) addScreen(`t${++lastTerminal}`, String(n));
  screen = shells()[0].id;
}

function newTerminal() {
  if (!root) return toast("Open a folder first.");
  if (shells().length >= 20) return toast("There are 20 terminals open. Close one first.");
  const used = new Set(shells().map((s) => s.name));
  let name = "Terminal";
  for (let i = 2; used.has(name); i++) name = `Terminal ${i}`;
  const s = addScreen(`t${++lastTerminal}`, name);
  keepNames();
  showTerminal(s.id);
}

async function closeTerminal(s: Screen) {
  if (s.live && (await call<boolean>("terminalBusy", s.id)) && !confirm(`Close ${s.name}? What runs in it will be stopped.`)) return;
  if (!screens.has(s.id)) return;
  const all = [...screens.keys()];
  const next = all[all.indexOf(s.id) + 1] ?? all[all.indexOf(s.id) - 1];
  if (s.live) run(call("terminalStop", s.id));
  screens.delete(s.id);
  s.term.dispose();
  s.box.remove();
  if (s.id !== "run") keepNames();
  if (s.id !== screen) return drawTerminal();
  if (next) return showTerminal(next);
  hideTerminal();
  drawTerminal();
}

function fitTerminal() {
  if ($("terminal").hidden) return;
  const now = screens.get(screen);
  if (!now) return;
  const { term, fit } = now;
  fit.fit();
  for (const { term: other } of screens.values()) if (other.cols !== term.cols || other.rows !== term.rows) other.resize(term.cols, term.rows);
  run(call("terminalResize", term.cols, term.rows));
}
new ResizeObserver(fitTerminal).observe($("terminal"));

function drawTerminal() {
  for (const s of screens.values()) s.box.hidden = s.id !== screen;
  $("stopRun").hidden = screen !== "run" || !screens.get("run")?.live;
  if (renaming) return;
  $("terminalTabs").replaceChildren(
    ...[...screens.values()].map((s) => {
      const box = el("div", `terminal-tab${s.id === screen ? " active" : ""}`);
      const name = el("button");
      name.append(el("span", "", s.name));
      name.onclick = () => {
        if (s.id !== screen) showTerminal(s.id);
      };
      if (s.id !== "run") {
        name.title = "Double-click to rename";
        name.ondblclick = () =>
          rename(name.querySelector("span")!, s.name, (n) => {
            if (!n) return;
            s.name = n;
            keepNames();
          }, drawTerminal);
      }
      box.onauxclick = (e) => void (e.button === 1 && run(closeTerminal(s)));
      const close = el("button", "close", "×");
      close.setAttribute("aria-label", `Close ${s.name}`);
      close.onclick = () => run(closeTerminal(s));
      box.append(name, close);
      return box;
    }),
  );
}

async function startShell(s: Screen) {
  if (s.live) return;
  s.live = true;
  s.term.reset();
  await call("terminalStart", s.id).catch((e) => {
    s.live = false;
    throw e;
  });
}

function showTerminal(id: TerminalId) {
  if (!root) return toast("Open a folder first.");
  const s = screens.get(id) ?? shells()[0];
  if (!s) return newTerminal();
  screen = s.id;
  $("terminal").hidden = $("terminalSplit").hidden = false;
  drawTerminal();
  fitTerminal();
  s.term.focus();
  if (s.id !== "run") run(startShell(s));
}

function hideTerminal() {
  $("terminal").hidden = $("terminalSplit").hidden = true;
  editor.focus();
}

function terminalEvent(e: TerminalEvent) {
  const s = screens.get(e.id);
  if (!s) return;
  if (e.type === "terminal") return s.term.write(e.data);
  s.live = false;
  s.term.write(e.id === "run" ? `\r\n\x1b[90m[Finished with exit code ${e.code}]\x1b[0m\r\n` : "\r\n\x1b[90m[The shell ended. Press Enter to start a new one]\x1b[0m\r\n");
  drawTerminal();
}

async function startRun(what: "runFile" | "runScript", name: string) {
  const s = screens.get("run") ?? addScreen("run", "Run");
  const before = screen;
  s.name = `Run: ${name.split("/").pop()}`;
  showTerminal("run");
  s.term.reset();
  s.live = true;
  try {
    const command = await call<string | null>(what, name);
    if (command === null) {
      s.live = false;
      if (before !== "run") screen = before;
      hideTerminal();
    } else {
      s.term.write(`\x1b[90m> ${command.replace(/[\x00-\x1f]/g, "?")}\x1b[0m\r\n`);
    }
  } catch (e) {
    s.live = false;
    hideTerminal();
    throw e;
  }
  drawTerminal();
}

async function runActive() {
  if (!active) return toast("Open the file you want to run.");
  const t = active;
  if (isDirty(t)) await save(t);
  if (isDirty(t)) return;
  if (!/(^|\/)package\.json$/.test(t.path)) return startRun("runFile", t.path);
  let names: string[];
  try {
    names = Object.keys(JSON.parse(t.model.getValue()).scripts ?? {});
  } catch {
    return toast("This package.json is not valid JSON.");
  }
  if (t.path !== "package.json") return toast("Only scripts of the package.json at the top of the project can be run here.");
  if (!names.length) return toast("This package.json has no scripts.");
  openPalette("Run a script", (q) => rank(q, names, 60).map((n) => ({ label: n, run: () => run(startRun("runScript", n)) })));
}

function stopRun() {
  const s = screens.get("run");
  if (!s?.live) return;
  run(call("terminalStop", "run"));
  s.live = false;
  s.term.write("\r\n\x1b[90m[Stopped]\x1b[0m\r\n");
  drawTerminal();
}

$("run").onclick = () => run(runActive());
$("newTerminal").onclick = () => newTerminal();
$("stopRun").onclick = stopRun;
$("closeTerminal").onclick = hideTerminal;
$("terminalButton").onclick = () => commands.toggleTerminal();
$("terminalSplit").onpointerdown = (down) => {
  const split = $("terminalSplit");
  const start = $("terminal").offsetHeight;
  split.setPointerCapture(down.pointerId);
  split.classList.add("active");
  split.onpointermove = (e) => document.documentElement.style.setProperty("--terminal", `${Math.max(90, Math.min($("center").offsetHeight - 160, start + down.clientY - e.clientY))}px`);
  split.onpointerup = () => {
    split.onpointermove = null;
    split.classList.remove("active");
  };
};

// ---- approvals ----

let reviewing = 0;
let planning = false;
function showApproval(e: Extract<SessionEvent, { type: "approval" }>) {
  const q = e.request;
  reviewing = e.id;
  $("reviewTitle").textContent = q.kind === "edit" ? `Apply this change to ${q.path}?` : q.kind === "command" ? (q.why ?? "Run this command?") : q.kind === "browser" ? "Allow this browser action?" : q.kind === "plan" ? "Carry out this plan? You can edit it first." : `Allow ${q.tool} from the MCP server ${q.server}?`;
  $("always").textContent = q.kind === "edit" ? "Allow all edits this session" : q.kind === "command" ? "Allow all commands in this project" : q.kind === "browser" ? `Always allow on ${q.origin}` : "Allow this tool for this session";
  $("always").title = $("always").textContent!;
  $("always").hidden = q.kind === "plan" || !!e.outside.length || (q.kind === "command" && !!q.why);
  $("yes").textContent = q.kind === "plan" ? "Carry it out" : "Allow";
  $("reason").setAttribute("placeholder", q.kind === "plan" ? "Say what to change in the plan (optional)" : "Tell the model what to do instead (optional)");
  $("reviewOutside").hidden = !e.outside.length;
  $("reviewOutside").textContent = `Not in the scope of this project: ${e.outside.join(", ")}`;
  $("diff").hidden = q.kind !== "edit";
  $("planText").hidden = q.kind !== "plan";
  planning = q.kind === "plan";
  $("reviewText").hidden = q.kind === "edit" || q.kind === "plan";
  $<HTMLInputElement>("reason").value = "";
  $("review").hidden = false;
  if (q.kind === "edit") {
    const old = diff.getModel();
    const lang = monaco.languages.getLanguages().find((l) => l.extensions?.some((x) => q.path.endsWith(x)))?.id;
    diff.setModel({ original: monaco.editor.createModel(q.before, lang), modified: monaco.editor.createModel(q.after, lang) });
    old?.original.dispose();
    old?.modified.dispose();
  } else if (q.kind === "plan") $<HTMLTextAreaElement>("planText").value = q.text;
  else $("reviewText").textContent = q.kind === "command" ? q.command : q.kind === "browser" ? q.action : q.args;
}
const decide = (ok: boolean, always = false) => run(call("decide", reviewing, ok, always, ok ? (planning ? $<HTMLTextAreaElement>("planText").value : undefined) : $<HTMLInputElement>("reason").value.trim()));
$("yes").onclick = () => decide(true);
$("always").onclick = () => decide(true, true);
$("no").onclick = () => decide(false);
$("reason").onkeydown = (e) => void (e.key === "Enter" && decide(false));

// ---- palette ----

type Option = { label: string; detail?: string; run: () => void };
let options: (q: string) => Option[] = () => [];
let visible: Option[] = [];
let optionAt = 0;
const palette = $<HTMLDialogElement>("palette");
const query = $<HTMLInputElement>("query");
function openPalette(placeholder: string, source: typeof options) {
  options = source;
  query.placeholder = placeholder;
  query.setAttribute("aria-label", placeholder);
  query.value = "";
  optionAt = 0;
  if (!palette.open) palette.showModal();
  query.focus();
  drawPalette();
}
function drawPalette() {
  visible = options(query.value);
  $("results").replaceChildren(
    ...visible.map((o, i) => {
      const b = el("button", `option${i === optionAt ? " active" : ""}`);
      b.append(el("span", "", o.label), el("small", "", o.detail ?? ""));
      b.onclick = () => (palette.close(), o.run());
      return b;
    }),
  );
  $("results").children[optionAt]?.scrollIntoView({ block: "nearest" });
}
query.oninput = () => ((optionAt = 0), drawPalette());
query.onkeydown = (e) => {
  if (e.key === "ArrowDown" || e.key === "ArrowUp") {
    e.preventDefault();
    optionAt = Math.max(0, Math.min(visible.length - 1, optionAt + (e.key === "ArrowDown" ? 1 : -1)));
    drawPalette();
  } else if (e.key === "Enter") {
    e.preventDefault();
    const o = visible[optionAt];
    if (o) palette.close(), o.run();
  }
};
palette.onclick = (e) => void (e.target === palette && palette.close());

async function chooseModel() {
  if (!root) return toast("Open a folder first.");
  const list = await call<ModelChoice[]>("models");
  if (!list.length) return toast("No models were found. Start Ollama, put a .gguf file in your home folder, or add a model service in Settings.");
  openPalette("Choose a model", (q) => [
    ...list.filter((m) => `${m.label} ${m.detail}`.toLowerCase().includes(q.toLowerCase()))
      .slice(0, 100)
      .map((m) => ({ label: `${m.active ? "● " : ""}${m.label}`, detail: [m.detail, scoreText(m.score)].filter(Boolean).join(" · "), run: () => run(call("useModel", m.id)) })),
    { label: "Compare models…", detail: "One prompt, several answers", run: commands.compare },
    { label: "Model profiles…", detail: "Settings for each model", run: () => settings.show("profileModel") },
  ]);
}

// ---- commands and events ----

const settings = createSettings({
  call,
  toast,
  pick: (title, list) => openPalette(title, (q) => list.filter((o) => `${o.label} ${o.detail}`.toLowerCase().includes(q.toLowerCase()))),
  opened: () => (palette.close(), tasksPage.hide()),
  chooseModel: () => run(chooseModel()),
  openFile: (path) => run(openFile(path)),
  chooseVoice: () => voice.choose(),
});

let gitDiff: monaco.editor.IStandaloneDiffEditor | null = null;
const gitPage = createGit({
  call,
  toast,
  opened: () => (palette.close(), settings.hide(), comparison.hide(), searchPage.hide(), tasksPage.hide()),
  pick: (title, list) => openPalette(title, (q) => list.filter((o) => o.label.toLowerCase().includes(q.toLowerCase()) || o === list.at(-1))),
  compare(path, before, after) {
    gitDiff ??= monaco.editor.createDiffEditor($("gitDiff"), { theme: "locode", automaticLayout: true, readOnly: true, fontSize: 13, minimap: { enabled: false }, hideUnchangedRegions: { enabled: true }, useInlineViewWhenSpaceIsLimited: true });
    const old = gitDiff.getModel();
    const lang = monaco.languages.getLanguages().find((l) => l.extensions?.some((x) => path.endsWith(x)))?.id;
    gitDiff.setModel({ original: monaco.editor.createModel(before, lang), modified: monaco.editor.createModel(after, lang) });
    old?.original.dispose();
    old?.modified.dispose();
  },
});

const comparison = createCompare({ call, toast, markdown, opened: () => (palette.close(), settings.hide(), gitPage.hide(), searchPage.hide(), tasksPage.hide()) });
const code = createCode({ call, toast, goTo, pick: openPalette });
const voice = createVoice({
  call,
  toast,
  pick: (title, list) => openPalette(title, (q) => list.filter((o) => o.label.toLowerCase().includes(q.toLowerCase()))),
  heard: (text) => {
    const at = input.selectionStart;
    const before = input.value.slice(0, at);
    input.setRangeText(`${before && !/\s$/.test(before) ? " " : ""}${text}`, at, input.selectionEnd, "end");
    input.focus();
  },
});
let changes: monaco.editor.IStandaloneDiffEditor | null = null;
function showChanges(files: string[], load: (path: string) => Promise<{ before: string; after: string }>) {
  const box = $<HTMLDialogElement>("difference");
  const choice = $<HTMLSelectElement>("differenceFile");
  choice.replaceChildren(...files.map((f) => new Option(f)));
  box.showModal();
  changes ??= monaco.editor.createDiffEditor($("differenceView"), { theme: "locode", automaticLayout: true, readOnly: true, fontSize: 13, minimap: { enabled: false }, hideUnchangedRegions: { enabled: true }, useInlineViewWhenSpaceIsLimited: true });
  const draw = async () => {
    const path = choice.value;
    const v = await load(path);
    if (choice.value !== path) return;
    const lang = monaco.languages.getLanguages().find((l) => l.extensions?.some((x) => path.endsWith(x)))?.id;
    const old = changes!.getModel();
    changes!.setModel({ original: monaco.editor.createModel(v.before, lang), modified: monaco.editor.createModel(v.after, lang) });
    old?.original.dispose();
    old?.modified.dispose();
  };
  choice.onchange = () => run(draw());
  run(draw());
}
$("closeDifference").onclick = () => {
  $<HTMLDialogElement>("difference").close();
};
const tasksPage = createTasks({ call, toast, showChanges, openFile: (p) => run(openFile(p)), opened: () => (palette.close(), settings.hide(), comparison.hide(), gitPage.hide(), searchPage.hide()) });
const searchPage = createSearch({
  call,
  toast,
  opened: () => (palette.close(), settings.hide(), gitPage.hide(), comparison.hide(), tasksPage.hide()),
  goTo,
});
function goTo(path: string, line: number, column: number, length = 0) {
  run(
    openFile(path).then(() => {
      if (active?.path !== path) return;
      editor.setSelection(new monaco.Selection(line, column, line, column + length));
      editor.revealLineInCenter(line);
      editor.focus();
    }),
  );
}

const commands: Record<string, () => void> = {
  tasks: () => (root ? tasksPage.show() : toast("Open a folder first.")),
  git: () => (root ? gitPage.show() : toast("Open a folder first.")),
  compare: () => (root ? comparison.show() : toast("Open a folder first.")),
  settings: () => (root ? settings.show() : toast("Open a folder first.")),
  history: () => run(showHistory()),
  compact: () => run(call("compact")),
  save: () => run(save(active)),
  closeTab: () => (view ? closeView(view) : closeTab(active)),
  browser: () => openBrowser(),
  newBrowserTab: () => newBrowserTab(),
  newTerminal: () => newTerminal(),
  quickOpen: () => openPalette("Go to file", (q) => rank(q, files, 60).map((f) => ({ label: f, run: () => run(openFile(f)) }))),
  newFile: () => startCreate("file"),
  newFolder: () => startCreate("folder"),
  toggleTree: () => ($("tree").hidden = !$("tree").hidden),
  runFile: () => run(runActive()),
  stopRun,
  toggleTerminal: () => ($("terminal").hidden ? showTerminal(screen) : hideTerminal()),
  swapSides: () => {
    localStorage.setItem("chatSide", localStorage.getItem("chatSide") === "left" ? "right" : "left");
    placePanels();
  },
  focusChat: () => (document.activeElement === input ? editor.focus() : input.focus()),
  askSelection: () => {
    const s = editor.getSelection();
    if (!active || !s) return;
    input.value += `${input.value && !input.value.endsWith(" ") ? " " : ""}@${active.path}:${s.startLineNumber}-${s.endLineNumber} `;
    input.focus();
  },
  newChat: () => run(call("newChat")),
  speak: () => voice.press(),
  definition: () => void (active && (editor.focus(), editor.trigger("menu", "editor.action.revealDefinition", null))),
  uses: () => void (active && (editor.focus(), editor.trigger("menu", "editor.action.goToReferences", null))),
  undoTurn: () => run(call("undoTurn")),
  stop: () => run(stopWork()),
  find: () => (root ? searchPage.show(active && editor.getSelection() ? active.model.getValueInRange(editor.getSelection()!) : "") : toast("Open a folder first.")),
  quickEdit: () => openQuick(),
};
function placePanels() {
  const chatLeft = localStorage.getItem("chatSide") === "left";
  const [tree, chat, center] = [$("tree"), $("chat"), $("center")];
  const split = (name: string) => document.querySelector<HTMLElement>(`.split[data-for="${name}"]`)!;
  const scroll = [$("files").scrollTop, $("log").scrollTop];
  const [left, right] = chatLeft ? [chat, tree] : [tree, chat];
  center.before(left, split(left.id));
  center.after(split(right.id), right);
  document.body.classList.toggle("chat-left", chatLeft);
  $("swap").title = chatLeft ? "Move chat to the right and files to the left" : "Move chat to the left and files to the right";
  $("swap").setAttribute("aria-label", $("swap").title);
  [$("files").scrollTop, $("log").scrollTop] = scroll;
}
placePanels();
bridge.onCommand((id) => commands[id]?.());

$("folder").onclick = $("open").onclick = () => run(call("chooseFolder"));
$("model").onclick = () => run(chooseModel());
$("think").onchange = () => run(call("thinking", $<HTMLInputElement>("think").checked));
$("plan").onchange = () => run(call("planFirst", $<HTMLInputElement>("plan").checked));
$("gitButton").onclick = commands.git;
$("tasksButton").onclick = commands.tasks;
$("update").onclick = () => run(call("openRelease"));
$("offline").onclick = () => run(call("offline", !status?.offline));
$("swap").onclick = commands.swapSides;
$("newFile").onclick = commands.newFile;
$("newFolder").onclick = commands.newFolder;
$("allowAll").onchange = () => run(call("allowAll", $<HTMLInputElement>("allowAll").checked));
$("openSettings").onclick = commands.settings;
$("history").onclick = commands.history;
$("context").onclick = commands.compact;
$("undo").onclick = commands.undoTurn;
$("new").onclick = commands.newChat;
$("install").onclick = () => run(call("setup"));

bridge.onEvent((e: SessionEvent | TerminalEvent | { type: "opened"; root: string } | { type: "update"; version: string } | { type: "tasks" } | { type: "problem"; text: string } | PaneState) => {
  switch (e.type) {
    case "opened": {
      for (const t of tabs) {
        clearTimeout(t.timer);
        t.model.dispose();
      }
      tabs = [];
      root = e.root;
      files = [];
      others = [];
      pictures = [];
      webs.clear();
      web = null;
      setView("");
      emptyFolders = [];
      expanded.clear();
      selected = null;
      creating = null;
      resetTerminals();
      drawTerminal();
      if (!$("terminal").hidden) showTerminal(screen);
      attached = [];
      drawAttached();
      $<HTMLButtonElement>("newFile").disabled = $<HTMLButtonElement>("newFolder").disabled = false;
      $("review").hidden = true;
      settings.hide();
      comparison.reset();
      gitPage.reset();
      searchPage.reset();
      queue = [];
      drawQueue();
      $("folder").textContent = root.split(/[\\/]/).pop()!;
      $("folder").title = `${root} (click to open another folder)`;
      $("open").hidden = true;
      active = null;
      return activate(null);
    }
    case "entries":
      shown.clear();
      $("log").replaceChildren();
      return e.entries.forEach(renderEntry);
    case "entry":
      return renderEntry(e.entry);
    case "status":
      return drawStatus(e.status);
    case "files":
      files = e.files;
      others = e.others;
      emptyFolders = e.emptyFolders;
      return drawTree();
    case "git":
      $("gitButton").textContent = e.repo ? `${e.branch}${e.changes ? ` · ${e.changes} changed` : ""}` : "Checkpoints";
      return gitPage.changed();
    case "compare":
      return comparison.update(e.runs, e.active, e.judged, e.tasks);
    case "download":
      return settings.download(e.download);
    case "browser": {
      const before = webs.get(e.id);
      if (e.error) toast(e.error);
      if (e.open) webs.set(e.id, e);
      else {
        // The neighbour takes the place of a closed tab.
        const ids = [...webs.keys()];
        const next = ids[ids.indexOf(e.id) + 1] ?? ids[ids.indexOf(e.id) - 1];
        webs.delete(e.id);
        if (web?.id === e.id) web = next ? webs.get(next)! : null;
        if (webId(view) === e.id) return next ? showBrowser(next) : setView("");
        return drawTabs();
      }
      if (web?.id === e.id) web = e;
      if (e.reveal) {
        showBrowser(e.id);
        if (wantsTab) $("browserUrl").focus();
        return;
      }
      if (!before || before.title !== e.title || before.busy !== e.busy || before.url !== e.url || before.name !== e.name) drawTabs();
      return web?.id === e.id ? drawBrowser() : undefined;
    }
    case "update":
      $("update").hidden = false;
      $("update").textContent = `Version ${e.version} is available`;
      return;
    case "extensions":
      return settings.update(e.extensions);
    case "disk":
      return run(syncFromDisk());
    case "problems":
      return code.problems(e.path, e.problems);
    case "written": {
      const t = tabs.find((x) => x.path === e.path);
      if (!t) return;
      if (e.text === null) return closeTab(t, true);
      replaceText(t, e.text);
      drawTabs();
      return run(call("read", t.path).then((f) => (t.mtime = f.mtime)));
    }
    case "tasks":
      return tasksPage.changed();
    case "problem":
      return toast(e.text);
    case "terminal":
    case "terminalExit":
      return terminalEvent(e);
    case "approval":
      return showApproval(e);
    case "approvalDone":
      $("review").hidden = true;
  }
});

for (const [keys, what] of [["O", "Open a folder"], ["P", "Go to a file"], ["L", "Chat with the model"], ["S", "Save"], ["B", "Show or hide files"], ["F5", "Run the open file"], ["Ctrl+`", "Terminal"]])
  $("shortcuts").append(el("dt", "", keys.length > 1 ? keys : mac ? `⌘${keys}` : `Ctrl+${keys}`), el("dd", "", what));
$("version").textContent = `Version ${__VERSION__}`;
$("release").textContent = `v${__VERSION__}`;
$("model").textContent = "Choose a model";
$("folder").textContent = "Open folder";

for (const split of document.querySelectorAll<HTMLElement>(".split[data-for]")) {
  split.onpointerdown = (down) => {
    const name = split.dataset.for!;
    const start = $(name).offsetWidth;
    split.setPointerCapture(down.pointerId);
    split.classList.add("active");
    split.onpointermove = (e) => {
      const d = (e.clientX - down.clientX) * ((name === "chat") === document.body.classList.contains("chat-left") ? 1 : -1);
      document.documentElement.style.setProperty(`--${name}`, `${Math.max(name === "tree" ? 140 : 300, Math.min(innerWidth * 0.6, start + d))}px`);
    };
    split.onpointerup = () => {
      split.onpointermove = null;
      split.classList.remove("active");
    };
  };
}
