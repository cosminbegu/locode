import { type BrowserWindow, type NavigationHistory, WebContentsView } from "electron";
import { address, type Link } from "../src/browser.ts";
import { isPrivate, network } from "../src/services.ts";

export type PaneState = { type: "browser"; open: boolean; url: string; title: string; loading: boolean; back: boolean; forward: boolean; /** The model is using the page right now. */ busy: boolean; /** Bring the tab to the front. */ reveal: boolean; error: string };
type Box = { x: number; y: number; width: number; height: number };

let count = 0;

/** The browser tab. The user and the model share its page, which has none of the rights of the app itself. */
export class Pane {
  private view: WebContentsView | null = null;
  private busyUntil = 0;
  private timer: NodeJS.Timeout | null = null;
  private error = "";
  private listener: { event: (m: { method: string; params: any }) => void; closed: () => void } | null = null;
  private win: BrowserWindow;
  private emit: (s: PaneState) => void;

  constructor(win: BrowserWindow, emit: (s: PaneState) => void) {
    this.win = win;
    this.emit = emit;
  }

  private tell(reveal = false) {
    const wc = this.view?.webContents;
    const url = wc?.getURL() ?? "";
    this.emit({ type: "browser", open: !!wc, url: url === "about:blank" ? "" : url, title: wc?.getTitle() ?? "", loading: !!wc?.isLoadingMainFrame(), back: !!wc && this.canGoBack(wc.navigationHistory), forward: !!wc?.navigationHistory.canGoForward(), busy: Date.now() < this.busyUntil, reveal, error: this.error });
  }

  /** The empty page the tab starts with does not count. */
  private canGoBack(h: NavigationHistory) {
    return h.canGoBack() && h.getEntryAtIndex(h.getActiveIndex() - 1)?.url !== "about:blank";
  }

  private create() {
    // Kept in memory only, and new for every project, so sign-ins end when the tab is closed.
    const view = new WebContentsView({ webPreferences: { partition: `page-${process.pid}-${++count}`, sandbox: true, contextIsolation: true, nodeIntegration: false, disableDialogs: true, backgroundThrottling: false } });
    const wc = view.webContents;
    const ses = wc.session;
    ses.setPermissionRequestHandler((_, __, done) => done(false));
    ses.setPermissionCheckHandler(() => false);
    ses.webRequest.onBeforeRequest((d, done) => {
      let ok = true;
      if (/^(https?|wss?):/i.test(d.url)) ok = !network.offline || isPrivate(d.url);
      done({ cancel: !ok });
    });
    ses.on("will-download", (e, item) => {
      e.preventDefault();
      this.error = `Downloads are off in this browser, so ${item.getFilename()} was not saved.`;
      this.tell();
      this.error = "";
    });
    wc.setWindowOpenHandler(({ url }) => {
      // There is one page, so links for a new window open in it.
      if (/^https?:/i.test(url)) setImmediate(() => !wc.isDestroyed() && void wc.loadURL(url).catch(() => {}));
      return { action: "deny" };
    });
    wc.on("will-frame-navigate", (e) => void (/^(https?:|about:|blob:|data:)/i.test(e.url) || e.preventDefault()));
    wc.on("will-prevent-unload", (e) => e.preventDefault());
    for (const name of ["did-start-loading", "did-stop-loading", "did-navigate", "did-navigate-in-page", "page-title-updated"] as const) wc.on(name as "did-stop-loading", () => this.view === view && this.tell());
    wc.on("did-fail-load", (_, code, text, url, main) => {
      if (!main || code === -3 || this.view !== view) return;
      this.error = network.offline && code === -20 ? "Offline is on, so only pages on this computer or network can be opened." : `Could not open ${url}: ${text}`;
      this.tell();
      this.error = "";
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

  /** Gives the model's tools the same page. Without create, only when the tab is open already. */
  connect = async (create: boolean, event: (m: { method: string; params: any }) => void, closed: () => void): Promise<Link | null> => {
    if (!this.view && !create) return null;
    const made = !this.view;
    if (made) {
      this.create();
      await this.view!.webContents.loadURL("about:blank");
      this.tell(true);
    }
    const view = this.view!;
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
  };

  async go(typed: string) {
    const url = address(typed);
    if (!this.view) this.create();
    this.tell(true);
    // Failures are reported by did-fail-load.
    await this.view!.webContents.loadURL(url).catch(() => {});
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
    return this.view?.webContents.getURL() ?? "";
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
    this.listener?.closed();
    this.listener = null;
    if (!this.win.isDestroyed()) this.win.contentView.removeChildView(view);
    if (!view.webContents.isDestroyed()) view.webContents.close();
    this.tell();
  }
}
