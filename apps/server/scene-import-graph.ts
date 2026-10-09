import type { ModuleNode, ViteDevServer } from "npm:vite@6.3.5";
import { sceneHmrUrl } from "./scene-entry.ts";

export function normalizeFsPath(file: string): string {
  return file.replace(/\\/g, "/");
}

export function isUnderProjectRoot(file: string, projectRoot: string): boolean {
  const f = normalizeFsPath(file);
  const root = normalizeFsPath(projectRoot).replace(/\/$/, "");
  return f === root || f.startsWith(`${root}/`);
}

/** Walk importers from `start` until we reach the opened project's scene entry module. */
export function moduleReachableFromSceneEntry(
  sceneEntry: string,
  start: ModuleNode,
): boolean {
  const sceneNorm = normalizeFsPath(sceneEntry);
  const queue: ModuleNode[] = [start];
  const seen = new Set<string>();

  while (queue.length > 0) {
    const mod = queue.shift()!;
    const id = mod.id ?? mod.url;
    if (id && seen.has(id)) continue;
    if (id) seen.add(id);

    if (mod.file && normalizeFsPath(mod.file) === sceneNorm) return true;

    for (const importer of mod.importers) {
      queue.push(importer);
    }
  }
  return false;
}

/**
 * True when `changedFile` belongs to the opened project and sits on an importer
 * chain up to the scene entry (including the entry itself and imported modules).
 */
export function changeAffectsOpenedScene(
  server: ViteDevServer,
  projectRoot: string,
  sceneEntry: string,
  changedFile: string,
): boolean {
  const normalized = normalizeFsPath(changedFile);
  const sceneNorm = normalizeFsPath(sceneEntry);

  if (normalized === sceneNorm) return true;
  if (!isUnderProjectRoot(normalized, projectRoot)) return false;

  const mods = server.moduleGraph.getModulesByFile(changedFile);
  if (!mods || mods.size === 0) return false;

  for (const mod of mods) {
    if (moduleReachableFromSceneEntry(sceneEntry, mod)) return true;
  }
  return false;
}
