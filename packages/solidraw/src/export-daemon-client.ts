/**
 * Warm client for the shared export daemon, and `solidraw export --stop`.
 *
 * Deliberately light: Node builtins, the job module and the daemon key/lock
 * helpers only. Vite, Playwright and the plugin are loaded dynamically, and
 * only for the in-process one-shot path (an explicit `--no-daemon`, an
 * unavailable daemon, or a `SOLIDRAW_EXPORT_DAEMON=0` environment).
 *
 * The CLI contract does not change between the transport paths: streamed
 * `stderr` goes verbatim to fd 2, `file` paths are written to fd 1 one per
 * line, an `error` event becomes exit 1 with its message as the last stderr
 * line, and `done` means exit 0. A response that ends without either is a dead
 * daemon: retry once on a fresh daemon while nothing has been printed to
 * stdout, otherwise fail rather than duplicate results.
 */
import { spawn } from "node:child_process";
import { readdirSync, writeSync } from "node:fs";
import { request as httpRequest, type ClientRequest } from "node:http";
import path from "node:path";
import type { ExportArgs } from "./args.js";
import {
  DAEMON_ENTRY,
  SPAWN_WAIT_MS,
  createDaemonStateDir,
  daemonIdentity,
  exportIdleMs,
  killPid,
  killVerifiedBrowserTree,
  pidAlive,
  readLockFile,
  readState,
  removeFileIfUnchanged,
  removeLockForPid,
  sleep,
  waitForExit,
  type DaemonIdentity,
  type DaemonState,
  type StateSnapshot,
} from "./export-daemon-key.js";
import { exportJobFromArgs, type ExportJob } from "./export-job.js";
import { assertScratchpadInitialized } from "./scratch.js";
import { onShutdown, signalReceived } from "./signals.js";

const HEALTH_TIMEOUT_MS = 2_000;
const CONNECT_TIMEOUT_MS = 30_000;
const STOP_REQUEST_TIMEOUT_MS = 5_000;
const STOP_GRACE_MS = 15_000;
const STOP_FORCE_WAIT_MS = 5_000;
const STARTUP_POLL_MS = 50;

function progress(message: string): void {
  try {
    writeSync(2, `solidraw: ${message}\n`);
  } catch {
    /* stderr is gone; the exit code still matters */
  }
}

function writeOut(text: string): void {
  try {
    writeSync(1, text);
  } catch {
    /* stdout is gone */
  }
}

function writeErr(text: string): void {
  try {
    writeSync(2, text);
  } catch {
    /* stderr is gone */
  }
}

/** `--no-daemon` or `SOLIDRAW_EXPORT_DAEMON=0` force the in-process path. */
function daemonEnabled(args: ExportArgs, env: NodeJS.ProcessEnv = process.env): boolean {
  if (!args.daemon) return false;
  return env.SOLIDRAW_EXPORT_DAEMON !== "0";
}

async function runOneShot(args: ExportArgs): Promise<void> {
  const { runExport } = await import("./export.js");
  await runExport(args);
}

/**
 * `solidraw export`: warm daemon when enabled and reachable, one-shot otherwise.
 */
export async function runExportCommand(args: ExportArgs): Promise<void> {
  // Fail before spawning a daemon or a browser: an uninitialized scratchpad is
  // a setup mistake, not an export.
  if (args.scratch) assertScratchpadInitialized(args.dir);

  if (!daemonEnabled(args)) {
    await runOneShot(args);
    return;
  }

  // Both validators run in the client so their messages are the CLI's, not a
  // detached daemon's vanished stderr.
  const job = exportJobFromArgs(args);
  const idleMs = exportIdleMs();
  const identity = daemonIdentity();
  createDaemonStateDir(identity.stateDir);

  let outcome = await runOnDaemon(identity, idleMs, job);
  if (outcome === "fallback") {
    progress("the export daemon is unavailable; running the one-shot export");
    await runOneShot(args);
    return;
  }
  if (outcome.kind === "error") throw new Error(outcome.message);
}

type ExportOutcome =
  | { kind: "done" }
  | { kind: "error"; message: string }
  | { kind: "truncated"; files: number };

type RunOutcome = { kind: "done" } | { kind: "error"; message: string } | "fallback";

const TRUNCATED_MESSAGE =
  "solidraw: the export daemon stopped before the export finished; the files already reported were written, later ones may be missing";

