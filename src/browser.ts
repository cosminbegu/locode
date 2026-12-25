import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { cacheDir } from "./config.ts";
import { isPrivate } from "./services.ts";

export const CHROMES = [
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/Applications/Chromium.app/Contents/MacOS/Chromium",
  "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
  ...[process.env.PROGRAMFILES, process.env["PROGRAMFILES(X86)"], process.env.LOCALAPPDATA]
    .filter((d) => d !== undefined)
    .flatMap((d) => [join(d, "Google/Chrome/Application/chrome.exe"), join(d, "Microsoft/Edge/Application/msedge.exe")]),
  "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
  "/usr/bin/google-chrome",
  "/usr/bin/chromium",
];

export const SNAPSHOT = `(() => {
  const visible = (e) => { const r = e.getBoundingClientRect(); const s = getComputedStyle(e); return r.width > 0 && r.height > 0 && s.visibility !== "hidden" && s.display !== "none"; };
  document.querySelectorAll("[data-locode-id]").forEach((e) => e.removeAttribute("data-locode-id"));
  const els = [...document.querySelectorAll("a[href],button,input,textarea,select,[role=button],[role=link],[role=checkbox],[role=tab],[contenteditable=true],[onclick]")].filter((e) => visible(e) && e.type !== "hidden").slice(0, 120);
  const items = els.map((e, i) => {
    e.setAttribute("data-locode-id", String(i + 1));
    const label = (e.getAttribute("aria-label") || e.labels?.[0]?.innerText || (e.tagName === "SELECT" ? "" : e.innerText) || e.placeholder || e.name || e.title || "").trim().replace(/\\s+/g, " ").slice(0, 80);
    const choices = e.tagName === "SELECT" ? " options: " + [...e.options].slice(0, 30).map((o) => o.text.trim()).join(" | ").slice(0, 400) : "";
    const kind = e.tagName.toLowerCase() + (e.type && e.tagName === "INPUT" ? ":" + e.type : "");
    const value = e.type === "password" ? "" : e.type === "checkbox" || e.type === "radio" ? (e.checked ? " (checked)" : "") : ("value" in e && e.value && e.tagName !== "BUTTON" ? " = " + JSON.stringify(String(e.value).slice(0, 60)) : "");
    return "[" + (i + 1) + "] " + kind + " " + JSON.stringify(label) + value + choices;
  });
  return { title: document.title, url: location.href, text: (document.body?.innerText || "").replace(/\\n{3,}/g, "\\n\\n").slice(0, 200000), items };
})()`;

