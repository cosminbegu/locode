import { existsSync } from "node:fs";
import { join } from "node:path";

const RUNNERS: Record<string, string> = {
  js: "node", mjs: "node", cjs: "node", ts: "node", mts: "node", cts: "node",
  rb: "ruby", php: "php", pl: "perl", lua: "lua", go: "go run", java: "java", swift: "swift", r: "Rscript", dart: "dart run",
  sh: "bash", bash: "bash", zsh: "zsh", fish: "fish",
};

/** The shell command that runs a file from the project folder, or null if this kind of file cannot be run. */
export function runCommand(root: string, path: string, platform: NodeJS.Platform = process.platform): string | null {
  const windows = platform === "win32";
  const quote = (s: string) => (/^[\w./-]+$/.test(s) && !s.startsWith("-") ? s : windows ? `'${s.replaceAll("'", "''")}'` : `'${s.replaceAll("'", `'\\''`)}'`);
  // The prefix stops a name such as "-x.py" from being read as an option.
  const file = quote(`./${path}`);
  const ext = path.split("/").pop()!.match(/\.(\w+)$/)?.[1].toLowerCase() ?? "";
  if (ext === "py") {
    const own = [".venv", "venv"].map((d) => (windows ? `${d}/Scripts/python.exe` : `${d}/bin/python`)).find((p) => existsSync(join(root, p)));
    return `${own ? `./${own}` : windows ? "python" : "python3"} ${file}`;
  }
  if (ext === "rs" && existsSync(join(root, "Cargo.toml"))) return "cargo run";
  if (windows && ["ps1", "bat", "cmd"].includes(ext)) return `& ${file}`;
  return Object.hasOwn(RUNNERS, ext) ? `${RUNNERS[ext]} ${file}` : null;
}
