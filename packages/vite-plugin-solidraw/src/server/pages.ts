import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { readPageDisplayNameFromSource, resolvePageDisplayName, setPageDisplayNameInSource } from "./page-display-name.ts";
import {
  applyPageOrder,
  META_JS,
  META_TS,
  patchMetaForSlugCreate,
  patchMetaForSlugDelete,
  patchMetaForSlugRename,
  readPagesMetaFromDisk,
  writePageOrderToMeta,
} from "./page-meta.ts";
import { inMemoryPageId, mintPageId, readPageIdFromDisk, readPageIdFromSource, withPageIdComment } from "./page-id.ts";
import { jsxTextChild } from "./jsx-text.ts";

const posix = (p: string) => p.replace(/\\/g, "/");

/**
 * How discovery resolves a page's `tldrawIdKey`.
 * - `ensure` (editor): write a `@solidraw-page-id` comment into files that lack one.
 * - `read-only` (export): never write; a file without a comment gets a
 *   deterministic in-memory key so the same discovery ordering still applies.
 */
export type PageIdPolicy = "ensure" | "read-only";

export type PageSpec = {
  /** tldraw page tab label (from `export const name` or file/folder slug). */
  name: string;
  /** File or folder basename on disk (no extension). Not sanitized for display. */
  slug: string;
  /** Project-root-relative module path (posix). */
  modulePath: string;
  /** Stable tldraw page id suffix passed to PageRecordType.createId (from `@solidraw-page-id` in source). */
  tldrawIdKey: string;
  /** When true, canvas rename rewrites `export const name` instead of moving files. */
  nameFromExport: boolean;
};

const INDEX_NAMES = ["index.tsx", "index.jsx"] as const;
const PAGE_EXT = /\.(tsx|jsx)$/;

/** Stable, filesystem-safe slug for new page files/folders only (not display titles). */
export function sanitizePageName(raw: string): string {
  let name = String(raw ?? "")
    .trim()
    .replace(/[/\\]+/g, "-")
    .replace(/\.(tsx|jsx)$/i, "");
  name = name.replace(/[^a-zA-Z0-9_-]+/g, "-").replace(/^-+|-+$/g, "");
  if (!name) name = "page";
  if (/^\d/.test(name)) name = `p-${name}`;
  return name.slice(0, 64);
}

function isPageFile(name: string): boolean {
  return PAGE_EXT.test(name);
}

function indexInDir(dir: string): string | null {
  for (const idx of INDEX_NAMES) {
    const p = path.join(dir, idx);
    if (existsSync(p) && statSync(p).isFile()) return idx;
  }
  return null;
}

function specForAbsFile(
  root: string,
  pagesDir: string,
  absFile: string,
  slug: string,
  policy: PageIdPolicy = "ensure",
): PageSpec {
  const modulePath = posix(path.relative(root, absFile));
  const source = readFileSync(absFile, "utf8");
  const tldrawIdKey = policy === "read-only"
    ? readPageIdFromSource(source) ?? inMemoryPageId(modulePath)
    : readPageIdFromDisk(absFile);
  const displayInfo = readPageDisplayNameFromSource(source);
  const name = resolvePageDisplayName(source, slug);
  return {
    name,
    slug,
    modulePath,
    tldrawIdKey,
    nameFromExport: displayInfo.kind === "literal",
  };
}

/** A page file can disappear between readdir and read (rename/delete). Skip it instead of crashing the dev server. */
function readPageSpec(
  root: string,
  pagesDir: string,
  absFile: string,
  slug: string,
  policy: PageIdPolicy = "ensure",
): PageSpec | null {
  try {
    if (!existsSync(absFile)) return null;
    return specForAbsFile(root, pagesDir, absFile, slug, policy);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw e;
  }
}

