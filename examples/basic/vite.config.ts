import { defineConfig } from "vite";
import solid from "vite-plugin-solid";
import { resolve } from "node:path";
import { solidrawSourcePlugin } from "../../packages/vite-plugin-solid-source/index.mjs";

export default defineConfig({
  plugins: [
    solidrawSourcePlugin(),
    solid({
      solid: {
        generate: "universal",
        moduleName: "solid-js/universal",
      },
    }),
  ],
  resolve: {
    alias: {
      "@solidraw/renderer": resolve(__dirname, "../../packages/solid-tldraw-renderer/host.ts"),
      "@solidraw/universal-real": resolve(
        __dirname,
        "node_modules/solid-js/universal/dist/dev.js",
      ),
      "solid-js/universal": resolve(__dirname, "../../packages/solid-tldraw-renderer/index.ts"),
    },
  },
  server: {
    cors: true,
  },
});
