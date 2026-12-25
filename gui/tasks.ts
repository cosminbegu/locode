import { formatDuration } from "../src/format.ts";
import type { Attempt, Kept } from "../src/parallel.ts";
import type { Run, Schedule, When } from "../src/schedules.ts";
import type { SettingsView } from "../src/session.ts";
import type { WebTask } from "../src/webtasks.ts";

type Tools = { call<T = any>(name: string, ...args: unknown[]): Promise<T>; toast(text: string): void; opened(): void; openFile(path: string): void; showChanges(files: string[], load: (path: string) => Promise<{ before: string; after: string }>): void };
type View = { root: string; attempts: Attempt[]; web: { tasks: WebTask[]; steps: number; request: string }; schedules: (Schedule & { next: number; waiting: boolean })[]; runs: Run[]; background: boolean; signIns: SettingsView["project"] };

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
function el(tag: string, cls = "", text = ""): HTMLElement {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text) e.textContent = text;
  return e;
}
/** Sunday first, like Date.getDay. */
const DAYS = Array.from({ length: 7 }, (_, d) => new Date(2024, 0, 7 + d).toLocaleDateString("en", { weekday: "short" }));
const WEEK = [1, 2, 3, 4, 5, 6, 0];
const at = (ms: number) => new Date(ms).toLocaleString([], { weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });

function whenText(w: When): string {
  if ("every" in w) return w.every % 60 ? `Every ${w.every} minutes` : w.every === 60 ? "Every hour" : `Every ${w.every / 60} hours`;
  const days = w.days.length === 7 ? "Every day" : w.days.join() === "1,2,3,4,5" ? "Monday to Friday" : WEEK.filter((d) => w.days.includes(d)).map((d) => DAYS[d]).join(", ");
  return `${days} at ${w.time}`;
}

