import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

/** Proposes a quick command that finds mistakes in this kind of project. */
export function suggestCheck(root: string): string {
  const has = (f: string) => existsSync(join(root, f));
  try {
    const { scripts = {} } = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
    for (const s of ["typecheck", "type-check", "check", "lint"]) if (scripts[s]) return `npm run -s ${s}`;
  } catch {}
  if (has("tsconfig.json") && has("node_modules/typescript")) return "npx --no-install tsc --noEmit";
  if (has("Cargo.toml")) return "cargo check -q";
  if (has("go.mod")) return "go vet ./...";
  try {
    // Plain syntax errors are already reported after each edit, so only real checkers are worth running.
    const settings = readFileSync(join(root, "pyproject.toml"), "utf8");
    if (/^\[tool\.ruff/m.test(settings)) return "ruff check .";
    if (/^\[tool\.mypy/m.test(settings)) return "mypy .";
  } catch {}
  if (has("ruff.toml")) return "ruff check .";
  return "";
}
