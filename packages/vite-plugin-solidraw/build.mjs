// Builds the plugin (Node), the Solid→tldraw renderer and the prebuilt React
// editor UI. The UI is compiled with React's automatic JSX runtime here, so the
// user's Vite pipeline only ever compiles *their* JSX (with Solid).
import { build, context } from "esbuild";
import { rmSync } from "node:fs";
import { execSync } from "node:child_process";

const watch = process.argv.includes("--watch");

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
  execSync("tsc -p tsconfig.build.json", { stdio: "inherit" });
  console.log("built dist/");
}

async function buildWatch() {
  rmSync("dist", { recursive: true, force: true });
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
  await Promise.all([ctxIndex.watch(), ctxRenderer.watch(), ctxClient.watch()]);
  console.log("watching dist/ (esbuild)…");
}

if (watch) {
  await buildWatch();
} else {
  await buildOnce();
}
