import { join } from "@std/path";

/** The scene a project is expected to expose as canvas content. */
export function sceneEntryPath(projectRoot: string): string {
  return join(projectRoot, "src", "App.tsx");
}
