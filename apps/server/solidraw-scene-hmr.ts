import type { Plugin } from "npm:vite@6.3.5";
import { sceneEntryPath } from "./scene-entry.ts";

/** Vite `/@fs` URL for a scene file outside the preview root. */
export function sceneHmrUrl(sceneEntry: string): string {
  const normalized = sceneEntry.replace(/\\/g, "/");
  return normalized.startsWith("/@fs/") ? normalized : `/@fs${normalized}`;
}

/**
 * The scene module is aliased as `@solidraw/scene` but Vite HMR reports updates
 * on the real `/@fs/.../App.tsx` id. React importers that only
 * `accept("@solidraw/scene")` never remount; dynamic `import("@solidraw/scene")`
 * can also stay cached — remount via the `/@fs` module url instead.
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
        },
      };
    },
    handleHotUpdate({ file, server, modules }) {
      if (file !== sceneEntry) return;
      for (const mod of modules) {
        server.moduleGraph.invalidateModule(mod);
      }
      server.ws.send({ type: "custom", event: "solidraw:scene-changed" });
    },
  };
}