/**
 * One export request, with the single retry the contract allows: a response
 * that died before reporting any file is retried once on a fresh daemon, then
 * falls back to the one-shot path. Once a file has been reported, falling back
 * or retrying could duplicate stdout, so the run fails instead.
 */
async function runOnDaemon(
  identity: DaemonIdentity,
  idleMs: number,
  job: ExportJob,
): Promise<RunOutcome> {
  let state = await ensureDaemon(identity, idleMs);
  if (!state) return "fallback";

  let outcome = await requestExport(state, job);
  if (outcome.kind !== "truncated") return outcome;

  if (outcome.files > 0) return { kind: "error", message: TRUNCATED_MESSAGE };

  state = await ensureDaemon(identity, idleMs);
  if (!state) return "fallback";
  outcome = await requestExport(state, job);
  if (outcome.kind !== "truncated") return outcome;
  if (outcome.files > 0) return { kind: "error", message: TRUNCATED_MESSAGE };
  return "fallback";
}

/** `GET /health` with the token; true only for this key and pid. */
function healthy(identity: DaemonIdentity, state: DaemonState): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    let settled = false;
    const finish = (value: boolean) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    const req = httpRequest(
      {
        host: "127.0.0.1",
        port: state.port,
        path: "/health",
        method: "GET",
        headers: { authorization: `Bearer ${state.token}` },
        timeout: HEALTH_TIMEOUT_MS,
      },
      (res) => {
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (chunk: string) => {
          body += chunk;
        });
        res.on("end", () => {
          try {
            const value = JSON.parse(body) as { key?: unknown; pid?: unknown };
            finish(res.statusCode === 200 && value.key === identity.key && value.pid === state.pid);
          } catch {
            finish(false);
          }
        });
        res.on("error", () => finish(false));
      },
    );
    req.on("timeout", () => {
      req.destroy();
      finish(false);
    });
    req.on("error", () => finish(false));
    req.end();
  });
}

/** Read this key's state and prove the daemon behind it answers for this key. */
async function readHealthy(identity: DaemonIdentity): Promise<DaemonState | null> {
  const snapshot = readState(identity.statePath);
  if (!snapshot?.state || snapshot.state.key !== identity.key) return null;
  return (await healthy(identity, snapshot.state)) ? snapshot.state : null;
}

/**
 * A stale state's recorded browser must not outlive it.
 *
 * Only called once the state's daemon pid is known dead, so the recorded
 * browser pid may already have been reused by an unrelated process. The kill
 * is therefore conditional on the identity published by the daemon while that
 * browser was alive; a mismatch leaves the pid alone.
 */
async function cleanStaleState(identity: DaemonIdentity, snapshot: StateSnapshot): Promise<void> {
  const state = snapshot.state;
  if (state?.browserPid) {
    if (await killVerifiedBrowserTree(state.browserPid, state.browserIdentity)) {
      await waitForExit(state.browserPid, 3_000);
    }
  }
  removeFileIfUnchanged(identity.statePath, snapshot.raw);
}

type SpawnedDaemon = { failed(): boolean };

function spawnDaemon(idleMs: number): SpawnedDaemon {
  let failed = false;
  try {
    const child = spawn(process.execPath, [DAEMON_ENTRY], {
      detached: true,
      stdio: "ignore",
      windowsHide: true,
      env: { ...process.env, SOLIDRAW_EXPORT_IDLE_MS: String(idleMs) },
    });
    child.once("error", () => {
      failed = true;
    });
    child.unref();
  } catch {
    failed = true;
  }
  return { failed: () => failed };
}

/**
 * Reach a healthy daemon, spawning one when the state is missing or stale.
 * A live pid whose health check fails is never killed from here: it waits for
 * the health bound and the caller falls back.
 */
async function ensureDaemon(identity: DaemonIdentity, idleMs: number): Promise<DaemonState | null> {
  const snapshot = readState(identity.statePath);
  if (snapshot) {
    if (snapshot.state && snapshot.state.key === identity.key) {
      if (await healthy(identity, snapshot.state)) return snapshot.state;
      if (pidAlive(snapshot.state.pid)) return null;
      await cleanStaleState(identity, snapshot);
    } else {
      removeFileIfUnchanged(identity.statePath, snapshot.raw);
    }
  }

  const spawned = spawnDaemon(idleMs);
  void stopOtherInstallDaemons(identity).catch(() => undefined);

  const deadline = Date.now() + SPAWN_WAIT_MS;
  while (Date.now() < deadline) {
    if (spawned.failed()) return null;
    await sleep(STARTUP_POLL_MS);
    const state = await readHealthy(identity);
    if (state) return state;
  }
  return null;
}

