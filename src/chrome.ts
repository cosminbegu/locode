import { type ChildProcess, execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, readlinkSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { promisify } from "node:util";
import { CHROMES } from "./browser.ts";
import { cacheDir, configPath } from "./config.ts";
import { assertReachable } from "./services.ts";

/** Google Chrome for the model, driven by the MCP server of SeleniumBase. locode installs it with its own Python, apart from any other. */
export const CHROME = "chrome";
export const SELENIUMBASE = "4.60.5";
/** Nothing published later is installed, so everyone gets the packages this version was tested with. */
export const NEWEST = "2026-12-25T00:00:00Z";
const UV = "0.14.0";
const UV_FILES: Record<string, { file: string; sha256: string }> = {
  "darwin-arm64": { file: "uv-aarch64-apple-darwin.tar.gz", sha256: "9f29a3f22aff771cb5695eb5e3f77e359177e6d09ea0278b0aa3928ec6b63fb1" },
  "darwin-x64": { file: "uv-x86_64-apple-darwin.tar.gz", sha256: "07fdb9ee2c47f75a690aa112499a47795d16f4d4c6003e1fb039d129a7f75f45" },
  "win32-x64": { file: "uv-x86_64-pc-windows-msvc.zip", sha256: "4599e5fcab7f4eb1c1524c2ead0a95f825971b5d32015cdc22477193b4b7e27f" },
  "linux-x64": { file: "uv-x86_64-unknown-linux-gnu.tar.gz", sha256: "5ef099434875a9c9178db4c6d058b829f9b0619aaf9258ee38dec848acc216b9" },
};
const windows = process.platform === "win32";
const run = promisify(execFile);

const home = () => join(cacheDir(), "seleniumbase");
const wanted = `${SELENIUMBASE} ${NEWEST}`;
export const chromeCommand = () => join(home(), "bin", windows ? "seleniumbase-mcp.exe" : "seleniumbase-mcp");

/** The Python that locode installed for SeleniumBase. */
export const chromePython = () => join(home(), "tools", "seleniumbase", ...(windows ? ["Scripts", "python.exe"] : ["bin", "python"]));

/** The server of SeleniumBase cannot keep a profile, so locode starts it with one. */
const LAUNCHER = `import os
from seleniumbase import sb_cdp

real = sb_cdp.Chrome


def chrome(url=None, **options):
    options.pop("incognito", None)
    options.pop("guest", None)
    options["user_data_dir"] = os.environ["LOCODE_PROFILE"]
    return real(url, **options)


sb_cdp.Chrome = chrome

from mcp_servers.server import main

main()
`;
export function chromeWithProfile(profile: string) {
  const file = join(cacheDir(), "chrome-profile.py");
  writeFileSync(file, LAUNCHER, { mode: 0o600 });
  return { command: chromePython(), args: [file], env: { LOCODE_PROFILE: profile } };
}

/** Sign-ins are secrets, so they stay with the settings and never in the project. */
export const profileFor = (root: string) => join(dirname(configPath), "chrome", `${basename(root).replace(/[^\w-]/g, "_").slice(0, 30)}-${createHash("sha256").update(root).digest("hex").slice(0, 12)}`);

/** Chrome keeps the id of its process in the profile. Windows has no such file. */
export function profileInUse(profile: string): boolean {
  try {
    const pid = Number(readlinkSync(join(profile, "SingletonLock")).split("-").pop());
    return pid > 0 && process.kill(pid, 0);
  } catch {
    return false;
  }
}

/** An ordinary Chrome window, because many sites refuse sign-ins in one that a program controls. */
export function openToSignIn(profile: string): ChildProcess {
  const chrome = CHROMES.find((c) => /chrome/i.test(c) && !/Chromium/.test(c) && existsSync(c));
  if (!chrome) throw new Error("Google Chrome was not found on this computer.");
  mkdirSync(profile, { recursive: true, mode: 0o700 });
  return spawn(chrome, [`--user-data-dir=${profile}`, "--no-first-run", "--no-default-browser-check", "about:blank"], { stdio: "ignore" });
}

/** Lets Chrome close by itself, so that it saves the sign-ins. */
export async function closeGently(child: ChildProcess) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const gone = new Promise((r) => child.once("exit", r));
  if (windows) execFile("taskkill", ["/pid", String(child.pid)], () => {});
  else child.kill("SIGTERM");
  await Promise.race([gone, new Promise((r) => setTimeout(r, 5000))]);
}

