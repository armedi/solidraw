import { describe, expect, it } from "vitest";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  DEFAULT_IDLE_MS,
  STATE_DIR_NAME,
  daemonIdentity,
  exportIdleMs,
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
