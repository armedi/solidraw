/**
 * vite-plugin-solidraw — visual editing of Solid JSX on a tldraw canvas.
 *
 * The `solidraw` CLI starts Vite with this plugin. `solidraw()` can also be
 * added to a vite.config directly. Either way the dev server serves the
 * SoliDraw editor (React + tldraw, prebuilt into this package), rendering the
 * project's scene through a Solid universal renderer. Canvas edits are written
 * back to the source on disk through middleware; source edits reach the canvas
 * through `server.ws` custom events and are reconciled in place.
 */
import { createHash } from "node:crypto";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { IncomingMessage } from "node:http";
import type { Plugin, ViteDevServer } from "vite";
import solid from "@solidjs/vite-plugin";
import { api, type ApiContext, type ApiMethod } from "./server/api.ts";
import { changeAffectsOpenedScene } from "./server/scene-import-graph.ts";
import { staticImportReachable } from "./server/static-import-graph.ts";
import { computeStructuralIds, jsxTagName } from "./server/ids.ts";
import { layoutSlotFingerprint } from "./server/jsx-structure.ts";
import { parseModule, tagLayoutElements } from "./server/source-tag.ts";
import { patchMetaForSlugRename } from "./server/page-meta.ts";
import { discoverPages, isPagesOrderLocked, readPagesManifest, seedPageEntries, type PageIdPolicy, type PageSpec } from "./server/pages.ts";

export type SolidrawOptions = {
  /** Directory of tldraw pages (root-relative). Default `pages`. */
  pagesDir?: string;
  /** Serve the SoliDraw editor at `/` (default true). */
  serveEditor?: boolean;
  /**
   * `editor` (default) serves the editing UI and its mutating API.
   * `export` serves a read-only export surface and never writes to the project.
   */
  mode?: "editor" | "export";
  /**
   * Root-relative `modulePath` of the page the editor boots into. `solidraw
   * open --page` passes this so `--no-open` visitors of `/` still land there.
   */
  initialPage?: string;
};

const RENDERER_ID = "vite-plugin-solidraw/renderer";
const ENTRY_URL = "/@solidraw/entry";
const ENTRY_ID = "\0solidraw-entry";
const EXPORT_ENTRY_URL = "/@solidraw/export-entry";
const EXPORT_ENTRY_ID = "\0solidraw-export-entry";
const EXPORT_PAGE_PATH = "/__solidraw/export";
const EXPORT_ROOT_ID = "solidraw-export-root";
const PAGES_PUBLIC = "@solidraw/pages";
const PAGES_ID = "\0solidraw-pages";
const API_PREFIX = "/__solidraw/api/";
const UI_FONT_CSS_PATH = "/__solidraw/ui-font.css";
const UI_FONT_CSS_ID = "\0solidraw-ui-font.css";
const UI_FONT_ASSET_PREFIX = "/__solidraw/ui-font/";
const UI_FONT_ASSET_NAMES = new Set([
  "inter-latin-400-normal.woff2",
  "inter-latin-500-normal.woff2",
  "inter-latin-700-normal.woff2",
]);

const posix = (p: string) => p.replace(/\\/g, "/");
const hash = (s: string) => createHash("sha1").update(s).digest("hex");

/**
 * Directories that contain the editor install (this package, react, tldraw).
 * The user project does not depend on those packages; Vite's fs guard must
 * still be allowed to read them.
 */
