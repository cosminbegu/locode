import { type BrowserWindow, type NavigationHistory, session, type Session, WebContentsView } from "electron";
import { address, type Link, type TabInfo, type Tabs } from "../src/browser.ts";
import { isPrivate, network } from "../src/services.ts";

export type PaneState = { type: "browser"; id: number; /** Given by the user. */ name: string; open: boolean; url: string; title: string; loading: boolean; back: boolean; forward: boolean; /** The model is using the page right now. */ busy: boolean; /** Bring the tab to the front. */ reveal: boolean; error: string };
type Box = { x: number; y: number; width: number; height: number };

let count = 0;
const MAX_TABS = 20;

/** One browser tab. Its page has none of the rights of the app itself. */
class Pane {
  readonly id: number;
  name = "";
  /** The model opened what is shown, so it may also replace it. */
  byModel = false;
  private view: WebContentsView | null = null;
  private lastPopup = 0;
  private busyUntil = 0;
  private timer: NodeJS.Timeout | null = null;
  private error = "";
  private listener: { event: (m: { method: string; params: any }) => void; closed: () => void } | null = null;
  private win: BrowserWindow;
  private emit: (s: PaneState) => void;
  private popup: (from: Pane, url: string, behind: boolean) => void;
  private gone: (p: Pane) => void;

  constructor(id: number, ses: Session, win: BrowserWindow, emit: (s: PaneState) => void, popup: (from: Pane, url: string, behind: boolean) => void, gone: (p: Pane) => void) {
    this.id = id;
    this.win = win;
    this.emit = emit;
    this.popup = popup;
    this.gone = gone;
    this.create(ses);
  }

  get busy() {
    return Date.now() < this.busyUntil;
  }

  get title() {
    return this.url() ? (this.view?.webContents.getTitle() ?? "") : "";
  }

  owns(wc: unknown) {
    return this.view?.webContents === wc;
  }

  fail(error: string) {
    this.error = error;
    this.tell();
    this.error = "";
  }

  tell(reveal = false) {
    const wc = this.view?.webContents;
    this.emit({ type: "browser", id: this.id, name: this.name, open: !!wc, url: this.url(), title: this.title, loading: !!wc?.isLoadingMainFrame(), back: !!wc && this.canGoBack(wc.navigationHistory), forward: !!wc?.navigationHistory.canGoForward(), busy: this.busy, reveal, error: this.error });
  }

  /** The empty page the tab starts with does not count. */
  private canGoBack(h: NavigationHistory) {
    return h.canGoBack() && h.getEntryAtIndex(h.getActiveIndex() - 1)?.url !== "about:blank";
  }

  private create(ses: Session) {
    const view = new WebContentsView({ webPreferences: { session: ses, sandbox: true, contextIsolation: true, nodeIntegration: false, disableDialogs: true, backgroundThrottling: false } });
    const wc = view.webContents;
    wc.setWindowOpenHandler(({ url, disposition }) => {
      // Pages may open one tab at a time, not a flood of them.
      if (/^https?:/i.test(url) && Date.now() - this.lastPopup > 1000) {
        this.lastPopup = Date.now();
        this.popup(this, url, disposition === "background-tab");
      }
      return { action: "deny" };
    });
    wc.on("will-frame-navigate", (e) => void (/^(https?:|about:|blob:|data:)/i.test(e.url) || e.preventDefault()));
    wc.on("will-prevent-unload", (e) => e.preventDefault());
    for (const name of ["did-start-loading", "did-stop-loading", "did-navigate", "did-navigate-in-page", "page-title-updated"] as const) wc.on(name as "did-stop-loading", () => this.view === view && this.tell());
    wc.on("did-fail-load", (_, code, text, url, main) => {
      if (!main || code === -3 || this.view !== view) return;
      this.fail(network.offline && code === -20 ? "Offline is on, so only pages on this computer or network can be opened." : `Could not open ${url}: ${text}`);
    });
    wc.on("render-process-gone", () => this.view === view && this.close());
    wc.debugger.attach("1.3");
    wc.debugger.on("message", (_, method, params) => this.listener?.event({ method, params }));
    view.setBounds({ x: 0, y: 0, width: 1280, height: 800 });
    view.setVisible(false);
    view.setBackgroundColor("#ffffff");
    this.win.contentView.addChildView(view);
    this.view = view;
  }

  /** Gives the model's tools this page. */
  async connect(event: (m: { method: string; params: any }) => void, closed: () => void): Promise<Link> {
    const view = this.view!;
    for (let i = 0; i < 100 && this.view === view && view.webContents.isLoadingMainFrame(); i++) await new Promise((r) => setTimeout(r, 100));
    if (this.view !== view) throw new Error("The browser tab was closed.");
    this.listener = { event, closed };
    return {
      send: async (method, params) => {
        if (this.view !== view) throw new Error("The browser was closed.");
        this.busyUntil = Date.now() + 1500;
        if (this.timer) clearTimeout(this.timer);
        else this.tell();
        this.timer = setTimeout(() => {
          this.timer = null;
          this.tell();
        }, 1600);
        return view.webContents.debugger.sendCommand(method, params);
      },
      // The tab belongs to the user, so it stays open.
      close: () => void (this.listener = null),
    };
  }

  /** The model moves on to another tab. */
  release() {
    this.listener?.closed();
    this.listener = null;
  }