/** `POST /stop` to one daemon; resolves when it answered or the bound passed. */
function postStop(state: DaemonState, timeoutMs: number): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    let settled = false;
    let req: ClientRequest | null = null;
    const finish = (value: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        req?.destroy();
      } catch {
        /* already gone */
      }
      resolve(value);
    };
    const timer = setTimeout(() => finish(false), timeoutMs);
    try {
      req = httpRequest(
        {
          host: "127.0.0.1",
          port: state.port,
          path: "/stop",
          method: "POST",
          headers: { authorization: `Bearer ${state.token}` },
          timeout: timeoutMs,
        },
        (res) => {
          res.resume();
          res.on("end", () => finish(true));
          res.on("error", () => finish(true));
        },
      );
      req.on("timeout", () => finish(false));
      req.on("error", () => finish(false));
      req.end();
    } catch {
      finish(false);
    }
  });
}

/**
 * After a new daemon starts, earlier builds of the same install (same
 * installId, different key) may still be running with their own Chromium.
 * Stop them so stale browsers cannot pile up.
 */
async function stopOtherInstallDaemons(identity: DaemonIdentity): Promise<void> {
  let entries: string[];
  try {
    entries = readdirSync(identity.stateDir);
  } catch {
    return;
  }
  for (const name of entries) {
    if (!name.endsWith(".json")) continue;
    const file = path.join(identity.stateDir, name);
    const snapshot = readState(file);
    if (!snapshot?.state) continue;
    const state = snapshot.state;
    if (state.key === identity.key) continue;
    if (state.installId !== identity.installId) continue;
    if (!pidAlive(state.pid)) {
      // The daemon is gone, so the pid in this state may now name anything;
      // only a verified browser identity is killed.
      if (state.browserPid && (await killVerifiedBrowserTree(state.browserPid, state.browserIdentity))) {
        await waitForExit(state.browserPid, 3_000);
      }
      removeFileIfUnchanged(file, snapshot.raw);
      continue;
    }
    await postStop(state, HEALTH_TIMEOUT_MS);
  }
}

/**
 * `solidraw export --stop`: stop this install's daemon(s), waiting until the
 * daemon process and its browser are gone, then exit 0. Stale files from dead
 * daemons are cleaned up on the way.
 */
export async function stopExportDaemon(): Promise<void> {
  const identity = daemonIdentity();
  const stopped: number[] = [];
  let forced = 0;

  let entries: string[] = [];
  try {
    entries = readdirSync(identity.stateDir);
  } catch {
    entries = [];
  }

  for (const name of entries) {
    if (!name.endsWith(".json")) continue;
    const file = path.join(identity.stateDir, name);
    const snapshot = readState(file);
    if (!snapshot) continue;
    if (!snapshot.state) {
      // Nothing to authenticate against; a garbage file must not block a start.
      removeFileIfUnchanged(file, snapshot.raw);
      continue;
    }
    const state = snapshot.state;
    if (state.installId !== identity.installId) continue;

    if (!pidAlive(state.pid)) {
      // A dead daemon cannot vouch for its browser pid any more.
      if (state.browserPid && (await killVerifiedBrowserTree(state.browserPid, state.browserIdentity))) {
        await waitForExit(state.browserPid, 3_000);
      }
      removeFileIfUnchanged(file, snapshot.raw);
      removeLockForPid(path.join(identity.stateDir, `${state.key}.lock`), state.pid);
      continue;
    }

    await postStop(state, STOP_REQUEST_TIMEOUT_MS);
    let gone = await waitForExit(state.pid, STOP_GRACE_MS);
    if (!gone) {
      forced += 1;
      await killPid(state.pid);
      await waitForExit(state.pid, STOP_FORCE_WAIT_MS);
    }
    if (state.browserPid) {
      // A graceful stop already closed the browser; after a forced daemon kill
      // the browser may be gone and its pid reused, so the recorded identity
      // decides whether the tree is still ours to kill.
      if (await killVerifiedBrowserTree(state.browserPid, state.browserIdentity)) {
        await waitForExit(state.browserPid, 3_000);
      }
    }
    stopped.push(state.pid);
    removeFileIfUnchanged(file, snapshot.raw);
    removeLockForPid(path.join(identity.stateDir, `${state.key}.lock`), state.pid);
  }

  // Locks whose daemon died before it could publish a state file.
  for (const name of entries) {
    if (!name.endsWith(".lock")) continue;
    const file = path.join(identity.stateDir, name);
    const snapshot = readLockFile(file);
    if (!snapshot) continue;
    if (snapshot.lock && pidAlive(snapshot.lock.pid)) continue;
    removeFileIfUnchanged(file, snapshot.raw);
  }

  if (stopped.length === 0) {
    progress("no export daemon is running");
    return;
  }
  progress(`stopped the export daemon${forced > 0 ? " (forced)" : ""} (pid ${stopped.join(", ")})`);
}

