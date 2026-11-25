import { existsSync, statSync } from "node:fs";
import path from "node:path";
import type { Plugin } from "vite";

export function missingSolidMessage(projectRoot: string): string {
  return [
    `solidraw: could not find solid-js in ${projectRoot}`,
    "",
    "solid-js is the only dependency a SoliDraw project needs. Install it, then run solidraw again:",
    "",
    "  npm install solid-js",
    "",
  ].join("\n");
}

/**
 * Directory of the project's `solid-js` package.
 * Walks `node_modules` from `projectRoot` upward (so a hoisted install counts)
 * and ignores `NODE_PATH`, which would otherwise hide a missing dependency.
 */
export function resolveProjectSolid(projectRoot: string): string {
  const root = path.resolve(projectRoot);
  if (!existsSync(root) || !statSync(root).isDirectory()) {
    throw new Error(`solidraw: not a directory: ${root}`);
  }
  let dir = root;
  for (let i = 0; i < 32; i++) {
    const pkg = path.join(dir, "node_modules", "solid-js", "package.json");
    if (existsSync(pkg)) return path.dirname(pkg);
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  throw new Error(missingSolidMessage(root));
}

/**
 * Force every `solid-js` import (user components and the universal renderer)
 * through Vite's resolver starting at the project, so a copy next to the CLI
 * cannot become a second runtime.
 */
function isSolidId(id: string): boolean {
  const bare = id.includes(">") ? id.slice(id.lastIndexOf(">") + 1).trim() : id;
  return bare === "solid-js" || bare.startsWith("solid-js/");
}

/**
 * Ids the Solid 2 Vite plugin puts in `optimizeDeps.include` although they are
 * installed next to the plugin, not in the project (`@solidjs/web` and its
 * performance tracks, `solid-js/attribution`, `solid-js/refresh`). The
 * optimizer resolves manual includes from the project root, where a SoliDraw
 * project has none of them; they are served as source instead like solid-js.
 */
function isPluginRuntimeId(id: string): boolean {
  const bare = id.includes(">") ? id.slice(id.lastIndexOf(">") + 1).trim() : id;
  return (
    isSolidId(bare) ||
    bare === "@solidjs/signals" ||
    bare.startsWith("@solidjs/signals/") ||
    bare === "@solidjs/web" ||
    bare.startsWith("@solidjs/web/")
  );
}

export function projectSolidPlugin(projectRoot: string): Plugin {
  const fromProject = path.join(path.resolve(projectRoot), "package.json");
  return {
    name: "solidraw:project-solid",
    enforce: "pre",
    // Serve the project's solid-js as source. @solidjs/vite-plugin also lists
    // it (and its own runtime packages) in optimizeDeps.include; an entry that
    // is both included and excluded makes esbuild throw "cannot be marked as
    // external", so drop those includes.
    config() {
      return { optimizeDeps: { exclude: ["solid-js", "@solidjs/signals"] } };
    },
    configResolved(config) {
      const include = config.optimizeDeps.include;
      if (!include?.length) return;
      config.optimizeDeps.include = include.filter((id) => !isPluginRuntimeId(id));
    },
    async resolveId(id, _importer, options) {
      if (!isSolidId(id) || id.includes("\0")) return null;
      const resolved = await this.resolve(id, fromProject, { ...options, skipSelf: true });
      return resolved ?? null;
    },
  };
}
