import { defineConfig } from "@playwright/test";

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
  globalTeardown: "./e2e/global-teardown.ts",
  webServer: {
    command: `pnpm build && pnpm --filter @solidraw/example-basic exec vite --port ${PORT} --strictPort`,
    url: `http://localhost:${PORT}/`,
    reuseExistingServer: false,
    stdout: "pipe",
    timeout: 120_000,
  },
});
