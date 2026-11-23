import { createHash, randomUUID } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";

/** Embedded in each page module; survives renames and drives stable tldraw page ids. */
export const PAGE_ID_RE = /@solidraw-page-id\s+(\S+)/;

export function readPageIdFromSource(source: string): string | null {
  const m = source.match(PAGE_ID_RE);
  return m?.[1] ?? null;
}

/**
 * Deterministic page id for read-only discovery (export mode), used when a page
 * file has no `@solidraw-page-id` comment. It is stable for a module path
 * across runs and is never written to disk.
 */
export function inMemoryPageId(modulePath: string): string {
  const digest = createHash("sha1").update(modulePath.replace(/\\/g, "/")).digest("hex").slice(0, 16);
  return `solidraw-${digest}`;
}

export function mintPageId(): string {
  return `solidraw-${randomUUID().replace(/-/g, "").slice(0, 16)}`;
}

export function withPageIdComment(source: string, id: string): string {
  if (PAGE_ID_RE.test(source)) {
    return source.replace(PAGE_ID_RE, `@solidraw-page-id ${id}`);
  }
  return `/** @solidraw-page-id ${id} */\n${source}`;
}

/**
 * Read id from disk, writing a new id into the file when missing.
 * Re-reads before the write so a concurrent restore that already has an id is not overwritten.
 */
export function ensurePageIdOnDisk(absFile: string, attempt = 0): string {
  if (attempt > 5) throw new Error(`Could not assign @solidraw-page-id in ${absFile}`);
  const src = readFileSync(absFile, "utf8");
  const existing = readPageIdFromSource(src);
  if (existing) return existing;
  const id = mintPageId();
  const next = withPageIdComment(src, id);
  const latest = readFileSync(absFile, "utf8");
  if (latest !== src) {
    const idNow = readPageIdFromSource(latest);
    if (idNow) return idNow;
    return ensurePageIdOnDisk(absFile, attempt + 1);
  }
  writeFileSync(absFile, next, "utf8");
  return id;
}

export function readPageIdFromDisk(absFile: string): string {
  return ensurePageIdOnDisk(absFile);
}
