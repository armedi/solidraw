/**
 * The shared export daemon: one HTTP listener and one warm `ExportPool` per
 * install, serving export jobs to every CLI client (worktree, project) that
 * shares this install.
 *
 * Loaded only by `export-daemon-main.ts` after the lock is held, so a losing
 * concurrent daemon never pays for Vite or Playwright. The protocol is
 * deliberately small: authenticated `GET /health`, `POST /export` (NDJSON
 * events), `POST /stop`. It binds 127.0.0.1 only.
 *
 * Lifecycle: the daemon publishes its state atomically after listening,
 * republishes when the shared browser's pid changes, exits after the idle TTL
 * with nothing in flight, on `POST /stop`, on SIGINT/SIGTERM/SIGHUP, or after
 * an uncaught error. Shutdown removes the state file (when it still carries
 * this daemon's token), drains the pool, then releases the lock (when it still
 * carries this daemon's nonce).
 */
import { timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { ExportPageError, type ExportSink } from "./export-engine.js";
import type { ExportJob } from "./export-job.js";
import { ExportPool } from "./export-pool.js";
import {
  browserIdentity,
  messageOf,
  readLockFile,
  readState,
  removeFileIfUnchanged,
  type BrowserIdentity,
  type DaemonIdentity,
  type DaemonState,
  writeStateAtomic,
} from "./export-daemon-key.js";

export type ExportDaemonOptions = {
  identity: DaemonIdentity;
  /** This daemon's lock token; shutdown releases only a lock that still has it. */
  nonce: string;
  /** Bearer token every request must present. */
  token: string;
  /** Exit after this long with nothing in flight; 0 = until stopped. */
  idleMs: number;
};

const MAX_BODY_BYTES = 4 * 1024 * 1024;
const BROWSER_PID_POLL_MS = 500;

function sendLine(res: ServerResponse, value: unknown): void {
  if (res.destroyed || res.writableEnded) return;
  try {
    res.write(`${JSON.stringify(value)}\n`);
  } catch {
    /* the client is gone; the disconnect aborts the job */
  }
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(new Error("the export job is too large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
    req.on("aborted", () => reject(new Error("the request was aborted")));
  });
}

function parseJob(body: string): ExportJob | null {
  try {
    const value = JSON.parse(body) as Partial<ExportJob> | null;
    if (
      value === null ||
      typeof value !== "object" ||
      typeof value.root !== "string" ||
      !Array.isArray(value.pages) ||
      !Array.isArray(value.elements) ||
      (value.split !== "page" && value.split !== "element") ||
      (value.format !== "png" && value.format !== "svg") ||
      typeof value.padding !== "number" ||
      typeof value.scale !== "number" ||
      typeof value.timeoutMs !== "number" ||
      typeof value.dark !== "boolean" ||
      typeof value.transparent !== "boolean" ||
      typeof value.outputBase !== "string" ||
      (value.output !== undefined && typeof value.output !== "string") ||
      (value.name !== undefined && typeof value.name !== "string")
    ) {
      return null;
    }
    return value as ExportJob;
  } catch {
    return null;
  }
}

export async function runExportDaemon(options: ExportDaemonOptions): Promise<void> {
  const { identity, nonce, token, idleMs } = options;
  const pool = new ExportPool();
  const server: Server = createServer((req, res) => handleRequest(req, res));

  let publishedBrowserPid: number | null = null;
  let publishedBrowserIdentity: BrowserIdentity | null = null;
  let port = 0;
  let idleTimer: NodeJS.Timeout | null = null;
  let inactivityTimer: NodeJS.Timeout | null = null;
  let inflight = 0;
  let shuttingDown = false;

  const expectedAuthorization = Buffer.from(`Bearer ${token}`);

  function publish(): void {
    publishedBrowserPid = pool.status().browserPid;
    // Capture identity the moment the pid is published: once this daemon is
    // gone, a client can no longer tell that pid from a reused one without it.
    publishedBrowserIdentity = browserIdentity(publishedBrowserPid);
    const state: DaemonState = {
      pid: process.pid,
      port,
      token,
      key: identity.key,
      installId: identity.installId,
      browserPid: publishedBrowserPid,
      browserIdentity: publishedBrowserIdentity,
    };
    writeStateAtomic(identity.statePath, state);
  }

  function clearIdle(): void {
    if (!idleTimer) return;
    clearTimeout(idleTimer);
    idleTimer = null;
  }

  function scheduleIdle(): void {
    clearIdle();
    if (idleMs <= 0 || shuttingDown) return;
    idleTimer = setTimeout(() => {
      idleTimer = null;
      if (inflight === 0) void shutdown(0);
    }, idleMs);
    idleTimer.unref();
  }

  function authorized(header: string | undefined): boolean {
    if (typeof header !== "string") return false;
    const given = Buffer.from(header);
    return given.length === expectedAuthorization.length && timingSafeEqual(given, expectedAuthorization);
  }

  function handleRequest(req: IncomingMessage, res: ServerResponse): void {
    if (shuttingDown) {
      res.statusCode = 503;
      res.end();
      return;
    }
    inflight += 1;
    clearIdle();
    res.once("close", () => {
      inflight = Math.max(0, inflight - 1);
      if (inflight === 0) scheduleIdle();
    });

    if (!authorized(req.headers.authorization)) {
      res.statusCode = 401;
      res.setHeader("content-type", "text/plain; charset=utf-8");
      res.end("Unauthorized\n");
      return;
    }

    let pathname: string;
    try {
      pathname = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
    } catch {
      res.statusCode = 400;
      res.end("Bad request\n");
      return;
    }

    if (req.method === "GET" && pathname === "/health") {
      const body = { ok: true, key: identity.key, pid: process.pid, installId: identity.installId };
      res.statusCode = 200;
      res.setHeader("content-type", "application/json; charset=utf-8");
      res.end(`${JSON.stringify(body)}\n`);
      return;
    }

    if (req.method === "POST" && pathname === "/export") {
      void handleExport(req, res);
      return;
    }

    if (req.method === "POST" && pathname === "/stop") {
      res.statusCode = 200;
      res.setHeader("content-type", "application/json; charset=utf-8");
      res.end(`${JSON.stringify({ ok: true })}\n`);
      // Let the response flush before the drain closes the listener.
      setImmediate(() => void shutdown(0));
      return;
    }

    res.statusCode = 404;
    res.setHeader("content-type", "text/plain; charset=utf-8");
    res.end("Not found\n");
  }

  async function handleExport(req: IncomingMessage, res: ServerResponse): Promise<void> {
    let body: string;
    try {
      body = await readBody(req);
    } catch (error) {
      res.statusCode = 413;
      res.setHeader("content-type", "text/plain; charset=utf-8");
      res.end(`${messageOf(error)}\n`);
      return;
    }
    const job = parseJob(body);
    if (!job) {
      res.statusCode = 400;
      res.setHeader("content-type", "text/plain; charset=utf-8");
      res.end("invalid export job\n");
      return;
    }

    const controller = new AbortController();
    let finished = false;
    const onClose = () => {
      if (!finished && !res.writableEnded) controller.abort();
    };
    res.on("close", onClose);
    res.writeHead(200, {
      "content-type": "application/x-ndjson; charset=utf-8",
      "cache-control": "no-store",
    });

    const sink: ExportSink = {
      stderr: (text) => sendLine(res, { type: "stderr", text }),
      file: (absolutePath) => sendLine(res, { type: "file", path: absolutePath }),
      signal: controller.signal,
    };

    try {
      await pool.run(job, sink);
      if (!controller.signal.aborted) sendLine(res, { type: "done" });
    } catch (error) {
      if (!controller.signal.aborted) {
        const kind = error instanceof ExportPageError ? "page" : "infra";
        sendLine(res, { type: "error", message: messageOf(error), kind });
      }
    } finally {
      finished = true;
      res.off("close", onClose);
      try {
        res.end();
      } catch {
        /* already gone */
      }
    }
  }

  async function shutdown(code: number): Promise<void> {
    if (shuttingDown) return;
    shuttingDown = true;
    clearIdle();
    if (inactivityTimer) clearInterval(inactivityTimer);
    try {
      server.close();
      server.closeAllConnections();
    } catch {
      /* not listening */
    }

    try {
      const current = readState(identity.statePath);
      if (current?.state?.token === token) removeFileIfUnchanged(identity.statePath, current.raw);
    } catch {
      /* the state file is best effort */
    }

    try {
      await pool.close();
    } catch (error) {
      console.error(`solidraw: warning: ${messageOf(error)}`);
    }

    try {
      const current = readLockFile(identity.lockPath);
      if (current?.lock?.nonce === nonce) removeFileIfUnchanged(identity.lockPath, current.raw);
    } catch {
      /* the lock file is best effort */
    }

    process.exit(code);
  }

  try {
    await new Promise<void>((resolve, reject) => {
      const onError = (error: Error) => reject(error);
      server.once("error", onError);
      server.listen(0, "127.0.0.1", () => {
        server.off("error", onError);
        resolve();
      });
    });
    port = (server.address() as AddressInfo).port;
    publish();
  } catch (error) {
    try {
      server.close();
    } catch {
      /* never listened */
    }
    await pool.close().catch(() => undefined);
    try {
      const current = readLockFile(identity.lockPath);
      if (current?.lock?.nonce === nonce) removeFileIfUnchanged(identity.lockPath, current.raw);
    } catch {
      /* best effort */
    }
    throw error;
  }

  // The pool exposes the shared Chromium's pid; `--stop` force-kills it when a
  // wedged daemon cannot close it, so a change must reach the state file.
  inactivityTimer = setInterval(() => {
    if (shuttingDown) return;
    const pid = pool.status().browserPid;
    if (pid === publishedBrowserPid) return;
    try {
      publish();
    } catch {
      /* the next poll retries */
    }
  }, BROWSER_PID_POLL_MS);
  inactivityTimer.unref();

  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
    process.on(signal, () => void shutdown(0));
  }
  process.on("uncaughtException", (error) => {
    try {
      process.stderr.write(`solidraw: export daemon error: ${messageOf(error)}\n`);
    } catch {
      /* stdio is ignored */
    }
    void shutdown(1);
  });
  process.on("unhandledRejection", (reason) => {
    try {
      process.stderr.write(`solidraw: export daemon error: ${messageOf(reason)}\n`);
    } catch {
      /* stdio is ignored */
    }
    void shutdown(1);
  });

  scheduleIdle();

  // The HTTP listener keeps the process alive; this promise settles only when
  // shutdown exits the process, which keeps the entry point's shape honest.
  await new Promise<void>(() => undefined);
}
