import { chmodSync, copyFileSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { build } from "esbuild";

rmSync("dist", { recursive: true, force: true });
mkdirSync("dist/ui", { recursive: true });
const monaco = "node_modules/monaco-editor/esm/vs";
const common = { bundle: true, minify: true, logLevel: "warning", define: { __VERSION__: JSON.stringify(JSON.parse(readFileSync("package.json", "utf8")).version) } };
await Promise.all([
  build({ ...common, entryPoints: ["gui/main.ts"], outfile: "dist/main.mjs", platform: "node", format: "esm", target: "node24", external: ["electron", "node-pty"], banner: { js: 'import { createRequire as makeRequire } from "node:module"; const require = makeRequire(import.meta.url);' } }),
  build({ ...common, entryPoints: ["gui/preload.ts"], outfile: "dist/preload.cjs", platform: "node", format: "cjs", external: ["electron"] }),
  build({
    ...common,
    entryPoints: {
      app: "gui/app.ts",
      "editor.worker": `${monaco}/editor/editor.worker.js`,
      "ts.worker": `${monaco}/language/typescript/ts.worker.js`,
      "json.worker": `${monaco}/language/json/json.worker.js`,
      "css.worker": `${monaco}/language/css/css.worker.js`,
      "html.worker": `${monaco}/language/html/html.worker.js`,
    },
    outdir: "dist/ui",
    format: "iife",
    loader: { ".ttf": "file" },
  }),
]);
// The package ships this helper without the permission macOS needs to start it.
for (const cpu of ["arm64", "x64"]) chmodSync(`node_modules/node-pty/prebuilds/darwin-${cpu}/spawn-helper`, 0o755);
copyFileSync("gui/index.html", "dist/ui/index.html");
// app.js pulls in Monaco's stylesheet as app.css, so ours is appended to it.
const { appendFileSync } = await import("node:fs");
appendFileSync("dist/ui/app.css", readFileSync("gui/app.css"));
