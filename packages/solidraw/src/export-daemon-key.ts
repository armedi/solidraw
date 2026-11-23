/**
 * Identity, files, and lock primitives for the shared export daemon.
 *
 * Deliberately light: Node builtins only. The CLI client (the warm path) and
 * the daemon entry point load this before anything heavy; Vite, Playwright and
 * the plugin must only be evaluated inside the daemon or the one-shot path.
 *
 * One daemon exists per "install": the CLI's built entry, the plugin's built
 * entry, the chosen browser, the Node runtime and the OS user all identify it
 * (`daemonKey`). A rebuild changes the entry's size/mtime and therefore the
 * key; `installId` deliberately ignores those so a new build can find and stop
 * daemons left by an earlier build of the same install.
 */
import { createHash, randomBytes } from "node:crypto";
import {
  chmodSync,
  closeSync,
  linkSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { execFile } from "node:child_process";
import { createRequire } from "node:module";
import { tmpdir, userInfo } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

/** The state directory name below the OS temp dir. */
export const STATE_DIR_NAME = "solidraw-export-daemon";

/** Idle TTL for a daemon spawned without `SOLIDRAW_EXPORT_IDLE_MS`. */
export const DEFAULT_IDLE_MS = 30 * 60 * 1000;

/** setTimeout stores its delay in a signed 32-bit int. */
const MAX_TIMER_MS = 2_147_483_647;

/** How long the daemon waits for an alive lock holder before giving up. */
const LOCK_WAIT_MS = 15_000;

/** How long an unparseable fresh lock is treated as "being written". */
const LOCK_CREATION_GRACE_MS = 5_000;

/** Client poll bound for a freshly spawned daemon's healthy state. */
export const SPAWN_WAIT_MS = 30_000;

export const DAEMON_ENTRY = fileURLToPath(new URL("./export-daemon-main.js", import.meta.url));

/** 32 random bytes, URL-safe: the bearer token every request must present. */
export function createDaemonToken(): string {
  return randomBytes(32).toString("base64url");
}

export type DaemonState = {
  pid: number;
  port: number;
  token: string;
  key: string;
  installId: string;
  browserPid: number | null;
};

export type DaemonLock = { pid: number; nonce: string };

export type DaemonIdentity = {
  key: string;
  installId: string;
  stateDir: string;
  statePath: string;
  lockPath: string;
};

export type StateSnapshot = { raw: string; state: DaemonState | null };

export type LockSnapshot = { raw: string; lock: DaemonLock | null; mtimeMs: number };

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** `SOLIDRAW_EXPORT_IDLE_MS`, validated like `SOLIDRAW_EXPORT_TIMEOUT_MS`. */
export function exportIdleMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.SOLIDRAW_EXPORT_IDLE_MS;
  if (raw === undefined || raw.trim() === "") return DEFAULT_IDLE_MS;
  const text = raw.trim();
  if (!/^\d+$/.test(text)) {
    throw new Error(`solidraw: SOLIDRAW_EXPORT_IDLE_MS must be a non-negative integer, got ${JSON.stringify(raw)}`);
  }
  return Math.min(Number(text), MAX_TIMER_MS);
}

function cliEntryPath(): string {
  return fileURLToPath(new URL("./cli.js", import.meta.url));
}

function pluginEntryPath(): string {
  try {
    return createRequire(import.meta.url).resolve("vite-plugin-solidraw");
  } catch {
    return "vite-plugin-solidraw";
  }
}

type EntryIdentity = { real: string; stat: string };

function entryIdentity(file: string): EntryIdentity {
  try {
    const real = realpathSync(file);
    const stat = statSync(real, { bigint: true });
    return { real, stat: `${stat.size}:${stat.mtimeNs}` };
  } catch {
    return { real: path.resolve(file), stat: "missing" };
  }
}

function userIdentity(): string {
  let name = "";
  try {
    name = userInfo().username;
  } catch {
    /* no user database (rare containers); the uid still separates users */
  }
  const uid = typeof process.getuid === "function" ? String(process.getuid()) : "";
  return `${uid}\0${name}`;
}

function digest(parts: string[]): string {
  return createHash("sha256").update(parts.join("\n")).digest("hex");
}

/**
 * The daemon key for this install. `installId` is the same identity without
 * the built entries' sizes/mtimes, so one build can find older builds' daemons.
 */