/**
 * `POST /export` and translate the NDJSON stream to the CLI's stdout/stderr.
 * A client signal aborts the request and the process exits from the signal
 * handler with no further stdout.
 */
function requestExport(state: DaemonState, job: ExportJob): Promise<ExportOutcome> {
  const payload = JSON.stringify(job);
  return new Promise<ExportOutcome>((resolve) => {
    let settled = false;
    let aborted = false;
    let files = 0;
    let done = false;
    let buffer = "";
    let req: ClientRequest | null = null;

    const finish = (outcome: ExportOutcome) => {
      if (settled) return;
      settled = true;
      removeShutdown();
      clearTimeout(connectTimer);
      try {
        req?.destroy();
      } catch {
        /* already gone */
      }
      resolve(outcome);
    };

    const removeShutdown = onShutdown(() => {
      aborted = true;
      try {
        req?.destroy();
      } catch {
        /* already gone */
      }
    });

    const onEvent = (line: string) => {
      if (settled || line === "") return;
      let event: { type?: unknown; text?: unknown; path?: unknown; message?: unknown };
      try {
        const parsed: unknown = JSON.parse(line);
        if (parsed === null || typeof parsed !== "object") return;
        event = parsed as typeof event;
      } catch {
        return;
      }
      if (event.type === "stderr" && typeof event.text === "string") {
        if (!aborted && signalReceived() === null) writeErr(event.text);
        return;
      }
      if (event.type === "file" && typeof event.path === "string") {
        files += 1;
        if (!aborted && signalReceived() === null) writeOut(`${event.path}\n`);
        return;
      }
      if (event.type === "error" && typeof event.message === "string") {
        finish({ kind: "error", message: event.message });
        return;
      }
      if (event.type === "done") done = true;
    };

    const connectTimer = setTimeout(() => {
      finish({ kind: "truncated", files });
    }, CONNECT_TIMEOUT_MS);

    try {
      req = httpRequest(
        {
          host: "127.0.0.1",
          port: state.port,
          path: "/export",
          method: "POST",
          headers: {
            authorization: `Bearer ${state.token}`,
            "content-type": "application/json; charset=utf-8",
            "content-length": Buffer.byteLength(payload),
          },
        },
        (res) => {
          clearTimeout(connectTimer);
          if (res.statusCode !== 200) {
            res.resume();
            res.on("end", () => finish({ kind: "truncated", files }));
            res.on("error", () => finish({ kind: "truncated", files }));
            return;
          }
          res.setEncoding("utf8");
          res.on("data", (chunk: string) => {
            buffer += chunk;
            for (let index = buffer.indexOf("\n"); index !== -1; index = buffer.indexOf("\n")) {
              const line = buffer.slice(0, index);
              buffer = buffer.slice(index + 1);
              onEvent(line);
              if (settled) return;
            }
          });
          res.on("end", () => {
            if (settled) return;
            if (buffer !== "") {
              const line = buffer;
              buffer = "";
              onEvent(line);
              if (settled) return;
            }
            finish(done ? { kind: "done" } : { kind: "truncated", files });
          });
          res.on("error", () => finish({ kind: "truncated", files }));
          res.on("close", () => {
            if (!settled && !res.complete) finish({ kind: "truncated", files });
          });
        },
      );
      req.on("error", () => finish({ kind: "truncated", files }));
      req.end(payload);
    } catch {
      finish({ kind: "truncated", files });
    }
  });
}