export function chromeInstalled(): boolean {
  try {
    return readFileSync(join(home(), "installed"), "utf8") === wanted && existsSync(chromeCommand());
  } catch {
    return false;
  }
}

/** Without Chrome or a relative of it, SeleniumBase can fetch Chromium itself. */
export const hasChrome = () => CHROMES.some((c) => /chrome/i.test(c) && !/Chromium/.test(c) && existsSync(c));

export async function fetchUv(dir: string, signal: AbortSignal): Promise<string> {
  // Windows on ARM runs the x64 version.
  const f = UV_FILES[`${process.platform}-${windows ? "x64" : process.arch}`];
  if (!f) throw new Error("There is no installer for this kind of computer.");
  const url = `https://github.com/astral-sh/uv/releases/download/${UV}/${f.file}`;
  assertReachable(url);
  const res = await fetch(url, { signal: AbortSignal.any([signal, AbortSignal.timeout(300_000)]) }).catch(() => null);
  signal.throwIfAborted();
  if (!res?.ok) throw new Error("Could not download from github.com. Check your connection.");
  const data = Buffer.from(await res.arrayBuffer());
  if (createHash("sha256").update(data).digest("hex") !== f.sha256) throw new Error("The download from github.com was damaged. Try again.");
  const archive = join(dir, f.file);
  writeFileSync(archive, data);
  // Windows has its own tar, which also opens zip files.
  await run(windows ? join(process.env.SystemRoot ?? "C:\\Windows", "System32", "tar.exe") : "/usr/bin/tar", ["-xf", archive, "-C", dir], { signal, windowsHide: true });
  const uv = windows ? join(dir, "uv.exe") : join(dir, f.file.replace(".tar.gz", ""), "uv");
  if (!windows) chmodSync(uv, 0o755);
  return uv;
}

/** Keeps everything that uv installs in one folder of locode. */
export const uvEnv = (dir: string, temp: string) => ({ ...process.env, UV_CACHE_DIR: join(temp, "cache"), UV_PYTHON_INSTALL_DIR: join(dir, "python"), UV_TOOL_DIR: join(dir, "tools"), UV_TOOL_BIN_DIR: join(dir, "bin"), UV_PYTHON_PREFERENCE: "only-managed", UV_NO_CONFIG: "1", UV_NO_PROGRESS: "1" });

let installing: Promise<void> | null = null;
/** Safe to call twice: the second call waits for the first. */
export function installChrome(signal: AbortSignal): Promise<void> {
  return (installing ??= install(signal).finally(() => (installing = null)));
}