/** Turns what was typed in the address bar into a web address. */
export function address(typed: string): string {
  const t = typed.trim();
  if (!t) throw new Error("Enter a web address.");
  const known = /^https?:\/\//i.test(t);
  if (!known && /^[a-z][a-z0-9+.-]*:(?!\d)/i.test(t)) throw new Error("Only http and https addresses can be opened.");
  if (!known && (/\s/.test(t) || !/^(localhost|\[|[^/]*[.:])/i.test(t))) return `https://duckduckgo.com/?q=${encodeURIComponent(t)}`;
  try {
    const url = new URL(known ? t : `http://${t}`);
    if (!known && !isPrivate(url.href)) url.protocol = "https:";
    return url.href;
  } catch {
    throw new Error(`${t} is not a web address.`);
  }
}

/** A page that is already there, such as the browser tab of the app. */
export type Link = { send(method: string, params: object): Promise<any>; close(): void };
export type TabInfo = { id: number; name: string; url: string; title: string; /** The one the model works in. */ current: boolean };
/** The browser tabs of the app. The model works in one of them at a time. */
export type Tabs = {
  /** Connects to the model's tab, or returns null when it has none. */
  connect(event: (m: { method: string; params: any }) => void, closed: () => void): Promise<Link | null>;
  list(): TabInfo[];
  /** Makes a tab for the model. */
  add(): Promise<void>;
  choose(id: number): boolean;
  /** Whether the model may load another page in its tab, or the user opened what is there. */
  mayReplace(): boolean;
  /** For a new request, the model starts from the tab the user looked at last. */
  follow(): void;
};

const PART = 6000;
export type Page = { title: string; url: string; text: string; items: string[] };
export function pageView(s: Page, part: number, tool: string): string {
  const parts = Math.max(1, Math.ceil(s.text.length / PART));
  const at = Math.max(1, Math.floor(part) || 1);
  if (at > parts) throw new Error(`This page has only ${parts} ${parts === 1 ? "part" : "parts"}, so there is nothing more to read. To find something in its source, use ${tool} with find.`);
  // The numbers stay the same in every part, so the list is only shown once.
  const items = at === 1 ? `Elements:\n${s.items.join("\n") || "(none)"}\n\n` : "";
  return `${s.title}\n${s.url}\n\n${items}Page text${parts > 1 ? ` (part ${at} of ${parts}, use ${tool} with part for the others)` : ""}:\n${s.text.slice((at - 1) * PART, at * PART)}`;
}

/** Looks through the HTML and the scripts of a page, which its visible text does not show. */
export const findInPage = (text: string) => `((q) => {
  const out = [];
  const look = (where, t) => { const low = t.toLowerCase(); for (let i = low.indexOf(q); i >= 0 && out.length < 15; i = low.indexOf(q, i + 300)) out.push(where + ": " + t.slice(Math.max(0, i - 150), i + q.length + 250).replace(/\\s+/g, " ").trim()); };
  look("HTML", document.documentElement.outerHTML);
  const forms = [...document.forms].slice(0, 10).map((f) => "form " + (f.id || f.getAttribute("name") || "") + " sends " + (f.getAttribute("method") || "get") + " to " + f.action);
  const scripts = [...document.scripts].filter((x) => x.src).slice(0, 20).map((x) => x.src);
  return JSON.stringify({ out, forms, scripts });
})(${JSON.stringify(text.toLowerCase())})`;
export function foundView(text: string, json: string): string {
  const { out, forms, scripts } = JSON.parse(json) as Record<"out" | "forms" | "scripts", string[]>;
  return [out.length ? `Found in the page source:\n${out.join("\n---\n")}` : `${JSON.stringify(text)} is not in the page source.`, forms.length && `Forms:\n${forms.join("\n")}`, scripts.length && `Script files, which were not searched:\n${scripts.join("\n")}`].filter(Boolean).join("\n\n");
}

export class Browser {
  localOnly = false;
  headless: boolean;
  private proc: ChildProcess | null = null;
  private ws: WebSocket | null = null;
  private seq = 0;
  private pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>();
  private listeners = new Set<(method: string) => void>();
  private console: string[] = [];
  private link: Link | null = null;
  private tabs: Tabs | null;
  private shots = 0;

  constructor(headless: boolean, tabs: Tabs | null = null) {
    this.headless = headless;
    this.tabs = tabs;
  }

  /** Uses the browser tab of the app. The user may have opened or closed it in the meantime. */
  private async join(): Promise<boolean> {
    if (this.link) return true;
    const link = await this.tabs!.connect((m) => this.receive(m), () => (this.link = null));
    if (!link) return false;
    this.link = link;
    this.console = [];
    await Promise.all([this.send("Page.enable"), this.send("Runtime.enable"), this.send("Log.enable"), this.send("Emulation.setFocusEmulationEnabled", { enabled: true })]);
    return true;
  }

  private async start() {
    if (this.ws?.readyState === WebSocket.OPEN) return;
    this.close();
    const bin = CHROMES.find((c) => existsSync(c));
    if (!bin) throw new Error("No Chrome or Chromium installation was found.");
    // A separate profile keeps the agent away from the user's own logins and cookies.
    const profile = join(cacheDir(), `chrome-${process.pid}`);
    mkdirSync(profile, { recursive: true, mode: 0o700 });
    const portFile = join(profile, "DevToolsActivePort");
    rmSync(portFile, { force: true });
    const args = [`--user-data-dir=${profile}`, "--remote-debugging-port=0", "--no-first-run", "--no-default-browser-check", "--disable-sync"];
    if (this.headless) args.push("--headless=new");
    // Pages on this computer or network still load, but nothing they embed from elsewhere does.
    if (this.localOnly) args.push("--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE localhost , EXCLUDE 127.* , EXCLUDE 10.* , EXCLUDE 192.168.* , EXCLUDE *.local , EXCLUDE *.lan");
    this.proc = spawn(bin, [...args, "about:blank"], { stdio: "ignore" });
    this.proc.on("error", () => {});

    let port = "";
    for (let i = 0; i < 100 && !port; i++) {
      await new Promise((r) => setTimeout(r, 100));
      if (existsSync(portFile)) port = readFileSync(portFile, "utf8").split("\n")[0];
    }
    if (!port) throw new Error("Chrome did not start in time.");
    let page: any;
    for (let i = 0; i < 30 && !page; i++) {
      const tabs = (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()) as any[];
      page = tabs.find((t) => t.type === "page");
      if (!page) await new Promise((r) => setTimeout(r, 100));
    }
    if (!page) throw new Error("Chrome opened without a page.");

    const ws = new WebSocket(page.webSocketDebuggerUrl);
    await new Promise<void>((resolve, reject) => {
      ws.onopen = () => resolve();
      ws.onerror = () => reject(new Error("Could not connect to Chrome."));
    });
    this.ws = ws;
    ws.onmessage = (m) => this.receive(JSON.parse(String(m.data)));
    ws.onclose = () => {
      for (const p of this.pending.values()) p.reject(new Error("The browser was closed."));
      this.pending.clear();
      if (this.ws === ws) this.ws = null;
    };
    await Promise.all([this.send("Page.enable"), this.send("Runtime.enable"), this.send("Log.enable")]);
  }

  private receive(m: any) {
    if (m.id) {
      const p = this.pending.get(m.id);
      this.pending.delete(m.id);
      m.error ? p?.reject(new Error(m.error.message)) : p?.resolve(m.result);
      return;
    }
    if (m.method === "Runtime.exceptionThrown") {
      const d = m.params.exceptionDetails;
      this.console.push(`error: ${d.exception?.description ?? d.text}`.slice(0, 400));
    } else if (m.method === "Runtime.consoleAPICalled")
      this.console.push(`${m.params.type}: ${m.params.args.map((a: any) => a.value ?? a.description ?? a.type).join(" ")}`.slice(0, 400));
    else if (m.method === "Log.entryAdded") this.console.push(`${m.params.entry.level}: ${m.params.entry.text} ${m.params.entry.url ?? ""}`.slice(0, 400));
    else if (m.method === "Page.javascriptDialogOpening") this.send("Page.handleJavaScriptDialog", { accept: false }).catch(() => {});
    this.console = this.console.slice(-20);
    for (const l of this.listeners) l(m.method);
  }

  private async send(method: string, params: object = {}): Promise<any> {
    if (this.tabs) {
      if (!this.link && !(await this.join())) throw new Error(this.tabs.list().length ? "Your tab was closed. Use browser_tabs to choose another one, or browser_open." : "The browser is not open. Use browser_open first.");
      let timer: NodeJS.Timeout | undefined;
      const late = new Promise((_, reject) => (timer = setTimeout(() => reject(new Error(`The browser did not respond to ${method}.`)), 30_000)));
      return Promise.race([this.link!.send(method, params), late]).finally(() => clearTimeout(timer));
    }
    const ws = this.ws;
    if (ws?.readyState !== WebSocket.OPEN) return Promise.reject(new Error("The browser is not open. Use browser_open first."));
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`The browser did not respond to ${method}.`));
      }, 30_000);
      this.pending.set(id, {
        resolve: (v) => (clearTimeout(timer), resolve(v)),
        reject: (e) => (clearTimeout(timer), reject(e)),
      });
      ws.send(JSON.stringify({ id, method, params }));
    });
  }

  private waitLoad(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        this.listeners.delete(listen);
        resolve();
      };
      const listen = (m: string) => m === "Page.loadEventFired" && done();
      const timer = setTimeout(done, ms);
      this.listeners.add(listen);
    });
  }

  private async evaluate(expression: string): Promise<any> {
    const r = await this.send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
    return r.result.value;
  }

  /** Lets go of the current tab, so that the next action connects to the one that is chosen then. */
  private leave() {
    this.link?.close();
    this.link = null;
  }

  follow() {
    this.leave();
    this.tabs?.follow();
  }

  /** Lists the tabs, or moves to one of them. */
  async switchTab(id?: number): Promise<string> {
    if (!this.tabs) return `There is only one tab here.\n\n${await this.read()}`;
    if (id !== undefined) {
      this.leave();
      if (!this.tabs.choose(id)) throw new Error(`There is no tab ${id}. Call browser_tabs without a number to see them.`);
      return this.read();
    }
    const all = this.tabs.list();
    return all.map((t) => `[${t.id}] ${t.name ? `${JSON.stringify(t.name)} ` : ""}${t.title || "(empty)"} ${t.url}${t.current ? "  <- your tab" : ""}`).join("\n") || "No tabs are open.";
  }

  async open(url: string, newTab = false): Promise<string> {
    if (!this.tabs) await this.start();
    else {
      if (newTab || !this.tabs.mayReplace()) {
        this.leave();
        await this.tabs.add();
      }
      await this.join();
    }
    this.console = [];
    const loaded = this.waitLoad(15_000);
    const nav = await this.send("Page.navigate", { url });
    if (nav.errorText) throw new Error(`Could not open ${url}: ${nav.errorText}`);
    // Moving within the same page does not load anything.
    if (nav.loaderId) await loaded;
    await new Promise((r) => setTimeout(r, 300));
    return this.read();
  }

  async back(): Promise<string> {
    const h = await this.send("Page.getNavigationHistory");
    const entry = h.entries[h.currentIndex - 1];
    if (!entry || entry.url === "about:blank") throw new Error("There is no earlier page.");
    await this.send("Page.navigateToHistoryEntry", { entryId: entry.id });
    await this.settle();
    return this.read();
  }

  /** A picture of the visible part of the page, at most 1280 wide. */
  async screenshot(): Promise<{ image: string; about: string }> {
    const v = await this.evaluate("({ dpr: devicePixelRatio, w: innerWidth, h: innerHeight, x: scrollX, y: scrollY, title: document.title, url: location.href })");
    const r = await this.send("Page.captureScreenshot", { format: "jpeg", quality: 75, captureBeyondViewport: false, clip: { x: v.x, y: v.y, width: v.w, height: v.h, scale: Math.min(1, 1280 / (v.w * v.dpr)) } });
    return { image: `data:image/jpeg;base64,${r.data}`, about: `Picture ${++this.shots} of ${v.url} (${v.title})` };
  }

  async find(text: string): Promise<string> {
    return foundView(text, await this.evaluate(findInPage(text)));
  }

  async read(part = 1): Promise<string> {
    const s = await this.evaluate(SNAPSHOT);
    const log = this.console.length ? `\n\nConsole:\n${this.console.join("\n")}` : "";
    const tabs = this.tabs?.list() ?? [];
    const which = tabs.length > 1 ? `Tab ${tabs.find((t) => t.current)?.id}, one of ${tabs.length} (see browser_tabs)\n` : "";
    return `${which}${pageView(s, part, "browser_read")}${log}`;
  }

  async currentUrl(): Promise<string> {
    return this.evaluate("location.href");
  }

  async click(id: number): Promise<string> {
    const at = await this.evaluate(`(() => {
      const e = document.querySelector('[data-locode-id="${Number(id)}"]');
      if (!e) return null;
      e.scrollIntoView({ block: "center", behavior: "instant" });
      const r = e.getBoundingClientRect();
      return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
    })()`);
    if (!at) throw new Error(`There is no element [${id}]. Call browser_read for current element numbers.`);
    for (const type of ["mousePressed", "mouseReleased"])
      await this.send("Input.dispatchMouseEvent", { type, ...at, button: "left", clickCount: 1 });
    await this.settle();
    return this.read();
  }

  async type(id: number, text: string, submit: boolean): Promise<string> {
    const found = await this.evaluate(`(() => {
      const e = document.querySelector('[data-locode-id="${Number(id)}"]');
      if (!e) return false;
      if (e.tagName === "SELECT") {
        const want = ${JSON.stringify(text.trim().toLowerCase())};
        const all = [...e.options];
        const o = all.find((o) => o.text.trim().toLowerCase() === want || o.value.toLowerCase() === want) ?? all.find((o) => want && o.text.toLowerCase().includes(want));
        if (!o) return "none";
        e.value = o.value;
        e.dispatchEvent(new Event("input", { bubbles: true }));
        e.dispatchEvent(new Event("change", { bubbles: true }));
        return "chosen";
      }
      e.focus();
      if (e.select) e.select(); else getSelection().selectAllChildren(e);
      return true;
    })()`);
    if (!found) throw new Error(`There is no element [${id}]. Call browser_read for current element numbers.`);
    if (found === "none") throw new Error(`Element [${id}] has no option "${text}".`);
    if (found !== "chosen") await this.send("Input.insertText", { text });
    if (submit) {
      const key = { key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, text: "\r" };
      await this.send("Input.dispatchKeyEvent", { type: "keyDown", ...key });
      await this.send("Input.dispatchKeyEvent", { type: "keyUp", ...key });
    }
    await this.settle();
    return this.read();
  }

  private async settle() {
    await new Promise((r) => setTimeout(r, 400));
    for (let i = 0; i < 50; i++) {
      const state = await this.evaluate("document.readyState").catch(() => "loading");
      if (state === "complete") return;
      await new Promise((r) => setTimeout(r, 100));
    }
  }

  close() {
    this.link?.close();
    this.link = null;
    this.ws?.close();
    this.ws = null;
    if (this.proc) {
      const proc = this.proc;
      this.proc = null;
      const profile = join(cacheDir(), `chrome-${process.pid}`);
      proc.once("exit", () => rmSync(profile, { recursive: true, force: true, maxRetries: 3 }));
      proc.kill();
    }
  }
}
