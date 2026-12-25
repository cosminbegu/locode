import { execFile, spawn } from "node:child_process";
import { existsSync, type FSWatcher, readFileSync, realpathSync, watch, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, parse, resolve } from "node:path";
import { app, BrowserWindow, dialog, ipcMain, Menu, type MenuItemConstructorOptions, net, protocol, shell, nativeImage, Notification, powerSaveBlocker, session as sessions, systemPreferences, Tray } from "electron";
import { network } from "../src/services.ts";
import { readDocument } from "../src/documents.ts";
import { formatDuration } from "../src/format.ts";
import { findUpdate } from "../src/updates.ts";
import { pathToFileURL } from "node:url";
import { loadConfig, saveConfig } from "../src/config.ts";
import { Parallel } from "../src/parallel.ts";
import { installVoice, Listener, SPEECH, type SpeechSize, voiceReady } from "../src/voice.ts";
import { type Run, Scheduler, type Start } from "../src/schedules.ts";
import { resolveInside } from "../src/tools.ts";
import { parseServers, splitCommand } from "../src/mcp.ts";
import { runCommand } from "../src/run.ts";
import { Session, type Status } from "../src/session.ts";
import { printed, runTask } from "../src/unattended.ts";
import { Panes } from "./browser.ts";
import { type TerminalId, Terminals } from "./terminal.ts";

const here = import.meta.dirname;
const mac = process.platform === "darwin";
let win: BrowserWindow | null = null;
let session: Session | null = null;
let terminals: Terminals | null = null;
let panes: Panes | null = null;
let watcher: FSWatcher | null = null;
let unsavedCount = 0;

protocol.registerSchemesAsPrivileged([{ scheme: "app", privileges: { standard: true, secure: true, supportFetchAPI: true } }]);

const recentFile = () => join(app.getPath("userData"), "last-folder");

/** Apps opened from Finder get a bare PATH, so commands like npm would be missing. */
async function loadShellPath() {
  if (process.platform === "win32") return;
  const out = await new Promise<string>((done) =>
    execFile(process.env.SHELL || "/bin/zsh", ["-ilc", 'printf "<<%s>>" "$PATH"'], { timeout: 5000 }, (_, stdout) => done(stdout ?? "")),
  );
  const path = out.match(/<<(.+)>>/)?.[1];
  if (path) process.env.PATH = path;
}