async function install(signal: AbortSignal) {
  const dir = home();
  const temp = join(dir, "temp");
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(temp, { recursive: true, mode: 0o700 });
  try {
    const uv = await fetchUv(temp, signal);
    assertReachable("https://pypi.org");
    const env = uvEnv(dir, temp);
    await run(uv, ["tool", "install", "--python", "3.13", "--exclude-newer", NEWEST, `seleniumbase[mcp]==${SELENIUMBASE}`], { env, signal, timeout: 1_200_000, maxBuffer: 1 << 24, windowsHide: true }).catch((e) => {
      signal.throwIfAborted();
      throw new Error(`SeleniumBase could not be installed. ${String(e.stderr || e.message).trim().slice(-500)}`);
    });
    if (!existsSync(chromeCommand())) throw new Error("SeleniumBase could not be installed: its program is missing.");
    writeFileSync(join(dir, "installed.partial"), wanted);
    renameSync(join(dir, "installed.partial"), join(dir, "installed"));
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

/** How long Chrome may take to start, in milliseconds. */
export const patience = { start: 60_000, /** How long a check for humans may take after a click. */ captcha: 8000 };

/** These only look, wait or scroll. */
const LOOKS = new Set(["get_page_info", "find_elements", "get_content", "get_attributes", "check_if_condition", "assert_condition", "wait_for_condition", "scroll_page", "focus_element", "manage_window", "close_browser"]);
const OPENS = new Set(["start_browser", "open_url", "manage_history", "manage_tabs"]);
export const chromeKind = (tool: string) => (LOOKS.has(tool) ? "looks" : OPENS.has(tool) ? "opens" : "acts");

export function describeChrome(tool: string, a: Record<string, any>): string {
  const names: Record<string, string> = {
    start_browser: `Start Chrome ${a.url ? `at ${a.url}` : ""}`,
    close_browser: "Close Chrome",
    open_url: `Open ${a.url} in Chrome`,
    click_element: `Click ${a.selector}`,
    type_text: `Type into ${a.selector}`,
    get_content: "Read page in Chrome",
    get_page_info: "Look at page in Chrome",
    find_elements: `Find ${a.selector} on page`,
    solve_captcha: "Answer the check for humans",
    run_javascript: "Run JavaScript on page",
  };
  return (names[tool] ?? `Chrome: ${tool.replaceAll("_", " ")}`).trim();
}

/** The model gets numbers for what it can see, because guessing selectors makes small models fill in the wrong field. */
export const READ_PAGE = "mcp__Chrome__read_page";
export const readPageSpec = { name: READ_PAGE, description: "Read the page in Chrome: its text, and its visible links, buttons and fields with their numbers and present values. Set find to search the page source (HTML and forms) for a text instead.", parameters: { type: "object", properties: { part: { type: "integer" }, find: { type: "string" } }, required: [] } };
const SELECTORS = ["selector", "dropdown_selector", "secondary_selector", "parent_selector"];
export type Captcha = { kind: string; solved: boolean; /** It now shows pictures or another puzzle. */ puzzle: boolean };
/** Finds the checks for humans on a page. A passed one holds an answer from its provider, which is surer than how the page looks. */
export const CAPTCHAS = `(() => {
  const all = (q) => [...document.querySelectorAll(q)];
  const seen = (e) => { const r = e.getBoundingClientRect(); return r.width > 20 && r.height > 20 && r.bottom > 0 && r.right > 0 && getComputedStyle(e).visibility !== "hidden" && Number(getComputedStyle(e).opacity) > 0; };
  const out = [];
  const add = (kind, q, puzzle) => { const f = all(q); if (f.length) out.push({ kind, solved: f.every((e) => e.value && !e.value.startsWith(".")), puzzle: !!puzzle && all(puzzle).some(seen) }); };
  add("Cloudflare Turnstile", "[name=cf-turnstile-response]");
  add("hCaptcha", "[name=h-captcha-response]", "iframe[src*='hcaptcha'][src*='frame=challenge']");
  if (all("iframe[title=reCAPTCHA]").some((e) => !/size=invisible/.test(e.src))) add("reCAPTCHA", "[name=g-recaptcha-response]", "iframe[src*='/bframe']");
  add("FriendlyCaptcha", "[name=frc-captcha-response],[name=frc-captcha-solution]");
  if (all("iframe[src*='captcha-delivery.com']").some(seen)) out.push({ kind: "DataDome", solved: false, puzzle: false });
  if (!out.length && (window._cf_chl_opt || document.querySelector("#challenge-form,#challenge-running"))) out.push({ kind: "Cloudflare", solved: false, puzzle: false });
  return JSON.stringify(out);
})()`;

/** Turns 5 or [5] into the selector of the element that has this number. */
export function numbered(args: Record<string, any>): Record<string, any> {
  const out = { ...args };
  for (const k of SELECTORS) {
    const n = String(out[k] ?? "").match(/^\s*\[?(\d{1,3})\]?\s*$/)?.[1];
    if (n) out[k] = `[data-locode-id="${n}"]`;
  }
  return out;
}

export const CHROME_HELP = `For websites, use the tools whose names start with mcp__Chrome__. They control Google Chrome. Start with start_browser and its url. You then get the page text and its visible links, buttons and fields, each with a number. Use that number as the selector, for example selector "5". After typing or choosing, check in the result that the right field has the right value. ${READ_PAGE} shows the page again with fresh numbers. CSS selectors also work. If the result says that a page has a check for humans, call solve_captcha and read what it reports. Never say that a check was passed unless the result says so. Close the browser when you are done.
The browser_* tools show the tabs the user has open inside locode. Use those only when the user means these tabs.`;
