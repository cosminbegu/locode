import type { Download } from "../src/downloads.ts";
import { formatDuration, usageText } from "../src/format.ts";
import { scoreText } from "./compare.ts";
import type { Extensions, ModelChoice, SettingsView } from "../src/session.ts";

type Tools = { call<T = any>(name: string, ...args: unknown[]): Promise<T>; toast(text: string): void; pick(title: string, options: { label: string; detail?: string; run: () => void }[]): void; opened(): void; chooseModel(): void; openFile(path: string): void; chooseVoice(): void };

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;

function el(tag: string, cls = "", text = ""): HTMLElement {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text) e.textContent = text;
  return e;
}

/** The settings page. Everything on it takes effect at once, so there is no save button. */
export function createSettings({ call, toast, pick, opened, chooseModel, openFile, chooseVoice }: Tools) {
  let extensions: Extensions = { commands: [], servers: [], plugins: [] };
  let view: SettingsView | null = null;

  const attempt = (work: () => Promise<unknown>) => void work().catch((e) => (toast(e.message), refresh(true)));
  const button = (text: string, run: () => Promise<unknown>, cls = "") => {
    const b = el("button", cls, text) as HTMLButtonElement;
    b.type = "button";
    b.onclick = () => {
      b.disabled = true;
      void run()
        .catch((e) => toast(e.message))
        .finally(() => (b.disabled = false));
    };
    return b;
  };
  const toggle = (on: boolean, label: string, run: (on: boolean) => Promise<unknown>) => {
    const box = el("input") as HTMLInputElement;
    box.type = "checkbox";
    box.checked = on;
    box.setAttribute("aria-label", label);
    box.onchange = () => attempt(() => run(box.checked));
    return box;
  };

  const FIELDS: { id: string; key: keyof SettingsView; list?: boolean }[] = [
    { id: "setContext", key: "contextLimit" },
    { id: "setSteps", key: "maxSteps" },
    { id: "setUrls", key: "chatUrls", list: true },
    { id: "setModels", key: "modelDirs", list: true },
  ];
  const lines = (s: string) => s.split("\n").map((l) => l.trim()).filter(Boolean);
  for (const f of FIELDS)
    $<HTMLInputElement>(f.id).onchange = () => {
      const v = $<HTMLInputElement>(f.id).value;
      attempt(() => call("changeSettings", { [f.key]: f.list ? lines(v) : Number(v) }).then(() => refresh()));
    };
  for (const [id, key] of [["setCompact", "autoCompact"], ["setComplete", "autocomplete"], ["setNotify", "notify"], ["setUpdates", "checkUpdates"]] as const) $(id).onchange = () => attempt(() => call("changeSettings", { [key]: $<HTMLInputElement>(id).checked }));

  const PRESETS: [string, string][] = [
    ["Other", ""],
    ["DeepSeek", "https://api.deepseek.com"],
    ["GLM (Z.ai)", "https://api.z.ai/api/paas/v4"],
    ["GLM Coding Plan (Z.ai)", "https://api.z.ai/api/coding/paas/v4"],
    ["GLM (China)", "https://open.bigmodel.cn/api/paas/v4"],
    ["Kimi (Moonshot)", "https://api.moonshot.ai/v1"],
    ["Mistral", "https://api.mistral.ai/v1"],
    ["OpenAI", "https://api.openai.com/v1"],
    ["OpenRouter", "https://openrouter.ai/api/v1"],
  ];
  $("servicePreset").append(...PRESETS.map(([n]) => el("option", "", n)));
  const field = (id: string) => $<HTMLInputElement>(id);
  $("servicePreset").onchange = () => {
    const [name, url] = PRESETS.find(([n]) => n === field("servicePreset").value)!;
    field("serviceName").value = url && name;
    field("serviceUrl").value = url;
    field(url ? "serviceKey" : "serviceName").focus();
  };
  $("serviceForm").onsubmit = (e) => {
    e.preventDefault();
    attempt(async () => {
      toast("Connecting…");
      const n = await call<number>("addService", {
        name: field("serviceName").value,
        url: field("serviceUrl").value,
        key: field("serviceKey").value,
        models: lines(field("serviceModels").value),
        context: field("serviceContext").value,
        vision: field("serviceVision").checked,
      });
      toast(`Connected. ${n} ${n === 1 ? "model is" : "models are"} available.`);
      $<HTMLFormElement>("serviceForm").reset();
      hide();
      chooseModel();
    });
  };
  function drawServices() {
    $("serviceList").replaceChildren(
      ...view!.services.map((s) => {
        const row = el("div", "item");
        const about = el("div", "about");
        about.append(el("strong", "", s.name), el("small", "", `${s.models.length} ${s.models.length === 1 ? "model" : "models"}${s.hasKey ? " · key saved" : ""}`), el("code", "", s.url));
        about.title = s.models.slice(0, 40).join(", ");
        row.append(
          about,
          button("Edit", async () => {
            field("servicePreset").value = "Other";
            field("serviceName").value = s.name;
            field("serviceUrl").value = s.url;
            field("serviceModels").value = s.models.length <= 10 ? s.models.join("\n") : "";
            field("serviceKey").placeholder = s.hasKey ? "Leave empty to keep the saved key" : "Leave empty if the server needs none";
            field("serviceKey").focus();
          }),
          button("Remove", async () => {
            if (!confirm(`Remove ${s.name} and its saved key?`)) return;
            await call("removeService", s.name);
            await refresh();
          }),
        );
        return row;
      }),
    );
  }

  const change = (patch: Partial<SettingsView>) => attempt(() => call("changeSettings", patch).then(() => refresh(true)));
  const current = () => view?.prompts.find((p) => p.name === view!.activePrompt);
  function drawPrompts() {
    const names = ["", ...view!.prompts.map((p) => p.name)];
    $("promptPick").replaceChildren(
      ...names.map((n) => {
        const o = el("option", "", n || "None") as HTMLOptionElement;
        o.value = n;
        return o;
      }),
    );
    const now = current();
    $<HTMLSelectElement>("promptPick").value = now?.name ?? "";
    $("promptEdit").hidden = !now;
    $<HTMLButtonElement>("promptDelete").disabled = !now;
    if (!now) return;
    $<HTMLInputElement>("promptName").value = now.name;
    $<HTMLTextAreaElement>("promptText").value = now.text;
  }
  $("promptPick").onchange = () => change({ activePrompt: $<HTMLSelectElement>("promptPick").value });
  $("promptNew").onclick = () => {
    let name = "My instructions";
    for (let i = 2; view!.prompts.some((p) => p.name === name); i++) name = `My instructions ${i}`;
    change({ prompts: [...view!.prompts, { name, text: "" }], activePrompt: name });
  };
  $("promptDelete").onclick = () => {
    const now = current();
    if (now && confirm(`Delete the instructions "${now.name}"?`)) change({ prompts: view!.prompts.filter((p) => p !== now), activePrompt: "" });
  };
  // Reads both fields, so moving from one to the other never drops an edit.
  $("promptName").onchange = $("promptText").onchange = () => {
    const now = current();
    if (!now) return;
    const next = { name: $<HTMLInputElement>("promptName").value.trim(), text: $<HTMLTextAreaElement>("promptText").value };
    change({ prompts: view!.prompts.map((p) => (p === now ? next : p)), activePrompt: next.name });
  };

  const project = (id: string, make: () => object) => ($(id).onchange = () => attempt(() => call("changeProject", make()).then(() => refresh())));
  project("setCheckOn", () => ({ checkOn: field("setCheckOn").checked }));
  project("setCheck", () => ({ check: field("setCheck").value }));
  project("setMemory", () => ({ memory: field("setMemory").value }));
  $("voiceChoose").onclick = () => {
    chooseVoice();
  };
  project("setScope", () => ({ scope: field("setScope").value }));
  $("setUnattended").onchange = () => change({ unattended: field("setUnattended").value === "all" });
  $("setCommands").onchange = () => {
    const v = field("setCommands").value;
    attempt(async () => {
      // Asking again must also end what was allowed for this project.
      await call("changeProject", { commands: v === "project" });
      await change({ commandAuto: v === "all" ? "all" : "ask" });
    });
  };
  $("setBrowser").onchange = () => change({ browserAuto: field("setBrowser").value as SettingsView["browserAuto"] });
  $("setSandbox").onchange = () => change({ sandbox: field("setSandbox").value as SettingsView["sandbox"] });
  $("activityReport").onclick = () =>
    attempt(async () => {
      const path = await call<string>("activityReport");
      hide();
      openFile(path);
    });
  function drawProject() {
    const p = view!.project;
    field("setCheckOn").checked = p.checkOn;
    if (document.activeElement !== $("setCheck")) field("setCheck").value = p.check;
    if (document.activeElement !== $("setMemory")) field("setMemory").value = p.memory;
    void call("voiceState").then((v) => ($("voiceNow").textContent = v.ready ? `In use: ${v.size === "large" ? "Large" : "Small"} speech model.` : "Not installed yet."));
    if (document.activeElement !== $("setScope")) field("setScope").value = p.scope;
    $("scopeState").textContent = p.rules ? `${p.rules} ${p.rules === 1 ? "system is" : "systems are"} in scope. locode asks you before a command, page or tool names any other system, or refuses it when working unattended. It cannot see addresses that a script works out by itself.` : "No systems are listed, so locode does not check where commands connect to.";
    field("setUnattended").value = view!.unattended ? "all" : "project";
    field("setBrowser").value = view!.browserAuto;
    field("setCommands").value = view!.commandAuto === "all" ? "all" : view!.project.commands ? "project" : "ask";
    field("setSandbox").value = view!.sandbox;
    $<HTMLSelectElement>("setSandbox").disabled = !view!.sandboxAvailable;
    $("sandboxHint").textContent = view!.sandboxAvailable ? "With limits on, commands also cannot read your SSH, cloud and API keys. Some tools fail because of that, such as git push over SSH. Your own terminal is not limited." : "These limits use a feature of macOS and are not available on this system yet.";
  }

  let known: ModelChoice[] = [];
  let profileKey = "";
  const options = (id: string, list: [string, string][], value: string) => {
    $(id).replaceChildren(
      ...list.map(([v, text]) => {
        const o = el("option", "", text) as HTMLOptionElement;
        o.value = v;
        return o;
      }),
    );
    $<HTMLSelectElement>(id).value = value;
  };
  const ROLES = [["rolePlan", "plan"], ["roleEdit", "edit"], ["roleSummary", "summary"]] as const;
  function drawRoles() {
    // Models that would have to be loaded first cannot take over a job.
    const ready = new Map(known.filter((m) => !m.gb).map((m) => [m.key, `${m.label}${m.online ? ` (online, ${m.key.split("|")[0]})` : ""}`]));
    for (const [id, role] of ROLES) {
      const now = view!.roles[role] ?? "";
      options(id, [["", "The model in the chat"], ...ready, ...(now && !ready.has(now) ? [[now, `${now.slice(now.indexOf("|") + 1)} (not available now)`] as [string, string]] : [])], now);
    }
  }
  for (const [id] of ROLES) $(id).onchange = () => change({ roles: Object.fromEntries(ROLES.map(([i, r]) => [r, field(i).value])) });

  const size = (n: number) => (n >= 1e9 ? `${(n / 1e9).toFixed(1)} GB` : `${Math.ceil(n / 1e6)} MB`);
  async function showVersions(id: string) {
    $("hubState").textContent = "Reading the list of versions…";
    const v = await call<{ files: { name: string; size: number; fits: boolean }[]; dir: string; memory: number }>("modelVersions", id);
    $("hubState").textContent = v.files.length ? `Versions of ${id}. Larger ones are more accurate and slower. Q4_K_M is a good start.` : `${id} has no file that locode can use.`;
    $("hubList").replaceChildren(
      ...v.files.map((f) => {
        const row = el("div", "item");
        const about = el("div", "about");
        about.append(el("strong", "", f.name), el("small", f.fits ? "" : "failed", `${size(f.size)}${f.fits ? "" : ` · too large for the ${v.memory} GB of memory in this computer`}`));
        row.append(
          about,
          button("Download", async () => {
            if (!f.fits && !confirm(`${f.name} probably does not fit in memory. Download it anyway?`)) return;
            // Progress arrives as events, so this must not hold the button.
            attempt(() => call("downloadModel", id, f.name, f.size));
          }),
        );
        return row;
      }),
    );
  }
  $("hubForm").onsubmit = (e) => {
    e.preventDefault();
    const text = field("hubText").value.trim().replace(/^https:\/\/huggingface\.co\//, "");
    if (!text) return;
    $("hubState").textContent = "Searching…";
    $("hubList").replaceChildren();
    call<{ id: string; downloads: number; likes: number }[]>("findModels", text.split("/").slice(0, 2).join("/"))
      .then((found) => {
        $("hubState").textContent = found.length ? "Anyone can publish models there, so prefer well-known names. The most downloaded come first." : "Nothing was found.";
        $("hubList").replaceChildren(
          ...found.map((m) => {
            const row = el("div", "item");
            const about = el("div", "about");
            about.append(el("strong", "", m.id), el("small", "", `${m.downloads.toLocaleString()} downloads · ${m.likes.toLocaleString()} likes`));
            row.append(about, button("Versions", () => showVersions(m.id)));
            return row;
          }),
        );
      })
      .catch((e) => ($("hubState").textContent = e.message));
  };
  $("downloadStop").onclick = () => attempt(() => call("stopDownload"));
  $("checkUpdate").onclick = () =>
    attempt(async () => {
      const u = await call<{ version: string } | null>("checkUpdate");
      if (!u) toast("You have the latest version.");
      else if (confirm(`Version ${u.version} is available. Open the download page?`)) await call("openRelease");
    });

  function drawProfile() {
    const saved = Object.keys(view!.profiles);
    const names = new Map(known.map((m) => [m.key, m.key.startsWith("local|") ? m.label : `${m.label} (${m.key.split("|")[0]})`]));
    // A profile stays reachable while its model is not available.
    for (const k of [view!.current, ...saved]) if (k && !names.has(k)) names.set(k, k.slice(k.indexOf("|") + 1));
    if (!names.has(profileKey)) profileKey = view!.current || [...names.keys()][0] || "";
    options("profileModel", [...names].map(([k, n]) => [k, `${n}${saved.includes(k) ? " ●" : ""}`]), profileKey);
    const p = view!.profiles[profileKey] ?? {};
    // Values carry a prefix, so that "none" and "general setting" stay different.
    options("profilePrompt", [["", "General setting"], ["=", "None"], ...view!.prompts.map((x): [string, string] => [`=${x.name}`, x.name])], p.prompt === undefined ? "" : `=${p.prompt}`);
    field("profileThink").value = p.thinking === undefined ? "" : p.thinking ? "yes" : "no";
    field("profileTemperature").value = String(p.temperature ?? "");
    field("profileContext").value = String(p.context ?? "");
    field("profilePriceIn").value = String(p.price?.in ?? "");
    field("profilePriceOut").value = String(p.price?.out ?? "");
    $("usageList").replaceChildren(
      ...(view!.usage.length ? [] : [el("p", "hint", "Nothing was sent to online models this month.")]),
      ...view!.usage.map(({ key, usage }) => {
        const row = el("div", "item");
        const about = el("div", "about");
        about.append(el("strong", "", key.split("|").reverse().join(" · ")), el("small", "", usageText(usage)));
        row.append(about);
        return row;
      }),
    );
    const score = known.find((m) => m.key === profileKey)?.score;
    $("profileScore").textContent = score ? `In your comparisons: ${scoreText(score)}.` : "";
  }
  $("profileModel").onchange = () => {
    profileKey = field("profileModel").value;
    drawProfile();
  };
  for (const id of ["profilePrompt", "profileThink", "profileTemperature", "profileContext", "profilePriceIn", "profilePriceOut"])
    $(id).onchange = () => {
      const [prompt, think] = [field("profilePrompt").value, field("profileThink").value];
      attempt(() =>
        call("saveProfile", profileKey, {
          ...(prompt ? { prompt: prompt.slice(1) } : {}),
          ...(think ? { thinking: think === "yes" } : {}),
          temperature: field("profileTemperature").value,
          context: field("profileContext").value,
          priceIn: field("profilePriceIn").value,
          priceOut: field("profilePriceOut").value,
        }).then(() => refresh(true)),
      );
    };

  async function refresh(rejected = false) {
    if ($("settings").hidden) return;
    const [settings, chats, models] = await Promise.all([call<SettingsView>("settings"), call<any[]>("conversations"), call<ModelChoice[]>("models")]);
    known = models;
    view = settings;
    for (const f of FIELDS) if (rejected || document.activeElement !== $(f.id)) $<HTMLInputElement>(f.id).value = f.list ? (view[f.key] as string[]).join("\n") : String(view[f.key]);
    $<HTMLInputElement>("setCompact").checked = view.autoCompact;
    $<HTMLInputElement>("setComplete").checked = view.autocomplete;
    $<HTMLInputElement>("setNotify").checked = view.notify;
    $<HTMLInputElement>("setUpdates").checked = view.checkUpdates;
    drawRoles();
    $("modelDir").textContent = view.modelDirs.find((d) => /[\\/]models$/.test(d)) ?? view.modelDirs[0] ?? "";
    if (rejected || !$("promptEdit").contains(document.activeElement)) drawPrompts();
    drawProject();
    drawProfile();
    drawServices();
    drawBackup();
    $("chatFolder").textContent = view.conversationsDir;
    $("chatList").replaceChildren(
      ...(chats.length ? [] : [el("p", "hint", "No conversations yet.")]),
      ...chats.map((c) => {
        const row = el("div", "item");
        const about = el("div", "about");
        about.append(el("strong", "", c.title), el("small", "", `${new Date(c.updated).toLocaleString([], { dateStyle: "medium", timeStyle: "short" })} · ${c.requests} ${c.requests === 1 ? "request" : "requests"}${c.current ? " · open now" : ""}`));
        row.append(
          about,
          button("Open", async () => {
            await call("openConversation", c.id);
            hide();
          }),
          button("Delete", async () => {
            if (!confirm(`Delete "${c.title}" from this project?`)) return;
            await call("deleteConversation", c.id);
            await refresh();
          }),
        );
        return row;
      }),
    );
  }

  function drawBackup() {
    if (!view) return;
    const drive = view.googleDrive[0];
    const inDrive = !!drive && view.backupDir.startsWith(drive);
    $("backupWhere").textContent = view.backupDir ? `Copying to ${view.backupDir}${inDrive ? " (Google Drive)" : ""}` : "Off";
    $("backupActions").replaceChildren(
      ...(drive && !inDrive ? [button("Use Google Drive", () => call("changeSettings", { backupDir: drive }).then(() => refresh()), "primary")] : []),
      button("Choose folder…", () => call("chooseBackup").then(() => refresh())),
      ...(view.backupDir
        ? [
            button("Restore", async () => {
              const n = await call<number>("restoreBackup");
              toast(n ? `Restored ${n} ${n === 1 ? "conversation" : "conversations"}.` : "Everything in the backup is already here.");
              await refresh();
            }),
            button("Turn off", () => call("changeSettings", { backupDir: "" }).then(() => refresh())),
          ]
        : []),
    );
    $("driveHint").hidden = !!drive;
  }

  function drawExtensions() {
    if ($("settings").hidden) return;
    $("serverList").replaceChildren(
      ...(extensions.servers.length ? [] : [el("p", "hint", "No MCP servers yet.")]),
      ...extensions.servers.map((s) => {
        const row = el("div", "item");
        const about = el("div", "about");
        const state = { off: "Off", starting: "Starting…", ready: `${s.tools.length} ${s.tools.length === 1 ? "tool" : "tools"}, about ${s.tokens} tokens of context`, failed: "Failed" }[s.state];
        about.append(el("strong", "", s.name), el("small", s.state, `${state} · from ${s.source}`), el("code", "", s.target));
        if (s.error) about.append(el("pre", "", s.error));
        if (s.tools.length) about.title = s.tools.join(", ");
        row.append(
          toggle(s.enabled, `Use ${s.name}`, async (on) => {
            if (on && s.source !== "locode" && !s.id.startsWith("you:") && !confirm(`${s.name} comes from ${s.source}. Switching it on uses:\n\n${s.target}\n\nOnly continue if you trust it.`)) return drawExtensions();
            await call("switchServer", s.id, on);
          }),
          about,
          ...(s.state === "failed" ? [button("Retry", () => call("restartServer", s.id))] : []),
          ...(s.id.startsWith("you:")
            ? [
                button("Remove", async () => {
                  if (confirm(`Remove ${s.name}? Its settings and any tokens you entered are deleted.`)) await call("removeServer", s.id);
                }),
              ]
            : []),
        );
        return row;
      }),
    );
    $("pluginList").replaceChildren(
      ...(extensions.plugins.length ? [] : [el("p", "hint", "No plugins yet.")]),
      ...extensions.plugins.map((p) => {
        const row = el("div", "item");
        const about = el("div", "about");
        about.append(el("strong", "", `${p.name} ${p.version}`.trim()), el("small", "", p.summary), el("span", "", p.description));
        if (p.problem) about.append(el("pre", "", p.problem));
        row.append(
          toggle(p.enabled, `Use ${p.name}`, (on) => call("switchPlugin", p.name, on)),
          about,
          button("Remove", async () => {
            if (confirm(`Remove the plugin ${p.name}?`)) await call("removePlugin", p.name);
          }),
        );
        return row;
      }),
    );
  }

  $("serverForm").onsubmit = (e) => {
    e.preventDefault();
    const [name, target, extra] = ["serverName", "serverTarget", "serverExtra"].map((id) => $<HTMLInputElement>(id));
    attempt(async () => {
      await call("addServer", name.value.trim(), target.value.trim(), lines(extra.value));
      for (const f of [name, target, extra]) f.value = "";
    });
  };

  async function choosePlugin(source: string) {
    if (!source) return;
    toast("Looking for plugins…");
    const offers = await call<{ name: string; description: string }[]>("findPlugins", source);
    const install = async (name: string) => {
      toast(`Installing ${name}…`);
      await call("installPlugin", source, name);
      $<HTMLInputElement>("pluginSource").value = "";
      toast(`${name} is installed.`);
    };
    pick("Choose a plugin to install", offers.map((o) => ({ label: o.name, detail: o.description.slice(0, 90), run: () => attempt(() => install(o.name)) })));
  }
  $("pluginForm").onsubmit = (e) => {
    e.preventDefault();
    attempt(() => choosePlugin($<HTMLInputElement>("pluginSource").value.trim()));
  };
  $("pluginFolder").onclick = () => attempt(async () => choosePlugin((await call<string>("choosePluginFolder")) ?? ""));

  function show(at = "closeSettings") {
    opened();
    profileKey = "";
    $("settings").hidden = false;
    drawExtensions();
    attempt(() => refresh().then(() => $(at).scrollIntoView({ block: "center" })));
    $(at).focus();
  }
  function hide() {
    $("settings").hidden = true;
  }
  $("closeSettings").onclick = hide;
  $("settings").onkeydown = (e) => void (e.key === "Escape" && hide());

  return {
    show,
    hide,
    update(e: Extensions) {
      extensions = e;
      drawExtensions();
    },
    download(d: Download) {
      $("download").hidden = false;
      $("downloadName").textContent = d.name;
      $<HTMLProgressElement>("downloadBar").value = d.done / d.total;
      $("downloadStop").hidden = d.state !== "running" && d.state !== "checking";
      const left = d.perSecond ? (d.total - d.done) / d.perSecond : 0;
      $("downloadState").className = d.state === "failed" ? "failed" : d.state === "done" ? "ready" : "";
      $("downloadState").textContent = {
        running: `${size(d.done)} of ${size(d.total)}${d.perSecond ? ` · ${size(d.perSecond)} per second · ${formatDuration(left * 1000)} left` : ""}`,
        checking: "Checking the part that is already here…",
        done: "Downloaded and verified. Choose it in the model menu above the chat.",
        stopped: "Stopped. Download it again to continue where it stopped.",
        failed: d.error,
      }[d.state];
      if (d.state === "done") {
        toast(`${d.name} is ready.`);
        void refresh();
      } else if (d.state === "failed") toast(d.error);
    },
    backup: (text: string) => void ($("backupState").textContent = text),
    get commands() {
      return extensions.commands;
    },
  };
}
