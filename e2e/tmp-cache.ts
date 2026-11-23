import { createHash } from "node:crypto";
import { rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

/**
 * A temp project's Vite dep cache lives under the OS temp dir, keyed by the
 * project's absolute path (see `viteCacheDir` in packages/solidraw/src/server.ts).
 * It is reused across runs for a real project, but a throwaway test project
 * must take it with it: one ~18 MB directory per run otherwise accumulates
 * until the shared temp filesystem fills and later runs fail to write.
 */
export function removeViteCacheDir(projectRoot: string): void {
  const id = createHash("sha1").update(path.resolve(projectRoot)).digest("hex").slice(0, 16);
  const base = path.join(tmpdir(), "solidraw-vite");
  // Other layouts key the same project with a role suffix; remove them too so
  // a test project never leaves a cache behind under any naming scheme.
  for (const suffix of ["", "-export", "-daemon"]) {
    rmSync(path.join(base, `${id}${suffix}`), { recursive: true, force: true });
  }
}