function installRoots(start: string): string[] {
  const out: string[] = [];
  const push = (dir: string) => {
    const abs = path.resolve(dir);
    if (!out.includes(abs)) out.push(abs);
  };
  push(start);
  push(path.resolve(start, ".."));
  let dir = path.resolve(start);
  for (let i = 0; i < 12; i++) {
    if (existsSync(path.join(dir, "node_modules"))) push(dir);
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return out;
}

function distDir(): string {
  return path.dirname(fileURLToPath(import.meta.url));
}

const pluginRequire = createRequire(import.meta.url);

/**
 * Resolve one of the editor's own React packages from this plugin's install.
 *
 * The editor (`client.js`, `export-client.js`) and `tldraw` (plus its UI
 * dependencies) must share a single React instance even if the host workspace
 * or package manager hoists another React major next to `tldraw`. `resolve.dedupe`
 * cannot do this because Vite resolves deduped packages from `config.root`,
 * which either has no `react` (standalone Solid project) or has a parent app's
 * React. Aliasing to the plugin's own install covers Vite's dev resolver,
 * dep scanner, and Rolldown pre-bundler alike, and embeds the install path in
 * Vite's config hash so switching CLI installs invalidates stale dep caches.
 */
function resolveEditorPackageDir(pkg: string): string {
  return posix(path.dirname(realpathSync(pluginRequire.resolve(`${pkg}/package.json`))));
}

const HTML = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>SoliDraw</title>
    <link rel="stylesheet" href="${UI_FONT_CSS_PATH}" />
  </head>
  <body style="margin: 0; overflow: hidden">
    <div id="solidraw-root" style="width: 100vw; height: 100vh"></div>
    <script type="module" src="${ENTRY_URL}"></script>
  </body>
</html>
`;

const escapeAttribute = (s: string) => s.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");

/**
 * Export surface: a bare root with the page module to render. The export entry
 * reads `data-page` — no editor, no page menu, no write-back bundle.
 */
function exportHtml(page: string): string {
  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>SoliDraw export</title>
  </head>
  <body style="margin: 0; overflow: hidden">
    <div id="${EXPORT_ROOT_ID}" data-page="${escapeAttribute(page)}" style="position: fixed; inset: 0"></div>
    <script type="module" src="${EXPORT_ENTRY_URL}"></script>
  </body>
</html>
`;
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let data = "";
    req.setEncoding("utf8");
    req.on("data", (c) => (data += c));
    req.on("end", () => resolve(data));
    req.on("error", reject);
  });
}

function pagesManifestCode(pages: PageSpec[], revision: number, orderLocked: boolean) {
  return `export const pagesRevision = ${revision};\nexport const pagesOrderLocked = ${orderLocked};\nexport const pages = ${JSON.stringify(pages, null, 2)};\n`;
}

