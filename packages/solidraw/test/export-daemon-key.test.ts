import { describe, expect, it } from "vitest";
import { spawn } from "node:child_process";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  DEFAULT_IDLE_MS,
  STATE_DIR_NAME,
  browserIdentity,
  browserIdentityMatches,
  daemonIdentity,
  exportIdleMs,
  killVerifiedBrowserTree,
  parseState,
  pidAlive,
  processExecutable,
  processStartTime,
} from "../src/export-daemon-key.ts";

describe("SOLIDRAW_EXPORT_IDLE_MS", () => {
  it("defaults to thirty minutes", () => {
    expect(exportIdleMs({})).toBe(DEFAULT_IDLE_MS);
    expect(exportIdleMs({ SOLIDRAW_EXPORT_IDLE_MS: "" })).toBe(DEFAULT_IDLE_MS);
    expect(exportIdleMs({ SOLIDRAW_EXPORT_IDLE_MS: "  " })).toBe(DEFAULT_IDLE_MS);
  });

  it("accepts 0 (until stopped) and normal millisecond values", () => {
    expect(exportIdleMs({ SOLIDRAW_EXPORT_IDLE_MS: "0" })).toBe(0);
    expect(exportIdleMs({ SOLIDRAW_EXPORT_IDLE_MS: "1500" })).toBe(1500);
    expect(exportIdleMs({ SOLIDRAW_EXPORT_IDLE_MS: "1800000" })).toBe(1_800_000);
  });

  it("rejects non-integers, non-numbers, and negatives", () => {
    for (const raw of ["1.5", "nope", "-1", "0x10", "NaN", "1e-1"]) {
      expect(() => exportIdleMs({ SOLIDRAW_EXPORT_IDLE_MS: raw })).toThrow(/SOLIDRAW_EXPORT_IDLE_MS/);
    }
  });

  it("clamps to setTimeout's maximum", () => {
    expect(exportIdleMs({ SOLIDRAW_EXPORT_IDLE_MS: "2147483647" })).toBe(2_147_483_647);
    expect(exportIdleMs({ SOLIDRAW_EXPORT_IDLE_MS: "9007199254740991" })).toBe(2_147_483_647);
  });
});

describe("daemonIdentity", () => {
  it("is stable for one install and separates key from installId", () => {
    const first = daemonIdentity({});
    const second = daemonIdentity({});
    expect(first.key).toBe(second.key);
    expect(first.installId).toBe(second.installId);
    expect(first.key).toMatch(/^[0-9a-f]{64}$/);
    expect(first.installId).toMatch(/^[0-9a-f]{64}$/);
    expect(first.key).not.toBe(first.installId);
  });

  it("puts the daemon files in the OS temp dir under the shared name", () => {
    const identity = daemonIdentity({});
    const dir = path.join(tmpdir(), STATE_DIR_NAME);
    expect(identity.stateDir).toBe(dir);
    expect(identity.statePath).toBe(path.join(dir, `${identity.key}.json`));
    expect(identity.lockPath).toBe(path.join(dir, `${identity.key}.lock`));
  });

  it("binds the key to the chosen browser, so a different browser is a different daemon", () => {
    const withoutBrowser = daemonIdentity({});
    const withBrowser = daemonIdentity({ SOLIDRAW_CHROMIUM: "/usr/bin/chromium" });
    expect(withBrowser.key).not.toBe(withoutBrowser.key);
    expect(withBrowser.installId).not.toBe(withoutBrowser.installId);
  });
});

/** A child this test owns; it stays alive until stopped explicitly. */
function spawnLongLived(): { pid: number; child: ReturnType<typeof spawn> } {
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
    stdio: "ignore",
  });
  return { pid: child.pid!, child };
}

async function stop(child: ReturnType<typeof spawn>): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
  child.kill("SIGKILL");
  await exited;
}

