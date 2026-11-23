import { execFileSync } from "node:child_process";
import { readFileSync, readdirSync, rmSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const CLI = path.join(REPO, "packages/solidraw/bin/solidraw.js");
const PORT = Number(process.env.SOLIDRAW_E2E_PORT ?? 5173);

/** The run's isolated temp env, shared with every CLI child of the run. */
function runEnv(): NodeJS.ProcessEnv {
  const dir = process.env.SOLIDRAW_E2E_RUN_TMP;
  if (!dir) return { ...process.env };
  return { ...process.env, TMPDIR: dir, TMP: dir, TEMP: dir };
}

/** PIDs of this run's export daemons and their browsers (Linux only). */
function runExportPids(): number[] {
  const dir = process.env.SOLIDRAW_E2E_RUN_TMP;
  if (!dir || process.platform !== "linux") return [];
  const needle = `TMPDIR=${dir}`;
  const pids: number[] = [];
  for (const entry of readdirSync("/proc")) {
    if (!/^\d+$/.test(entry)) continue;
    let environ: string[];
    let cmdline: string;
    try {
      environ = readFileSync(`/proc/${entry}/environ`, "utf8").split("\0");
      cmdline = readFileSync(`/proc/${entry}/cmdline`, "utf8");
    } catch {
      continue;
    }
    if (!environ.includes(needle)) continue;
    // Only the daemon and its browsers: the dev server and the test runner's
    // own browser must not be touched here.
    if (!cmdline.includes("export-daemon-main.js") && !/chrom(e|ium)|chrome-headless-shell/.test(cmdline)) continue;
    pids.push(Number(entry));
  }
  return pids;
}

/**
 * Always stops the run's shared export daemon, independent of the dev-server
 * port logic below. Errors are swallowed: the run may never have started a
 * daemon, or the build may be missing.
 */
function stopExportDaemon(): void {
  const dir = process.env.SOLIDRAW_E2E_RUN_TMP;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    if (dir && runExportPids().length === 0) return;
    try {
      execFileSync(process.execPath, [CLI, "export", "--stop"], {
        env: runEnv(),
        stdio: "ignore",
        timeout: 90_000,
      });
    } catch {
      /* no daemon, no dist, an early failure, or a transient spawn error */
    }
    if (!dir) return;
  }
}

/**
 * Last resort for a run whose daemon would not stop (a failed spawn during
 * teardown, a wedged shutdown): the daemon and every browser launched with the
 * run's temp dir are killed here. Only this run's processes match.
 */
function killRunLeftovers(): void {
  for (const pid of runExportPids()) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      /* already gone */
    }
  }
}

/** Release the dev-server port after a run so back-to-back runs can bind it. */
function releasePort(): void {
  try {
    const pids = execFileSync("lsof", ["-ti", `:${PORT}`, "-sTCP:LISTEN"], { encoding: "utf8" }).trim();
    if (!pids) return;
    for (const pid of pids.split(/\s+/)) {
      try {
        execFileSync("kill", ["-TERM", pid], { stdio: "ignore" });
      } catch {
        /* already gone */
      }
    }
  } catch {
    /* port free */
  }
}

/** Remove the run's isolated temp tree only after its daemon and browser are gone. */
function removeRunTmp(): void {
  const dir = process.env.SOLIDRAW_E2E_RUN_TMP;
  if (!dir) return;
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch {
    /* best effort */
  }
}

export default async function globalTeardown() {
  await new Promise((resolve) => setTimeout(resolve, 300));
  stopExportDaemon();
  try {
    releasePort();
  } catch {
    /* already handled inside */
  }
  killRunLeftovers();
  await new Promise((resolve) => setTimeout(resolve, 200));
  removeRunTmp();
}
