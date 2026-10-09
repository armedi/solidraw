import { join } from "@std/path";
import { createServer, type ViteDevServer } from "npm:vite@6.3.5";

export async function startShellDevServer(
  appRoot: string,
): Promise<ViteDevServer> {
  const server = await createServer({
    root: appRoot,
    cacheDir: join(appRoot, "node_modules", ".vite"),
    configFile: false,
    server: {
      port: 0,
      strictPort: false,
      cors: true,
    },
    optimizeDeps: {
      include: ["monaco-editor"],
    },
  });
  await server.listen();
  return server;
}
