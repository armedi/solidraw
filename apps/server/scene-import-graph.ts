import type { ModuleNode, ViteDevServer } from "npm:vite@6.3.5";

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

function moduleFilePathVariants(file: string): string[] {
  const normalized = normalizeFsPath(file);
  const out = new Set<string>([file, normalized]);
  if (normalized.includes("/")) out.add(normalized.replace(/\//g, "\\"));
  return [...out];
}

function collectModulesByFile(server: ViteDevServer, file: string): ModuleNode[] {
  const mods: ModuleNode[] = [];
  for (const variant of moduleFilePathVariants(file)) {
    const byFile = server.moduleGraph.getModulesByFile(variant);
    if (byFile) mods.push(...byFile);
  }
  return mods;
}

/** Walk `importedModules` from the scene entry (works when `importers` links are stale). */
export function fileIsDependencyOfSceneEntry(
  server: ViteDevServer,
  sceneEntry: string,
  changedFile: string,
): boolean {
  const target = normalizeFsPath(changedFile);
  const queue = collectModulesByFile(server, sceneEntry);
  const seen = new Set<ModuleNode>();

  while (queue.length > 0) {
    const mod = queue.shift()!;
    if (seen.has(mod)) continue;
    seen.add(mod);

    if (mod.file && normalizeFsPath(mod.file) === target) return true;

    for (const dep of mod.importedModules) {
      queue.push(dep);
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

  const mods = collectModulesByFile(server, changedFile);
  for (const mod of mods) {
    if (moduleReachableFromSceneEntry(sceneEntry, mod)) return true;
  }
  return fileIsDependencyOfSceneEntry(server, sceneEntry, changedFile);
}
