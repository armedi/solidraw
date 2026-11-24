import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["packages/*/test/**/*.test.ts"],
    environment: "node",
    // Vitest 5 starts one worker per test file; the source-transaction tests do
    // hundreds of synchronous disk writes and take longer than 5 s when every
    // worker competes for the CPU on a loaded machine.
    testTimeout: 30_000,
  },
});