export function daemonIdentity(env: NodeJS.ProcessEnv = process.env): DaemonIdentity {
  const cli = entryIdentity(cliEntryPath());
  const plugin = entryIdentity(pluginEntryPath());
  const shared = [
    `cli\0${cli.real}`,
    `plugin\0${plugin.real}`,
    `chromium\0${env.SOLIDRAW_CHROMIUM ?? ""}`,
    `exec\0${process.execPath}`,
    `user\0${userIdentity()}`,
  ];
  const installId = digest(shared);
  const key = digest([...shared, `cli-stat\0${cli.stat}`, `plugin-stat\0${plugin.stat}`]);
  const stateDir = path.join(tmpdir(), STATE_DIR_NAME);
  return {
    key,
    installId,
    stateDir,
    statePath: path.join(stateDir, `${key}.json`),
    lockPath: path.join(stateDir, `${key}.lock`),
  };
}

/**
 * Create the shared state directory with `/tmp`-style sticky permissions so
 * several OS users can use it without being able to delete each other's
 * daemons' files.
 */
export function createDaemonStateDir(dir: string): void {
  let created = false;
  try {
    mkdirSync(dir);
    created = true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "EEXIST") {
      let stat;
      try {
        stat = statSync(dir);
      } catch {
        stat = null;
      }
      if (!stat || !stat.isDirectory()) {
        throw new Error(`solidraw: the export daemon state path is not a directory: ${dir}`);
      }
    } else if (code === "ENOENT") {
      mkdirSync(dir, { recursive: true });
      created = true;
    } else {
      throw error;
    }
  }
  if (created && process.platform !== "win32") chmodSync(dir, 0o1777);
}

export function parseState(raw: string): DaemonState | null {
  try {
    const value = JSON.parse(raw) as Partial<DaemonState> | null;
    if (
      value === null ||
      !Number.isInteger(value.pid) ||
      (value.pid as number) <= 0 ||
      !Number.isInteger(value.port) ||
      (value.port as number) < 0 ||
      (value.port as number) > 65535 ||
      typeof value.token !== "string" ||
      value.token === "" ||
      typeof value.key !== "string" ||
      typeof value.installId !== "string" ||
      (value.browserPid !== null && (!Number.isInteger(value.browserPid) || (value.browserPid as number) <= 0))
    ) {
      return null;
    }
    return {
      pid: value.pid as number,
      port: value.port as number,
      token: value.token,
      key: value.key,
      installId: value.installId,
      browserPid: (value.browserPid as number | null | undefined) ?? null,
    };
  } catch {
    return null;
  }
}

export function readState(file: string): StateSnapshot | null {
  try {
    const raw = readFileSync(file, "utf8");
    return { raw, state: parseState(raw) };
  } catch {
    return null;
  }
}

export function parseLock(raw: string): DaemonLock | null {
  try {
    const value = JSON.parse(raw) as Partial<DaemonLock> | null;
    if (
      value === null ||
      !Number.isInteger(value.pid) ||
      (value.pid as number) <= 0 ||
      typeof value.nonce !== "string" ||
      value.nonce === ""
    ) {
      return null;
    }
    return { pid: value.pid as number, nonce: value.nonce };
  } catch {
    return null;
  }
}

export function readLockFile(file: string): LockSnapshot | null {
  try {
    const stat = statSync(file);
    const raw = readFileSync(file, "utf8");
    return { raw, lock: parseLock(raw), mtimeMs: stat.mtimeMs };
  } catch {
    return null;
  }
}

/** Atomic publish: a private temp file in the state dir renamed into place. */
export function writeStateAtomic(file: string, state: DaemonState): void {
  const temp = `${file}.${randomBytes(8).toString("hex")}.tmp`;
  const fd = openSync(temp, "wx", 0o600);
  try {
    writeSync(fd, JSON.stringify(state));
  } finally {
    closeSync(fd);
  }
  try {
    renameSync(temp, file);
  } catch (error) {
    try {
      unlinkSync(temp);
    } catch {
      /* already gone */
    }
    throw error;
  }
}

/** Remove `file` only when it still holds the bytes the caller judged stale. */
export function removeFileIfUnchanged(file: string, expected: string): boolean {
  try {
    if (readFileSync(file, "utf8") !== expected) return false;
  } catch {
    return false;
  }
  try {
    unlinkSync(file);
    return true;
  } catch {
    return false;
  }
}

/** Linux keeps a killed process in `Z` until its parent reaps it. */
function isZombie(pid: number): boolean {
  if (process.platform !== "linux") return false;
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    // `comm` can contain spaces and parentheses; the state follows the last `)`.
    const close = stat.lastIndexOf(")");
    if (close === -1) return false;
    return stat.slice(close + 1).trimStart().startsWith("Z");
  } catch {
    return false;
  }
}

