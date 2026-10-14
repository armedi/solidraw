// Builds the plugin (Node), the Solid→tldraw renderer and the prebuilt React
// editor UI. The UI is compiled with React's automatic JSX runtime here, so the
// user's Vite pipeline only ever compiles *their* JSX (with Solid).
import { build } from "esbuild";
import { rmSync } from "node:fs";
import { execSync } from "node:child_process";

rmSync("dist", { recursive: true, force: true });
const common = { bundle: true, format: "esm", packages: "external", sourcemap: true, logLevel: "warning", target: "es2022" };

await build({ ...common, entryPoints: ["src/index.ts"], outfile: "dist/index.js", platform: "node" });
await build({ ...common, entryPoints: ["src/renderer/index.ts"], outfile: "dist/renderer.js", platform: "browser" });
await build({
  ...common,
  entryPoints: { client: "src/client/index.tsx" },
  outdir: "dist",
  platform: "browser",
  jsx: "automatic",
  jsxImportSource: "react",
  // `vite-plugin-solidraw/renderer` stays external so the UI and the user's
  // compiled scene share one renderer module instance.
});
execSync("tsc -p tsconfig.build.json", { stdio: "inherit" });
console.log("built dist/");
