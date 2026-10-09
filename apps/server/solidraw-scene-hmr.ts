import type { ModuleNode, Plugin, ViteDevServer } from "npm:vite@6.3.5";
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
      let remountGeneration = 0;

      const modulesForPath = (file: string): ModuleNode[] => {
        const out: ModuleNode[] = [];
        for (const variant of [file, file.replace(/\\/g, "/")]) {
          const mods = server.moduleGraph.getModulesByFile(variant);
          if (mods) out.push(...mods);
        }
        return out;
      };

      const invalidateSceneModules = async (changedFile: string) => {
        try {
          const root = projectRoot.replace(/\\/g, "/");
          const seen = new Set<ModuleNode>();
          const queue: ModuleNode[] = [
            ...modulesForPath(sceneEntry),
            ...modulesForPath(changedFile),
          ];
          const urlCandidates = [hmrUrl, sceneEntry, `/@fs${sceneEntry.replace(/\\/g, "/")}`];
          for (const url of urlCandidates) {
            try {
              const byUrl = await server.moduleGraph.getModuleByUrl(url);
              if (byUrl) queue.push(byUrl);
            } catch {
              /* server shutting down or module gone */
            }
          }
          while (queue.length > 0) {
            const mod = queue.shift()!;
            if (seen.has(mod)) continue;
            seen.add(mod);
            for (const dep of mod.importedModules) {
              queue.push(dep);
            }
          }
          for (const mod of seen) {
            server.moduleGraph.invalidateModule(mod);
          }
        } catch {
          /* ignore during dev-server shutdown */
        }
      };

      const signalRemount = (changedFile: string) => {
        remountGeneration += 1;
        const revision = remountGeneration;
        void invalidateSceneModules(changedFile).finally(() => {
          setTimeout(() => {
            try {
              server.ws.send({
                type: "custom",
                event: "solidraw:scene-changed",
                data: { revision, changedFile },
              });
            } catch {
              /* ws closed */
            }
          }, 280);
        });
      };

      const schedule = (file: string) => {
        if (!changeAffectsOpenedScene(server, projectRoot, sceneEntry, file)) return;
        if (debounce) clearTimeout(debounce);
        debounce = setTimeout(() => {
          debounce = null;
          signalRemount(file);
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
