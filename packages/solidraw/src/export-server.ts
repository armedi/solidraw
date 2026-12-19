/**
 * The export-mode server: Vite with the read-only plugin surface behind a
 * CLI-owned `node:http` listener on 127.0.0.1 with an OS-assigned port.
 *
 * This is the single implementation of the export server lifecycle. The CLI
 * and the e2e harness both start it through this module (the harness imports
 * the built `dist/export-server.js`).
 */
import { createServer as createHttpServer, type Server as HttpServer } from "node:http";
import { readdirSync, statSync } from "node:fs";
import type { AddressInfo } from "node:net";
import path from "node:path";
import {
  createLogger,
  createServer,
  type EnvironmentModuleGraph,
  type EnvironmentModuleNode,
  type InlineConfig,
  type Logger,
  type LogLevel,
  type Plugin,
} from "vite";
import solidraw from "vite-plugin-solidraw";
import { projectSolidPlugin } from "./project-solid.js";
import { projectServerBase, resolveProjectRoot } from "./server.js";
import { withTimeout } from "./timeout.js";

export type ExportServerOptions = {
  /** Vite verbosity. Messages always go to stderr so stdout stays result-only. */
  logLevel?: LogLevel;
  /**
   * Receives every Vite logger message (already filtered by `logLevel`)
   * verbatim instead of writing it to stderr. A daemon routes it to the job
   * that currently owns the server.
   */
  log?: (message: string) => void;
  /**
   * Names the Vite dep-cache variant. One-shot exports use the default; a
   * long-lived export daemon passes its own so concurrent export processes
   * never share an optimizer cache with it. `open` keeps the editor cache.
   */
  cacheVariant?: string;
};

export type ExportRefreshResult = {
  /** Project-relative posix paths of changed files whose modules were invalidated. */
  invalidated: string[];
  /**
   * Something the module graph cannot safely absorb happened (directory
   * entries or dependency metadata changed); the caller must recycle the
   * server instead of exporting from it.
   */
  restartRequired: boolean;
};

export type ExportServerHandle = {
  /** `http://127.0.0.1:<port>` with the real port from `address()`. */
  url: string;
  port: number;
  close(): Promise<void>;
  /**
   * Brings the module graph up to date with the files on disk. Synchronous on
   * purpose: an export may follow a save by a millisecond.
   */
  refresh(): ExportRefreshResult;
  /**
   * Highest HMR timestamp of the client modules for `modulePath` (relative to
   * the project root), or 0 when it was never invalidated. Appending
   * `?t=<version>` to a page request bypasses request caches and makes Vite
   * stamp every changed module in its static graph with its own `?t=`.
   */
  pageVersion(modulePath: string): number;
  /** The client deps optimizer's browser hash, or null when unavailable. */
  depsHash(): string | null;
};

