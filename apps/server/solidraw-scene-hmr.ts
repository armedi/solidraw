import type { Plugin, ViteDevServer } from "npm:vite@6.3.5";
import { changeAffectsOpenedScene } from "./scene-import-graph.ts";
import { sceneEntryPath, sceneHmrUrl } from "./scene-entry.ts";

export { sceneHmrUrl } from "./scene-entry.ts";

/**
 * HMR bridge for whichever project folder is currently opened: remount when files
 * in that project's scene import graph change (not only `src/App.tsx`).
 */
export function solidrawSceneHmrPlugin(projectRoot: string): Plugin {
  const sceneEntry = sceneEntryPath(projectRoot);
  const hmrUrl = sceneHmrUrl(sceneEntry);
  const sceneNorm = sceneEntry.replace(/\\/g, "/");

  let scheduleRemount: ((file: string) => void) | null = null;

  const notifySceneChange = (server: ViteDevServer) => {
    for (const id of [hmrUrl, sceneEntry]) {
      const sceneMod = server.moduleGraph.getModuleById(id);
      if (sceneMod) server.moduleGraph.invalidateModule(sceneMod);
    }
    server.ws.send({ type: "custom", event: "solidraw:scene-changed" });
  };

  return {
    name: "solidraw-scene-hmr",
    config() {
      return {
        define: {
          "import.meta.env.VITE_SOLIDRAW_SCENE_HMR_URL": JSON.stringify(hmrUrl),
          "import.meta.env.VITE_SOLIDRAW_PROJECT_ROOT": JSON.stringify(
            projectRoot.replace(/\\/g, "/"),
          ),
        },
      };
    },
    configureServer(server) {
      let debounce: ReturnType<typeof setTimeout> | null = null;
      scheduleRemount = (file: string) => {
        const f = file.replace(/\\/g, "/");
        const affects = f === sceneNorm ||
          changeAffectsOpenedScene(server, projectRoot, sceneEntry, file);
        if (!affects) return;
        if (debounce) clearTimeout(debounce);
        debounce = setTimeout(() => notifySceneChange(server), 50);
      };
      server.watcher.add(projectRoot);
      server.watcher.on("change", scheduleRemount);
      server.watcher.on("add", scheduleRemount);
    },
    handleHotUpdate({ file, server, modules }) {
      if (!changeAffectsOpenedScene(server, projectRoot, sceneEntry, file)) {
        return;
      }
      for (const mod of modules) {
        server.moduleGraph.invalidateModule(mod);
      }
      scheduleRemount?.(file);
    },
  };
}
