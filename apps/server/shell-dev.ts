import { join } from "@std/path";
import { createServer, type ViteDevServer } from "npm:vite@6.3.5";

/**
 * Vite server for the SoliDraw shell (`apps/shell`). Runtime deps (monaco-editor) are
 * hoisted to the workspace root `node_modules`, so the repo root must be in the
 * serving allow list.
 */
export async function startShellDevServer(
  appRoot: string,
  repoRoot: string,
): Promise<ViteDevServer> {
  const server = await createServer({
    root: appRoot,
    cacheDir: join(repoRoot, "node_modules", ".vite", "shell"),
    configFile: false,
    server: {
      port: 0,
      strictPort: false,
      cors: true,
      fs: {
        allow: [appRoot, repoRoot],
      },
    },
    optimizeDeps: {
      include: ["monaco-editor"],
    },
  });
  await server.listen();
  return server;
}