/** Vite's logger writes to stdout by default; export reserves stdout for result paths. */
function exportLogger(level: LogLevel, log?: (message: string) => void): Logger {
  const logger = createLogger(level);
  const enabled = (kind: "info" | "warn" | "error"): boolean =>
    level === "silent" ? false : level === "info" ? true : level === "warn" ? kind !== "info" : kind === "error";
  const warned = new Set<string>();
  const write = log ?? ((msg: string) => console.error(msg));
  logger.info = enabled("info") ? write : () => undefined;
  logger.warn = enabled("warn")
    ? (msg) => {
        logger.hasWarned = true;
        write(msg);
      }
    : () => undefined;
  logger.warnOnce = enabled("warn")
    ? (msg) => {
        logger.hasWarned = true;
        if (warned.has(msg)) return;
        warned.add(msg);
        write(msg);
      }
    : () => undefined;
  logger.error = enabled("error")
    ? (msg) => {
        write(msg);
      }
    : () => undefined;
  return logger;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

const toPosix = (file: string): string => file.replace(/\\/g, "/");

/** True when `child` is strictly below `parent`. */
function isInside(parent: string, child: string): boolean {
  const rel = path.relative(parent, child);
  return rel !== "" && rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

type FileStat = {
  mtimeNs: bigint;
  ctimeNs: bigint;
  size: bigint;
  ino: bigint;
};

function statOf(file: string): FileStat | null {
  try {
    const stat = statSync(file, { bigint: true });
    return { mtimeNs: stat.mtimeNs, ctimeNs: stat.ctimeNs, size: stat.size, ino: stat.ino };
  } catch {
    return null;
  }
}

function sameStat(a: FileStat | null, b: FileStat | null): boolean {
  if (a === null || b === null) return a === b;
  return a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs && a.size === b.size && a.ino === b.ino;
}

/** Sorted entry names, or null when the directory is gone. */
function readDirEntries(dir: string): string[] | null {
  try {
    return readdirSync(dir).sort();
  } catch {
    return null;
  }
}

function sameEntries(a: string[] | null, b: string[] | null): boolean {
  if (a === null || b === null) return a === b;
  return a.length === b.length && a.every((entry, index) => entry === b[index]);
}

const DEPENDENCY_FILES = [
  "package.json",
  "package-lock.json",
  "npm-shrinkwrap.json",
  "pnpm-lock.yaml",
  "yarn.lock",
  "bun.lock",
  "bun.lockb",
];

/**
 * Vite injects its dev client into every dev HTML page, and that client
 * immediately opens an HMR websocket. The export server deliberately has no
 * HMR listener (`hmr: false`, `ws: false`), so letting it through would only
 * log connection errors into the export logs. The export surface needs none of
 * the client runtime.
 */
const withoutHmrClient: Plugin = {
  name: "solidraw:export-no-hmr-client",
  transformIndexHtml: {
    order: "post",
    handler(html) {
      return html.replace(/<script type="module" src="\/@vite\/client"><\/script>\s*/, "");
    },
  },
};

const VITE_CLIENT_SHIM_ID = "\0solidraw-export-vite-client";
/** The public `/@vite/client` specifier is aliased by Vite to this file. */
const VITE_CLIENT_FILE = "/vite/dist/client/client.mjs";

function isViteClientId(id: string): boolean {
  const normalized = id.replace(/\\/g, "/");
  return normalized === "/@vite/client" || normalized.includes(VITE_CLIENT_FILE);
}

/**
 * Vite's dev transforms import helpers from `/@vite/client`: `injectQuery` for
 * the export client's dynamic page import, `createHotContext` for CSS modules
 * (the Solid-style `import.meta.hot` calls Vite appends), and
 * `updateStyle`/`removeStyle` for those styles. Resolving the real client
 * would start the HMR socket the export server deliberately does not run, so
 * serve the helpers themselves, without the client runtime or its socket.
 * `injectQuery` is Vite 6.3's own implementation; the style helpers are its
 * `updateStyle`/`removeStyle` reduced to the no-HMR case.
 */
const viteClientShim: Plugin = {
  name: "solidraw:export-vite-client",
  enforce: "pre",
  resolveId(id) {
    return isViteClientId(id) ? VITE_CLIENT_SHIM_ID : null;
  },
  load(id) {
    if (id !== VITE_CLIENT_SHIM_ID) return null;
    return `const sheets = new Map();

export function injectQuery(url, queryToInject) {
  if (url[0] !== "." && url[0] !== "/") return url;
  const pathname = url.replace(/[?#].*$/, "");
  const { search, hash } = new URL(url, "http://vite.dev");
  return \`\${pathname}?\${queryToInject}\${search ? \`&\${search.slice(1)}\` : ""}\${hash || ""}\`;
}

export function updateStyle(id, content) {
  let style = sheets.get(id);
  if (!style) {
    style = document.createElement("style");
    style.setAttribute("type", "text/css");
    style.setAttribute("data-vite-dev-id", id);
    style.textContent = content;
    document.head.appendChild(style);
    sheets.set(id, style);
  } else {
    style.textContent = content;
  }
}

export function removeStyle(id) {
  const style = sheets.get(id);
  if (style) {
    document.head.removeChild(style);
    sheets.delete(id);
  }
}

export function createHotContext() {
  return {
    data: {},
    accept() {},
    acceptExports() {},
    dispose() {},
    prune() {},
    decline() {},
    invalidate() {},
    on() {},
    off() {},
    send() {},
  };
}
`;
  },
};

type ModuleTracker = {
  plugin: Plugin;
  refresh(graph: EnvironmentModuleGraph): ExportRefreshResult;
  pageVersion(graph: EnvironmentModuleGraph, modulePath: string): number;
};

/**
 * Tracks every user module file the export server loads, so `refresh()` can
 * notice edits without a file watcher.
 *
 * The record is taken in a `pre` `load` hook, i.e. before Vite reads the
 * bytes, and the first observation of a file wins until `refresh()` drops it:
 * a later load of another query variant must not replace the older stat.
 *
 * Known, accepted limit: files Vite only learns about as file-only deps
 * without a `load` (e.g. CSS `@import`) and computed dynamic import specifiers
 * are not individually tracked beyond the directory-entry rule.
 */
function createModuleTracker(root: string, cacheDir: string): ModuleTracker {
  /** First stat per file, dropped by `refresh()` once it has been handled. */
  const tracked = new Map<string, FileStat>();
  /** Entry names of each directory containing a tracked file, at first record. */
  const dirs = new Map<string, string[] | null>();
  /** `package.json` and lockfiles in the root and every ancestor, as of start. */
  const dependencyFiles = new Map<string, FileStat | null>();
  let lastTimestamp = 0;

  for (let dir = root; ; dir = path.dirname(dir)) {
    for (const name of DEPENDENCY_FILES) {
      const file = path.join(dir, name);
      dependencyFiles.set(file, statOf(file));
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
  }

  const record = (id: string): void => {
    if (!id || id.startsWith("\0")) return;
    const file = id.replace(/[?#].*$/, "");
    if (!path.isAbsolute(file)) return;
    const absolute = path.resolve(file);
    if (!isInside(root, absolute)) return;
    if (absolute.split(path.sep).includes("node_modules")) return;
    if (isInside(cacheDir, absolute)) return;
    if (tracked.has(absolute)) return;
    const stat = statOf(absolute);
    if (!stat) return;
    tracked.set(absolute, stat);
    const dir = path.dirname(absolute);
    if (!dirs.has(dir)) dirs.set(dir, readDirEntries(dir));
  };

  const plugin: Plugin = {
    name: "solidraw:export-track-modules",
    enforce: "pre",
    // Vite 8 resolves an importer's static imports without loading them (Vite 6
    // loaded them as part of the transform). Record the resolved file here so a
    // child that was referenced but not yet fetched is still tracked from its
    // first observation.
    async resolveId(id, importer, options) {
      const resolved = await this.resolve(id, importer, { ...options, skipSelf: true });
      if (resolved) record(resolved.id);
      return null;
    },
    load(id) {
      record(id);
      return null;
    },
  };

  const refresh = (graph: EnvironmentModuleGraph): ExportRefreshResult => {
    // Strictly increasing per call: the transform commit check and the
    // importer `?t=` stamping both compare timestamps.
    const timestamp = Math.max(Date.now(), lastTimestamp + 1);
    lastTimestamp = timestamp;
    const invalidated: string[] = [];
    let restartRequired = false;
    const seenHard = new Set<EnvironmentModuleNode>();
    const seenHmr = new Set<EnvironmentModuleNode>();

    for (const file of [...tracked.keys()]) {
      if (sameStat(tracked.get(file)!, statOf(file))) continue;
      tracked.delete(file);
      invalidated.push(toPosix(path.relative(root, file)));
      const visited = new Set<EnvironmentModuleNode>();
      const pending = [...(graph.getModulesByFile(toPosix(file)) ?? [])];
      while (pending.length > 0) {
        const mod = pending.pop()!;
        if (visited.has(mod)) continue;
        visited.add(mod);
        // Hard invalidation is the transform-cache barrier: a transform that
        // started before `timestamp` (and may have read the old bytes) does
        // not commit its result. The HMR stamp is what makes importers
        // re-transformed after this point rewrite the child import with `?t=`.
        graph.invalidateModule(mod, seenHard, timestamp, false);
        graph.invalidateModule(mod, seenHmr, timestamp, true);
        // Vite's own propagation stops at importers that accept this module
        // as an HMR dependency; an export must not.
        for (const importer of mod.importers) pending.push(importer);
      }
    }

    for (const [dir, entries] of dirs) {
      if (!sameEntries(entries, readDirEntries(dir))) restartRequired = true;
    }
    for (const [file, stat] of dependencyFiles) {
      if (!sameStat(stat, statOf(file))) restartRequired = true;
    }

    // A directory with no tracked file left constrains nothing; a later first
    // record snapshots its entries fresh.
    const activeDirs = new Set([...tracked.keys()].map((file) => path.dirname(file)));
    for (const dir of [...dirs.keys()]) if (!activeDirs.has(dir)) dirs.delete(dir);

    return { invalidated, restartRequired };
  };

  const pageVersion = (graph: EnvironmentModuleGraph, modulePath: string): number => {
    const file = toPosix(path.resolve(root, modulePath));
    let version = 0;
    for (const mod of graph.getModulesByFile(file) ?? []) {
      if (mod.lastHMRTimestamp > version) version = mod.lastHMRTimestamp;
    }
    return version;
  };

  return { plugin, refresh, pageVersion };
}

export async function startExportServer(dir: string, options: ExportServerOptions = {}): Promise<ExportServerHandle> {
  const root = resolveProjectRoot(dir);
  // One-shot exports and the daemon each get their own cache variant so two
  // optimizer writers never touch one cacheDir; `open` keeps the unnamed one.
  const base = projectServerBase(root, options.cacheVariant ?? "export");
  const level = options.logLevel ?? "warn";
  const tracker = createModuleTracker(root, base.cacheDir);
  const inline: InlineConfig = {
    ...base.inline,
    appType: "custom",
    logLevel: level,
    customLogger: exportLogger(level, options.log),
    plugins: [tracker.plugin, withoutHmrClient, viteClientShim, projectSolidPlugin(root), solidraw({ mode: "export" })],
    // `ws: false` matters: Vite's public `createServer` always initializes
    // environments with `{listen:true}`, so middleware mode alone would still
    // start an HMR websocket on the fixed default port (all interfaces). The
    // export surface has no HMR, and the CLI owns the only listener.
    // `watch: null` turns Vite's watcher into a noop: exports are refreshed on
    // demand, and one chokidar instance per warm project would cost memory and
    // inotify watches across many worktrees.
    server: { ...base.inline.server, middlewareMode: true, hmr: false, ws: false, watch: null },
  };

  const vite = await createServer(inline);
  let http!: HttpServer;
  try {
    // Middleware mode never calls `environment.listen()`, which is what runs
    // the dependency scan. Finish it now so closing the server cannot race the
    // esbuild scanner against a closed plugin container (and leave esbuild
    // running).
    const optimizer = vite.environments.client.depsOptimizer;
    await optimizer?.init();
    await optimizer?.scanProcessing;

    http = createHttpServer((req, res) => {
      // A full Chrome (unlike Playwright's headless shell) asks for this and
      // logs its 404 as a page console error; there is no icon to serve.
      if (req.url === "/favicon.ico") {
        res.statusCode = 204;
        res.end();
        return;
      }
      vite.middlewares(req, res, () => {
        res.statusCode = 404;
        res.setHeader("content-type", "text/plain; charset=utf-8");
        res.end("Not found");
      });
    });
    await new Promise<void>((resolve, reject) => {
      const onError = (error: Error) => reject(error);
      http.once("error", onError);
      http.listen(0, "127.0.0.1", () => {
        http.off("error", onError);
        resolve();
      });
    });
  } catch (error) {
    http?.close();
    await vite.close().catch(() => undefined);
    throw error;
  }

  const port = (http.address() as AddressInfo).port;
  let closing: Promise<void> | null = null;
  const close = (): Promise<void> =>
    (closing ??= (async () => {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          http.closeAllConnections();
          resolve();
        }, 2000);
        http.close(() => {
          clearTimeout(timer);
          resolve();
        });
      });
      const closed = await withTimeout(
        vite.close().then(() => true),
        5000,
        "the Vite export server did not close within 5000ms",
      ).catch((error: unknown) => {
        console.error(`solidraw: warning: ${messageOf(error)}`);
        return false;
      });
      if (!closed) console.error("solidraw: warning: the Vite export server was left running");
    })());

  return {
    url: `http://127.0.0.1:${port}`,
    port,
    close,
    refresh: () => tracker.refresh(vite.environments.client.moduleGraph),
    pageVersion: (modulePath: string) => tracker.pageVersion(vite.environments.client.moduleGraph, modulePath),
    depsHash: () => vite.environments.client.depsOptimizer?.metadata.browserHash ?? null,
  };
}
