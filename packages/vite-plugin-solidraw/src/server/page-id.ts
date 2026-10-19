import { randomUUID } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";

/** Embedded in each page module; survives renames and drives stable tldraw page ids. */
export const PAGE_ID_RE = /@solidraw-page-id\s+(\S+)/;

export function readPageIdFromSource(source: string): string | null {
  const m = source.match(PAGE_ID_RE);
  return m?.[1] ?? null;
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

/** Read id from disk, writing a new id into the file when missing. */
export function ensurePageIdOnDisk(absFile: string): string {
  const src = readFileSync(absFile, "utf8");
  const existing = readPageIdFromSource(src);
  if (existing) return existing;
  const id = mintPageId();
  writeFileSync(absFile, withPageIdComment(src, id), "utf8");
  return id;
}

export function readPageIdFromDisk(absFile: string): string {
  return ensurePageIdOnDisk(absFile);
}
