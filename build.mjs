import { chmodSync, copyFileSync, cpSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { build } from "esbuild";

rmSync("dist", { recursive: true, force: true });
mkdirSync("dist/ui", { recursive: true });
// Pictures for the file list. Only the ones that can appear are copied.
const theme = JSON.parse(readFileSync("node_modules/material-icon-theme/dist/material-icons.json", "utf8"));
const icons = { names: theme.fileNames, endings: { ...theme.fileExtensions, gguf: "database", safetensors: "database" }, folders: theme.folderNames, opened: theme.folderNamesExpanded };
mkdirSync("dist/ui/icons");
for (const name of new Set(["file", "folder", "folder-open", ...Object.values(icons).flatMap((m) => Object.values(m))])) copyFileSync(join("node_modules/material-icon-theme/dist", theme.iconDefinitions[name].iconPath), `dist/ui/icons/${name}.svg`);
copyFileSync("node_modules/material-icon-theme/LICENSE", "dist/ui/icons/LICENSE");
const monaco = "node_modules/monaco-editor/esm/vs";
const common = { bundle: true, minify: true, logLevel: "warning", define: { __VERSION__: JSON.stringify(JSON.parse(readFileSync("package.json", "utf8")).version), __ICONS__: JSON.stringify(icons) } };
await Promise.all([
  build({ ...common, entryPoints: ["gui/main.ts"], outfile: "dist/main.mjs", platform: "node", format: "esm", target: "node24", external: ["electron", "node-pty"], banner: { js: 'import { createRequire as makeRequire } from "node:module"; const require = makeRequire(import.meta.url);' } }),
  build({ ...common, entryPoints: ["src/job.ts"], outfile: "dist/job.mjs", platform: "node", format: "esm", target: "node24", banner: { js: 'import { createRequire as makeRequire } from "node:module"; const require = makeRequire(import.meta.url);' } }),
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
// Language servers for Python and JavaScript, without their parts that locode does not use.
const serve = (from, to, keep = () => true) => cpSync(`node_modules/${from}`, `dist/servers/${to}`, { recursive: true, filter: (f) => !f.endsWith(".map") && keep(f.replaceAll("\\", "/")) });
serve("pyright", "pyright", (f) => !/\/pyright\/node_modules/.test(f));
serve("typescript-language-server", "typescript-language-server");
serve("typescript5", "typescript5", (f) => !/\/typescript5\/bin|\/lib\/(_?tsc\.js|[a-z]{2}(-[a-z]+)?$)/i.test(f));
// The package ships this helper without the permission macOS needs to start it.
for (const cpu of ["arm64", "x64"]) chmodSync(`node_modules/node-pty/prebuilds/darwin-${cpu}/spawn-helper`, 0o755);
copyFileSync("gui/index.html", "dist/ui/index.html");
// app.js pulls in Monaco's stylesheet as app.css, so ours is appended to it.
const { appendFileSync } = await import("node:fs");
appendFileSync("dist/ui/app.css", readFileSync("gui/app.css"));