/** Runs a task in its own process, so that it does not depend on the window or the open project. */
const startJob: Start = ({ kind, what, root }, onOutput) => {
  let output = "";
  const child = spawn(process.execPath, [join(here, "job.mjs"), kind === "web" ? "web" : "run", what, root], { cwd: root, env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" }, stdio: ["ignore", "pipe", "pipe", "ipc"], windowsHide: true });
  const add = (d: Buffer) => onOutput((output = (output + d).slice(-60_000)));
  child.stdout!.on("data", add);
  child.stderr!.on("data", add);
  const done = new Promise<{ ok: boolean; output: string }>((r) => {
    child.on("error", (e) => r({ ok: false, output: e.message }));
    child.on("close", (code) => r({ ok: code === 0, output: output.trim() }));
  });
  return {
    done,
    // Closing the line asks the task to end by itself, so that it can close Chrome and its model.
    stop: () => {
      if (child.connected) child.disconnect();
      setTimeout(() => child.exitCode === null && child.kill("SIGKILL"), 10_000).unref();
    },
  };
};
const tell = (title: string, body: string) => {
  if (win?.isFocused() || !loadConfig().notify || !Notification.isSupported()) return;
  const n = new Notification({ title, body });
  n.on("click", () => void showWindow());
  n.show();
};
let quitting = false;
let tray: Tray | null = null;
const scheduler = new Scheduler(
  startJob,
  () => win && !win.isDestroyed() && win.webContents.send("event", { type: "tasks" }),
  (r: Run) => {
    if (!quitting) tell(`locode: ${r.root.split(/[\\/]/).pop()}`, `${r.state === "ok" ? "Finished" : r.state === "stopped" ? "Stopped" : "Failed"}: ${r.what.slice(0, 120)}`);
    if (!win && !scheduler.active) app.quit();
  },
);
const parallel = new Parallel(startJob, () => win && !win.isDestroyed() && win.webContents.send("event", { type: "tasks" }));
const listener = new Listener();
const quit = new AbortController();
async function showWindow() {
  tray?.destroy();
  tray = null;
  if (!win) return createWindow();
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
}
/** Without a window, this shows that locode is still there, and lets the user end it. */
async function stayInBackground() {
  if (tray) return;
  const icon = await app.getFileIcon(process.execPath, { size: "small" }).catch(() => nativeImage.createEmpty());
  if (win || tray) return;
  tray = new Tray(icon.resize({ width: 16, height: 16 }));
  tray.setToolTip("locode is waiting for scheduled tasks");
  tray.setContextMenu(Menu.buildFromTemplate([{ label: "Open locode", click: () => void showWindow() }, { type: "separator" }, { label: "Quit", click: () => app.quit() }]));
  tray.on("double-click", () => void showWindow());
}

let working = "";
let awake: number | null = null;
/** Keeps the computer from sleeping during a task, and calls the user back from another window. */
function follow(s: Status) {
  if (s.running === working) return;
  const before = working;
  working = s.running;
  if (working && awake === null) awake = powerSaveBlocker.start("prevent-app-suspension");
  else if (!working && awake !== null) {
    powerSaveBlocker.stop(awake);
    awake = null;
  }
  const text = working === "approval" ? "The model is waiting for your answer." : !working && before && s.workedMs > 5000 ? `The model has finished. It worked for ${formatDuration(s.workedMs)}.` : "";
  if (!text || !win || win.isFocused() || !loadConfig().notify || !Notification.isSupported()) return;
  const n = new Notification({ title: `locode: ${s.root.split(/[\\/]/).pop()}`, body: text });
  n.on("click", () => {
    if (win?.isMinimized()) win.restore();
    win?.show();
  });
  n.show();
}

function openFolder(dir: string) {
  working = "";
  const root = realpathSync(dir);
  if (root === realpathSync(homedir()) || root === parse(root).root) {
    dialog.showErrorBox("Choose a project folder", "Open one project folder, not your whole home folder or disk.");
    return;
  }
  session?.close();
  panes?.close();
  watcher?.close();
  unsavedCount = 0;
  const send = (e: any) => {
    if (e.type === "status" && session?.root === e.status.root) follow(e.status);
    if (win && !win.isDestroyed()) win.webContents.send("event", e);
  };
  const tabs = (panes = new Panes(win!, send));
  let next: Session;
  try {
    next = new Session(root, loadConfig(), send, tabs);
  } catch (e) {
    dialog.showErrorBox("Could not open the folder", (e as Error).message);
    return;
  }
  session = next;
  terminals?.close();
  terminals = new Terminals(root, send);
  writeFileSync(recentFile(), root);
  win?.setTitle(`${root.split(/[\\/]/).pop()} - locode`);
  send({ type: "opened", root });
  let timer: NodeJS.Timeout | null = null;
  let gitTimer: NodeJS.Timeout | null = null;
  try {
    watcher = watch(root, { recursive: true }, (_, name) => {
      if (name && /^\.git[\\/](HEAD|index|MERGE_HEAD)$/.test(String(name))) {
        if (gitTimer) clearTimeout(gitTimer);
        gitTimer = setTimeout(() => session === next && void next.gitChanged(), 400);
        return;
      }
      if (name && /(^|[\\/])(\.git|node_modules)([\\/]|$)/.test(String(name))) return;
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => session === next && void next.diskChanged(), 400);
    });
    watcher.on("error", () => {});
  } catch {}
  void next.start();
}

function confirmDiscard(action: string): boolean {
  if (!unsavedCount || !win) return true;
  return dialog.showMessageBoxSync(win, { type: "warning", message: `You have unsaved changes in ${unsavedCount} ${unsavedCount === 1 ? "file" : "files"}.`, buttons: [`${action} Without Saving`, "Cancel"], defaultId: 1, cancelId: 1 }) === 0;
}

async function pickFolder(): Promise<string> {
  const r = await dialog.showOpenDialog(win!, { properties: ["openDirectory", "createDirectory"] });
  return r.filePaths[0] ?? "";
}

async function chooseFolder() {
  if (!win || !confirmDiscard("Open")) return;
  const dir = await pickFolder();
  if (dir) openFolder(dir);
}

function buildMenu() {
  const cmd = (label: string, accelerator: string | undefined, id: string): MenuItemConstructorOptions => ({ label, accelerator, click: () => win?.webContents.send("command", id) });
  const sepr: MenuItemConstructorOptions = { type: "separator" };
  Menu.setApplicationMenu(
    Menu.buildFromTemplate([
      ...(mac
        ? [{ label: "locode", submenu: [{ role: "about" }, sepr, cmd("Settings…", "Cmd+,", "settings"), sepr, { role: "services" }, sepr, { role: "hide" }, { role: "hideOthers" }, { role: "unhide" }, sepr, { role: "quit" }] } as MenuItemConstructorOptions]
        : []),
      {
        label: "File",
        submenu: [
          { label: "Open Folder…", accelerator: "CmdOrCtrl+O", click: () => void chooseFolder() },
          cmd("New File…", "CmdOrCtrl+N", "newFile"),
          cmd("New Folder…", "CmdOrCtrl+Alt+N", "newFolder"),
          cmd("Go to File…", "CmdOrCtrl+P", "quickOpen"),
          sepr,
          cmd("Save", "CmdOrCtrl+S", "save"),
          cmd("Close Tab", "CmdOrCtrl+W", "closeTab"),
          ...(mac ? [] : [sepr, cmd("Settings…", "Ctrl+,", "settings"), sepr, { role: "quit" } as MenuItemConstructorOptions]),
        ],
      },
      { role: "editMenu" },
      {
        label: "View",
        submenu: [cmd("Changes and Checkpoints", "CmdOrCtrl+Shift+G", "git"), cmd("Toggle File Tree", "CmdOrCtrl+B", "toggleTree"), cmd("Swap Files and Chat Sides", undefined, "swapSides"), cmd("Search in Project", "CmdOrCtrl+Shift+F", "find"), cmd("Browser", "CmdOrCtrl+Shift+B", "browser"), cmd("New Browser Tab", "CmdOrCtrl+T", "newBrowserTab"), cmd("Quick Edit", "CmdOrCtrl+K", "quickEdit"), cmd("Go to Definition", undefined, "definition"), cmd("Find Uses", undefined, "uses"), cmd("Focus Chat", "CmdOrCtrl+L", "focusChat"), cmd("Ask About Selection", "CmdOrCtrl+Shift+L", "askSelection"), sepr, { role: "zoomIn" }, { role: "zoomOut" }, { role: "resetZoom" }, sepr, { role: "togglefullscreen" }, { role: "toggleDevTools" }],
      },
      { label: "Run", submenu: [cmd("Run File", "F5", "runFile"), cmd("Stop Run", "Shift+F5", "stopRun"), sepr, cmd("Toggle Terminal", "Ctrl+`", "toggleTerminal"), cmd("New Terminal", "Ctrl+Shift+`", "newTerminal")] },
      { label: "Chat", submenu: [cmd("Tasks…", "CmdOrCtrl+Shift+T", "tasks"), cmd("New Chat", "CmdOrCtrl+Shift+N", "newChat"), cmd("Conversation History…", "CmdOrCtrl+Shift+H", "history"), cmd("Speak or Stop Speaking", "CmdOrCtrl+Shift+D", "speak"), cmd("Compact Conversation", undefined, "compact"), cmd("Compare Models…", "CmdOrCtrl+Shift+M", "compare"), sepr, cmd("Undo Last Changes", undefined, "undoTurn"), cmd("Stop", undefined, "stop")] },
      { role: "windowMenu" },
      ...(mac ? [] : [{ label: "Help", submenu: [{ role: "about" }] } as MenuItemConstructorOptions]),
    ]),
  );
}

const need = () => {
  if (!session) throw new Error("No folder is open.");
  return session;
};
const terminalId = (id: unknown): TerminalId => {
  if (id !== "run" && !/^t\d{1,6}$/.test(String(id))) throw new Error("There is no such terminal.");
  return id as TerminalId;
};
const handlers: Record<string, (...args: any[]) => unknown> = {
  chooseFolder,
  read: (path) => need().readFile(String(path)),
  write: (path, text, mtime, force) => need().writeFile(String(path), String(text), mtime, force === true),
  create: (path, kind) => need().create(String(path), kind === "folder" ? "folder" : "file"),
  unsaved: (path, text) => need().setUnsaved(String(path), text),
  unsavedCount: (n) => void (unsavedCount = Number(n) || 0),
  complete: (input) => need().complete(input),
  send: (text, editor, attached) =>
    void need().send(
      String(text),
      editor,
      (Array.isArray(attached) ? attached : []).map((a) => ({ name: String(a.name), ...(typeof a.image === "string" ? { image: a.image } : { text: String(a.text ?? "") }) })),
    ),
  stop: () => need().stop(),
  decide: (id, ok, always, reason) => need().decide(id, ok === true, always === true, reason ? String(reason) : undefined),
  newChat: () => need().newChat(),
  undoTurn: () => need().undo(),
  thinking: (on) => need().setThinking(on === true),
  allowAll: (on) => need().setAllowAll(on === true),
  terminalStart: (id) => (need(), terminals!.start(terminalId(id))),
  terminalBusy: (id) => terminals?.busy(terminalId(id)) ?? false,
  terminalWrite: (id, data) => terminals?.write(terminalId(id), String(data)),
  terminalResize: (cols, rows) => terminals?.resize(Number(cols), Number(rows)),
  terminalStop: (id) => terminals?.stop(terminalId(id)),
  /** Returns the command that was started, or null when the file was opened in the default browser instead. */
  runFile: async (path) => {
    const abs = resolveInside(need().root, String(path));
    if (/\.html?$/i.test(abs)) {
      const failed = await shell.openPath(abs);
      if (failed) throw new Error(failed);
      return null;
    }
    const command = runCommand(need().root, String(path));
    if (!command) throw new Error(`locode does not know how to run ${path}. Use the terminal instead.`);
    terminals!.start("run", command);
    return command;
  },
  runScript: (name) => {
    if (!/^[\w:.@/-]+$/.test(String(name)) || String(name).startsWith("-")) throw new Error("This script name cannot be run from here.");
    const command = `npm run ${name}`;
    need();
    terminals!.start("run", command);
    return command;
  },
  conversations: () => need().conversations(),
  openConversation: (id) => need().openConversation(String(id)),
  deleteConversation: (id) => need().deleteConversation(String(id)),
  compact: (focus) => void need().compact(String(focus ?? "")),
  addService: (s) =>
    need().addService({ name: String(s.name).trim(), url: String(s.url).trim(), key: String(s.key).trim(), models: (s.models as unknown[]).map(String), context: Math.max(4096, Number(s.context) || 131_072), vision: s.vision === true }),
  find: (o) => need().find(o),
  replace: (o, text, paths) => need().replace(o, String(text), (paths as unknown[]).map(String)),
  quickEdit: (q) => need().quickEdit(q),
  stopQuickEdit: () => session?.stopQuickEdit(),
  readDocument: (name, bytes) => readDocument(String(name), new Uint8Array(bytes)),
  picture: (path) => need().readPicture(String(path)),
  browserNew: () => (need(), panes!.open()),
  browserGo: (id, url) => panes?.go(Number(id), String(url)),
  browserName: (id, name) => panes?.rename(Number(id), String(name)),
  browserDo: (id, action) => {
    if (action !== "outside") return panes?.act(Number(id), String(action));
    const url = panes?.url(Number(id)) ?? "";
    if (/^https?:/i.test(url)) void shell.openExternal(url);
  },
  browserPlace: (id, box) => panes?.place(Number(id), box ? { x: Number(box.x), y: Number(box.y), width: Number(box.width), height: Number(box.height) } : null),
  runTests: (ids, canRead) => need().runTests((ids as unknown[]).map(String), canRead === true),
  findModels: (q) => need().findModels(String(q)),
  modelVersions: (id) => need().modelVersions(String(id)),
  downloadModel: (id, name, size) => need().downloadModel(String(id), String(name), Number(size)),
  stopDownload: () => session?.stopDownload(),
  checkUpdate: () => findUpdate(app.getVersion()),
  openRelease: async () => {
    const u = await findUpdate(app.getVersion());
    if (u) await shell.openExternal(u.url);
  },
  planFirst: (on) => need().setPlanFirst(on === true),
  offline: (on) => need().setOffline(on === true),
  changeProject: (patch) => need().changeProject(Object(patch)),
  activityReport: () => need().activityReport(),
  checkpoints: () => need().checkpointList(),
  checkpointDifference: (id) => need().checkpointDifference(String(id)),
  restoreCheckpoint: (id) => need().restoreCheckpoint(String(id)),
  gitView: () => need().gitView(),
  gitVersions: (change) => need().gitVersions(change),
  gitDo: (action, args) => need().gitDo(String(action), Object(args)),
  commitMessage: (changes) => need().commitMessage(changes as any[]),
  saveProfile: (key, profile) => need().saveProfile(String(key), Object(profile)),
  usePrompt: (name) => need().usePrompt(String(name)),
  compare: (ids, prompt, canRead) => need().compare((ids as unknown[]).map(String), String(prompt), canRead === true),
  judge: (id) => need().judge(String(id)),
  memoryNeeded: (ids) => need().memoryNeeded((ids as unknown[]).map(String)),
  removeService: (name) => need().removeService(String(name)),
  settings: () => need().settings(),
  changeSettings: (patch) => need().changeSettings(Object(patch)),
  chooseBackup: async () => {
    const dir = await pickFolder();
    if (dir) await need().changeSettings({ backupDir: dir });
  },
  restoreBackup: () => need().restoreBackup(),
  addServer: (name, target, extra) => {
    // A pasted block of settings from another app's instructions can hold several servers.
    if (String(target).startsWith("{")) {
      let servers: ReturnType<typeof parseServers>;
      try {
        const json = JSON.parse(target);
        servers = parseServers(json.command || json.url ? { [String(name) || "server"]: json } : json);
      } catch (e) {
        throw new Error(`These settings could not be read: ${(e as Error).message}`);
      }
      for (const [n, c] of Object.entries(servers)) need().addServer(n, c);
      return;
    }
    const pairs = Object.fromEntries(
      (extra as string[]).map((line) => {
        const m = String(line).match(/^([\w-]+)\s*[=:]\s*(.*)$/);
        if (!m) throw new Error(`Write "${line}" as NAME=value.`);
        return [m[1], m[2]];
      }),
    );
    if (/^https?:/i.test(target)) return need().addServer(String(name), { type: "http", url: String(target), headers: pairs });
    const [command, ...args] = splitCommand(String(target));
    if (!command) throw new Error("Enter the command that starts the server, or its web address.");
    return need().addServer(String(name), { command, args, env: pairs });
  },
  removeServer: (id) => need().removeServer(String(id)),
  switchServer: (id, on) => need().switchServer(String(id), on === true),
  restartServer: (id) => need().restartServer(String(id)),
  findPlugins: (source) => need().findPlugins(String(source)),
  installPlugin: (source, name) => need().installPlugin(String(source), String(name)),
  removePlugin: (name) => need().removePlugin(String(name)),
  switchPlugin: (name, on) => need().switchPlugin(String(name), on === true),
  choosePluginFolder: pickFolder,
  models: () => need().models(),
  useModel: (id) => void need().useModel(String(id)),
  setup: () => void need().setup(),
  codeShow: (path) => need().codeShow(String(path)),
  codeHide: (path) => session?.codeHide(String(path)),
  codeAsk: (what, path, line, column) => need().codeAsk(String(what), String(path), Number(line), Number(column)),
  codeErrors: () => need().codeErrors(),
  attemptAdd: (what) => parallel.add(need().root, String(what)),
  attemptStop: (id) => parallel.stop(String(id)),
  attemptDiscard: (id) => parallel.discard(String(id)),
  attemptVersions: (id, path) => parallel.versions(String(id), String(path)),
  attemptKeep: (id) => need().keepChanges((target) => parallel.keep(String(id), target)),
  voiceState: () => {
    const size = loadConfig().voice;
    return { size, ready: !!size && voiceReady(size) };
  },
  voiceInstall: async (size) => {
    if (!(String(size) in SPEECH)) throw new Error("There is no such speech model.");
    await installVoice(size as SpeechSize, quit.signal);
    saveConfig({ voice: size as SpeechSize });
  },
  voiceAllowed: () => (mac ? systemPreferences.askForMediaAccess("microphone") : true),
  voiceText: (samples) => {
    const size = loadConfig().voice;
    if (!size) throw new Error("Voice input is not installed yet.");
    if (!(samples instanceof Uint8Array) || samples.byteLength > 16000 * 4 * 310) throw new Error("This recording is too long.");
    return listener.hear(samples, size);
  },
  tasksView: () => ({ root: need().root, attempts: parallel.list(need().root), web: need().webView(), ...scheduler.view(), background: loadConfig().background, signIns: need().settings().project }),
  saveWeb: (name) => need().saveWebTask(String(name).trim()),
  runWeb: (name) => void need().runWebTask(String(name)).catch((e) => win?.webContents.send("event", { type: "problem", text: (e as Error).message })),
  repairWeb: (name) => need().repairWebTask(String(name)),
  deleteWeb: (name) => {
    if (scheduler.view().schedules.some((s) => s.root === need().root && s.kind === "web" && s.what === name)) throw new Error("A schedule uses this web task. Delete the schedule first.");
    need().deleteWebTask(String(name));
  },
  putSchedule: (s) => scheduler.put({ root: need().root, kind: String(s.kind), what: String(s.what), when: s.when }),
  switchSchedule: (id, on) => scheduler.switch(String(id), on === true),
  removeSchedule: (id) => scheduler.remove(String(id)),
  runSchedule: (id) => scheduler.runNow(String(id)),
  stopRun: () => scheduler.stop(),
  clearRuns: () => scheduler.clear(),
  background: (on) => saveConfig({ background: on === true }),
  openSignIn: () => need().openSignIn(),
  forgetSignIns: () => need().forgetSignIns(),
};

async function createWindow() {
  win = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 760,
    minHeight: 480,
    title: "locode",
    backgroundColor: "#16181d",
    webPreferences: { preload: join(here, "preload.cjs"), contextIsolation: true, sandbox: true, nodeIntegration: false },
  });
  win.webContents.on("will-navigate", (e) => e.preventDefault());
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:/.test(url)) void shell.openExternal(url);
    return { action: "deny" };
  });
  win.on("close", (e) => {
    if (!confirmDiscard("Close")) e.preventDefault();
    else unsavedCount = 0;
  });
  win.on("closed", () => {
    win = null;
    session?.close();
    session = null;
    terminals?.close();
    watcher?.close();
    panes?.close();
    panes = null;
  });
  await win.loadURL("app://locode/index.html");
  const arg = process.argv.slice(app.isPackaged ? 1 : 2).find((a) => !a.startsWith("-"));
  let last = "";
  try {
    last = readFileSync(recentFile(), "utf8");
  } catch {}
  const dir = arg ? resolve(arg) : last;
  if (dir && existsSync(dir)) openFolder(dir);
}

