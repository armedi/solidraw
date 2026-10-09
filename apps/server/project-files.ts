import { join, relative } from "@std/path";
import type { FileEntry } from "../../bindings.d.ts";

const SKIP = new Set([
  "node_modules",
  ".git",
  "dist",
  ".vite",
  "_fresh",
]);

export async function listProjectFiles(root: string): Promise<FileEntry[]> {
  async function walk(dir: string): Promise<FileEntry[]> {
    const entries: FileEntry[] = [];
    for await (const entry of Deno.readDir(dir)) {
      if (SKIP.has(entry.name)) continue;
      const full = join(dir, entry.name);
      const rel = relative(root, full);
      if (entry.isDirectory) {
        entries.push({
          name: entry.name,
          path: rel,
          kind: "directory",
          children: await walk(full),
        });
      } else if (entry.isFile) {
        entries.push({ name: entry.name, path: rel, kind: "file" });
      }
    }
    entries.sort((a, b) => {
      if (a.kind !== b.kind) return a.kind === "directory" ? -1 : 1;
      return a.name.localeCompare(b.name);
    });
    return entries;
  }
  return walk(root);
}

export function resolveProjectPath(root: string, relPath: string): string {
  const normalized = relPath.replace(/^\//, "");
  const full = join(root, normalized);
  if (!full.startsWith(root)) {
    throw new Error("Path escapes project root");
  }
  return full;
}
