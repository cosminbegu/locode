import { existsSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { App } from "./app.ts";
import { loadConfig } from "./config.ts";
import { printed, runSavedTask, runTask } from "./unattended.ts";
import { ENTER, InputParser, LEAVE } from "./term.ts";

const args = process.argv.slice(2);
if (args.includes("--help") || args.includes("-h")) {
  console.log("Usage: locode [folder] [--new]\n       locode run \"task\" [folder]\n       locode web \"name\" [folder]\n\n  folder   project to open (default: current folder)\n  --new    start a new conversation instead of continuing the last one\n  run      do one task without asking anything, print what happens, and exit\n  web      repeat a saved web task without a model");
  process.exit(0);
}
const saved = args[0] === "web";
const task = args[0] === "run" || saved ? (args.splice(0, 2)[1] ?? "") : null;
const unknown = args.find((a) => a.startsWith("-") && a !== "--new");
const dir = resolve(args.find((a) => !a.startsWith("-")) ?? ".");
const problem = unknown
  ? `Unknown option ${unknown}. Try --help.`
  : !existsSync(dir) || !statSync(dir).isDirectory()
    ? `${dir} is not a folder.`
    : [homedir(), "/"].includes(realpathSync(dir))
      ? "Open a project folder, not your whole home folder. Example: locode ~/code/my-app"
      : task !== null
        ? task.trim()
          ? ""
          : saved ? "Give the name of the saved web task." : "Say what to do. Example: locode run \"fix the failing test\""
      : !process.stdin.isTTY || !process.stdout.isTTY
        ? "locode needs an interactive terminal."
        : "";
if (problem) {
  console.error(problem);
  process.exit(1);
}

if (task !== null) {
  const code = await (saved ? runSavedTask : runTask)(realpathSync(dir), task, (l) => console.log(l), (stop) => process.on("SIGINT", stop).on("SIGTERM", stop)).catch((e) => (console.error((e as Error).message), 1));
  await printed();
  process.exit(code);
}

let app: App;
let left = false;
const leave = () => {
  if (left) return;
  left = true;
  process.stdin.setRawMode(false);
  process.stdout.write(LEAVE);
};
const abandon = (why: string, code: number) => {
  const saved = app?.rescue() ?? [];
  leave();
  if (why) console.error(why);
  if (saved.length) console.error(`Unsaved edits were kept in:\n${saved.join("\n")}`);
  app?.close();
  process.exit(code);
};

try {
  app = new App(realpathSync(dir), loadConfig(), {
    write: (s) => void process.stdout.write(s),
    exit: (code) => {
      leave();
      process.exit(code);
    },
  });
} catch (e) {
  console.error((e as Error).message);
  process.exit(1);
}

process.on("uncaughtException", (e) => abandon(`locode crashed: ${e.stack ?? e}`, 1));
process.on("unhandledRejection", (e) => abandon(`locode crashed: ${(e as Error)?.stack ?? e}`, 1));
for (const sig of ["SIGTERM", "SIGHUP", "SIGINT"] as const) process.on(sig, () => abandon("", 1));

process.stdin.setRawMode(true);
process.stdin.setEncoding("utf8");
process.stdout.write(ENTER);
const parser = new InputParser((i) => app.handle(i));
process.stdin.on("data", (d) => parser.feed(String(d)));
process.stdout.on("resize", () => app.resize(process.stdout.columns, process.stdout.rows));
app.resize(process.stdout.columns, process.stdout.rows);
await app.start(args.includes("--new"));
