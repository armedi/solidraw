/// <reference lib="deno.ns" />
import { join, resolve } from "@std/path";
import { createContext, dispatchHandler, restartProjectDev, type HandlerName } from "./server/handlers.ts";
import { startShellDevServer } from "./server/shell-dev.ts";

const repoRoot = import.meta.dirname ?? Deno.cwd();
const defaultProject = join(repoRoot, "examples", "basic");
const ctx = createContext(
  repoRoot,
  Deno.args.find((a) => !a.startsWith("-")) ?? defaultProject,
);

const hasDesktop = "BrowserWindow" in Deno &&
  typeof (Deno as unknown as { BrowserWindow?: unknown }).BrowserWindow === "function";

// deno-lint-ignore no-explicit-any
let win: any = null;
if (hasDesktop) {
  const BrowserWindow = (Deno as unknown as { BrowserWindow: new (opts: object) => unknown })
    .BrowserWindow;
  win = new BrowserWindow({ title: "SoliDraw", width: 1440, height: 900 });
  for (const name of [
    "getProjectRoot",
    "openFolder",
    "listProjectFiles",
    "readProjectFile",
    "writeProjectFile",
    "getPreviewUrl",
    "getDevServerLog",
    "getUiState",
    "saveUiState",
    "patchJsxProp",
    "inspectJsxElement",
    "inspectJsxElementLayout",
    "reorderJsxSibling",
    "reorderJsxChildren",
    "insertJsxChild",
    "deleteJsxElement",
    "moveJsxToParent",
  ] as HandlerName[]) {
    win.bind(name, (...args: unknown[]) => dispatchHandler(ctx, name, args));
  }
  win.bind("revealSource", async (source: { file: string; line: number; column: number }) => {
    await win.executeJs(
      `globalThis.__solidrawReveal?.(${JSON.stringify(source)})`,
    );
  });
}

await restartProjectDev(ctx);

const appRoot = join(repoRoot, "app");
let shellServer: Awaited<ReturnType<typeof startShellDevServer>> | null = null;

async function getShellOrigin(): Promise<string> {
  if (!shellServer) {
    shellServer = await startShellDevServer(appRoot);
  }
  const addr = shellServer.httpServer?.address();
  const port = typeof addr === "object" && addr ? addr.port : 5173;
  return `http://127.0.0.1:${port}`;
}

async function handleApi(req: Request): Promise<Response> {
  if (req.method !== "POST") return new Response("Method not allowed", { status: 405 });
  const body = await req.json();
  const { method, args = [] } = body as { method: HandlerName; args?: unknown[] };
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

Deno.serve(async (req) => {
  const url = new URL(req.url);
  if (url.pathname === "/health") return new Response("ok");
  if (url.pathname === "/api/rpc") return handleApi(req);

  const origin = await getShellOrigin();
  const target = new URL(url.pathname + url.search, origin);
  const headers = new Headers(req.headers);
  headers.set("host", target.host);
  const res = await fetch(target, {
    method: req.method,
    headers,
    body: req.method !== "GET" && req.method !== "HEAD" ? req.body : undefined,
  });
  return new Response(res.body, { status: res.status, headers: res.headers });
});

const port = Deno.env.get("DENO_SERVE_ADDRESS")?.split(":").pop();
const localUrl = port ? `http://127.0.0.1:${port}/` : "";
if (win && localUrl) {
  win.navigate(localUrl);
} else if (localUrl) {
  console.log(`SoliDraw (web dev mode — use deno desktop for native shell): ${localUrl}`);
}
console.log(`SoliDraw project: ${ctx.projectRoot}`);
