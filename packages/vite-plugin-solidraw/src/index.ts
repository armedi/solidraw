/**
 * vite-plugin-solidraw — visual editing of Solid JSX on a tldraw canvas.
 *
 * Add `solidraw()` to a Solid project's vite.config and `vite dev` serves the
 * SoliDraw editor (React + tldraw, prebuilt into this package) on the normal
 * dev port, rendering the project's scene entry through a Solid universal
 * renderer. Canvas edits are written back to the source on disk through
 * middleware in this dev server; source edits reach the canvas through
 * `server.ws` custom events and are reconciled in place (no page reloads).
 */
import { createHash } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { IncomingMessage } from "node:http";
import type { ModuleNode, Plugin, ViteDevServer } from "vite";
import solid from "vite-plugin-solid";
import { api, type ApiContext, type ApiMethod } from "./server/api.ts";
import { changeAffectsOpenedScene } from "./server/scene-import-graph.ts";
import { parseModule, tagLayoutElements } from "./server/source-tag.ts";

export type SolidrawOptions = {
  /** Scene entry, relative to the Vite root. Its default export is rendered. Default `src/App.tsx`. */
  entry?: string;
  /** Serve the SoliDraw editor at `/` (default true). */
  serveEditor?: boolean;
};

const RENDERER_ID = "vite-plugin-solidraw/renderer";
const ENTRY_URL = "/@solidraw/entry";
const ENTRY_ID = "\0solidraw-entry";
const API_PREFIX = "/__solidraw/api/";

const posix = (p: string) => p.replace(/\\/g, "/");
const hash = (s: string) => createHash("sha1").update(s).digest("hex");

function distDir(): string {
  // dist/index.js → dist/
  return path.dirname(fileURLToPath(import.meta.url));
}

const HTML = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>SoliDraw</title>
  </head>
  <body style="margin: 0; overflow: hidden">
    <div id="solidraw-root" style="width: 100vw; height: 100vh"></div>
    <script type="module" src="${ENTRY_URL}"></script>
  </body>
</html>
`;

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let data = "";
    req.setEncoding("utf8");
    req.on("data", (c) => (data += c));
    req.on("end", () => resolve(data));
    req.on("error", reject);
  });
}

export default function solidraw(options: SolidrawOptions = {}): Plugin[] {
  const dist = distDir();
  const rendererFile = path.join(dist, "renderer.js");
  const clientFile = path.join(dist, "client.js");
  const clientCss = path.join(dist, "client.css");
  let root = process.cwd();
  let entryAbs = "";
  let server: ViteDevServer | null = null;
  let revision = 0;
  /** Content last shown on the canvas per file (dedupes duplicate watcher events). */
  const shownContent = new Map<string, string>();
  const erroredFiles = new Set<string>();

  const isUserSource = (id: string) => {
    const file = posix(id.split("?")[0]);
    return /\.[jt]sx$/.test(file) &&
      !file.includes("/node_modules/") &&
      !file.startsWith(posix(dist)) &&
      file.startsWith(posix(root) + "/");
  };

  const core: Plugin = {
    name: "solidraw",
    enforce: "pre",
    config() {
      const nested = ["react", "react-dom", "react-dom/client", "react/jsx-runtime", "tldraw"].map(
        (d) => `vite-plugin-solidraw > ${d}`,
      );
      return {
        appType: "custom",
        resolve: { dedupe: ["solid-js"] },
        optimizeDeps: {
          include: nested,
          exclude: ["vite-plugin-solidraw"],
        },
      };
    },
    configResolved(config) {
      root = config.root;
      entryAbs = posix(path.resolve(root, options.entry ?? "src/App.tsx"));
      const allow = config.server.fs.allow as string[];
      if (!allow.includes(dist)) allow.push(dist);
    },
    resolveId(id) {
      if (id === RENDERER_ID) return rendererFile;
      if (id === ENTRY_URL || id === "@solidraw/entry") return ENTRY_ID;
      return null;
    },
    load(id) {
      if (id !== ENTRY_ID) return null;
      const rel = posix(path.relative(root, entryAbs));
      const sceneUrl = rel.startsWith("..") ? `/@fs${entryAbs}` : `/${rel}`;
      return `
