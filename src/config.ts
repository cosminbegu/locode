import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { ServerConfig } from "./mcp.ts";

export type Config = {
  /** Chat servers to probe, in order. The first that answers is used. */
  chatUrls: string[];
  chatModel?: string;
  fimUrl: string;
  /** Ollama model for autocomplete, used when no llama.cpp helper is running. */
  ollamaFimModel?: string;
  embedUrl: string;
  ollamaEmbedModel?: string;
  llamaServer?: string;
  modelDirs: string[];
  /** Upper bound on tokens sent per request, even if the model allows more. */
  contextLimit: number;
  thinking: boolean;
  autocomplete: boolean;
  startHelpers: boolean;
  headlessBrowser: boolean;
  maxSteps: number;
  /** Summarise the conversation when it nears the context limit. */
  autoCompact: boolean;
  /** Folder that receives a copy of every conversation, such as one Google Drive keeps in sync. */
  backupDir: string;
  mcpServers: Record<string, ServerConfig>;
  /** Names of your own MCP servers that are switched off. */
  disabledMcp: string[];
  disabledPlugins: string[];
};

const defaults: Config = {
  chatUrls: ["http://127.0.0.1:8080", "http://127.0.0.1:8183", "http://127.0.0.1:11434"],
  fimUrl: "http://127.0.0.1:8181",
  embedUrl: "http://127.0.0.1:8182",
  modelDirs: [homedir(), join(homedir(), "models")],
  contextLimit: 65536,
  thinking: true,
  autocomplete: true,
  startHelpers: true,
  headlessBrowser: false,
  maxSteps: 40,
  autoCompact: true,
  backupDir: "",
  mcpServers: {},
  disabledMcp: [],
  disabledPlugins: [],
};

export const configPath = process.env.LOCODE_CONFIG ?? join(homedir(), ".config", "locode", "config.json");

export function loadConfig(): Config {
  if (!existsSync(configPath)) return { ...defaults };
  try {
    return { ...defaults, ...JSON.parse(readFileSync(configPath, "utf8")) };
  } catch (e) {
    throw new Error(`Cannot read ${configPath}: ${(e as Error).message}`);
  }
}

/** Changes only the given settings and leaves everything else in the file as it was. */
export function saveConfig(patch: Partial<Config>) {
  loadConfig();
  const now = existsSync(configPath) ? JSON.parse(readFileSync(configPath, "utf8")) : {};
  mkdirSync(dirname(configPath), { recursive: true });
  // MCP settings can hold access tokens, so only this user may read the file.
  writeFileSync(`${configPath}.partial`, `${JSON.stringify({ ...now, ...patch }, null, 2)}\n`, { mode: 0o600 });
  renameSync(`${configPath}.partial`, configPath);
}

export function cacheDir(root?: string): string {
  const base = process.env.LOCODE_CACHE ?? join(homedir(), ".cache", "locode");
  const dir = root ? join(base, createHash("sha256").update(root).digest("hex").slice(0, 16)) : base;
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}
