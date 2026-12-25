import { createHash } from "node:crypto";
import { createReadStream, existsSync, mkdirSync, renameSync, rmSync, statSync } from "node:fs";
import { open, statfs } from "node:fs/promises";
import { basename, join } from "node:path";
import { assertReachable } from "./services.ts";

const HUB = "https://huggingface.co";
export type FoundModel = { id: string; downloads: number; likes: number; updated: string };
export type ModelFile = { name: string; size: number; parts: { path: string; size: number; sha256: string }[] };
export type Download = { name: string; done: number; total: number; perSecond: number; state: "running" | "checking" | "done" | "stopped" | "failed"; error: string };

async function get(url: string): Promise<any> {
  assertReachable(url);
  let res: Response;
  try {
    res = await fetch(url, { signal: AbortSignal.timeout(20_000) });
  } catch {
    throw new Error("Could not reach huggingface.co. Check your connection.");
  }
  if (!res.ok) throw new Error(res.status === 401 || res.status === 403 ? "This model needs a Hugging Face account that accepted its terms. Download it in your browser instead." : `huggingface.co answered with error ${res.status}.`);
  return res.json();
}

export async function searchModels(query: string, hub = HUB): Promise<FoundModel[]> {
  const list = await get(`${hub}/api/models?${new URLSearchParams({ search: query, filter: "gguf", sort: "downloads", limit: "30" })}`);
  return list.filter((m: any) => !m.gated && !m.private).map((m: any) => ({ id: String(m.id), downloads: Number(m.downloads) || 0, likes: Number(m.likes) || 0, updated: String(m.lastModified ?? m.createdAt ?? "") }));
}

/** The versions of a model that can be downloaded. Large ones come in several parts. */
export async function modelFiles(id: string, hub = HUB): Promise<ModelFile[]> {
  if (!/^[\w.-]+\/[\w.-]+$/.test(id)) throw new Error("This is not a model name. Example: unsloth/Qwen3-Coder-30B-A3B-Instruct-GGUF");
  const out = new Map<string, ModelFile>();
  for (const f of await get(`${hub}/api/models/${id}/tree/main?recursive=true`)) {
    // Files for images and speculative decoding do not work on their own.
    if (f.type !== "file" || !f.path.endsWith(".gguf") || /mmproj|imatrix|draft/i.test(basename(f.path)) || !f.lfs?.oid) continue;
    const name = basename(f.path).replace(/-\d{5}-of-\d{5}(?=\.gguf$)/, "");
    const key = f.path.replace(/-\d{5}-of-\d{5}(?=\.gguf$)/, "");
    const file = out.get(key) ?? { name, size: 0, parts: [] };
    file.parts.push({ path: f.path, size: f.size, sha256: f.lfs.oid });
    file.size += f.size;
    out.set(key, file);
  }
  for (const f of out.values()) f.parts.sort((a, b) => a.path.localeCompare(b.path));
  return [...out.values()].sort((a, b) => a.size - b.size);
}

/** Downloads every part, checks it, and only then gives the files their final names. An interrupted download continues later. */
export async function downloadModel(id: string, file: ModelFile, dir: string, signal: AbortSignal, onProgress: (d: Download) => void, hub = HUB): Promise<string> {
  const state: Download = { name: file.name, done: 0, total: file.size, perSecond: 0, state: "running", error: "" };
  const targets = file.parts.map((p) => ({ ...p, final: join(dir, basename(p.path)), partial: join(dir, `${basename(p.path)}.${p.sha256.slice(0, 8)}.partial`) }));
  let told = 0;
  const tell = (force = false) => {
    if (!force && Date.now() - told < 300) return;
    told = Date.now();
    onProgress({ ...state });
  };
  try {
    mkdirSync(dir, { recursive: true });
    if (targets.some((t) => existsSync(t.final))) throw new Error(`${file.name} is already in ${dir}.`);
    const have = targets.reduce((n, t) => n + (existsSync(t.partial) ? statSync(t.partial).size : 0), 0);
    const disk = await statfs(dir);
    if (disk.bavail * disk.bsize < file.size - have + 2e9) throw new Error(`There is not enough free disk space. This needs ${((file.size - have) / 1e9).toFixed(1)} GB plus some room.`);
    for (const t of targets) {
      const hash = createHash("sha256");
      let at = existsSync(t.partial) ? statSync(t.partial).size : 0;
      if (at > t.size) {
        rmSync(t.partial);
        at = 0;
      }
      if (at) {
        state.state = "checking";
        tell(true);
        for await (const chunk of createReadStream(t.partial, { signal })) hash.update(chunk);
        state.state = "running";
      }
      state.done += at;
      const started = Date.now();
      const from = at;
      for (let tries = 0; at < t.size; ) {
        const before = at;
        try {
          const url = `${hub}/${id}/resolve/main/${t.path.split("/").map(encodeURIComponent).join("/")}`;
          assertReachable(url);
          const res = await fetch(url, { headers: at ? { Range: `bytes=${at}-` } : {}, signal });
          if (!res.ok || (at && res.status !== 206) || !res.body) throw new Error(`huggingface.co answered with error ${res.status}.`);
          const out = await open(t.partial, "a", 0o644);
          try {
            for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
              signal.throwIfAborted();
              if (at + chunk.length > t.size) throw new Error("The file is larger than announced.");
              await out.write(chunk);
              hash.update(chunk);
              at += chunk.length;
              state.done += chunk.length;
              state.perSecond = (at - from) / Math.max(1, (Date.now() - started) / 1000);
              tell();
            }
          } finally {
            await out.close();
          }
          if (at < t.size) throw new Error("The connection was closed early.");
        } catch (e) {
          signal.throwIfAborted();
          if (at > before) tries = 0;
          if (++tries >= 5) throw e;
          await new Promise((r) => setTimeout(r, tries * 1000));
        }
      }
      if (hash.digest("hex") !== t.sha256) {
        rmSync(t.partial);
        throw new Error("The downloaded file was damaged and has been removed. Try again.");
      }
    }
    for (const t of targets) renameSync(t.partial, t.final);
    state.state = "done";
  } catch (e) {
    state.state = signal.aborted ? "stopped" : "failed";
    state.error = signal.aborted ? "" : (e as Error).message;
  }
  tell(true);
  return state.state === "done" ? targets[0].final : "";
}
