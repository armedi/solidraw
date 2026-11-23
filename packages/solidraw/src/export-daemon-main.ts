/**
 * Dedicated daemon entry point: `node <install>/dist/export-daemon-main.js`.
 *
 * Only Node builtins and the light identity/lock module load before the lock
 * is held, so a concurrent daemon that loses the election never pays for Vite
 * or Playwright. stdio is ignored (the spawning client detaches it): job output
 * travels through the job's sink, never this process's stdout/stderr.
 */
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  acquireDaemonLock,
  createDaemonStateDir,
  createDaemonToken,
  daemonIdentity,
  exportIdleMs,
} from "./export-daemon-key.js";

export async function runExportDaemonMain(): Promise<void> {
  // Validate before anything else: a bad environment is a loud failure, not a
  // silently misconfigured daemon.
  const idleMs = exportIdleMs();
  const identity = daemonIdentity();
  createDaemonStateDir(identity.stateDir);
  const nonce = createDaemonToken();
  const acquired = await acquireDaemonLock(identity.lockPath, identity.statePath, identity.key, nonce);
  if (!acquired) return;
  const { runExportDaemon } = await import("./export-daemon.js");
  await runExportDaemon({ identity, nonce, token: createDaemonToken(), idleMs });
}

const isDirectRun = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isDirectRun) {
  runExportDaemonMain().catch((error: unknown) => {
    try {
      process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    } catch {
      /* stdio is ignored */
    }
    process.exit(1);
  });
}
