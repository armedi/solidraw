import { defineConfig } from "vite";

export default defineConfig({
  server: {
    cors: true,
  },
  build: {
    outDir: "dist",
    emptyOutDir: true,
  },
  optimizeDeps: {
    include: ["monaco-editor"],
  },
});
