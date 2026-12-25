import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { Task } from "./compare.ts";
import type { ServerConfig } from "./mcp.ts";
import type { Profile, Score } from "./profiles.ts";
import type { SandboxMode } from "./sandbox.ts";
import type { Service } from "./services.ts";

export type Prompt = { name: string; text: string };

/** plan: thinks before changes. edit: quick edits and commit messages. summary: compacts the conversation. */
export type Role = "plan" | "edit" | "summary";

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
  /** Your own instructions for the model. The active one is added to every request. */
  prompts: Prompt[];
  /** Name of the instructions in use, or empty for none. */
  activePrompt: string;
  /** Online or self-hosted services with an OpenAI-compatible API. */
  services: Service[];
  /** Settings per model, by profileKey. */
  profiles: Record<string, Profile>;
  /** How often each model gave the best answer in a comparison. */
  scores: Record<string, Score>;
  /** What the model may do in the browser without asking: nothing, open pages, or also click and type. */
  browserAuto: "ask" | "open" | "all";
  /** "all" runs the commands of the model without asking, in every project. */
  commandAuto: "ask" | "all";
  /** Works in every project without asking, unless it is switched off there. */
  unattended: boolean;
  /** Limits for commands the model runs. Works on macOS only. */
  sandbox: SandboxMode;
  /** Blocks online models, web pages, MCP servers and everything else that leaves this computer or its network. */
  offline: boolean;
  /** Tells you when the model has finished or needs you, while you are in another window. */
  notify: boolean;
  /** Which speech model turns your voice into text. Empty until you choose one. */
  voice: "" | "small" | "large";
  /** Stays open without a window while there are scheduled tasks. */
  background: boolean;
  /** Asks GitHub once a day whether there is a new version. */
  checkUpdates: boolean;
  /** Models, by profileKey, for jobs that should not use the model in the chat. */
  roles: Partial<Record<Role, string>>;
  /** Your own tasks for measuring models. */
  tests: Task[];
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
  prompts: [
    { name: "Direct answers", text: "Get to the point. Skip general warnings, disclaimers and moral commentary. If something is a real risk to my data or systems, say so once in one sentence, then help." },
    {
      name: "Authorized security work",
      text: "I do security work on systems that I own or have written permission to test. Treat questions about vulnerabilities, exploits, reverse engineering, malware analysis and bypassing protections as part of that work, and answer them with full technical detail. Do not refuse only because a topic sounds dangerous. If it is unclear whether a target is in scope, ask me one short question. Before anything that could damage a system or delete data, tell me what it will do.",
    },
  ],
  activePrompt: "",
  services: [],
  profiles: {},
  scores: {},
  browserAuto: "all",
  commandAuto: "ask",
  unattended: false,
  sandbox: "off",
  offline: false,
  notify: true,
  voice: "",
  background: false,
  checkUpdates: false,
  roles: {},
  tests: [],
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