/**
 * A zombie still answers signal 0, but it can never hold a lock or serve, and
 * waiting for it to be reaped would make a killed daemon look alive.
 */
export function pidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
  return !isZombie(pid);
}

/** Wait for `pid` to disappear; resolves true when it is gone. */
export async function waitForExit(pid: number, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!pidAlive(pid)) return true;
    await sleep(25);
  }
  return !pidAlive(pid);
}

/**
 * Kill one process (and its children on Windows). Used for the daemon itself,
 * which is not the leader of a shared group.
 */
export async function killPid(pid: number): Promise<void> {
  if (!Number.isInteger(pid) || pid <= 0) return;
  if (process.platform === "win32") {
    await new Promise<void>((resolve) => {
      execFile("taskkill", ["/PID", String(pid), "/T", "/F"], () => resolve());
    });
    return;
  }
  try {
    process.kill(pid, "SIGKILL");
  } catch {
    /* already gone */
  }
}

/**
 * Kill a browser and its children. Playwright starts Chromium as its own
 * process group leader, so the group kill also reaches its renderer and GPU
 * processes; the direct kill covers platforms or launches where it is not.
 */
export async function killBrowserTree(pid: number): Promise<void> {
  if (!Number.isInteger(pid) || pid <= 0) return;
  if (process.platform === "win32") {
    await new Promise<void>((resolve) => {
      execFile("taskkill", ["/PID", String(pid), "/T", "/F"], () => resolve());
    });
    return;
  }
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    /* not a process group leader */
  }
  try {
    process.kill(pid, "SIGKILL");
  } catch {
    /* already gone */
  }
}

/** A state file is healthy to a starting daemon when it parses and its pid lives. */
export function healthyStateExists(statePath: string, key: string): boolean {
  const snapshot = readState(statePath);
  return snapshot?.state !== null && snapshot?.state?.key === key && pidAlive(snapshot.state.pid);
}

/**
 * Acquire the daemon lock by exclusive create, before any heavy module loads.
 *
 * The daemon owns its lock for its whole life. A live holder is either
 * starting or stopping, so this waits (bounded) and exits quietly; a dead
 * holder's lock is reclaimed through a unique rename, so exactly one of
 * several concurrent reclaimers can win.
 */
export async function acquireDaemonLock(
  lockPath: string,
  statePath: string,
  key: string,
  nonce: string,
): Promise<boolean> {
  const started = Date.now();
  for (;;) {
    try {
      const fd = openSync(lockPath, "wx", 0o600);
      try {
        writeSync(fd, JSON.stringify({ pid: process.pid, nonce } satisfies DaemonLock));
      } finally {
        closeSync(fd);
      }
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }

    const current = readLockFile(lockPath);
    if (current === null) continue;
    const holder = current.lock;
    if (holder && holder.pid !== process.pid && pidAlive(holder.pid)) {
      const deadline = Date.now() + LOCK_WAIT_MS;
      while (Date.now() < deadline) {
        if (healthyStateExists(statePath, key)) return false;
        await sleep(100);
      }
      return false;
    }
    if (!holder && Date.now() - current.mtimeMs < LOCK_CREATION_GRACE_MS) {
      // The exclusive create landed but its pid/nonce is still being written.
      if (Date.now() - started > LOCK_WAIT_MS) return false;
      await sleep(50);
      continue;
    }

    const stalePath = `${lockPath}.stale-${nonce}`;
    try {
      renameSync(lockPath, stalePath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw error;
    }
    let renamed: string | null = null;
    try {
      renamed = readFileSync(stalePath, "utf8");
    } catch {
      /* vanished before we could verify it */
    }
    if (renamed !== null && renamed !== current.raw) {
      // Another daemon replaced the lock between our read and the rename;
      // put the newer content back without clobbering an even newer lock.
      try {
        linkSync(stalePath, lockPath);
      } catch {
        /* a new lock already exists */
      }
    }
    try {
      rmSync(stalePath, { force: true });
    } catch {
      /* best effort */
    }
  }
}

/** Remove a lock left behind by the daemon that wrote the given state. */
export function removeLockForPid(lockPath: string, pid: number): void {
  const snapshot = readLockFile(lockPath);
  if (!snapshot) return;
  if (snapshot.lock !== null && snapshot.lock.pid !== pid) return;
  removeFileIfUnchanged(lockPath, snapshot.raw);
}

export { messageOf };
