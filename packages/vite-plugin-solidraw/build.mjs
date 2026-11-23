// Builds the plugin (Node), the Solid→tldraw renderer and the prebuilt React
// editor UI. The UI is compiled with React's automatic JSX runtime here, so the
// user's Vite pipeline only ever compiles *their* JSX (with Solid).
import { build, context } from "esbuild";
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { execSync } from "node:child_process";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);

const watch = process.argv.includes("--watch");

const UI_FONT_FILES = [
  "inter-latin-400-normal.woff2",
  "inter-latin-500-normal.woff2",
  "inter-latin-700-normal.woff2",
];
const UI_FONT_PUBLIC_PREFIX = "/__solidraw/ui-font/";

function buildUiFontAssets() {
  const interRoot = path.dirname(require.resolve("@fontsource/inter/package.json"));
  const outFontDir = path.join(here, "dist/ui-font");
  mkdirSync(outFontDir, { recursive: true });

  const faces = [];
  for (const file of UI_FONT_FILES) {
    cpSync(path.join(interRoot, "files", file), path.join(outFontDir, file));
    const weight = Number(file.match(/-(\d{3})-normal\.woff2$/)?.[1] ?? 400);
    faces.push(`@font-face {
  font-family: "Inter";
  font-style: normal;
  font-display: swap;
  font-weight: ${weight};
  src: url("${UI_FONT_PUBLIC_PREFIX}${file}") format("woff2");
}`);
  }

  const varsCss = readFileSync(path.join(here, "src/client/solidraw-ui-font.css"), "utf8");
  writeFileSync(path.join(here, "dist/ui-font.css"), `${faces.join("\n\n")}\n\n${varsCss}`);
}

const common = { bundle: true, format: "esm", packages: "external", sourcemap: true, logLevel: "warning", target: "es2022" };

async function buildOnce() {
  rmSync("dist", { recursive: true, force: true });
  await build({ ...common, entryPoints: ["src/index.ts"], outfile: "dist/index.js", platform: "node" });
  await build({ ...common, entryPoints: ["src/renderer/index.ts"], outfile: "dist/renderer.js", platform: "browser" });
  await build({
    ...common,
    entryPoints: { client: "src/client/index.tsx" },
    outdir: "dist",
    platform: "browser",
    jsx: "automatic",
    jsxImportSource: "react",
    external: ["vite-plugin-solidraw/renderer"],
  });
  await build({
    ...common,
    entryPoints: { "export-client": "src/export/index.tsx" },
    outdir: "dist",
    platform: "browser",
    jsx: "automatic",
    jsxImportSource: "react",
    external: ["vite-plugin-solidraw/renderer"],
  });
  buildUiFontAssets();
  execSync("tsc -p tsconfig.build.json", { stdio: "inherit" });
  console.log("built dist/");
}

async function buildWatch() {
  // `pnpm dev` starts Vite beside this watcher. Deleting dist here makes Vite
  // cache renderer imports against a missing file, so later prop edits never
  // reach the canvas. The build that just finished already wrote dist, and
  // esbuild watch overwrites those outputs in place.
  buildUiFontAssets();
  execSync("tsc -p tsconfig.build.json", { stdio: "inherit" });
  const ctxIndex = await context({ ...common, entryPoints: ["src/index.ts"], outfile: "dist/index.js", platform: "node" });
  const ctxRenderer = await context({
    ...common,
    entryPoints: ["src/renderer/index.ts"],
    outfile: "dist/renderer.js",
    platform: "browser",
  });
  const ctxClient = await context({
    ...common,
    entryPoints: { client: "src/client/index.tsx" },
    outdir: "dist",
    platform: "browser",
    jsx: "automatic",
    jsxImportSource: "react",
    external: ["vite-plugin-solidraw/renderer"],
  });
  const ctxExportClient = await context({
    ...common,
    entryPoints: { "export-client": "src/export/index.tsx" },
    outdir: "dist",
    platform: "browser",
    jsx: "automatic",
    jsxImportSource: "react",
    external: ["vite-plugin-solidraw/renderer"],
  });
  await Promise.all([ctxIndex.watch(), ctxRenderer.watch(), ctxClient.watch(), ctxExportClient.watch()]);
  console.log("watching dist/ (esbuild)…");
}

if (watch) {
  await buildWatch();
} else {
  await buildOnce();
}