export default function solidraw(options: SolidrawOptions = {}): Plugin[] {
  const exportMode = options.mode === "export";
  /** Export mode must never mint or write page ids: discovery stays read-only. */
  const pageIdPolicy: PageIdPolicy = exportMode ? "read-only" : "ensure";
  const dist = distDir();
  const rendererFile = path.join(dist, "renderer.js");
  const clientFile = path.join(dist, "client.js");
  const exportClientFile = path.join(dist, "export-client.js");
  const reactDir = resolveEditorPackageDir("react");
  const reactDomDir = resolveEditorPackageDir("react-dom");
  let root = process.cwd();
  let pagesDir = "pages";
  let pagesAbs = "";
  let pageEntries: string[] = [];
  let pagesRevision = 0;
  let lastKnownPageSlugs: string[] = [];
  let pagesManifestBumpTimer: ReturnType<typeof setTimeout> | null = null;
  let server: ViteDevServer | null = null;
  let revision = 0;
  const shownContent = new Map<string, string>();
  const erroredFiles = new Set<string>();
  const layoutSnapshot = new Map<string, { count: number; slots: string; slotSet: string; topology: string }>();

  const layoutFingerprint = (code: string) => {
    const ast = parseModule(code);
    const ids: string[] = [];
    for (const { id, node } of computeStructuralIds(ast as never)) ids.push(`${id}:${jsxTagName(node)}`);
    const { slots, slotSet } = layoutSlotFingerprint(code);
    return { count: ids.length, slots, slotSet, topology: ids.join("|") };
  };

  const isUserSource = (id: string) => {
    const file = posix(id.split("?")[0]);
    return /\.[jt]sx$/.test(file) &&
      !file.includes("/node_modules/") &&
      !file.startsWith(posix(dist)) &&
      file.startsWith(posix(root) + "/");
  };

  const refreshPageEntries = () => {
    pageEntries = discoverPages(root, pagesDir, undefined, pageIdPolicy).map((p) => posix(path.resolve(root, p.modulePath)));
  };

  const bumpPagesManifest = () => {
    pagesRevision++;
    if (server) {
      const mod = server.moduleGraph.getModuleById(PAGES_ID);
      if (mod) server.moduleGraph.invalidateModule(mod);
      server.ws.send({ type: "custom", event: "solidraw:pages-changed", data: { revision: pagesRevision } });
    }
  };

  /** Coalesce rename/unlink+add watcher bursts so clients never sync a half-moved page list. */
  const schedulePagesManifestBump = (immediate = false) => {
    if (immediate) {
      if (pagesManifestBumpTimer) clearTimeout(pagesManifestBumpTimer);
      pagesManifestBumpTimer = null;
      bumpPagesManifest();
      return;
    }
    if (pagesManifestBumpTimer) clearTimeout(pagesManifestBumpTimer);
    pagesManifestBumpTimer = setTimeout(() => {
      pagesManifestBumpTimer = null;
      bumpPagesManifest();
    }, 80);
  };

  const seedFileSnapshot = (abs: string) => {
    try {
      const content = readFileSync(abs, "utf8");
      parseModule(content);
      const file = posix(abs);
      shownContent.set(file, hash(content));
      layoutSnapshot.set(file, layoutFingerprint(content));
    } catch {
      /* unparseable on disk */
    }
  };

  const core: Plugin = {
    name: "solidraw",
    enforce: "pre",
    config() {
      return {
        appType: "custom",
        resolve: {
          dedupe: ["solid-js"],
          alias: [
            { find: "react-dom", replacement: reactDomDir },
            { find: "react", replacement: reactDir },
          ],
        },
        optimizeDeps: {
          // Crawl the prebuilt editor (including Pele's renderer import) where
          // it is installed. A nested include
          // (`vite-plugin-solidraw > react`) only resolves when the user
          // project itself depends on this package, which the CLI does not.
          entries: exportMode ? [exportClientFile, rendererFile] : [clientFile, rendererFile],
          exclude: ["vite-plugin-solidraw"],
        },
      };
    },
    configResolved(config) {
      root = config.root;
      pagesDir = options.pagesDir ?? "pages";
      pagesAbs = path.resolve(root, pagesDir);
      refreshPageEntries();
      const allow = config.server.fs.allow as string[];
      for (const dir of [...installRoots(dist), reactDir, reactDomDir]) {
        if (!allow.includes(dir)) allow.push(dir);
      }
    },
    resolveId(id) {
      if (id === RENDERER_ID) return rendererFile;
      if (id === ENTRY_URL || id === "@solidraw/entry") return ENTRY_ID;
      if (exportMode && id === EXPORT_ENTRY_URL) return EXPORT_ENTRY_ID;
      if (id === PAGES_PUBLIC) return PAGES_ID;
      if (id === UI_FONT_CSS_PATH) return UI_FONT_CSS_ID;
      return null;
    },
    load(id) {
      if (id === UI_FONT_CSS_ID) {
        return readFileSync(path.join(dist, "ui-font.css"), "utf8");
      }
      if (id === PAGES_ID) {
        return pagesManifestCode(
          discoverPages(root, pagesDir, undefined, pageIdPolicy),
          pagesRevision,
          isPagesOrderLocked(root, pagesDir),
        );
      }
      if (exportMode && id === EXPORT_ENTRY_ID) {
        return `
import { mountSolidrawExport } from ${JSON.stringify(posix(exportClientFile))};

const root = document.getElementById(${JSON.stringify(EXPORT_ROOT_ID)});
const page = root?.getAttribute("data-page") ?? "";
if (!root) throw new Error("SoliDraw export: missing #${EXPORT_ROOT_ID}");
mountSolidrawExport(root, { page: page || undefined });
`;
      }
      if (id !== ENTRY_ID) return null;
      return `
import ${JSON.stringify(UI_FONT_CSS_PATH)};
import { mountSolidraw } from ${JSON.stringify(posix(clientFile))};
import { pages, pagesOrderLocked } from ${JSON.stringify(PAGES_PUBLIC)};

function pageUrl(modulePath) {
  return modulePath.startsWith("/") ? modulePath : "/" + modulePath;
}

mountSolidraw(document.getElementById("solidraw-root"), {
  apiBase: ${JSON.stringify(API_PREFIX.slice(0, -1))},
  hot: import.meta.hot,
  pages,
  pagesOrderLocked,
  initialPage: ${JSON.stringify(options.initialPage)},
  loadPageModule: (modulePath, t) => import(/* @vite-ignore */ pageUrl(modulePath) + (t ? "?t=" + t : "")),
});

if (import.meta.hot) {
  import.meta.hot.accept(${JSON.stringify(PAGES_PUBLIC)}, () => {});
  for (const p of pages) {
    const url = pageUrl(p.modulePath);
    import.meta.hot.accept(url, (mod) => {
      if (!mod) globalThis.__solidrawHmrInvalidate?.();
    });
  }
}
`;
    },
    transform(code, id) {
      if (!isUserSource(id)) return null;
      const file = posix(id.split("?")[0]);
      const rel = posix(path.relative(root, file));
      try {
        return tagLayoutElements(code, rel);
      } catch {
        return null;
      }
    },
    configureServer(s) {
      server = s;
      const log = (msg: string) => s.config.logger.warn(msg);
      const ctx: ApiContext = { root, log, pagesDir, pageIdPolicy };

      refreshPageEntries();

      if (!exportMode) {
        lastKnownPageSlugs = discoverPages(root, pagesDir, log).map((p) => p.slug);
        seedPageEntries(root, pagesDir, seedFileSnapshot);

        /**
         * Pre-transform every page module so the first `loadPageModule` import
         * is warm. Only pages the client booted with have an
         * `import.meta.hot.accept` boundary — the dev entry registers those
         * once, from the page list it booted with — so a page that appears
         * while the client is running (an added file, or the target of a
         * rename) must stay cold. Warming it makes Vite fall back to a full
         * reload, which throws the editor away mid-rename.
         *
         * The set only ever grows: one rename emits several watcher events
         * (unlinkDir, addDir, add) and just the first sees the new slug as
         * added, so recomputing it per event would warm the new module on the
         * next event and reload.
         */
        const coldPageModules = new Set<string>();
        const warmPageModules = () => {
          for (const p of discoverPages(root, pagesDir)) {
            if (coldPageModules.has(p.modulePath)) continue;
            const url = `/${p.modulePath}`;
            void s.transformRequest(url).catch(() => undefined);
          }
        };
        warmPageModules();

        s.watcher.add(pagesAbs);

        const onPagesFsChange = (file: string) => {
          const norm = posix(file);
          if (!norm.startsWith(posix(pagesAbs) + "/") && norm !== posix(pagesAbs)) return;
          const prevSlugs = lastKnownPageSlugs;
          let nextSlugs: string[];
          try {
            refreshPageEntries();
            const nextPages = discoverPages(root, pagesDir, log);
            nextSlugs = nextPages.map((p) => p.slug);
            for (const p of nextPages) {
              if (!prevSlugs.includes(p.slug)) coldPageModules.add(p.modulePath);
            }
          } catch (e) {
            log(`[solidraw] page scan failed: ${e instanceof Error ? e.message : String(e)}`);
            return;
          }
          const removed = prevSlugs.filter((s) => !nextSlugs.includes(s));
          const added = nextSlugs.filter((s) => !prevSlugs.includes(s));
          if (removed.length === 1 && added.length === 1) {
            patchMetaForSlugRename(root, pagesDir, removed[0]!, added[0]!, log);
          }
          lastKnownPageSlugs = nextSlugs;
          warmPageModules();
          schedulePagesManifestBump();
        };
        s.watcher.on("add", onPagesFsChange);
        s.watcher.on("change", onPagesFsChange);
        s.watcher.on("unlink", onPagesFsChange);
        s.watcher.on("addDir", onPagesFsChange);
        s.watcher.on("unlinkDir", onPagesFsChange);

        ctx.onWrite = (written) => {
          const norm = posix(written);
          // Vite's chokidar drops a second change event for the same path within
          // 50 ms (FSWatcher._throttle, no trailing emit), so of two writes close
          // together only the first content would reach HMR. We know a commit
          // happened: feed it through Vite's normal invalidation and HMR hooks.
          // handleHotUpdate's content hash deduplicates the native event.
          if (isUserSource(norm)) s.watcher.emit("change", norm);
          if (norm.startsWith(posix(pagesAbs) + "/") || norm === posix(pagesAbs)) {
            refreshPageEntries();
            schedulePagesManifestBump(true);
          }
        };
      }

      const uiFontCssFile = path.join(dist, "ui-font.css");
      const uiFontDir = path.join(dist, "ui-font");

      s.middlewares.use(async (req, res, next) => {
        const url = req.url ?? "/";
        const pathname = url.split("?")[0];
        if (req.method === "GET" && pathname === UI_FONT_CSS_PATH) {
          res.setHeader("content-type", "text/css; charset=utf-8");
          res.setHeader("cache-control", "public, max-age=31536000, immutable");
          res.end(readFileSync(uiFontCssFile));
          return;
        }
        if (req.method === "GET" && pathname.startsWith(UI_FONT_ASSET_PREFIX)) {
          const name = pathname.slice(UI_FONT_ASSET_PREFIX.length);
          if (!UI_FONT_ASSET_NAMES.has(name)) {
            res.statusCode = 404;
            res.end("Not found");
            return;
          }
          res.setHeader("content-type", "font/woff2");
          res.setHeader("cache-control", "public, max-age=31536000, immutable");
          res.end(readFileSync(path.join(uiFontDir, name)));
          return;
        }
        if (exportMode && req.method === "GET" && pathname === EXPORT_PAGE_PATH) {
          const page = new URL(url, "http://solidraw.local").searchParams.get("page") ?? "";
          // No page: the bare surface, ready for `loadPage` swaps. An unknown
          // non-empty page stays a 404.
          if (page) {
            const known = discoverPages(root, pagesDir, undefined, "read-only").some((p) => p.modulePath === page);
            if (!known) {
              res.statusCode = 404;
              res.setHeader("content-type", "text/plain; charset=utf-8");
              res.end("Unknown page module");
              return;
            }
          }
          const html = await s.transformIndexHtml(url, exportHtml(page), req.originalUrl);
          res.setHeader("content-type", "text/html; charset=utf-8");
          res.end(html);
          return;
        }
        if (url.startsWith(API_PREFIX) && req.method === "POST") {
          const method = url.slice(API_PREFIX.length).split("?")[0] as ApiMethod | "sceneImportReachable";
          if (exportMode && method !== "listPages") {
            res.setHeader("content-type", "application/json");
            res.statusCode = 404;
            res.end(JSON.stringify({ ok: false, error: `${method} is not available in export mode` }));
            return;
          }
          if (method === "sceneImportReachable") {
            res.setHeader("content-type", "application/json");
            try {
              ctx.root = root;
              const body = JSON.parse((await readBody(req)) || "{}");
              const entry = posix(path.resolve(root, String(body.entry ?? "").replace(/^\/+/, "")));
              const file = posix(path.resolve(root, String(body.file ?? "").replace(/^\/+/, "")));
              const reachable = changeAffectsOpenedScene(s, root, entry, file);
              res.end(JSON.stringify({ ok: true, reachable }));
            } catch (e) {
              res.statusCode = 500;
              res.end(JSON.stringify({ ok: false, error: e instanceof Error ? e.message : String(e) }));
            }
            return;
          }
          const fn = api[method as ApiMethod] as ((c: ApiContext, r: unknown) => Promise<unknown>) | undefined;
          res.setHeader("content-type", "application/json");
          if (!fn) {
            res.statusCode = 404;
            res.end(JSON.stringify({ ok: false, error: `Unknown method ${method}` }));
            return;
          }
          try {
            ctx.root = root;
            ctx.pagesDir = pagesDir;
            const body = JSON.parse((await readBody(req)) || "{}");
            res.end(JSON.stringify(await fn(ctx, body)));
          } catch (e) {
            res.statusCode = 500;
            res.end(JSON.stringify({ ok: false, error: e instanceof Error ? e.message : String(e) }));
          }
          return;
        }
        if (!exportMode && options.serveEditor !== false && req.method === "GET" && (pathname === "/" || pathname === "/index.html")) {
          const html = await s.transformIndexHtml(url, HTML, req.originalUrl);
          res.setHeader("content-type", "text/html");
          res.end(html);
          return;
        }
        next();
      });
    },
    async handleHotUpdate(hmr) {
      if (exportMode) return;
      const file = posix(hmr.file);
      if (!server || !isUserSource(file)) return;
      refreshPageEntries();
      const affectsAnyPage = pageEntries.some(
        (entry) =>
          changeAffectsOpenedScene(server!, root, entry, file) ||
          staticImportReachable(entry, file, root),
      );
      if (!affectsAnyPage) return;
      const rel = posix(path.relative(root, file));
      const content = await hmr.read();

      try {
        parseModule(content);
      } catch (e) {
        erroredFiles.add(file);
        server.ws.send({
          type: "custom",
          event: "solidraw:scene-error",
          data: { file: rel, message: e instanceof Error ? e.message : String(e) },
        });
        return [];
      }
      if (erroredFiles.delete(file)) {
        server.ws.send({ type: "custom", event: "solidraw:scene-error-cleared", data: { file: rel } });
      }
      if (shownContent.get(file) === hash(content)) return [];
      shownContent.set(file, hash(content));

      const layout = layoutFingerprint(content);
      const prevLayout = layoutSnapshot.get(file);
      layoutSnapshot.set(file, layout);

      const pageEntryRels = new Set(pageEntries.map((e) => posix(path.relative(root, e))));
      const isPageEntry = pageEntryRels.has(rel);
      const structuralRefresh = !!prevLayout && layout.topology !== prevLayout.topology;
      const entryHotRefresh = isPageEntry && structuralRefresh;
      const entryOrderRefresh =
        isPageEntry && !!prevLayout && layout.count === prevLayout.count && layout.slots !== prevLayout.slots &&
        layout.slotSet === prevLayout.slotSet;
      const sceneStructuralRefresh = structuralRefresh;

      revision++;
      const ts = Date.now();
      server.ws.send({
        type: "custom",
        event: "solidraw:scene-changed",
        data: { revision, ts, file: rel, entryHotRefresh, entryOrderRefresh, sceneStructuralRefresh },
      });
      return hmr.modules;
    },
  };

  const solidPlugin = solid({
    // Export mode may run with HMR disabled (`import.meta.hot` undefined), so
    // it must not emit refresh update handlers.
    refresh: !exportMode,
    include: [/\.[jt]sx$/],
    exclude: [/node_modules/, new RegExp(posix(dist).replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))],
    solid: { generate: "universal", moduleName: RENDERER_ID },
    performanceTracks: false,
    diagnostics: false,
  });

  return [core, ...solidPlugin];
}

export { solidraw };
export type { PagesMeta } from "./pages-meta-types.ts";
export type {
  ExportElement,
  ExportImage,
  ExportImageOptions,
  ExportInventory,
  SolidrawExportBridge,
} from "./export/bridge.ts";

/**
 * Export-mode page listing without a Vite server: exactly the `pages` that the
 * export-mode `listPages` API returns, in the same order, resolved the same
 * read-only way (`@solidraw-page-id` comments are never written to disk).
 */
export function listExportPages(
  root: string,
  log?: (message: string) => void,
): Array<{ name: string; slug: string; modulePath: string }> {
  return readPagesManifest(root, "pages", log, "read-only");
}