  /** Failures are reported by did-fail-load. */
  async load(url: string) {
    await this.view?.webContents.loadURL(url).catch(() => {});
  }

  act(action: string) {
    const wc = this.view?.webContents;
    if (action === "close") return this.close();
    if (action === "back") wc?.navigationHistory.goBack();
    if (action === "forward") wc?.navigationHistory.goForward();
    if (action === "reload") wc?.reload();
    if (action === "stop") wc?.stop();
  }

  url(): string {
    const url = this.view?.webContents.getURL() ?? "";
    return url === "about:blank" ? "" : url;
  }

  /** The page is drawn above the app, so the window says where there is room for it, or null to hide it. */
  place(box: Box | null) {
    if (!this.view) return;
    if (box) {
      const z = this.win.webContents.getZoomFactor();
      this.view.setBounds({ x: Math.round(box.x * z), y: Math.round(box.y * z), width: Math.max(1, Math.round(box.width * z)), height: Math.max(1, Math.round(box.height * z)) });
    }
    this.view.setVisible(!!box);
  }

  close() {
    const view = this.view;
    if (!view) return;
    this.view = null;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.busyUntil = 0;
    this.release();
    this.gone(this);
    if (!this.win.isDestroyed()) this.win.contentView.removeChildView(view);
    if (!view.webContents.isDestroyed()) view.webContents.close();
    this.tell();
  }
}

/** All browser tabs of the open project. The user and the model share them. */
export class Panes implements Tabs {
  private all = new Map<number, Pane>();
  private ses: Session | null = null;
  private last = 0;
  /** The tab the user looked at last, and the one the model works in. */
  private front: Pane | null = null;
  private mine: Pane | null = null;
  private win: BrowserWindow;
  private emit: (s: PaneState) => void;

  constructor(win: BrowserWindow, emit: (s: PaneState) => void) {
    this.win = win;
    this.emit = emit;
  }

  /** Shared by the tabs and kept in memory only, so sign-ins end when the last tab is closed. */
  private jar(): Session {
    if (this.ses) return this.ses;
    const ses = (this.ses = session.fromPartition(`page-${process.pid}-${++count}`));
    ses.setPermissionRequestHandler((_, __, done) => done(false));
    ses.setPermissionCheckHandler(() => false);
    ses.webRequest.onBeforeRequest((d, done) => done({ cancel: /^(https?|wss?):/i.test(d.url) && network.offline && !isPrivate(d.url) }));
    ses.on("will-download", (e, item, wc) => {
      e.preventDefault();
      const from = [...this.all.values()].find((p) => p.owns(wc)) ?? this.front;
      from?.fail(`Downloads are off in this browser, so ${item.getFilename()} was not saved.`);
    });
    return ses;
  }

  private make(): Pane {
    if (this.all.size >= MAX_TABS) throw new Error(`There are ${MAX_TABS} browser tabs open. Close one first.`);
    const pane = new Pane(
      ++this.last,
      this.jar(),
      this.win,
      this.emit,
      (from, url, behind) => {
        if (this.all.size >= MAX_TABS) return from.fail("A page wanted to open another tab, but too many are open.");
        const model = from.busy && this.mine === from;
        const p = this.make();
        p.byModel = model;
        // What the model clicked opened here, so it continues here.
        if (model) {
          this.mine = p;
          from.release();
        }
        void p.load(url);
        p.tell(!behind && this.front === from);
      },
      (p) => {
        this.all.delete(p.id);
        if (this.front === p) this.front = null;
        if (this.mine === p) this.mine = null;
        if (!this.all.size) this.ses = null;
      },
    );
    this.all.set(pane.id, pane);
    return pane;
  }

  // ---- for the model ----

  async connect(event: (m: { method: string; params: any }) => void, closed: () => void) {
    return this.mine ? this.mine.connect(event, closed) : null;
  }

  list(): TabInfo[] {
    return [...this.all.values()].map((p) => ({ id: p.id, name: p.name, url: p.url(), title: p.title, current: p === this.mine }));
  }

  async add() {
    const p = this.make();
    p.byModel = true;
    this.mine = p;
    // Only the first tab comes to the front by itself, so that the user is not interrupted.
    p.tell(this.all.size === 1);
    await p.load("about:blank");
  }

  choose(id: number) {
    const p = this.all.get(id);
    if (p) this.mine = p;
    return !!p;
  }

  mayReplace() {
    return !!this.mine && (this.mine.byModel || !this.mine.url());
  }

  follow() {
    this.mine = this.front ?? [...this.all.values()].at(-1) ?? null;
  }

  // ---- for the user ----

  open() {
    const p = this.make();
    p.tell(true);
    void p.load("about:blank");
  }

  async go(id: number, typed: string) {
    const url = address(typed);
    const p = this.all.get(id);
    if (!p) return;
    p.byModel = false;
    await p.load(url);
  }

  act(id: number, action: string) {
    this.all.get(id)?.act(action);
  }

  rename(id: number, name: string) {
    const p = this.all.get(id);
    if (!p) return;
    p.name = name.trim().slice(0, 60);
    p.tell();
  }

  url(id: number) {
    return this.all.get(id)?.url() ?? "";
  }

  place(id: number, box: Box | null) {
    const p = this.all.get(id);
    if (p) this.front = p;
    for (const other of this.all.values()) other.place(other === p ? box : null);
  }

  close() {
    for (const p of [...this.all.values()]) p.close();
  }
}
