import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { chromePython } from "./chrome.ts";
import { resolveInside } from "./tools.ts";

/** One action in Chrome that worked, with a selector that still fits the next time. */
export type WebStep = { tool: string; args: Record<string, any>; secret?: boolean; newTab?: boolean; /** What the page showed afterwards. */ page?: string };
export type WebRecord = { request: string; steps: WebStep[]; files: { path: string; content: string }[] };
export type WebTask = { name: string; request: string; changed: number };

const py = (s: unknown) => JSON.stringify(String(s)).replace(/[\u2028\u2029]/g, "");
const oneLine = (s: string) => s.replace(/\s+/g, " ").trim().slice(0, 300);

/** Finds a selector for an element that does not depend on the numbers of locode. */
export const stableSelector = (selector: string) => `((q) => {
  let e; try { e = document.querySelector(q); } catch { return ""; }
  if (!e) return "";
  const one = (s) => { try { return document.querySelectorAll(s).length === 1; } catch { return false; } };
  const tag = e.tagName.toLowerCase(), q1 = (v) => JSON.stringify(v);
  const out = (sel) => JSON.stringify({ sel, secret: e.type === "password" });
  if (e.id && !/\\d{3,}|[0-9a-f]{8}|^:/.test(e.id) && one("#" + CSS.escape(e.id))) return out("#" + CSS.escape(e.id));
  for (const a of ["data-testid", "name", "aria-label", "placeholder", "title"]) {
    const v = e.getAttribute(a);
    if (v && v.length < 80 && !v.includes("\\n") && one(tag + "[" + a + "=" + q1(v) + "]")) return out(tag + "[" + a + "=" + q1(v) + "]");
  }
  const text = (e.innerText || "").trim();
  if ((tag === "a" || tag === "button") && text && text.length < 60 && !/["\\n]/.test(text) && [...document.querySelectorAll(tag)].filter((x) => x.textContent.includes(text)).length === 1) return out(tag + ':contains("' + text + '")');
  const href = tag === "a" && e.getAttribute("href");
  if (href && one("a[href=" + q1(href) + "]")) return out("a[href=" + q1(href) + "]");
  const path = [];
  for (let n = e; n && n !== document.documentElement; n = n.parentElement) {
    if (n !== e && n.id && !/\\d{3,}|[0-9a-f]{8}|^:/.test(n.id)) { path.unshift("#" + CSS.escape(n.id)); break; }
    path.unshift(n === document.body ? "body" : n.tagName.toLowerCase() + ":nth-of-type(" + ([...n.parentElement.children].filter((x) => x.tagName === n.tagName).indexOf(n) + 1) + ")");
  }
  return out(path.join(" > "));
})(${JSON.stringify(selector)})`;

const RESULT = "# ---- result ----";

function stepLines(steps: WebStep[]): string[] {
  let secrets = 0;
  return steps.flatMap(({ tool, args: a, secret, newTab, page }) => {
    const sel = py(a.selector ?? a.dropdown_selector ?? "");
    const line = (what: string, code: string) => [`    step(${py(oneLine(what))}, lambda: ${code})`];
    const out =
      tool === "start_browser" || tool === "open_url" ? line(`Open ${a.url}`, `sb.get(${py(a.url)})`)
      : tool === "click_element" ? (a.nth ? line(`Click ${a.selector}`, `sb.click_nth_element(${sel}, ${Number(a.nth)})`) : line(`Click ${a.selector}`, `sb.click(${sel}, timeout=10)`))
      : tool === "type_text" ? line(`Type into ${a.selector}`, `sb.${a.mode === "append" ? "send_keys" : "type"}(${sel}, ${secret ? `os.environ["LOCODE_SECRET_${++secrets}"]` : py(a.text ?? "")}, timeout=10)`)
      : tool === "select_option" ? line(`Choose ${a.value}`, `sb.select_option_by_${["value", "index"].includes(a.by) ? a.by : "text"}(${sel}, ${a.by === "index" ? Number(a.value) : py(a.value)})`)
      : tool === "manage_history" ? line(`Go ${a.action}`, a.action === "back" ? "sb.go_back()" : a.action === "forward" ? "sb.go_forward()" : "sb.reload()")
      : tool === "manage_tabs" ? (a.action === "open_new_tab" ? line(`Open a tab with ${a.url}`, `sb.open_new_tab(url=${py(a.url ?? "about:blank")}, switch_to=True)`) : a.action === "switch_to_tab" ? line(`Go to tab ${a.tab_index}`, `sb.switch_to_tab(sb.get_tabs()[${Number(a.tab_index)}])`) : a.action === "close_active_tab" ? [...line("Close the tab", "sb.close_active_tab()"), ...line("Go to the last tab", "sb.switch_to_newest_tab()")] : line("Go to the newest tab", "sb.switch_to_newest_tab()"))
      : tool === "run_javascript" ? line("Run JavaScript", `sb.evaluate(${py(a.expression)})`)
      : tool === "solve_captcha" ? line("Answer the check for humans", "sb.solve_captcha()")
      : [];
    if (newTab) out.push(...line("Go to the new tab", "sb.switch_to_newest_tab()"));
    if (page !== undefined && out.length) out.push("    page()");
    return out;
  });
}

export const defaultResult = (name: string) => `# Saves the text of the last page.
with open(${py(`${name}.txt`)}, "w", encoding="utf-8") as f:
    f.write(pages[-1])
print(${py(`Saved the text of the last page in ${name}.txt`)})`;

