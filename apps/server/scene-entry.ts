import { join } from "@std/path";

/** The scene a project is expected to expose as canvas content. */
export function sceneEntryPath(projectRoot: string): string {
  return join(projectRoot, "src", "App.tsx");
}

/** Vite `/@fs` URL for a scene file outside the preview root. */
export function sceneHmrUrl(sceneEntry: string): string {
  const normalized = sceneEntry.replace(/\\/g, "/");
  return normalized.startsWith("/@fs/") ? normalized : `/@fs${normalized}`;
}
