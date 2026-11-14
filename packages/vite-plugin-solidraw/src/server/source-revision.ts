import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";

export const sourceRevision = (source: string) => createHash("sha256").update(source).digest("hex");

/**
 * What the file system says about a file's last write: mtime, size and inode
 * (atomic saves change the inode). A write the server did not make changes it
 * even when the content comes back byte-identical. Undefined when it cannot be
 * read. mtime is coarse (milliseconds or a kernel tick), so an in-place write
 * of the same size in the same tick as ours is not visible here.
 */
export async function fileStamp(fullPath: string): Promise<string | undefined> {
  try {
    const s = await fs.stat(fullPath);
    return `${s.mtimeMs}:${s.size}:${s.ino}`;
  } catch {
    return undefined;
  }
}

/** The one replacement a write made: [start, start + oldLength) of the text
 * before became [start, start + newLength) of the text after. */
export type Replacement = { start: number; oldLength: number; newLength: number };
/** A recorded write: the exact replacement, from the code that performed it. */
export type RecordedWrite = Replacement & { before: string; after: string };

/**
 * Per file, the server's linear history of its own writes since the last point
 * it could vouch for: positions [base, entries[0].after, …, head], with each
 * position's content. Only writes that are one known replacement (the Mermaid
 * conversion, its undo and redo) extend it; every other write the server makes
 * restarts it at its result, and any write the server did not make (seen by
 * content or by stamp) restarts it at the current content. Revisions are
 * located by position, never looked up by hash, so a hash that repeats is
 * ambiguous rather than a shortcut through history.
 */
type FileLog = { contents: string[]; revisions: string[]; entries: RecordedWrite[]; stamp: string };
const MAX_ENTRIES = 32;
const logs = new Map<string, FileLog>();

const fresh = (content: string, stamp: string): FileLog => ({ contents: [content], revisions: [sourceRevision(content)], entries: [], stamp });
const isHead = (log: FileLog | undefined, content: string, stamp: string | undefined): log is FileLog =>
  !!log && !!stamp && log.stamp === stamp && log.revisions.at(-1) === sourceRevision(content);
const exact = (before: string, after: string, r: Replacement) =>
  Number.isInteger(r.start) && r.start >= 0 && r.oldLength >= 0 && r.newLength >= 0 &&
  r.start + r.oldLength <= before.length && before.length - r.oldLength + r.newLength === after.length &&
  before.slice(0, r.start) === after.slice(0, r.start) && before.slice(r.start + r.oldLength) === after.slice(r.start + r.newLength);

/**
 * Call inside the file's lock, right after the server's own write landed.
 * `before`/`beforeStamp` are the file as read when the lock was taken;
 * `afterStamp` is read after the rename. A replacement that does not match the
 * two texts exactly is treated as no record at all.
 */
export function noteServerWrite(fullPath: string, before: string, beforeStamp: string | undefined, after: string, afterStamp: string | undefined, replacement?: Replacement) {
  if (!afterStamp) { logs.delete(fullPath); return; }
  if (!replacement || !exact(before, after, replacement)) { logs.set(fullPath, fresh(after, afterStamp)); return; }
  let log = logs.get(fullPath);
  if (!isHead(log, before, beforeStamp)) log = fresh(before, afterStamp);
  log.entries.push({ ...replacement, before: sourceRevision(before), after: sourceRevision(after) });
  log.contents.push(after);
  log.revisions.push(sourceRevision(after));
  log.stamp = afterStamp;
  while (log.entries.length > MAX_ENTRIES) { log.entries.shift(); log.contents.shift(); log.revisions.shift(); }
  logs.set(fullPath, log);
}

/**
 * Call inside the file's lock with the file as just read. The content at
 * `revision` and the recorded writes from it to the current content, or
 * undefined when that cannot be established: the file was written by someone
 * else since the server's last write (the history restarts here), the revision
 * is not in the history, or it occurs more than once in it.
 */
export function recordedHistory(fullPath: string, revision: string, current: string, stamp: string | undefined): { source: string; writes: RecordedWrite[] } | undefined {
  const log = logs.get(fullPath);
  if (!isHead(log, current, stamp)) {
    if (stamp) logs.set(fullPath, fresh(current, stamp)); else logs.delete(fullPath);
    return undefined;
  }
  const at = log.revisions.flatMap((r, i) => r === revision ? [i] : []);
  if (at.length !== 1) return undefined;
  return { source: log.contents[at[0]], writes: log.entries.slice(at[0]) };
}