export function script(r: WebRecord, result: string): string {
  return `# Saved by locode. It repeats the steps below without a model.
# Request: ${oneLine(r.request)}
import json, os, sys, time

pages = []  # the text of each page, in the order they were seen


def page():
    for _ in range(80):
        time.sleep(0.3)
        if sb.evaluate("document.readyState") == "complete":
            break
    pages.append(sb.evaluate("document.body.innerText") or "")


def step(name, action):
    print("- " + name, flush=True)
    try:
        action()
        time.sleep(0.3)
    except Exception as e:
        print("FAILED: %s: %s" % (name, str(e).strip()[:500]), flush=True)
        try:
            print("The page was " + str(sb.evaluate("location.href")), flush=True)
            sb.quit()
        finally:
            os._exit(1)


if os.environ.get("LOCODE_PAGES"):  # only tests the part below, with recorded pages
    with open(os.environ["LOCODE_PAGES"], encoding="utf-8") as f:
        pages = json.load(f)
else:
    from seleniumbase import sb_cdp

    options = {"headless": os.environ.get("LOCODE_HEADLESS") == "1"}
    if os.environ.get("LOCODE_PROFILE"):
        options["user_data_dir"] = os.environ["LOCODE_PROFILE"]
    if os.environ.get("LOCODE_CHROMIUM") == "1":
        options["use_chromium"] = True
    sb = sb_cdp.Chrome(**options)
${stepLines(r.steps).join("\n")}
    sb.quit()

${RESULT}
${result.trim()}
`;
}

/** Asks the model for the part that turns the pages into files, because only that part needs thinking. */
export const resultRequest = (r: WebRecord) => {
  const pages = recordedPages(r).map((p, i) => `pages[${i}]:\n${p.slice(0, 3000)}`).join("\n\n");
  return `A browser script has just visited web pages and stored their visible text in the Python list \`pages\`. Write the Python code that comes after it and creates the result files from \`pages\`.

The user's request was: ${r.request}

The recorded pages:
${pages}

With these pages, your code must create exactly these files:
${r.files.map((f) => `--- ${f.path}\n${f.content.slice(0, 4000)}`).join("\n")}

Rules:
- Take every value that can change, such as a price or a number, out of \`pages\` with \`re\`. Never write such a value into the code.
- If a value is not found, stop with sys.exit("what was not found").
- Use only the Python standard library. \`pages\`, \`json\`, \`os\` and \`sys\` exist already. Import \`re\` yourself.
- Do not open any web page. Reply with one Python code block only.`;
};

export const recordedPages = (r: WebRecord) => r.steps.flatMap((s) => (s.page === undefined ? [] : [s.page]));

const folder = (root: string) => resolveInside(root, ".locode/web");
export function webTaskPath(root: string, name: string): string {
  if (!/^[\p{L}\p{N}][\p{L}\p{N} _-]{0,59}$/u.test(name)) throw new Error("Use letters, numbers, spaces and dashes in the name.");
  return join(folder(root), `${name}.py`);
}

export function webTasks(root: string): WebTask[] {
  try {
    return readdirSync(folder(root))
      .filter((f) => f.endsWith(".py"))
      .map((f) => ({ name: f.slice(0, -3), request: readFileSync(join(folder(root), f), "utf8").match(/^# Request: (.*)$/m)?.[1] ?? "", changed: statSync(join(folder(root), f)).mtimeMs }))
      .sort((a, b) => a.name.localeCompare(b.name));
  } catch {
    return [];
  }
}

export function writeWebTask(root: string, name: string, text: string) {
  const path = webTaskPath(root, name);
  mkdirSync(folder(root), { recursive: true });
  const ignore = resolveInside(root, ".locode/.gitignore");
  if (!existsSync(ignore)) writeFileSync(ignore, "*\n");
  writeFileSync(path, text, { mode: 0o600 });
}
export const deleteWebTask = (root: string, name: string) => rmSync(webTaskPath(root, name), { force: true });

/** Runs a script with the Python of SeleniumBase. Every line is reported as it comes. */
export function runPython(path: string, cwd: string, env: Record<string, string>, signal: AbortSignal, onLine: (all: string) => void = () => {}, limit = 900_000): Promise<{ ok: boolean; output: string }> {
  return new Promise((done) => {
    let output = "";
    const child = spawn(chromePython(), ["-u", path], { cwd, env: { ...process.env, PYTHONIOENCODING: "utf-8", ...env }, windowsHide: true, detached: process.platform !== "win32" });
    const kill = () => {
      try {
        if (process.platform === "win32") spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], { windowsHide: true });
        else process.kill(-child.pid!, "SIGKILL");
      } catch {}
    };
    const timer = setTimeout(() => ((output += "\nStopped, because it took too long."), kill()), limit);
    signal.addEventListener("abort", kill, { once: true });
    const add = (d: Buffer) => {
      output = (output + d).slice(-20_000);
      onLine(output);
    };
    child.stdout.on("data", add);
    child.stderr.on("data", add);
    child.on("error", (e) => (output += e.message));
    child.on("close", (code) => {
      clearTimeout(timer);
      signal.removeEventListener("abort", kill);
      done({ ok: code === 0 && !signal.aborted, output: output.trim() });
    });
  });
}
