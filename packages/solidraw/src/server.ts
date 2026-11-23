import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import path from "node:path";
import { createServer, type InlineConfig, type ViteDevServer } from "vite";
import solidraw from "vite-plugin-solidraw";
import { projectSolidPlugin, resolveProjectSolid } from "./project-solid.js";

/**
 * Vite's dep cache stays out of the project so `node_modules` is not filled with editor packages.
 * A `cacheVariant` gets its own directory: several servers for the same root
 * (editor, one-shot export, export daemon) then never run optimizer writers on
 * one cache. The editor's unnamed directory is unchanged.
 */
export function viteCacheDir(projectRoot: string, cacheVariant?: string): string {
  const id = createHash("sha1").update(path.resolve(projectRoot)).digest("hex").slice(0, 16);
  const suffix = cacheVariant === undefined ? "" : `-${cacheVariant.replace(/[^a-zA-Z0-9._-]/g, "-")}`;
  return path.join(tmpdir(), "solidraw-vite", `${id}${suffix}`);
}

export type ProjectServerBase = {
  inline: InlineConfig;
  solidDir: string;
  cacheDir: string;
};

/**
 * Inline Vite config shared by the editor (`open`) and export servers: the
 * project root, its solid-js install, a private dep cache, and an fs guard
 * that admits all three.
 */
export function projectServerBase(root: string, cacheVariant?: string): ProjectServerBase {
  const solidDir = resolveProjectSolid(root);
  const cacheDir = viteCacheDir(root, cacheVariant);
  return {
    inline: {
      configFile: false,
      root,
      cacheDir,
      clearScreen: false,
      resolve: { dedupe: ["solid-js"] },
      server: { fs: { allow: [root, cacheDir, solidDir] } },
    },
    solidDir,
    cacheDir,
  };
}

export type StartOptions = {
  dir: string;
  port?: number;
  host?: string | true;
  open?: boolean;
};

export async function startServer(options: StartOptions): Promise<ViteDevServer> {
  const root = path.resolve(options.dir);
  const base = projectServerBase(root);
  const port = options.port ?? 5173;
  const inline: InlineConfig = {
    ...base.inline,
    plugins: [projectSolidPlugin(root), solidraw()],
    server: {
      ...base.inline.server,
      port,
      strictPort: options.port !== undefined,
      host: options.host,
      open: options.open ?? false,
    },
  };
  const server = await createServer(inline);
  await server.listen();
  server.printUrls();
  server.config.logger.info(`  solid-js  ${base.solidDir}`);
  server.bindCLIShortcuts({ print: true });
  return server;
}
