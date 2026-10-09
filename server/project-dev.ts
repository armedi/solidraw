import { createServer, type ViteDevServer } from "npm:vite@6.3.5";
import solid from "npm:vite-plugin-solid@2.11.7";
import react from "npm:@vitejs/plugin-react@4.7.0";
import { join } from "@std/path";
import { solidrawSourcePlugin } from "../packages/vite-plugin-solid-source/mod.ts";

export type DevServerHandle = {
  url: string;
  server: ViteDevServer;
  logs: string[];
};

export async function startProjectDevServer(
  projectRoot: string,
  repoRoot: string,
): Promise<DevServerHandle> {
  const logs: string[] = [];
  const log = (line: string) => {
    logs.push(line);
    if (logs.length > 500) logs.shift();
    console.log(`[project-dev] ${line}`);
  };

  const rendererPath = join(
    repoRoot,
    "packages",
    "solid-tldraw-renderer",
    "index.ts",
  );
  const universalReal = join(
    projectRoot,
    "node_modules",
    "solid-js",
    "universal",
    "dist",
    "dev.js",
  );

  const server = await createServer({
    root: projectRoot,
    cacheDir: join(projectRoot, "node_modules", ".vite"),
    configFile: false,
    plugins: [
      solidrawSourcePlugin(),
      react({ include: [/design-ui\/.*\.jsx$/, /preview\.jsx$/] }),
      solid({
        include: [/App\.tsx$/],
        solid: {
          generate: "universal",
          moduleName: "solid-js/universal",
        },
      }),
    ],
    resolve: {
      alias: {
        "@solidraw/renderer": join(
          repoRoot,
          "packages",
          "solid-tldraw-renderer",
          "host.ts",
        ),
        "@solidraw/universal-real": universalReal,
        "solid-js/universal": rendererPath,
      },
    },
    server: {
      port: 0,
      strictPort: false,
      cors: true,
    },
    customLogger: {
      info: (msg) => log(msg),
      warn: (msg) => log(`warn: ${msg}`),
      warnOnce: (msg) => log(`warn: ${msg}`),
      error: (msg) => log(`error: ${msg}`),
      clearScreen: () => {},
      hasErrorLogged: () => false,
      hasWarned: false,
    },
  });

  await server.listen();
  const addr = server.httpServer?.address();
  const port = typeof addr === "object" && addr ? addr.port : 5173;
  const url = `http://127.0.0.1:${port}`;
  log(`Dev server listening at ${url}`);
  return { url, server, logs };
}

export async function stopProjectDevServer(handle: DevServerHandle | null) {
  if (handle) {
    await handle.server.close();
  }
}