/** The page with saved web tasks, sign-ins, schedules and what they did. */
export function createTasks({ call, toast, opened, openFile, showChanges }: Tools) {
  const box = (id: string) => $<HTMLInputElement>(id);
  let view: View | null = null;
  let timer = 0;

  const attempt = (work: () => Promise<unknown>) =>
    void work()
      .catch((e) => toast(e.message))
      .then(() => refresh());
  const button = (text: string, run: () => Promise<unknown>) => {
    const b = el("button", "", text) as HTMLButtonElement;
    b.type = "button";
    b.onclick = () => attempt(run);
    return b;
  };
  const close = () => {
    $("tasks").hidden = true;
  };
  $("tasks").onkeydown = (e) => {
    if (e.key === "Escape") close();
  };
  const item = (title: string, about: string, buttons: HTMLElement[], before?: HTMLElement) => {
    const row = el("div", "item");
    const text = el("div", "about");
    text.append(el("strong", "", title), el("small", "", about));
    if (before) row.append(before);
    row.append(text, ...buttons);
    return row;
  };

  async function refresh() {
    if ($("tasks").hidden) return;
    view = await call<View>("tasksView");
    draw();
  }

  function draw() {
    const { web, attempts, schedules, runs, background, signIns, root } = view!;
    box("webName").disabled = $<HTMLButtonElement>("saveWebButton").disabled = !web.steps;
    $("webAbout").textContent = web.steps ? `${web.steps} steps from: ${web.request}` : "There are no new steps in Chrome to save. Ask the model to do something on a website first.";
    $("webList").replaceChildren(
      ...web.tasks.map((t) =>
        item(t.name, t.request, [
          button("Run", () => call("runWeb", t.name).then(close)),
          button("Repair", () => call("repairWeb", t.name).then(close)),
          button("Open", async () => (close(), openFile(`.locode/web/${t.name}.py`))),
          button("Delete", async () => {
            if (confirm(`Delete the web task ${t.name}?`)) await call("deleteWeb", t.name);
          }),
        ]),
      ),
    );
    const opened = new Set([...document.querySelectorAll<HTMLDetailsElement>("#attemptList details[open]")].map((d) => d.dataset.id));
    $("attemptList").replaceChildren(
      ...attempts.map((a) => {
        const card = el("div", "attempt");
        const state = { waiting: "Waiting", running: "Working", ok: "Done", failed: "Failed", stopped: "Stopped" }[a.state];
        const over = a.state !== "waiting" && a.state !== "running";
        const changes = a.changes.length ? `${a.changes.length} ${a.changes.length === 1 ? "file" : "files"} changed: ${a.changes.slice(0, 4).join(", ")}${a.changes.length > 4 ? "…" : ""}` : "No files changed";
        const row = item(a.what, over ? `${changes}${a.end > a.start ? `, ${formatDuration(a.end - a.start)}` : ""}` : a.output.split("\n").findLast((l) => l.trim()) ?? "", [
          ...(over && a.changes.length
            ? [
                button("Show changes", async () => showChanges(a.changes, (path) => call("attemptVersions", a.id, path))),
                button("Keep", async () => {
                  const kept = await call<Kept>("attemptKeep", a.id);
                  toast(kept.conflicts.length ? `Kept ${kept.done.length} files. You also changed the same lines in ${kept.conflicts.join(", ")}, so ${kept.conflicts.length === 1 ? "this file was" : "these files were"} left as they are.` : `Kept the changes in ${kept.done.join(", ")}.`);
                }),
              ]
            : []),
          over
            ? button("Discard", async () => {
                if (!a.changes.length || confirm("Delete this copy and its changes?")) await call("attemptDiscard", a.id);
              })
            : button("Stop", () => call("attemptStop", a.id)),
        ], el("strong", a.state, state));
        const d = el("details") as HTMLDetailsElement;
        d.dataset.id = a.id;
        d.open = opened.has(a.id);
        d.append(el("summary", "", "What it did"), el("pre", "", a.output || "Nothing yet."));
        card.append(row, d);
        return card;
      }),
    );
    box("signIns").checked = signIns.signIns;
    $("signInActions").hidden = !signIns.signIns && !signIns.hasSignIns;
    $("openSignIn").hidden = !signIns.signIns;
    $("forgetSignIns").hidden = !signIns.hasSignIns;
    $("scheduleWeb").replaceChildren(...web.tasks.map((t) => new Option(t.name)));
    const folder = (r: string) => (r === root ? "" : `In ${r.split(/[\\/]/).pop()}. `);
    $("scheduleList").replaceChildren(
      ...schedules.map((s) => {
        const on = el("input") as HTMLInputElement;
        on.type = "checkbox";
        on.checked = s.on;
        on.setAttribute("aria-label", `Schedule is on: ${s.what}`);
        on.onchange = () => attempt(() => call("switchSchedule", s.id, on.checked));
        return item(s.kind === "web" ? `Web task: ${s.what}` : s.what, `${folder(s.root)}${whenText(s.when)}. ${s.waiting ? "Waiting for its turn" : s.on ? `Next: ${at(s.next)}` : "Off"}`, [button("Run now", () => call("runSchedule", s.id)), button("Delete", () => call("removeSchedule", s.id))], on);
      }),
    );
    box("background").checked = background;
    $("clearRuns").hidden = !runs.length;
    const open = new Set([...document.querySelectorAll<HTMLDetailsElement>("#runList details[open]")].map((d) => d.dataset.id));
    $("runList").replaceChildren(
      ...(runs.length ? [] : [el("p", "hint", "Nothing has run yet.")]),
      ...runs.map((r) => {
        const d = el("details") as HTMLDetailsElement;
        d.dataset.id = r.id;
        d.open = open.has(r.id);
        const s = el("summary");
        const state = { ok: "Done", failed: "Failed", stopped: "Stopped", running: "Running" }[r.state];
        s.append(el("strong", r.state, state), el("span", "", r.what), el("small", "", `${folder(r.root)}${at(r.start)}${r.end ? `, ${formatDuration(r.end - r.start)}` : ""}`));
        d.append(s, el("pre", "", r.output || "Nothing was printed."));
        if (r.state === "running") d.append(button("Stop", () => call("stopRun")));
        return d;
      }),
    );
  }

  $("scheduleDays").append(
    ...WEEK.map((d) => {
      const l = el("label", "check");
      const b = el("input") as HTMLInputElement;
      b.type = "checkbox";
      b.value = String(d);
      l.append(b, DAYS[d]);
      return l;
    }),
  );
  const shape = () => {
    const web = box("scheduleKind").value === "web";
    $("scheduleWhat").hidden = web;
    $("scheduleWeb").hidden = !web;
    const when = box("scheduleWhen").value;
    $("scheduleDays").hidden = when !== "days";
    $("scheduleEvery").hidden = when !== "every";
    $("scheduleAt").hidden = when === "every";
  };
  $("scheduleKind").onchange = $("scheduleWhen").onchange = shape;
  $<HTMLFormElement>("scheduleForm").onsubmit = (e) => {
    e.preventDefault();
    const when = box("scheduleWhen").value;
    const days = when === "work" ? [1, 2, 3, 4, 5] : when === "days" ? [...document.querySelectorAll<HTMLInputElement>("#scheduleDays input:checked")].map((b) => Number(b.value)) : [0, 1, 2, 3, 4, 5, 6];
    const kind = box("scheduleKind").value;
    attempt(async () => {
      await call("putSchedule", { kind, what: kind === "web" ? box("scheduleWeb").value : box("scheduleWhat").value, when: when === "every" ? { every: Number(box("scheduleMinutes").value) } : { time: box("scheduleTime").value, days } });
      box("scheduleWhat").value = "";
    });
  };
  $<HTMLFormElement>("attemptForm").onsubmit = (e) => {
    e.preventDefault();
    attempt(async () => {
      await call("attemptAdd", box("attemptWhat").value);
      box("attemptWhat").value = "";
    });
  };
  $<HTMLFormElement>("saveWeb").onsubmit = (e) => {
    e.preventDefault();
    const name = box("webName").value.trim();
    attempt(async () => {
      if (view?.web.tasks.some((t) => t.name === name) && !confirm(`Replace the web task ${name}?`)) return;
      $("webAbout").textContent = "Saving. The model writes and tests the part that makes your files.";
      $<HTMLButtonElement>("saveWebButton").disabled = true;
      await call("saveWeb", name);
      box("webName").value = "";
      toast(`Saved the web task ${name}.`);
    });
  };
  $("signIns").onchange = () => attempt(() => call("changeProject", { signIns: box("signIns").checked }));
  $("openSignIn").onclick = () => {
    attempt(() => call("openSignIn").then(() => toast("Sign in in the Chrome window, then close it.")));
  };
  $("forgetSignIns").onclick = () => {
    if (confirm("Delete all sign-ins that Chrome keeps for this project?")) attempt(() => call("forgetSignIns"));
  };
  $("background").onchange = () => attempt(() => call("background", box("background").checked));
  $("clearRuns").onclick = () => {
    attempt(() => call("clearRuns"));
  };
  $("closeTasks").onclick = close;

  return {
    hide: close,
    show() {
      opened();
      $("tasks").hidden = false;
      shape();
      attempt(async () => {});
    },
    /** Something ran or changed. */
    changed() {
      clearTimeout(timer);
      timer = window.setTimeout(() => void refresh().catch(() => {}), 150);
    },
  };
}
