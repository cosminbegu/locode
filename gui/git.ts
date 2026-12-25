import type { Checkpoint } from "../src/checkpoints.ts";
import type { Change, GitView } from "../src/git.ts";

type Tools = {
  call<T = any>(name: string, ...args: unknown[]): Promise<T>;
  toast(text: string): void;
  opened(): void;
  pick(title: string, options: { label: string; detail?: string; run: () => void }[]): void;
  /** Shows two versions of a file in the given element. */
  compare(path: string, before: string, after: string): void;
};

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
function el(tag: string, cls = "", text = ""): HTMLElement {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text) e.textContent = text;
  return e;
}
const when = (t: number) => new Date(t).toLocaleString([], { dateStyle: new Date(t).toDateString() === new Date().toDateString() ? undefined : "medium", timeStyle: "short" });
const count = (n: number, one: string) => `${n} ${one}${n === 1 ? "" : "s"}`;

/** The page with uncommitted changes, commits and checkpoints. */
export function createGit({ call, toast, opened, pick, compare }: Tools) {
  let view: GitView | null = null;
  let points: Checkpoint[] = [];
  /** Files left out of the next commit. New changes are included unless the user says otherwise. */
  const skipped = new Set<string>();
  let shown = "";
  let busy = false;

  async function work(name: string, job: () => Promise<unknown>) {
    if (busy) return;
    busy = true;
    $("gitBusy").textContent = name;
    draw();
    try {
      const said = await job();
      if (typeof said === "string" && said) toast(said);
    } catch (e) {
      toast((e as Error).message);
    }
    busy = false;
    $("gitBusy").textContent = "";
    await refresh();
  }
  const chosen = () => view!.changes.filter((c) => !skipped.has(c.path));

  async function open(c: Change) {
    shown = c.path;
    draw();
    try {
      const v = await call("gitVersions", c);
      if (shown !== c.path) return;
      $("gitDiff").hidden = !!v.note;
      $("gitNote").hidden = !v.note;
      $("gitNote").textContent = v.note ?? "";
      if (!v.note) compare(c.path, v.before, v.after);
    } catch (e) {
      toast((e as Error).message);
    }
  }

  function draw() {
    if (!view) return;
    const v = view;
    $("gitRepo").hidden = !v.repo;
    $("gitNone").hidden = v.repo;
    $("gitBranch").textContent = `${v.branch || "(no branch)"} ▾`;
    const away = [v.ahead ? `${v.ahead} to push` : "", v.behind ? `${v.behind} to pull` : ""].filter(Boolean).join(", ");
    $("gitAway").textContent = v.remote ? away || (v.upstream ? "Up to date with the last known remote state" : "This branch is not on the remote yet") : "No remote repository";
    $<HTMLButtonElement>("gitPull").disabled = busy || !v.upstream;
    $<HTMLButtonElement>("gitPush").disabled = busy || !v.remote || (!!v.upstream && !v.ahead);
    const picked = chosen();
    $("gitChanges").replaceChildren(
      ...(v.changes.length ? [] : [el("p", "hint", "There are no changes since the last commit.")]),
      ...v.changes.slice(0, 500).map((c) => {
        const row = el("div", `change${shown === c.path ? " active" : ""}`);
        const box = el("input") as HTMLInputElement;
        box.type = "checkbox";
        box.checked = !skipped.has(c.path);
        box.setAttribute("aria-label", `Include ${c.path}`);
        box.onchange = () => {
          if (box.checked) skipped.delete(c.path);
          else skipped.add(c.path);
          draw();
        };
        const name = el("button", "name", c.path);
        name.title = c.from ? `${c.from} → ${c.path}` : c.path;
        name.onclick = () => void open(c);
        const undo = el("button", "undo", "Discard");
        undo.onclick = () => {
          if (confirm(`Discard your changes in ${c.path}?\n\nA checkpoint is made first, so you can get them back.`)) void work("Discarding…", () => call("gitDo", "discard", { changes: [c] }));
        };
        row.append(box, name, el("small", c.state, c.state), undo);
        return row;
      }),
    );
    const commit = $<HTMLButtonElement>("gitCommit");
    commit.textContent = picked.length ? `Commit ${count(picked.length, "file")}` : "Commit";
    commit.disabled = busy || !picked.length || !$<HTMLTextAreaElement>("gitMessage").value.trim();
    $<HTMLButtonElement>("gitSuggest").disabled = busy || !picked.length;
    $("gitLog").replaceChildren(...v.log.map((c) => {
      const row = el("div", "past");
      row.append(el("span", "", c.subject), el("small", "", `${c.id} · ${c.author} · ${when(c.when)}`));
      return row;
    }));
  }

  function drawPoints() {
    $("points").replaceChildren(
      ...(points.length ? [] : [el("p", "hint", "The first one is made when you send a request.")]),
      ...points.map((p) => {
        const row = el("div", "past");
        const back = el("button", "", "Go back");
        back.onclick = async () => {
          try {
            const files = await call<string[]>("checkpointDifference", p.id);
            if (!files.length) return toast("The project is already in this state.");
            const list = files.slice(0, 12).join("\n") + (files.length > 12 ? `\n…and ${files.length - 12} more` : "");
            if (confirm(`Go back to ${when(p.when)}?\n\nThis changes ${count(files.length, "file")}:\n${list}\n\nThe present state is saved first, so you can undo this.`)) void work("Going back…", async () => `${count(await call<number>("restoreCheckpoint", p.id), "file")} restored.`);
          } catch (e) {
            toast((e as Error).message);
          }
        };
        row.append(el("span", "", p.label), el("small", "", when(p.when)), back);
        return row;
      }),
    );
  }

  async function refresh() {
    if ($("git").hidden) return;
    try {
      [view, points] = await Promise.all([call<GitView>("gitView"), call<Checkpoint[]>("checkpoints")]);
      for (const p of skipped) if (!view.changes.some((c) => c.path === p)) skipped.delete(p);
      draw();
      drawPoints();
      const now = view.changes.find((c) => c.path === shown);
      if (now) void open(now);
      else {
        shown = "";
        $("gitDiff").hidden = true;
        $("gitNote").hidden = false;
        $("gitNote").textContent = view.changes.length ? "Choose a file to see what changed." : "";
      }
    } catch (e) {
      toast((e as Error).message);
    }
  }

  $("gitMessage").oninput = draw;
  $("gitCommit").onclick = () =>
    void work("Committing…", async () => {
      const said = await call("gitDo", "commit", { message: $<HTMLTextAreaElement>("gitMessage").value, changes: chosen() });
      $<HTMLTextAreaElement>("gitMessage").value = "";
      return said;
    });
  $("gitSuggest").onclick = () => void work("Writing a message…", async () => void ($<HTMLTextAreaElement>("gitMessage").value = await call("commitMessage", chosen())));
  $("gitPull").onclick = () => void work("Pulling…", () => call("gitDo", "pull"));
  $("gitPush").onclick = () => void work("Pushing…", () => call("gitDo", "push"));
  $("gitInit").onclick = () => void work("Creating…", () => call("gitDo", "init"));
  $("gitBranch").onclick = () =>
    pick("Switch to a branch, or type a new name", [...view!.branches.filter((b) => b !== view!.branch).map((b) => ({ label: b, run: () => void work("Switching…", () => call("gitDo", "switch", { branch: b })) })), { label: "New branch…", run: () => $("gitNew").toggleAttribute("hidden", false) }]);
  $("gitNew").onsubmit = (e) => {
    e.preventDefault();
    const name = $<HTMLInputElement>("gitNewName").value.trim();
    if (!name) return;
    $("gitNew").hidden = true;
    $<HTMLInputElement>("gitNewName").value = "";
    void work("Creating…", () => call("gitDo", "branch", { branch: name }));
  };

  const hide = () => void ($("git").hidden = true);
  $("closeGit").onclick = hide;
  $("git").onkeydown = (e) => void (e.key === "Escape" && hide());
  return {
    show() {
      opened();
      $("git").hidden = false;
      $("closeGit").focus();
      void refresh();
    },
    hide,
    changed: () => void (!busy && refresh()),
    reset() {
      hide();
      view = null;
      shown = "";
      skipped.clear();
      $<HTMLTextAreaElement>("gitMessage").value = "";
    },
  };
}