import { mountSolidraw } from ${JSON.stringify(posix(clientFile))};
import ${JSON.stringify(posix(clientCss))};
const SCENE_URL = ${JSON.stringify(sceneUrl)};
mountSolidraw(document.getElementById("solidraw-root"), {
  apiBase: ${JSON.stringify(API_PREFIX.slice(0, -1))},
  hot: import.meta.hot,
  loadScene: (t) => import(/* @vite-ignore */ t ? SCENE_URL + "?t=" + t : SCENE_URL),
});
`;
    },
    transform(code, id) {
      if (!isUserSource(id)) return null;
      const file = posix(id.split("?")[0]);
      shownContent.set(file, hash(code));
      const rel = posix(path.relative(root, file));
      try {
        return tagLayoutElements(code, rel);
      } catch {
        return null; // let the Solid compiler report the syntax error
      }
    },
    configureServer(s) {
      server = s;
      const log = (msg: string) => s.config.logger.warn(msg);
      const ctx: ApiContext = { root, log };

      s.middlewares.use(async (req, res, next) => {
        const url = req.url ?? "/";
        if (url.startsWith(API_PREFIX) && req.method === "POST") {
          const method = url.slice(API_PREFIX.length).split("?")[0] as ApiMethod;
          const fn = api[method] as ((c: ApiContext, r: unknown) => Promise<unknown>) | undefined;
          res.setHeader("content-type", "application/json");
          if (!fn) {
            res.statusCode = 404;
            res.end(JSON.stringify({ ok: false, error: `Unknown method ${method}` }));
            return;
          }
          try {
            ctx.root = root;
            const body = JSON.parse((await readBody(req)) || "{}");
            res.end(JSON.stringify(await fn(ctx, body)));
          } catch (e) {
            res.statusCode = 500;
            res.end(JSON.stringify({ ok: false, error: e instanceof Error ? e.message : String(e) }));
          }
          return;
        }
        const pathname = url.split("?")[0];
        if (options.serveEditor !== false && req.method === "GET" && (pathname === "/" || pathname === "/index.html")) {
          const html = await s.transformIndexHtml(url, HTML, req.originalUrl);
          res.setHeader("content-type", "text/html");
          res.end(html);
          return;
        }
        next();
      });
    },
    async handleHotUpdate(hmr) {
      const file = posix(hmr.file);
      if (!server || !isUserSource(file)) return;
      if (!changeAffectsOpenedScene(server, root, entryAbs, file)) return;
      const rel = posix(path.relative(root, file));
      const content = await hmr.read();

      // Unparseable intermediate state: keep the last good canvas, no reload.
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
      // Duplicate watcher events (or a revert to what is already shown): no reconcile.
      if (shownContent.get(file) === hash(content)) return [];
      shownContent.set(file, hash(content));

      // Invalidate the changed module and its importers up to the scene entry so
      // the client's `import(entry?t=…)` re-evaluates exactly the changed chain.
      const ts = Date.now();
      const seen = new Set<ModuleNode>();
      const queue = [...hmr.modules];
      const visited = new Set<ModuleNode>();
      while (queue.length) {
        const mod = queue.shift()!;
        if (visited.has(mod)) continue;
        visited.add(mod);
        server.moduleGraph.invalidateModule(mod, seen, ts, true);
        for (const imp of mod.importers) if (imp.file && isUserSource(imp.file)) queue.push(imp);
      }
      revision++;
      server.ws.send({
        type: "custom",
        event: "solidraw:scene-changed",
        data: { revision, ts, file: rel },
      });
      // Handled: suppress Vite's default propagation (which would full-reload).
      return [];
    },
  };

  const solidPlugin = solid({
    hot: false,
    dev: true,
    include: [/\.[jt]sx$/],
    exclude: [/node_modules/, new RegExp(posix(dist).replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))],
    solid: { generate: "universal", moduleName: RENDERER_ID },
  });

  return [core, solidPlugin];
}

export { solidraw };
