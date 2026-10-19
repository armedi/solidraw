import { defineConfig } from "@playwright/test";

const PORT = Number(process.env.SOLIDRAW_E2E_PORT ?? 5173);

export default defineConfig({
  testDir: "e2e",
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
    // The real thing: `vite dev` in examples/basic, with the plugin from the workspace.
    command: `pnpm build && pnpm --filter @solidraw/example-basic exec vite --port ${PORT} --strictPort`,
    url: `http://localhost:${PORT}/`,
    reuseExistingServer: !process.env.CI,
    stdout: "pipe",
    timeout: 120_000,
  },
});
