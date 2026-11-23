/**
 * The export-mode server: Vite with the read-only plugin surface behind a
 * CLI-owned `node:http` listener on 127.0.0.1 with an OS-assigned port.
 *
 * This is the single implementation of the export server lifecycle. The CLI
 * and the e2e harness both start it through this module (the harness imports
 * the built `dist/export-server.js`).
 */
import { createServer as createHttpServer, type Server as HttpServer } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { createLogger, createServer, type InlineConfig, type Logger, type LogLevel, type Plugin } from "vite";
import solidraw from "vite-plugin-solidraw";
import { projectSolidPlugin } from "./project-solid.js";
import { projectServerBase } from "./server.js";
import { withTimeout } from "./timeout.js";

export type ExportServerOptions = {
  /** Vite verbosity. Messages always go to stderr so stdout stays result-only. */
  logLevel?: LogLevel;
};

export type ExportServerHandle = {
  /** `http://127.0.0.1:<port>` with the real port from `address()`. */
  url: string;
  port: number;
  close(): Promise<void>;
};

/** Vite's logger writes to stdout by default; export reserves stdout for result paths. */
function stderrLogger(level: LogLevel): Logger {
  const logger = createLogger(level);
  const enabled = (kind: "info" | "warn" | "error"): boolean =>
    level === "silent" ? false : level === "info" ? true : level === "warn" ? kind !== "info" : kind === "error";
  const warned = new Set<string>();
  const write = (msg: string) => console.error(msg);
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

export async function startExportServer(dir: string, options: ExportServerOptions = {}): Promise<ExportServerHandle> {
  const root = path.resolve(dir);
  const base = projectServerBase(root);
  const level = options.logLevel ?? "warn";
  const inline: InlineConfig = {
    ...base.inline,
    appType: "custom",
    logLevel: level,
    customLogger: stderrLogger(level),
    plugins: [withoutHmrClient, viteClientShim, projectSolidPlugin(root), solidraw({ mode: "export" })],
    // `ws: false` matters: Vite's public `createServer` always initializes
    // environments with `{listen:true}`, so middleware mode alone would still
    // start an HMR websocket on the fixed default port (all interfaces). The
    // export surface has no HMR, and the CLI owns the only listener.
    server: { ...base.inline.server, middlewareMode: true, hmr: false, ws: false },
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

  return { url: `http://127.0.0.1:${port}`, port, close };
}
