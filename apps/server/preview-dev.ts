import { join } from "@std/path";
import { sceneEntryPath } from "./scene-entry.ts";
import { createServer, type ViteDevServer } from "npm:vite@6.3.5";
import solid from "npm:vite-plugin-solid@2.11.7";
import react from "npm:@vitejs/plugin-react@4.7.0";
// Resolved by package name through the plugin package's `deno.json` entry
// (`mod.ts`); the plugin's npm dependencies come from its `package.json`, so
// Deno can load it without a `node_modules` directory (e.g. `deno desktop`).
import { solidrawSourcePlugin } from "@solidraw/vite-plugin-solid-source";
import { solidrawSceneHmrPlugin } from "./solidraw-scene-hmr.ts";
import { viteLocalUrl } from "./vite-url.ts";

export type DevServerHandle = {
  url: string;
  server: ViteDevServer;
  logs: string[];
};

function fileExists(path: string): boolean {
  try {
    return Deno.statSync(path).isFile;
  } catch {
    return false;
  }
}

/** Every `.tsx` under the opened project folder (scene import graph). */
export function openedProjectTsxPattern(projectRoot: string): RegExp {
  const normalized = projectRoot.replace(/\\/g, "/").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`${normalized}/.*\\.tsx$`);
}

export { sceneEntryPath } from "./scene-entry.ts";

/**
 * Vite server for SoliDraw's own preview chrome (`apps/preview`). The
 * opened project only supplies the canvas scene at `src/App.tsx`, aliased as
 * `@solidraw/scene`; everything else — tldraw, the panels, the canvas↔code
 * bridge — belongs to SoliDraw.
 */
export async function startPreviewDevServer(
  projectRoot: string,
  repoRoot: string,
): Promise<DevServerHandle> {
  const logs: string[] = [];
  const log = (line: string) => {
    logs.push(line);
    if (logs.length > 500) logs.shift();
    console.log(`[preview-dev] ${line}`);
  };

  const previewRoot = join(repoRoot, "apps", "preview");
  const sceneEntry = sceneEntryPath(projectRoot);
  const hasScene = fileExists(sceneEntry);
  const openedProjectTsx = openedProjectTsxPattern(projectRoot);

  const server = await createServer({
    root: previewRoot,
    cacheDir: join(repoRoot, "node_modules", ".vite", "preview"),
    configFile: false,
    plugins: [
      solidrawSceneHmrPlugin(projectRoot),
      solidrawSourcePlugin(),
      // React chrome (`src/**.tsx`), minus the Solid files the `solid` plugin owns.
      react({
        include: [/\.tsx$/],
        exclude: [/App\.tsx$/, /SceneMissing\.tsx$/, openedProjectTsx],
      }),
      solid({
        include: [/App\.tsx$/, /SceneMissing\.tsx$/, openedProjectTsx],
        solid: {
          generate: "universal",
          moduleName: "@solidraw/renderer",
        },
      }),
    ],
    resolve: {
      alias: {
        "@solidraw/renderer": join(
          repoRoot,
          "packages",
          "solid-tldraw-renderer",
          "src",
          "index.ts",
        ),
        "@solidraw/scene": hasScene
          ? sceneEntry
          : join(previewRoot, "src", "SceneMissing.tsx"),
      },
    },
    server: {
      port: 0,
      strictPort: false,
      cors: true,
      fs: {
        // The scene lives outside the preview root (the opened project folder).
        allow: [repoRoot, projectRoot],
      },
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
  const url = viteLocalUrl(server);
  log(
    hasScene
      ? `Preview listening at ${url} (scene: ${sceneEntry})`
      : `Preview listening at ${url} (no src/App.tsx in ${projectRoot})`,
  );
  return { url, server, logs };
}

export async function stopPreviewDevServer(handle: DevServerHandle | null) {
  if (handle) {
    await handle.server.close();
  }
}
