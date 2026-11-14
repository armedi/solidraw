/**
 * Serialized, latest-content, parse-validated, atomic source writes.
 *
 * - Every mutation of a path runs in a per-path queue (no interleaving).
 * - The mutation is built from the file as it is on disk *inside* the lock,
 *   so concurrent canvas edits and editor saves never clobber each other.
 * - JSX/TSX output is parsed before it is written; unparseable output is refused.
 * - Writes go to a temp file in the same directory and are renamed over the
 *   target, so watchers never observe a half-written file.
 * - Unchanged content is not written (no watcher → HMR feedback loop).
 */
import { promises as fs } from "node:fs";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { validateJsxSource } from "./jsx-locator.ts";
import { fileStamp, noteServerWrite, type Replacement } from "./source-revision.ts";

const queues = new Map<string, Promise<unknown>>();

export function isJsxPath(p: string): boolean {
  return /\.(tsx|jsx)$/i.test(p);
}

export function enqueue<T>(fullPath: string, op: () => Promise<T>): Promise<T> {
  const prev = queues.get(fullPath) ?? Promise.resolve();
  const next = prev.then(op, op);
  const settled = next.then(() => undefined, () => undefined);
  queues.set(fullPath, settled);
  void settled.then(() => { if (queues.get(fullPath) === settled) queues.delete(fullPath); });
  return next;
}

export async function readText(fullPath: string): Promise<string> {
  try {
    return await fs.readFile(fullPath, "utf8");
  } catch {
    return "";
  }
}

/** Atomic write (temp + rename); returns false when content is unchanged. */
export async function writeTextFileIfChanged(fullPath: string, content: string): Promise<boolean> {
  const existing = await readText(fullPath);
  if (existing === content) return false;
  const tmp = path.join(path.dirname(fullPath), `.solidraw-${randomUUID()}.tmp`);
  await fs.writeFile(tmp, content, "utf8");
  try {
    await fs.rename(tmp, fullPath);
  } catch (e) {
    await fs.rm(tmp, { force: true }).catch(() => {});
    throw e;
  }
  return true;
}

export type BuildResult =
  /** `replacement`: the one span this build replaced, when it is exactly one
   * (see noteServerWrite); any other write restarts the file's history. */
  | { ok: true; content: string; replacement?: Replacement }
  | { ok: false; error: string; locked?: boolean };

export type CommitResult =
  | { ok: true; written: boolean; content: string }
  | { ok: false; error: string; refusedParse?: boolean; locked?: boolean };

export function commitSource(
  fullPath: string,
  /** `stamp`: the file's stamp as read with `current`, undefined if it moved. */
  build: (current: string, stamp: string | undefined) => BuildResult | Promise<BuildResult>,
  onRefused?: (message: string) => void,
): Promise<CommitResult> {
  return enqueue(fullPath, async () => {
    const stampBefore = await fileStamp(fullPath);
    const current = await readText(fullPath);
    const stamp = stampBefore === await fileStamp(fullPath) ? stampBefore : undefined;
    const built = await build(current, stamp);
    if (!built.ok) return { ok: false, error: built.error, locked: built.locked };
    if (isJsxPath(fullPath)) {
      const valid = validateJsxSource(built.content);
      if (!valid.ok) {
        onRefused?.(`[solidraw] refusing to write unparseable JSX to ${fullPath}: ${valid.error}`);
        return { ok: false, error: valid.error, refusedParse: true };
      }
    }
    const written = await writeTextFileIfChanged(fullPath, built.content);
    if (written) noteServerWrite(fullPath, current, stamp, built.content, await fileStamp(fullPath), built.replacement);
    return { ok: true, written, content: built.content };
  });
}

export function readSerialized(fullPath: string): Promise<string> {
  return enqueue(fullPath, () => readText(fullPath));
}