function discoverPageEntryFiles(root: string, pagesDir: string): Array<{ absFile: string; slug: string }> {
  const absDir = path.resolve(root, pagesDir);
  if (!existsSync(absDir) || !statSync(absDir).isDirectory()) return [];

  const specs: Array<{ absFile: string; slug: string }> = [];
  for (const ent of readdirSync(absDir, { withFileTypes: true })) {
    if (ent.name.startsWith(".")) continue;
    if (ent.name === META_TS || ent.name === META_JS) continue;
    if (ent.isFile() && isPageFile(ent.name)) {
      const slug = ent.name.replace(/\.(tsx|jsx)$/i, "");
      specs.push({ absFile: path.join(absDir, ent.name), slug });
      continue;
    }
    if (ent.isDirectory()) {
      const idx = indexInDir(path.join(absDir, ent.name));
      if (!idx) continue;
      specs.push({ absFile: path.join(absDir, ent.name, idx), slug: ent.name });
    }
  }
  return specs;
}

/** Read-only entry discovery: unlike manifest loading, never seeds page ids. */
export function discoverPageModulePaths(root: string, pagesDir = "pages"): string[] {
  return discoverPageEntryFiles(root, pagesDir).map(({ absFile }) => posix(path.relative(root, absFile)));
}

function discoverPageEntries(root: string, pagesDir: string, policy: PageIdPolicy = "ensure"): PageSpec[] {
  return discoverPageEntryFiles(root, pagesDir).flatMap(({ absFile, slug }) => {
    const spec = readPageSpec(root, pagesDir, absFile, slug, policy);
    return spec ? [spec] : [];
  });
}

/**
 * Discover tldraw pages under `pagesDir` (relative to project root).
 * Only .tsx/.jsx entries and folder index pages; `_meta.ts` / `_meta.js` are not pages.
 * Order from `pages/_meta` when present (static string[]), else natural sort by slug.
 * `policy` controls page-id handling: `ensure` writes missing ids (editor),
 * `read-only` never touches the disk (export).
 */
export function discoverPages(
  root: string,
  pagesDir = "pages",
  log?: (msg: string) => void,
  policy: PageIdPolicy = "ensure",
): PageSpec[] {
  const pagesAbs = path.resolve(root, pagesDir);
  const entries = discoverPageEntries(root, pagesDir, policy);
  const meta = readPagesMetaFromDisk(pagesAbs, log);
  if (meta.kind === "non-literal") {
    log?.("[solidraw] pages/_meta order is not a static string array; canvas page reorder is locked.");
    return applyPageOrder(entries, undefined, log);
  }
  if (meta.kind === "literal") return applyPageOrder(entries, meta.order, log);
  return applyPageOrder(entries, undefined, log);
}

export function isPagesOrderLocked(root: string, pagesDir: string, log?: (msg: string) => void): boolean {
  return readPagesMetaFromDisk(path.resolve(root, pagesDir), log).kind === "non-literal";
}

export function reorderPagesBySlug(
  root: string,
  pagesDir: string,
  slugs: string[],
  log?: (msg: string) => void,
): { ok: true; metaPath: string } | { ok: false; error: string; locked?: boolean } {
  const out = writePageOrderToMeta(root, pagesDir, slugs, log);
  if (!out.ok) return out;
  return { ok: true, metaPath: out.metaPath };
}

export function defaultPageComponentSource(pageName: string, pageId: string): string {
  const safe = sanitizePageName(pageName);
  return `/** @solidraw-page-id ${pageId} */
/** SoliDraw page \`${safe}\` — edit on the canvas or in source. */
export default function ${toComponentName(safe)}() {
  return (
    <frame name="${safe}" w={640} h={480}>
      <text x={40} y={40}>${jsxTextChild(safe)}</text>
    </frame>
  );
}
`;
}

function toComponentName(name: string): string {
  const parts = name.split(/[^a-zA-Z0-9]+/).filter(Boolean);
  const base = parts.map((p) => p.charAt(0).toUpperCase() + p.slice(1)).join("") || "Page";
  return /^\d/.test(base) ? `P${base}` : base;
}

