import { join } from "@std/path";
import { createServer, type ViteDevServer } from "npm:vite@6.3.5";
import solid from "npm:vite-plugin-solid@2.11.7";
import react from "npm:@vitejs/plugin-react@4.7.0";
import { solidrawSourcePlugin } from "@solidraw/vite-plugin-solid-source";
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

/** The scene a project is expected to expose as canvas content. */
export function sceneEntryPath(projectRoot: string): string {
  return join(projectRoot, "src", "App.tsx");
}

/**
 * The real `solid-js/universal` runtime behind the `solid-js/universal` alias.
 * Prefer the opened project's copy so the scene and the runtime share one solid
 * instance; fall back to the workspace copy for projects without node_modules.
 */
function universalRuntimePath(projectRoot: string, repoRoot: string): string {
  const projectCopy = join(
    projectRoot,
    "node_modules",
    "solid-js",
    "universal",
    "dist",
    "dev.js",
  );
  if (fileExists(projectCopy)) return projectCopy;
  return join(
    repoRoot,
    "node_modules",
    "solid-js",
    "universal",
    "dist",
    "dev.js",
  );
}

/**
 * Vite server for SoliDraw's own preview chrome (`packages/design-ui`). The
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

  const designUiRoot = join(repoRoot, "packages", "design-ui");
  const sceneEntry = sceneEntryPath(projectRoot);
  const hasScene = fileExists(sceneEntry);

  const server = await createServer({
    root: designUiRoot,
    cacheDir: join(repoRoot, "node_modules", ".vite", "preview"),
    configFile: false,
    plugins: [
      solidrawSourcePlugin(),
      // React chrome (`src/**.tsx`), minus the Solid files the `solid` plugin owns.
      react({
        include: [/\.tsx$/],
        exclude: [/App\.tsx$/, /SceneMissing\.tsx$/],
      }),
      solid({
        include: [/App\.tsx$/, /SceneMissing\.tsx$/],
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
        "@solidraw/universal-real": universalRuntimePath(projectRoot, repoRoot),
        "solid-js/universal": join(
          repoRoot,
          "packages",
          "solid-tldraw-renderer",
          "index.ts",
        ),
        "@solidraw/scene": hasScene
          ? sceneEntry
          : join(designUiRoot, "src", "SceneMissing.tsx"),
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
