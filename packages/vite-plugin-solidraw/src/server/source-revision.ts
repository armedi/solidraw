import { createHash } from "node:crypto";

export const sourceRevision = (source: string) => createHash("sha256").update(source).digest("hex");

/**
 * Contents of recently served and written revisions, so the server can resolve
 * the locators of a batch that names an older revision (see recordedWrites).
 * Content-addressed and bounded; an evicted revision is simply a conflict.
 */
const MAX_REVISIONS = 64;
const contents = new Map<string, string>();

export function rememberSource(source: string): string {
  const revision = sourceRevision(source);
  contents.delete(revision);
  contents.set(revision, source);
  while (contents.size > MAX_REVISIONS) contents.delete(contents.keys().next().value!);
  return revision;
}

export function recallSource(revision: string): string | undefined {
  return contents.get(revision);
}

/**
 * A write the server made itself as exactly one replacement: the bytes
 * [start, start + oldLength) of `before` became [start, start + newLength) of
 * `after`. The span comes from the code that performed the replacement (the
 * Mermaid conversion, its undo and redo), never from comparing the two texts,
 * so "an element outside the span is untouched" is a fact, not an inference.
 */
export type RecordedWrite = { before: string; after: string; start: number; oldLength: number; newLength: number };

const MAX_WRITES_PER_FILE = 64;
/** Per file: the recorded write that produced each revision (latest wins). */
const writes = new Map<string, Map<string, RecordedWrite>>();

export function recordSourceWrite(file: string, before: string, after: string, start: number, oldLength: number, newLength: number) {
  const exact = Number.isInteger(start) && start >= 0 && oldLength >= 0 && newLength >= 0 &&
    start + oldLength <= before.length && before.length - oldLength + newLength === after.length &&
    before.slice(0, start) === after.slice(0, start) && before.slice(start + oldLength) === after.slice(start + newLength);
  if (!exact) throw new Error("A recorded source write must be exactly the one replacement that was made");
  const record = { before: rememberSource(before), after: rememberSource(after), start, oldLength, newLength };
  let forFile = writes.get(file);
  if (!forFile) writes.set(file, forFile = new Map());
  forFile.delete(record.after);
  forFile.set(record.after, record);
  while (forFile.size > MAX_WRITES_PER_FILE) forFile.delete(forFile.keys().next().value!);
}

/**
 * The recorded writes that lead from revision `from` to revision `to`, oldest
 * first, or undefined when any step was not recorded (an editor save, a
 * legacy API write, an evicted record): then identity cannot be established.
 */
export function recordedWrites(file: string, from: string, to: string): RecordedWrite[] | undefined {
  const forFile = writes.get(file);
  const chain: RecordedWrite[] = [];
  const seen = new Set<string>();
  for (let at = to; at !== from;) {
    const write = forFile?.get(at);
    if (!write || seen.has(at)) return undefined;
    seen.add(at);
    chain.unshift(write);
    at = write.before;
  }
  return chain;
}
