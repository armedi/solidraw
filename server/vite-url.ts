import type { ViteDevServer } from "npm:vite@6.3.5";

/**
 * Origin of a listening Vite dev server. `resolvedUrls` reflects the port Vite
 * actually bound after falling back from an occupied one.
 */
export function viteLocalUrl(server: ViteDevServer): string {
  const local = server.resolvedUrls?.local?.[0];
  if (local) return local.replace(/\/$/, "");

  const addr = server.httpServer?.address();
  const port = typeof addr === "object" && addr ? addr.port : 5173;
  return `http://127.0.0.1:${port}`;
}
