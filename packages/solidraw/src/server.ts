import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createServer, type InlineConfig, type ViteDevServer } from "vite";
import solidraw, { listExportPages } from "vite-plugin-solidraw";
import { ExportSelectionError, resolvePageSelector, type PageInfo } from "./export-plan.js";
import { projectSolidPlugin, resolveProjectSolid } from "./project-solid.js";
import { assertScratchpadInitialized } from "./scratch.js";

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

/**
 * The project root with symlinks resolved. Vite resolves module ids to real
 * paths, so a symlinked root (macOS `/var` -> `/private/var`) would otherwise
 * fall outside `server.fs.allow` and every module would answer 403.
 */
export function resolveProjectRoot(dir: string): string {
  const root = path.resolve(dir);
  try {
    return realpathSync(root);
  } catch {
    return root;
  }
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
  /** Page selector shown first; resolved with the export command's semantics. */
  page?: string;
  /** The target is the global scratchpad; fail fast when it was never initialized. */
  scratch?: boolean;
};

export async function startServer(options: StartOptions): Promise<ViteDevServer> {
  const root = resolveProjectRoot(options.dir);
  if (options.scratch === true) assertScratchpadInitialized(root);

  // Resolve the page before Vite exists: a bad selector must fail fast with the
  // same message `export --page` uses, not after a server has been started.
  let resolvedPage: PageInfo | undefined;
  if (options.page !== undefined) {
    const pages: PageInfo[] = listExportPages(root).map((page, index) => ({ ...page, index }));
    if (pages.length === 0) throw new ExportSelectionError("no-pages", "no pages found in the project");
    resolvedPage = resolvePageSelector(options.page, pages);
  }

  const base = projectServerBase(root);
  const port = options.port ?? 5173;
  const pageUrl = resolvedPage === undefined ? undefined : `/?page=${encodeURIComponent(resolvedPage.slug)}`;
  const inline: InlineConfig = {
    ...base.inline,
    plugins: [projectSolidPlugin(root), solidraw({ initialPage: resolvedPage?.modulePath })],
    server: {
      ...base.inline.server,
      port,
      strictPort: options.port !== undefined,
      host: options.host,
      open: options.open === true && pageUrl !== undefined ? pageUrl : (options.open ?? false),
    },
  };
  const server = await createServer(inline);
  await server.listen();
  server.printUrls();
  server.config.logger.info(`  solid-js  ${base.solidDir}`);
  if (resolvedPage !== undefined) {
    const where = pageUrl === undefined ? "" : ` at ${pageUrl}`;
    server.config.logger.info(`  solidraw  page ${JSON.stringify(resolvedPage.name)} (${resolvedPage.slug})${where}`);
  }
  server.bindCLIShortcuts({ print: true });
  return server;
}
