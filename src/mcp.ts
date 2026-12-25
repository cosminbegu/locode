import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { SSEClientTransport } from "@modelcontextprotocol/sdk/client/sse.js";
import { getDefaultEnvironment, StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { ToolListChangedNotificationSchema } from "@modelcontextprotocol/sdk/types.js";
import type { ToolSpec } from "./llm.ts";

/** The same shape Claude and other apps use under "mcpServers". */
export type ServerConfig = { type?: string; command?: string; args?: string[]; env?: Record<string, string>; cwd?: string; url?: string; headers?: Record<string, string> };
export type ServerEntry = { id: string; name: string; source: string; config: ServerConfig; enabled: boolean; vars?: Record<string, string>; cwd: string; /** The one that comes with locode: short descriptions, and it closes its browser before it ends. */ builtin?: boolean };
export type ServerInfo = { id: string; name: string; source: string; target: string; enabled: boolean; state: "off" | "starting" | "ready" | "failed"; error: string; tools: string[]; tokens: number };

type Live = { entry: ServerEntry; key: string; state: ServerInfo["state"]; error: string; client: Client | null; pid: number | null; tools: { spec: ToolSpec; name: string }[] };

export function parseServers(json: unknown): Record<string, ServerConfig> {
  const all = (json as any)?.mcpServers ?? json;
  if (!all || typeof all !== "object" || Array.isArray(all)) throw new Error("Expected an object with mcpServers.");
  const out: Record<string, ServerConfig> = {};
  for (const [name, c] of Object.entries<any>(all)) {
    if (typeof c?.command !== "string" && typeof c?.url !== "string") throw new Error(`${name} has neither a command nor a url.`);
    out[name] = c;
  }
  return out;
}

/** Splits a typed command into words, honouring quotes. */
export function splitCommand(line: string): string[] {
  return [...line.matchAll(/(?:"([^"]*)"|'([^']*)'|([^\s"']+))+/g)].map((m) => m[0].replace(/"([^"]*)"|'([^']*)'/g, "$1$2"));
}

function expand(value: string, vars: Record<string, string | undefined>): string {
  return value.replace(/\$\{(\w+)(?::-([^}]*))?\}/g, (_, name, fallback) => {
    const v = vars[name] ?? fallback;
    if (v === undefined) throw new Error(`The environment variable ${name} is not set.`);
    return v;
  });
}

/** Long manuals fill the context of a small model, so only the first paragraph and the plain types are kept. */
function brief(name: string, about: string, parameters: Record<string, any>): ToolSpec {
  const properties = Object.fromEntries(
    Object.entries<any>(parameters.properties ?? {}).map(([k, p]) => {
      const { default: usual, title: _, anyOf, ...rest } = p;
      const kinds = anyOf?.filter((x: any) => x.type !== "null");
      return [k, { ...(kinds?.length === 1 ? kinds[0] : kinds ? { anyOf: kinds } : rest), ...(usual === undefined || usual === null ? {} : { default: usual }) }];
    }),
  );
  return { name, description: about.trim().split(/\n\s*\n/)[0].replace(/\s+/g, " ").slice(0, 240), parameters: { type: "object", properties, required: parameters.required ?? [] } };
}

/** Ends a program and what it started. */
function endAll(pid: number) {
  try {
    if (process.platform === "win32") return void execFileSync("taskkill", ["/pid", String(pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
    let children: number[] = [];
    try {
      children = execFileSync("pgrep", ["-P", String(pid)], { encoding: "utf8" }).trim().split("\n").map(Number).filter(Boolean);
    } catch {}
    for (const p of [pid, ...children]) process.kill(p, "SIGKILL");
  } catch {}
}

export class McpHub {
  private live = new Map<string, Live>();
  private changed: () => void;
  private closed = false;

  constructor(changed: () => void) {
    this.changed = changed;
  }

  /** Starts, stops or restarts servers so that they match the list. */
  sync(entries: ServerEntry[]) {
    if (this.closed) return;
    const wanted = new Set(entries.map((e) => e.id));
    for (const [id, l] of this.live)
      if (!wanted.has(id)) {
        this.live.delete(id);
        this.stop(l);
      }
    for (const entry of entries) {
      const key = JSON.stringify([entry.config, entry.enabled, entry.vars]);
      const old = this.live.get(entry.id);
      if (old?.key === key) continue;
      if (old) this.stop(old);
      this.begin(entry, key);
    }
    this.changed();
  }

  restart(id: string) {
    const l = this.live.get(id);
    if (!l) return;
    this.stop(l);
    this.begin(l.entry, l.key);
    this.changed();
  }

  /** For a server that no longer answers. */
  async revive(id: string) {
    const pid = this.live.get(id)?.pid;
    if (pid) endAll(pid);
    this.restart(id);
    for (let i = 0; i < 300 && this.live.get(id)?.state === "starting"; i++) await new Promise((r) => setTimeout(r, 100));
  }

  private begin(entry: ServerEntry, key: string) {
    const l: Live = { entry, key, state: entry.enabled ? "starting" : "off", error: "", client: null, pid: null, tools: [] };
    this.live.set(entry.id, l);
    if (entry.enabled) void this.connect(l);
  }

  private stop(l: Live) {
    const { client, pid } = l;
    l.client = null;
    l.tools = [];
    l.state = "off";
    void client?.close().catch(() => {});
    // Ending its input lets it close Chrome first. Stopping it at once would leave Chrome behind.
    if (pid && !l.entry.builtin)
      try {
        process.kill(pid);
      } catch {}
  }

  private async connect(l: Live) {
    const { config: c, vars, cwd } = l.entry;
    const current = () => this.live.get(l.entry.id) === l && l.state !== "off" && !this.closed;
    let stderr = "";
    const client = new Client({ name: "locode", version: "1" });
    l.client = client;
    try {
      const x = (s: string) => expand(s, { ...process.env, ...vars });
      const each = (r: Record<string, string> = {}) => Object.fromEntries(Object.entries(r).map(([k, v]) => [k, x(String(v))]));
      let transport: StdioClientTransport | SSEClientTransport | StreamableHTTPClientTransport;
      if (c.url) {
        const url = new URL(x(c.url));
        if (!/^https?:$/.test(url.protocol)) throw new Error("Only http and https addresses are supported.");
        const options = { requestInit: { headers: each(c.headers) } };
        transport = c.type === "sse" ? new SSEClientTransport(url, options) : new StreamableHTTPClientTransport(url, options);
      } else {
        transport = new StdioClientTransport({ command: x(c.command!), args: (c.args ?? []).map((a) => x(String(a))), env: { ...getDefaultEnvironment(), ...vars, ...each(c.env) }, cwd: c.cwd ? x(c.cwd) : cwd, stderr: "pipe" });
        transport.stderr?.on("data", (d) => (stderr = (stderr + d).slice(-600)));
      }
      client.onclose = () => {
        if (!current() || l.state === "failed") return;
        l.state = "failed";
        l.error = `The server stopped. ${stderr.trim()}`.trim();
        l.tools = [];
        this.changed();
      };
      // The first start of an npx server downloads it, which can take a while.
      const connecting = client.connect(transport as any, { timeout: 120_000 });
      if (transport instanceof StdioClientTransport) l.pid = transport.pid;
      await connecting;
      if (transport instanceof StdioClientTransport) l.pid = transport.pid;
      if (!current()) return this.stop(l);
      client.setNotificationHandler(ToolListChangedNotificationSchema, async () => {
        await this.readTools(l, client).catch(() => {});
        this.changed();
      });
      await this.readTools(l, client);
      if (!current()) return;
      l.state = "ready";
    } catch (e) {
      if (!current()) return;
      l.state = "failed";
      const message = (e as Error).message;
      l.error = /unauthori[sz]ed|\b401\b/i.test(`${(e as Error).name} ${message}`)
        ? "This server needs a sign-in. locode cannot open sign-in pages yet, so add an access token as a header if the service offers one."
        : [message, stderr.trim()].filter(Boolean).join("\n");
      l.tools = [];
      void client.close().catch(() => {});
    }
    this.changed();
  }

  private async readTools(l: Live, client: Client) {
    const found: Live["tools"] = [];
    let cursor: string | undefined;
    do {
      const page = await client.listTools(cursor ? { cursor } : undefined, { timeout: 30_000 });
      for (const t of page.tools) {
        const { $schema: _, ...parameters } = t.inputSchema as Record<string, any>;
        found.push({ name: t.name, spec: l.entry.builtin ? brief(this.toolName(l, t.name), t.description ?? "", parameters) : { name: this.toolName(l, t.name), description: (t.description ?? "").slice(0, 1000), parameters: { properties: {}, ...parameters } } });
      }
      cursor = page.nextCursor;
    } while (cursor && found.length < 500);
    l.tools = found;
  }

  private toolName(l: Live, tool: string): string {
    const clean = (s: string) => s.replace(/[^\w-]/g, "_");
    const twin = [...this.live.values()].some((o) => o !== l && clean(o.entry.name) === clean(l.entry.name));
    const full = `mcp__${clean(l.entry.name)}${twin ? `_${createHash("sha256").update(l.entry.id).digest("hex").slice(0, 4)}` : ""}__${clean(tool)}`;
    return full.length <= 64 ? full : `${full.slice(0, 55)}_${createHash("sha256").update(full).digest("hex").slice(0, 8)}`;
  }

  specs(): ToolSpec[] {
    return [...this.live.values()].flatMap((l) => l.tools.map((t) => t.spec));
  }

  /** The full name of a tool, as the model calls it. */
  named(id: string, tool: string): string {
    return this.live.get(id)?.tools.find((t) => t.name === tool)?.spec.name ?? "";
  }

  find(specName: string): { server: string; tool: string; id: string } | null {
    for (const l of this.live.values()) {
      const t = l.tools.find((x) => x.spec.name === specName);
      if (t) return { server: l.entry.name, tool: t.name, id: l.entry.id };
    }
    return null;
  }

  async call(specName: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<string> {
    const at = this.find(specName);
    const client = at && this.live.get(at.id)?.client;
    if (!client) throw new Error("This MCP server is not connected.");
    const r: any = await client.callTool({ name: at.tool, arguments: args }, undefined, { signal, timeout: 300_000, resetTimeoutOnProgress: true });
    const text = (r.content ?? [])
      .map((c: any) => (c.type === "text" ? c.text : c.type === "resource" ? (c.resource.text ?? `[file ${c.resource.uri}]`) : c.type === "resource_link" ? `[link ${c.uri}]` : `[${c.type} not shown]`))
      .join("\n");
    const out = text || (r.structuredContent ? JSON.stringify(r.structuredContent) : "(no output)");
    if (r.isError) throw new Error(out);
    return out;
  }

  info(): ServerInfo[] {
    return [...this.live.values()].map((l) => ({
      id: l.entry.id,
      name: l.entry.name,
      source: l.entry.source,
      target: l.entry.config.url ?? [l.entry.config.command, ...(l.entry.config.args ?? [])].join(" "),
      enabled: l.entry.enabled,
      state: l.state,
      error: l.error,
      tools: l.tools.map((t) => t.name),
      tokens: Math.round(JSON.stringify(l.tools.map((t) => t.spec)).length / 3.5),
    }));
  }

  close() {
    this.closed = true;
    for (const l of this.live.values()) this.stop(l);
    this.live.clear();
  }
}
