import type { Plugin, ViteDevServer } from "npm:vite@6.3.5";
import { changeAffectsOpenedScene } from "./scene-import-graph.ts";
import { sceneEntryPath, sceneHmrUrl } from "./scene-entry.ts";

export { sceneHmrUrl } from "./scene-entry.ts";

/**
 * HMR bridge for whichever project folder is currently opened: one debounced
 * remount signal per source edit (no fs watcher, no module invalidation loop).
 */
export function solidrawSceneHmrPlugin(projectRoot: string): Plugin {
  const sceneEntry = sceneEntryPath(projectRoot);
  const hmrUrl = sceneHmrUrl(sceneEntry);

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
      let lastSignalMs = 0;

      const signalRemount = () => {
        const now = Date.now();
        if (now - lastSignalMs < 250) return;
        lastSignalMs = now;
        server.ws.send({ type: "custom", event: "solidraw:scene-changed" });
      };

      const schedule = (file: string) => {
        if (!changeAffectsOpenedScene(server, projectRoot, sceneEntry, file)) return;
        if (debounce) clearTimeout(debounce);
        debounce = setTimeout(() => {
          debounce = null;
          signalRemount();
        }, 60);
      };

      (server as ViteDevServer & { __solidrawScheduleSceneRemount?: (f: string) => void })
        .__solidrawScheduleSceneRemount = schedule;
    },
    handleHotUpdate({ file, server }) {
      const schedule = (server as ViteDevServer & { __solidrawScheduleSceneRemount?: (f: string) => void })
        .__solidrawScheduleSceneRemount;
      schedule?.(file);
    },
  };
}