const taskAt = process.argv.indexOf("--run");
if (taskAt > 0) {
  // One task without a window, for schedules and scripts: locode --run "task" folder
  app.dock?.hide();
  void app.whenReady().then(async () => {
    const [task, folder] = process.argv.slice(taskAt + 1);
    const dir = resolve(folder ?? ".");
    let code = 1;
    if (!task?.trim() || !existsSync(dir)) console.error('Usage: locode --run "task" folder');
    else code = await runTask(realpathSync(dir), task, (l) => console.log(l), (stop) => process.on("SIGINT", stop).on("SIGTERM", stop)).catch((e) => (console.error((e as Error).message), 1));
    await printed();
    app.exit(code);
  });
} else if (!app.requestSingleInstanceLock()) app.quit();
else {
  app.on("second-instance", () => {
    void showWindow();
  });
  void app.whenReady().then(async () => {
    const ui = join(here, "ui");
    protocol.handle("app", (req) => {
      const file = join(ui, decodeURIComponent(new URL(req.url).pathname));
      if (!file.startsWith(ui)) return new Response("Not found", { status: 404 });
      return net.fetch(pathToFileURL(file).href);
    });
    for (const [name, fn] of Object.entries(handlers))
      ipcMain.handle(name, async (e, ...args) => {
        if (!e.senderFrame?.url.startsWith("app://locode/")) throw new Error("Refused.");
        // Errors are returned as data because Electron prefixes thrown ones with internal text.
        try {
          return { value: await fn(...args) };
        } catch (err) {
          return { error: (err as Error).message };
        }
      });
    // Only the window of locode may use the microphone, and nothing may use the camera.
    sessions.defaultSession.setPermissionRequestHandler((page, _, done, about) => done(page === win?.webContents && !(about as { mediaTypes?: string[] }).mediaTypes?.includes("video")));
    buildMenu();
    await loadShellPath();
    await createWindow();
    scheduler.watch();
    app.on("activate", () => void showWindow());
    const look = async () => {
      if (!loadConfig().checkUpdates || network.offline) return;
      const update = await findUpdate(app.getVersion()).catch(() => null);
      if (update) win?.webContents.send("event", { type: "update", version: update.version });
    };
    setTimeout(look, 5000);
    setInterval(look, 24 * 3600_000);
  });
  app.on("before-quit", () => (quitting = true));
  app.on("window-all-closed", () => {
    if (!quitting && scheduler.active && loadConfig().background) void stayInBackground();
    else app.quit();
  });
  app.on("will-quit", () => {
    scheduler.close();
    parallel.close();
    listener.close();
    quit.abort();
    session?.close();
    terminals?.close();
  });
}
