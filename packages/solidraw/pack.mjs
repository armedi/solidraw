/**
 * Pack `solidraw` and its workspace plugin into tarballs that install outside
 * the monorepo. `workspace:*` is rewritten to a `file:` dependency on the
 * plugin tarball, so a consumer install of the CLI tarball pulls the plugin
 * from the second tarball instead of a workspace link.
 *
 * `pnpm pack` keeps the whole pack on the pnpm side: it is byte-deterministic,
 * and with `--config.ignore-scripts` it does not run `prepack`. It does not
 * touch `~/.npm` either, which `npm pack` does (one `_cacache` entry per run).
 *
 * Does not rebuild: `pnpm build` must have produced dist/ already. Rebuilding
 * here would wipe the plugin dist out from under a running dev server.
 *
 * Usage: node packages/solidraw/pack.mjs <outDir>
 * Prints SOLIDRAW_TGZ=<path> on the last line.
 */
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const pluginDir = path.resolve(here, "../vite-plugin-solidraw");
const outDir = path.resolve(process.argv[2] ?? path.join(tmpdir(), "solidraw-pack"));
mkdirSync(outDir, { recursive: true });

for (const file of [
  path.join(pluginDir, "dist/index.js"),
  path.join(pluginDir, "dist/client.js"),
  path.join(pluginDir, "dist/export-client.js"),
  path.join(pluginDir, "dist/renderer.js"),
  path.join(here, "dist/cli.js"),
  path.join(here, "dist/init.js"),
  path.join(here, "jsx.d.ts"),
  path.join(here, "SKILL.md"),
  path.join(here, "template/package.json"),
  path.join(here, "template/tsconfig.json"),
  path.join(here, "template/solidraw-env.d.ts"),
  path.join(here, "template/_gitignore"),
  path.join(here, "template/pages/index.tsx"),
]) {
  if (!existsSync(file)) {
    throw new Error(`solidraw pack: missing ${file}. Run pnpm build first, and keep template/ intact.`);
  }
}

// execFileSync, not execSync: a shell would expand `$` and backticks that can
// appear in a temp path.
execFileSync("pnpm", ["pack", "--config.ignore-scripts=true", "--pack-destination", outDir], {
  cwd: pluginDir,
  stdio: "inherit",
});

const pluginPkg = JSON.parse(readFileSync(path.join(pluginDir, "package.json"), "utf8"));
const pluginTgz = path.join(outDir, `${pluginPkg.name}-${pluginPkg.version}.tgz`);
if (!existsSync(pluginTgz)) throw new Error(`solidraw pack: plugin tarball not found at ${pluginTgz}`);

const stage = mkdtempSync(path.join(tmpdir(), "solidraw-stage-"));
try {
  cpSync(path.join(here, "bin"), path.join(stage, "bin"), { recursive: true });
  cpSync(path.join(here, "dist"), path.join(stage, "dist"), { recursive: true });
  cpSync(path.join(here, "jsx.d.ts"), path.join(stage, "jsx.d.ts"));
  cpSync(path.join(here, "SKILL.md"), path.join(stage, "SKILL.md"));
  cpSync(path.join(here, "template"), path.join(stage, "template"), { recursive: true });
  const pkg = JSON.parse(readFileSync(path.join(here, "package.json"), "utf8"));
  pkg.dependencies = {
    ...pkg.dependencies,
    "vite-plugin-solidraw": `file:${pluginTgz}`,
  };
  delete pkg.scripts;
  delete pkg.devDependencies;
  writeFileSync(path.join(stage, "package.json"), JSON.stringify(pkg, null, 2) + "\n");
  // `--dir` (not `cwd`) keeps pnpm's version resolution anchored in the repo,
  // whose `packageManager` pins it. The stage directory has no such field, so
  // a cwd there would let pnpm pick a different version for the second pack.
  execFileSync("pnpm", ["--dir", stage, "pack", "--config.ignore-scripts=true", "--pack-destination", outDir], {
    cwd: here,
    stdio: "inherit",
  });
} finally {
  rmSync(stage, { recursive: true, force: true });
}

const cliPkg = JSON.parse(readFileSync(path.join(here, "package.json"), "utf8"));
const cliTgz = path.join(outDir, `${cliPkg.name}-${cliPkg.version}.tgz`);
if (!existsSync(cliTgz)) throw new Error(`solidraw pack: CLI tarball not found at ${cliTgz}`);
console.log(`SOLIDRAW_TGZ=${cliTgz}`);
