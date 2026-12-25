/** What the model really did, noted by locode and not by the model. */
export type Done = { tool: string; detail: string; ok: boolean };
export type FileState = "changed" | "same" | "missing";

const NEGATED = /\b(not|no|never|cannot|unable|fail(ed|s)?|without|could|would|should|must|can|may|might|if|when|once|until|to|will|please|need(s|ed)?)\b|n['’]t\b/i;
const WROTE = /\b(created|wrote|written|saved|updated|edited|modified|changed|added|fixed|generated)\b/i;
const FILE = /(?<![\w/:.@~\\-])(?:[\w@.-]+\/)*[\w@-][\w@.-]*\.[A-Za-z]\w{0,7}\b(?!\/|\()/g;
const SITE = /\.(com|org|net|io|dev|ro|eu|co|uk|de|fr|app|ai|test|local)$/i;
const CHECKED = /\b(tests?|build|lint(?:er|ing)?|type[- ]?check(?:s|ing)?|compilation)\b[^.]*?\b(?:pass(?:es|ed|ing)?|succeed(?:s|ed)?|successful(?:ly)?|green|without errors)\b(?!\s+(?:the|a|an|in|to|through|along|by|on|its|this|that|it|arguments?|data|values?)\b)/i;
const CHECKS = /\b(test|tests|pytest|unittest|vitest|jest|mocha|build|lint|eslint|ruff|mypy|tsc|check|make|cargo|go|gradle|mvn|dotnet|xcodebuild)\b/i;
const VISITED = /\b(ordered|placed (?:the|an|your|my) order|submitted|purchased|booked|signed in|logged in|visited|clicked)\b/i;
/** "I created", "Created" at the start, and "has been created" tell what was done now. "Is created" explains how something works. */
const mine = (before: string) => /(?:^[\s\d.)•#>✅✓-]*|\b(?:I|we)(?:['’]ve|\s+have)?(?:\s+(?:\w+ly|also|now|then|just))*\s+|\b(?:has|have) been\s+(?:\w+ly\s+)?|\b(?:was|were)\s+successfully\s+)$/i.test(before);

export const isWeb = (tool: string) => /^browser_|^mcp__Chrome/.test(tool);

/** Statements in the answer that nothing in the record supports. Only clear cases, because a false alarm is worse than none. */
export function doubts(answer: string, done: Done[], fileState: (path: string) => FileState): string[] {
  const out = new Set<string>();
  const text = answer.replace(/<think>[\s\S]*?<\/think>/g, "").replace(/```[\s\S]*?```/g, "");
  for (const raw of text.split(/\n|(?<=[.!?])\s+(?=[A-Z*`-])/)) {
    const line = raw.replace(/[*`"“”]|(?<!\p{L})['’]|['’](?!\p{L})/gu, " ").trim();
    if (!line || line.endsWith("?")) continue;
    const verb = line.match(WROTE);
    if (verb && mine(line.slice(0, verb.index)) && !NEGATED.test(line.slice(0, verb.index))) {
      const files = [...new Set(line.match(FILE) ?? [])].filter((f) => !SITE.test(f) && !/^\d/.test(f));
      const states = files.map((f) => [f, fileState(f)] as const);
      if (states.length && !states.some(([, s]) => s === "changed")) {
        const [file, state] = states.find(([, s]) => s === "missing") ?? states[0];
        out.add(state === "missing" ? `It says that ${file} was ${verb[0].toLowerCase()}, but there is no such file.` : `It says that ${file} was ${verb[0].toLowerCase()}, but this file did not change.`);
      }
    }
    const check = line.match(CHECKED);
    if (check && !/human|captcha/i.test(line) && !NEGATED.test(line.replace(/without errors/gi, ""))) {
      const runs = done.filter((d) => d.tool === "run_command" && CHECKS.test(d.detail));
      if (!runs.length) out.add(`It says that the ${check[1].toLowerCase()} passed, but no such command was run.`);
      else if (!runs.at(-1)!.ok) out.add(`It says that the ${check[1].toLowerCase()} passed, but the last run failed: ${runs.at(-1)!.detail.slice(0, 120)}`);
    }
    const visit = line.match(VISITED);
    if (visit && mine(line.slice(0, visit.index)) && !NEGATED.test(line.slice(0, visit.index)) && !done.some((d) => isWeb(d.tool) && d.ok) && !done.some((d) => d.tool === "run_command" && d.ok)) out.add(`It says "${visit[0]}", but no web page was used.`);
  }
  return [...out].slice(0, 5);
}

const list = (all: string[], most: number) => `${all.slice(0, most).join(", ")}${all.length > most ? ` and ${all.length - most} more` : ""}`;

/** One line for the user, or nothing if the model only read and answered. */
export function summary(done: Done[], changed: string[]): string {
  const commands = done.filter((d) => d.tool === "run_command");
  const failed = commands.filter((d) => !d.ok);
  const sites = [...new Set(done.filter((d) => isWeb(d.tool) && d.ok).flatMap((d) => d.detail.match(/https?:\/\/[^/\s"']+/g) ?? []))].map((s) => s.replace(/^https?:\/\//, ""));
  const web = done.some((d) => isWeb(d.tool) && d.ok);
  const parts = [
    changed.length && `changed ${list(changed, 6)}`,
    commands.length && `ran ${commands.length} ${commands.length === 1 ? "command" : "commands"}${failed.length ? ` (${failed.length} failed)` : ""}`,
    web && (sites.length ? `used ${list(sites, 4)}` : "used the browser"),
  ].filter(Boolean);
  return parts.length ? `Recorded by locode: ${parts.join("; ")}.` : "";
}