export function resolveUniqueFileSlug(root: string, pagesDir: string, desired: string, excludeModulePath?: string): string {
  const existing = new Set(discoverPages(root, pagesDir).map((p) => p.slug));
  if (excludeModulePath) {
    const cur = discoverPages(root, pagesDir).find((p) => p.modulePath === excludeModulePath);
    if (cur) existing.delete(cur.slug);
  }
  let slug = sanitizePageName(desired);
  if (!existing.has(slug)) return slug;
  for (let i = 2; i < 1000; i++) {
    const candidate = sanitizePageName(`${slug}-${i}`);
    if (!existing.has(candidate)) return candidate;
  }
  return sanitizePageName(`${slug}-${Date.now()}`);
}

/** @deprecated Use resolveUniqueFileSlug — kept for tests. */
export function resolveUniquePageName(root: string, pagesDir: string, desired: string, excludeModulePath?: string): string {
  return resolveUniqueFileSlug(root, pagesDir, desired, excludeModulePath);
}

export function createPageFile(
  root: string,
  pagesDir: string,
  name: string,
  log?: (msg: string) => void,
  insertIndex?: number,
): { ok: true; spec: PageSpec } | { ok: false; error: string } {
  const safe = resolveUniqueFileSlug(root, pagesDir, name);
  const absDir = path.resolve(root, pagesDir);
  mkdirSync(absDir, { recursive: true });
  const fileName = `${safe}.tsx`;
  const absFile = path.join(absDir, fileName);
  if (existsSync(absFile)) return { ok: false, error: `Page file already exists: ${fileName}` };
  const pageId = mintPageId();
  writeFileSync(absFile, defaultPageComponentSource(safe, pageId), "utf8");
  patchMetaForSlugCreate(root, pagesDir, safe, log, insertIndex);
  return { ok: true, spec: specForAbsFile(root, pagesDir, absFile, safe) };
}

export function deletePageFile(
  root: string,
  pagesDir: string,
  modulePath: string,
  log?: (msg: string) => void,
): { ok: true } | { ok: false; error: string } {
  const rel = posix(modulePath);
  const abs = path.resolve(root, rel);
  const pagesAbs = posix(path.resolve(root, pagesDir));
  const norm = posix(abs);
  if (!norm.startsWith(pagesAbs + "/") && norm !== pagesAbs) {
    return { ok: false, error: "Not a page module path" };
  }
  if (!existsSync(abs)) return { ok: false, error: "Page file not found" };
  const st = statSync(abs);
  if (!st.isFile() || !PAGE_EXT.test(abs)) return { ok: false, error: "Not a page entry file" };
  const slug = discoverPageEntries(root, pagesDir).find((p) => p.modulePath === rel)?.slug;
  rmSync(abs);
  if (slug) patchMetaForSlugDelete(root, pagesDir, slug, log);
  const parent = path.dirname(abs);
  const parentRel = posix(path.relative(root, parent));
  if (parentRel !== pagesDir && parentRel.startsWith(pagesDir + "/")) {
    try {
      if (readdirSync(parent).length === 0) rmSync(parent, { recursive: true });
    } catch {
      /* ignore */
    }
  }
  return { ok: true };
}

