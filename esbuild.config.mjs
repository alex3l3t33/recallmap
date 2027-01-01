import esbuild from "esbuild";
import process from "process";
import { builtinModules } from "node:module";

const builtins = [
  ...builtinModules,
  ...builtinModules.map((name) => `node:${name}`),
];

const production = process.argv[2] === "production";
const context = await esbuild.context({
  entryPoints: ["src/main.ts"],
  bundle: true,
  loader: { ".svg": "dataurl" },
  external: ["obsidian", "electron", "@codemirror/autocomplete", "@codemirror/collab", "@codemirror/commands", "@codemirror/language", "@codemirror/lint", "@codemirror/search", "@codemirror/state", "@codemirror/view", "@lezer/common", "@lezer/highlight", "@lezer/lr", ...builtins],
  format: "cjs",
  target: "es2018",
  logLevel: "info",
  sourcemap: production ? false : "inline",
  treeShaking: true,
  outfile: "main.js",
  minify: production
});
if (production) { await context.rebuild(); process.exit(0); }
await context.watch();
