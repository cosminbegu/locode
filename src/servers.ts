import { type ChildProcess, spawn } from "node:child_process";
import { closeSync, existsSync, openSync, readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";
import { cacheDir, type Config } from "./config.ts";
import { type Backend, type FimTarget, healthy, probe } from "./llm.ts";

export type Gguf = { path: string; name: string; gb: number };

export function findGgufs(dirs: string[]): Gguf[] {
  const out = new Map<string, Gguf>();
  for (const dir of dirs) {
    let names: string[] = [];
    try {
      names = readdirSync(dir);
    } catch {}
    for (const n of names) {
      if (!n.endsWith(".gguf") || /mmproj|embed/i.test(n)) continue;
      const part = n.match(/-(\d{5})-of-(\d{5})\.gguf$/);
      if (part && part[1] !== "00001") continue;
      const siblings = part ? names.filter((s) => s.startsWith(n.slice(0, part.index!)) && s.endsWith(`-of-${part[2]}.gguf`)) : [n];
      const bytes = siblings.reduce((sum, s) => sum + statSync(join(dir, s)).size, 0);
      out.set(n, { path: join(dir, n), name: n.replace(/(-00001-of-\d+)?\.gguf$/, ""), gb: bytes / 1e9 });
    }
  }
  return [...out.values()].sort((a, b) => a.name.localeCompare(b.name));
}

export class Servers {
  cfg: Config;
  private owned = new Map<string, ChildProcess>();

  constructor(cfg: Config) {
    this.cfg = cfg;
  }

  binary(): string | null {
    if (this.cfg.llamaServer) return existsSync(this.cfg.llamaServer) ? this.cfg.llamaServer : null;
    const exe = process.platform === "win32" ? "llama-server.exe" : "llama-server";
    const candidates = [...(process.env.PATH ?? "").split(delimiter), "/opt/homebrew/bin", "/usr/local/bin"].map((d) => join(d, exe));
    const base = join(homedir(), "llama.cpp");
    candidates.push(join(base, "build", "bin", exe), join(base, "build", "bin", "Release", exe), join(base, exe));
    try {
      const builds = readdirSync(base).sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
      for (const d of builds) candidates.push(join(base, d, exe));
    } catch {}
    return candidates.find((c) => existsSync(c)) ?? null;
  }

  async backends(): Promise<Backend[]> {
    const all = (await Promise.all(this.cfg.chatUrls.map((u) => probe(u)))).flat();
    const want = this.cfg.chatModel;
    return want ? all.sort((a, b) => Number(b.model === want || b.label === want) - Number(a.model === want || a.label === want)) : all;
  }

  private async launch(key: string, args: string[], url: string, waitMs: number, onProgress?: (line: string) => void, signal?: AbortSignal): Promise<void> {
    const bin = this.binary();
    if (!bin) throw new Error("llama-server was not found. Set llamaServer in the config file.");
    const log = join(cacheDir(), `${key}.log`);
    const fd = openSync(log, "w", 0o600);
    const child = spawn(bin, [...args, "--host", "127.0.0.1", "--port", new URL(url).port], { stdio: ["ignore", fd, fd], windowsHide: true });
    closeSync(fd);
    let exited = false;
    child.on("error", () => (exited = true));
    child.on("exit", () => {
      exited = true;
      if (this.owned.get(key) === child) this.owned.delete(key);
    });
    this.owned.set(key, child);
    const until = Date.now() + waitMs;
    while (Date.now() < until) {
      if (signal?.aborted) {
        child.kill();
        throw new Error("Stopped.");
      }
      if (exited) throw new Error(`The ${key} model server stopped while starting. See ${log}`);
      if (await healthy(url)) return;
      if (onProgress) onProgress(readFileSync(log, "utf8").slice(-400).split(/[\r\n]/).filter((l) => l.trim()).pop() ?? "");
      await new Promise((r) => setTimeout(r, 250));
    }
    child.kill();
    throw new Error(`The ${key} model server did not become ready. See ${log}`);
  }

  /** Helpers start only from already downloaded models unless download is set. */
  async helper(which: "autocomplete" | "embedding", download = false, onProgress?: (line: string) => void, signal?: AbortSignal): Promise<FimTarget | null> {
    const url = which === "autocomplete" ? this.cfg.fimUrl : this.cfg.embedUrl;
    const ollamaModel = which === "autocomplete" ? this.cfg.ollamaFimModel : this.cfg.ollamaEmbedModel;
    if (ollamaModel) {
      const url = this.cfg.chatUrls.find((u) => u.endsWith(":11434")) ?? "http://127.0.0.1:11434";
      return { kind: "ollama", url, model: ollamaModel };
    }
    if (await healthy(url)) return { kind: "llama", url };
    if (!this.cfg.startHelpers) return null;
    const args = [which === "autocomplete" ? "--fim-qwen-3b-default" : "--embd-gemma-default"];
    if (!download) args.push("--offline");
    try {
      await this.launch(which, args, url, download ? 3_600_000 : 60_000, onProgress, signal);
      return { kind: "llama", url };
    } catch (e) {
      if (download) throw e;
      return null;
    }
  }

  /** Starts a model for one comparison, next to whatever else is running. */
  async startTemporary(model: Gguf, context: number, signal: AbortSignal): Promise<{ backend: Backend; release(): Promise<void> }> {
    const url = "http://127.0.0.1:8184";
    if (await healthy(url)) throw new Error("Port 8184 is already used by another model server.");
    const release = async () => {
      const child = this.owned.get("compare");
      if (!child) return;
      const gone = new Promise((r) => child.once("exit", r));
      child.kill();
      // The memory must be free again before the next model loads.
      await Promise.race([gone, new Promise((r) => setTimeout(r, 15_000).unref())]);
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    };
    try {
      await this.launch("compare", ["-m", model.path, "--alias", model.name, "-c", String(context), "-np", "1"], url, 300_000, undefined, signal);
      const [backend] = await probe(url);
      if (!backend) throw new Error("The model server started but did not answer.");
      return { backend, release };
    } catch (e) {
      await release();
      throw e;
    }
  }

  async startChat(model: Gguf, signal?: AbortSignal): Promise<Backend> {
    const url = "http://127.0.0.1:8183";
    const mine = this.owned.get("chat");
    if (mine) {
      const gone = new Promise((r) => mine.once("exit", r));
      mine.kill();
      await gone;
    } else if (await healthy(url)) throw new Error("Port 8183 is already used by another model server.");
    await this.launch("chat", ["-m", model.path, "--alias", model.name, "-c", String(this.cfg.contextLimit), "-np", "1"], url, 300_000, undefined, signal);
    const [backend] = await probe(url);
    if (!backend) throw new Error("The model server started but did not answer.");
    return backend;
  }

  stop() {
    for (const c of this.owned.values()) c.kill();
    this.owned.clear();
  }
}
