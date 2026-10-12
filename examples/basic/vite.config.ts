import { defineConfig } from "vite";
import solidraw from "vite-plugin-solidraw";

export default defineConfig({
  plugins: [solidraw({ entry: "src/App.tsx" })],
});
