import type { CompareRun } from "../src/compare.ts";
import { formatDuration } from "../src/format.ts";
import type { ModelChoice } from "../src/session.ts";

type Tools = { call<T = any>(name: string, ...args: unknown[]): Promise<T>; toast(text: string): void; markdown(text: string): HTMLElement[]; opened(): void };

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
function el(tag: string, cls = "", text = ""): HTMLElement {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text) e.textContent = text;
  return e;
}

export const scoreText = (s?: { best: number; runs: number }) => (s ? `best in ${s.best} of ${s.runs}` : "");

/** The page that sends one prompt to several models and shows the answers side by side. */
export function createCompare({ call, toast, markdown, opened }: Tools) {
  let models: ModelChoice[] = [];
  let chosen = new Set<string>();
  let active = false;
  let cards = new Map<string, { root: HTMLElement; draw(r: CompareRun, judged: string): void }>();
  const attempt = (work: Promise<unknown>) => void work.catch((e) => toast(e.message));

  function drawModels() {
    $("compareModels").replaceChildren(
      ...(models.length ? [] : [el("p", "hint", "No models were found.")]),
      ...models.map((m) => {
        const row = el("label", "item");
        const box = el("input") as HTMLInputElement;
        box.type = "checkbox";
        box.checked = chosen.has(m.id);
        box.disabled = active || (!box.checked && chosen.size >= 4);
        box.onchange = () => {
          if (box.checked) chosen.add(m.id);
          else chosen.delete(m.id);
          drawModels();
          attempt(warn());
        };
        const about = el("div", "about");
        about.append(el("strong", "", m.label), el("small", m.online ? "starting" : "", [m.online ? `${m.detail}: the prompt is sent to this company` : m.detail, scoreText(m.score)].filter(Boolean).join(" · ")));
        row.append(box, about);
        return row;
      }),
    );
    drawButton();
  }

  function drawButton() {
    const b = $<HTMLButtonElement>("compareStart");
    b.textContent = active ? "Stop" : "Compare";
    b.classList.toggle("primary", !active);
    b.disabled = !active && (chosen.size < 2 || !$<HTMLTextAreaElement>("comparePrompt").value.trim());
    $<HTMLInputElement>("compareRead").disabled = $<HTMLTextAreaElement>("comparePrompt").disabled = active;
  }

  async function warn() {
    const ids = [...chosen];
    const { need, total } = await call<{ need: number; total: number }>("memoryNeeded", ids);
    if (ids.join() !== [...chosen].join()) return;
    $("compareMemory").hidden = need <= total;
    $("compareMemory").textContent = `This may need about ${need} GB of memory and your computer has ${total} GB. It could become very slow. Choose a smaller model, or stop the one that is running.`;
  }

  function card(id: string) {
    const root = el("article", "card");
    const title = el("h3");
    const facts = el("small");
    const body = el("div", "answer");
    const actions = el("div", "actions");
    const best = el("button", "", "Best answer") as HTMLButtonElement;
    best.onclick = () => attempt(call("judge", id));
    const use = el("button", "", "Use this model") as HTMLButtonElement;
    use.onclick = () => {
      hide();
      attempt(call("useModel", id));
    };
    actions.append(best, use);
    root.append(title, facts, body, actions);
    let finished = "";
    return {
      root,
      draw(r: CompareRun, judged: string) {
        title.textContent = r.label;
        root.classList.toggle("best", judged === id);
        const seconds = (ms: number) => `${(ms / 1000).toFixed(1)} s`;
        facts.className = r.state === "failed" ? "failed" : r.state === "done" ? "" : "starting";
        facts.textContent = {
          waiting: "Waiting for its turn",
          loading: "Loading…",
          running: r.text ? "Answering…" : r.activity || "Working…",
          stopped: "Stopped",
          failed: "Failed",
          done: [
            `answered in ${r.totalMs < 10_000 ? seconds(r.totalMs) : formatDuration(r.totalMs)}`,
            r.speed ? `${r.speed.toFixed(0)} tokens/s` : "",
            r.lookups ? `${r.lookups} ${r.lookups === 1 ? "lookup" : "lookups"}` : "",
            r.loadMs > 1000 ? `loaded in ${seconds(r.loadMs)}` : "",
            r.instructions ? `instructions: ${r.instructions}` : "",
          ].filter(Boolean).join(" · "),
        }[r.state];
        // Formatting waits for the end, because redoing it for every word would be slow.
        if (r.state === "done") {
          if (finished !== r.text) body.replaceChildren(...markdown(r.text));
          finished = r.text;
        } else {
          finished = "";
          body.replaceChildren(...(r.text ? [el("p", "plain", r.text)] : []), ...(r.error ? [el("p", "error", r.error)] : []));
        }
        actions.hidden = active;
        best.hidden = r.state !== "done" || (!!judged && judged !== id);
        best.disabled = !!judged;
        best.textContent = judged === id ? "✓ Best answer" : "Best answer";
        use.hidden = r.state !== "done";
      },
    };
  }

  function update(runs: CompareRun[], running: boolean, judged: string) {
    const ended = active && !running;
    active = running;
    if (runs.some((r) => !cards.has(r.id)) || cards.size !== runs.length) {
      cards = new Map(runs.map((r) => [r.id, card(r.id)]));
      $("compareResults").replaceChildren(...[...cards.values()].map((c) => c.root));
    }
    for (const r of runs) cards.get(r.id)!.draw(r, judged);
    if (ended || judged) attempt(load());
    drawModels();
  }

  async function load() {
    const next = await call<ModelChoice[]>("models");
    // A model that was running can be gone, and the other way round.
    models = next;
    chosen = new Set([...chosen].filter((id) => next.some((m) => m.id === id)));
    drawModels();
  }

  $("comparePrompt").oninput = drawButton;
  $("compareStart").onclick = () => {
    if (active) return attempt(call("stop"));
    // Results appear in the order of the list.
    const ids = models.filter((m) => chosen.has(m.id)).map((m) => m.id);
    attempt(call("compare", ids, $<HTMLTextAreaElement>("comparePrompt").value, $<HTMLInputElement>("compareRead").checked));
  };

  async function show() {
    opened();
    $("compare").hidden = false;
    $("comparePrompt").focus();
    await load();
    if (!chosen.size) {
      const now = models.find((m) => m.active);
      if (now) chosen.add(now.id);
      drawModels();
    }
    await warn();
  }
  function hide() {
    $("compare").hidden = true;
  }
  $("closeCompare").onclick = hide;
  $("compare").onkeydown = (e) => void (e.key === "Escape" && hide());

  return {
    show: () => attempt(show()),
    update,
    hide,
    reset() {
      hide();
      chosen.clear();
      update([], false, "");
    },
  };
}