describe("browser identity verification", () => {
  it("accepts the process it captured and rejects every unknown shape", async () => {
    const { pid, child } = spawnLongLived();
    try {
      const identity = browserIdentity(pid);
      expect(identity).not.toBeNull();
      // On Linux the kernel-resolved executable is always readable for our own child.
      if (process.platform === "linux") {
        expect(identity!.exe).toBe(processExecutable(pid));
        expect(identity!.start).toMatch(/^\d+$/);
      }
      expect(browserIdentityMatches(pid, identity)).toBe(true);

      // No identity is a refusal: an old state file must not authorize a kill.
      expect(browserIdentityMatches(pid, null)).toBe(false);
      expect(browserIdentityMatches(pid, undefined)).toBe(false);
      expect(browserIdentityMatches(pid, { start: null, exe: null })).toBe(false);

      // A pid that does not exist can never match.
      expect(browserIdentityMatches(0, identity)).toBe(false);
      expect(browserIdentityMatches(-1, identity)).toBe(false);
      expect(browserIdentityMatches(1.5, identity)).toBe(false);
    } finally {
      await stop(child);
    }
  });

  it("rejects a different start time or executable for the same pid", async () => {
    const { pid, child } = spawnLongLived();
    try {
      const identity = browserIdentity(pid)!;
      const start = identity.start ?? "1";
      const exe = identity.exe ?? "/bin/true";
      // A reused pid would carry a different start time (or a different exe).
      expect(browserIdentityMatches(pid, { start: `${start}9`, exe })).toBe(false);
      expect(browserIdentityMatches(pid, { start, exe: `${exe}.other` })).toBe(false);
    } finally {
      await stop(child);
    }
  });

  it("does not match, and never kills, once the recorded process has exited", async () => {
    const { pid, child } = spawnLongLived();
    const identity = browserIdentity(pid)!;
    await stop(child);
    expect(pidAlive(pid)).toBe(false);
    expect(browserIdentityMatches(pid, identity)).toBe(false);
    expect(await killVerifiedBrowserTree(pid, identity)).toBe(false);
    // Nothing else was signalled: this process (and its group) is still alive.
    expect(pidAlive(process.pid)).toBe(true);
  });

  it("kills a verified tree it owns and reports whether it did", async () => {
    const { pid, child } = spawnLongLived();
    const identity = browserIdentity(pid)!;
    const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
    expect(await killVerifiedBrowserTree(pid, identity)).toBe(true);
    await exited;
    expect(pidAlive(pid)).toBe(false);
  });

  it("refuses a mismatched identity without touching the live process", async () => {
    const { pid, child } = spawnLongLived();
    try {
      const identity = browserIdentity(pid)!;
      const start = identity.start ?? "1";
      expect(await killVerifiedBrowserTree(pid, { start: `${start}9`, exe: identity.exe })).toBe(false);
      expect(pidAlive(pid), "a mismatched pid must be left running").toBe(true);
    } finally {
      await stop(child);
    }
  });

  it("carries the published identity through the state parser", () => {
    const base = {
      pid: 11,
      port: 1234,
      token: "t",
      key: "k",
      installId: "i",
      browserPid: 22,
    };
    const withIdentity = parseState(JSON.stringify({ ...base, browserIdentity: { start: "5", exe: "/b/chromium" } }));
    expect(withIdentity?.browserIdentity).toEqual({ start: "5", exe: "/b/chromium" });

    // Older state files have no identity: readable, but authorize no kill.
    expect(parseState(JSON.stringify(base))?.browserIdentity).toBeNull();
    expect(parseState(JSON.stringify({ ...base, browserIdentity: null }))?.browserIdentity).toBeNull();
    expect(parseState(JSON.stringify({ ...base, browserIdentity: "nope" }))?.browserIdentity).toBeNull();
    expect(
      parseState(JSON.stringify({ ...base, browserIdentity: { start: null, exe: null } }))?.browserIdentity,
    ).toBeNull();
  });

  it("reads no start time for a pid that is not running", () => {
    expect(processStartTime(0)).toBeNull();
    expect(processStartTime(-1)).toBeNull();
    expect(processStartTime(2_147_483_646)).toBeNull();
    expect(browserIdentity(null)).toBeNull();
    expect(processExecutable(0)).toBeNull();
  });
});
