// Does one task in its own process, for schedules and parallel work: job.mjs run|web "what" folder
import { realpathSync } from "node:fs";
import { printed, runSavedTask, runTask } from "./unattended.ts";

// Electron runs this file as plain Node. Programs started from here must not inherit that.
delete process.env.ELECTRON_RUN_AS_NODE;
const [kind, what, folder] = process.argv.slice(2);
const onStop = (stop: () => void) => process.on("SIGINT", stop).on("SIGTERM", stop).on("disconnect", stop);
const print = (l: string) => console.log(l);
const go = kind === "web" ? runSavedTask : runTask;
const code = await go(realpathSync(folder), what, print, onStop).catch((e) => (console.error((e as Error).message), 1));
await printed();
process.exit(code);
