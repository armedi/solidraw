/**
 * Bundle `src/index.ts` and its only runtime dependency, `@clack/prompts`,
 * into one ESM file. The published package declares no runtime
 * `dependencies`, so anything left external would fail to resolve in a
 * consumer install.
 *
 * `platform: "node"` keeps Node builtins external, which is what we want; the
 * metafile check below fails the build if anything else stays external. The
 * `createRequire` banner gives esbuild's ESM output a real `require`: a bundled
 * CommonJS dependency's `require("…")` becomes a `__require` shim that throws
 * "Dynamic require of … is not supported" unless `require` exists at runtime.
 * Today's graph is pure ESM, so the banner is a safeguard, not a necessity.
 */
import { rmSync } from "node:fs";
import { builtinModules } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const here = path.dirname(fileURLToPath(import.meta.url));
rmSync(path.join(here, "dist"), { recursive: true, force: true });

const result = await build({
  absWorkingDir: here,
  entryPoints: ["src/index.ts"],
  outfile: "dist/index.js",
  bundle: true,
  platform: "node",
  format: "esm",
  target: "es2022",
  metafile: true,
  logLevel: "warning",
  banner: {
    js: [
      'import { createRequire as __createSolidrawRequire } from "node:module";',
      "const require = __createSolidrawRequire(import.meta.url);",
    ].join("\n"),
  },
});

// Standalone only if everything still imported is a Node builtin.
const builtins = new Set(builtinModules);
const leaked = Object.values(result.metafile.outputs)
  .flatMap((output) => output.imports)
  .filter((entry) => entry.external && !entry.path.startsWith("node:") && !builtins.has(entry.path))
  .map((entry) => entry.path);
if (leaked.length > 0) {
  throw new Error(`create-solidraw build: non-builtin imports left external: ${[...new Set(leaked)].join(", ")}`);
}

console.log("built packages/create-solidraw");
