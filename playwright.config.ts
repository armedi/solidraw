import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { defineConfig } from "@playwright/test";

// Isolate the whole run before any worker or webServer exists: every CLI
// child, export daemon, browser profile, default export directory and test
// helper then shares this temp dir, and a developer's own daemon in the
// system temp dir is never touched. `global-teardown.ts` stops the run's
// daemon and removes this directory.
const RUN_TMP = process.env.SOLIDRAW_E2E_RUN_TMP ?? mkdtempSync(path.join(tmpdir(), "solidraw-e2e-"));
process.env.SOLIDRAW_E2E_RUN_TMP = RUN_TMP;
process.env.TMPDIR = RUN_TMP;
process.env.TMP = RUN_TMP;
process.env.TEMP = RUN_TMP;

const PORT = Number(process.env.SOLIDRAW_E2E_PORT ?? 5173);

export default defineConfig({
  testDir: "e2e",
  globalTeardown: "./e2e/global-teardown.ts",
  fullyParallel: false,
  workers: 1,
  timeout: 120_000,
  retries: 0,
  reporter: [["list"]],
  use: {
    baseURL: `http://localhost:${PORT}`,
    viewport: { width: 1400, height: 900 },
    headless: true,
  },
  webServer: {
    command: `pnpm build && pnpm --filter @solidraw/example-basic exec solidraw open --port ${PORT} --no-open`,
    url: `http://localhost:${PORT}/`,
    reuseExistingServer: false,
    stdout: "pipe",
    timeout: 120_000,
  },
});