/** Rename page file/folder on disk (when there is no literal `export const name`). */
export function renamePageFile(
  root: string,
  pagesDir: string,
  modulePath: string,
  newName: string,
  log?: (msg: string) => void,
): { ok: true; spec: PageSpec } | { ok: false; error: string } {
  const rel = posix(modulePath);
  const abs = path.resolve(root, rel);
  if (!existsSync(abs)) return { ok: false, error: "Page not found" };

  const pageId = readPageIdFromSource(readFileSync(abs, "utf8"));
  if (!pageId) return { ok: false, error: "Page module missing @solidraw-page-id" };

  const oldSlug = discoverPageEntries(root, pagesDir).find((p) => p.modulePath === rel)?.slug;
  const safe = resolveUniqueFileSlug(root, pagesDir, newName, rel);
  const pagesAbs = path.resolve(root, pagesDir);
  const parentDir = path.dirname(abs);
  const isIndex = /[/\\]index\.(tsx|jsx)$/i.test(abs);

  if (isIndex && posix(parentDir) !== posix(pagesAbs)) {
    const newDir = path.join(pagesAbs, safe);
    if (existsSync(newDir)) return { ok: false, error: `Page folder already exists: ${safe}` };
    renameSync(parentDir, newDir);
    const newModule = posix(path.join(pagesDir, safe, path.basename(abs)));
    if (oldSlug && oldSlug !== safe) patchMetaForSlugRename(root, pagesDir, oldSlug, safe, log);
    return { ok: true, spec: specForAbsFile(root, pagesDir, path.join(newDir, path.basename(abs)), safe) };
  }

  const newFile = path.join(pagesAbs, `${safe}${path.extname(abs)}`);
  if (existsSync(newFile)) return { ok: false, error: `Page already exists: ${safe}` };
  renameSync(abs, newFile);
  if (oldSlug && oldSlug !== safe) patchMetaForSlugRename(root, pagesDir, oldSlug, safe, log);
  return { ok: true, spec: specForAbsFile(root, pagesDir, newFile, safe) };
}

export type RenamePageResult =
  | { ok: true; spec: PageSpec; renamedFile: boolean; previousModulePath?: string }
  | { ok: false; error: string; noOp?: boolean };

/**
 * Canvas rename: rewrite literal `export const name` in place, or move the page file/folder.
 * Non-literal `export const name` is left unchanged (no-op + warning).
 */
export function renamePageModule(
  root: string,
  pagesDir: string,
  modulePath: string,
  newDisplayName: string,
  log?: (msg: string) => void,
): RenamePageResult {
  const rel = posix(modulePath);
  const abs = path.resolve(root, rel);
  if (!existsSync(abs)) return { ok: false, error: "Page not found" };

  const src = readFileSync(abs, "utf8");
  const displayInfo = readPageDisplayNameFromSource(src);

  if (displayInfo.kind === "literal") {
    const patched = setPageDisplayNameInSource(src, newDisplayName);
    if (!patched.ok) return { ok: false, error: patched.error };
    writeFileSync(abs, patched.content, "utf8");
    const slug =
      discoverPages(root, pagesDir).find((p) => p.modulePath === rel)?.slug ??
      (/index\.(tsx|jsx)$/i.test(rel)
        ? path.basename(path.dirname(abs))
        : path.basename(abs).replace(/\.(tsx|jsx)$/i, ""));
    return { ok: true, spec: specForAbsFile(root, pagesDir, abs, slug), renamedFile: false, previousModulePath: rel };
  }

  if (displayInfo.kind === "non-literal") {
    log?.(`[solidraw] Page ${rel} uses a non-literal export const name; canvas rename ignored (using file slug for the tab label).`);
    return { ok: false, error: "Page name is defined by source code; canvas rename skipped", noOp: true };
  }

  const out = renamePageFile(root, pagesDir, modulePath, newDisplayName, log);
  if (!out.ok) return out;
  return { ok: true, spec: out.spec, renamedFile: true, previousModulePath: rel };
}

export function readPagesManifest(
  root: string,
  pagesDir: string,
  log?: (msg: string) => void,
  policy: PageIdPolicy = "ensure",
) {
  return discoverPages(root, pagesDir, log, policy);
}

export function seedPageEntries(root: string, pagesDir: string, seed: (abs: string) => void) {
  for (const p of discoverPages(root, pagesDir)) {
    seed(path.resolve(root, p.modulePath));
  }
}

export function modulePathForPageName(root: string, pagesDir: string, name: string): string | null {
  return discoverPages(root, pagesDir).find((p) => p.name === name)?.modulePath ?? null;
}

export function assertDefaultExport(absFile: string): void {
  const src = readFileSync(absFile, "utf8");
  if (!/\bexport\s+default\b/.test(src)) {
    throw new Error(`Page module must default-export a component: ${absFile}`);
  }
}

/** For tests / migrations: inject id without rewriting if present. */
export { withPageIdComment, readPageIdFromSource, mintPageId };
