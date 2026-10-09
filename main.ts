/// <reference lib="deno.ns" />
import { join } from "@std/path";
import {
  createContext,
  dispatchHandler,
  type HandlerName,
  restartPreviewDev,
  startShellDevServer,
  viteLocalUrl,
} from "@solidraw/server";

function isRepoRoot(dir: string): boolean {
  try {
    return Deno.statSync(join(dir, "deno.json")).isFile &&
      Deno.statSync(join(dir, "apps", "shell")).isDirectory;
  } catch {
    return false;
  }
}

// `deno desktop` extracts sources into a temp dir that does not include apps/ or examples/.
// The process cwd is the checkout, so prefer that when it is this repo.
function resolveRepoRoot(): string {
  const candidates = [Deno.cwd(), import.meta.dirname].filter((
    dir,
  ): dir is string => !!dir);
  return candidates.find(isRepoRoot) ?? Deno.cwd();
}

const repoRoot = resolveRepoRoot();
const defaultProject = join(repoRoot, "examples", "basic");

function isDirectory(path: string): boolean {
  try {
    return Deno.statSync(path).isDirectory;
  } catch {
    return false;
  }
}

// `deno desktop` forwards the compiled binary path in Deno.args. Only honor an arg
// when it is an existing directory (optional project override).
const projectArg = Deno.args.find((arg) =>
  !arg.startsWith("-") && isDirectory(arg)
);
const ctx = createContext(repoRoot, projectArg ?? defaultProject);

const hasDesktop = "BrowserWindow" in Deno &&
  typeof (Deno as unknown as { BrowserWindow?: unknown }).BrowserWindow ===
    "function";

// deno-lint-ignore no-explicit-any
let win: any = null;
if (hasDesktop) {
  const BrowserWindow =
    (Deno as unknown as { BrowserWindow: new (opts: object) => unknown })
      .BrowserWindow;
  win = new BrowserWindow({ title: "SoliDraw", width: 1440, height: 900 });
  for (
    const name of [
      "getProjectRoot",
      "openFolder",
      "listProjectFiles",
      "readProjectFile",
      "writeProjectFile",
      "getDevSyncMetrics",
      "resetDevSyncMetrics",
      "getPreviewUrl",
      "getDevServerLog",
      "getUiState",
      "saveUiState",
      "patchJsxProp",
      "patchJsxProps",
      "inspectJsxElement",
      "inspectJsxElementLayout",
      "reorderJsxSibling",
      "reorderJsxChildren",
      "insertJsxChild",
      "deleteJsxElement",
      "moveJsxToParent",
    ] as HandlerName[]
  ) {
    win.bind(name, (...args: unknown[]) => dispatchHandler(ctx, name, args));
  }
  win.bind(
    "revealSource",
    async (source: { file: string; line: number; column: number }) => {
      await win.executeJs(
        `globalThis.__solidrawReveal?.(${JSON.stringify(source)})`,
      );
    },
  );
}

const appRoot = join(repoRoot, "apps", "shell");
let shellServer: Awaited<ReturnType<typeof startShellDevServer>> | null = null;
let shellBoot: Promise<string> | null = null;

function ensureShell(): Promise<string> {
  if (!shellBoot) {
    shellBoot = startShellDevServer(appRoot, repoRoot)
      .then((server) => {
        shellServer = server;
        return viteLocalUrl(server);
      })
      .catch((error) => {
        shellBoot = null;
        throw error;
      });
  }
  return shellBoot;
}

// Do not block Deno.serve on Vite. `deno desktop` gives GET / about 15s,
// then navigates this window anyway — a late navigation replaces a live UI
// with a blank page when the probe never saw a successful response.
void restartPreviewDev(ctx).catch((error) => {
  console.error(error);
});
void ensureShell().catch((error) => {
  console.error(error);
});

async function handleApi(req: Request): Promise<Response> {
  if (req.method !== "POST") {
    return new Response("Method not allowed", { status: 405 });
  }
  const body = await req.json();
  const { method, args = [] } = body as {
    method: HandlerName;
    args?: unknown[];
  };
  if (!method) {
    return Response.json({ error: "Unknown method" }, { status: 400 });
  }
  try {
    const result = await dispatchHandler(ctx, method, args);
    return Response.json({ result });
  } catch (e) {
    return Response.json(
      { error: e instanceof Error ? e.message : String(e) },
      { status: 500 },
    );
  }
}

function startHttpServer(handler: Deno.ServeHandler) {
  const hostname = "127.0.0.1";
  const preferredPort = Number(Deno.env.get("SOLIDRAW_HTTP_PORT") ?? "8000");
  try {
    return Deno.serve({ hostname, port: preferredPort }, handler);
  } catch (error) {
    // `deno desktop` can already own port 8000 for the webview.
    if (!(error instanceof Deno.errors.AddrInUse)) throw error;
    return Deno.serve({ hostname, port: 0 }, handler);
  }
}

const HOP_BY_HOP = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailers",
  "transfer-encoding",
  "upgrade",
  "content-encoding",
  "content-length",
]);

function loadingPage(): Response {
  const html = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>SoliDraw</title>
  <meta http-equiv="refresh" content="0.4" />
  <script>setTimeout(() => location.replace(location.href), 400)</script>
</head>
<body>Starting SoliDraw…</body>
</html>`;
  return new Response(html, {
    headers: {
      "content-type": "text/html;charset=utf-8",
      "cache-control": "no-store",
    },
  });
}

function isShellDocument(req: Request, url: URL): boolean {
  if (req.method !== "GET" && req.method !== "HEAD") return false;
  if (url.pathname === "/") return true;
  return (req.headers.get("accept") ?? "").includes("text/html");
}

async function proxyToShell(req: Request, url: URL): Promise<Response> {
  const origin = await ensureShell();
  const target = new URL(url.pathname + url.search, origin);
  const headers = new Headers(req.headers);
  headers.set("host", target.host);
  const res = await fetch(target, {
    method: req.method,
    headers,
    body: req.method !== "GET" && req.method !== "HEAD" ? req.body : undefined,
  });
  const out = new Headers();
  for (const [key, value] of res.headers) {
    if (!HOP_BY_HOP.has(key.toLowerCase())) out.append(key, value);
  }
  return new Response(req.method === "HEAD" ? null : res.body, {
    status: res.status,
    headers: out,
  });
}

const server = startHttpServer(async (req) => {
  const url = new URL(req.url);
  if (url.pathname === "/health") return new Response("ok");
  if (url.pathname === "/api/rpc") return handleApi(req);

  if (!shellServer && isShellDocument(req, url)) return loadingPage();

  try {
    return await proxyToShell(req, url);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return new Response(message, {
      status: 500,
      headers: { "content-type": "text/plain;charset=utf-8" },
    });
  }
});

const port = "port" in server.addr ? server.addr.port : undefined;
const localUrl = port ? `http://127.0.0.1:${port}/` : "";
if (!win && localUrl) {
  console.log(
    `SoliDraw (web dev mode — use deno desktop for native shell): ${localUrl}`,
  );
}
// Desktop navigates this window itself once GET / succeeds. Navigating here
// as well races that load and is what blanks the window.
console.log(`SoliDraw project: ${ctx.projectRoot}`);
