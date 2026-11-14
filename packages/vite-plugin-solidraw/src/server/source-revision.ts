import { createHash } from "node:crypto";

export const sourceRevision = (source: string) => createHash("sha256").update(source).digest("hex");

/**
 * Contents of recently served and written revisions, so a batch whose locators
 * come from an older revision can be rebased across a later write (see
 * rebaseLocators in source-batch.ts). Content-addressed and bounded; a revision
 * that has been evicted is simply a conflict, as before.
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
