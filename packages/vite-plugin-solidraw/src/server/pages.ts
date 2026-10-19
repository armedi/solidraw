import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { ensurePageIdOnDisk, mintPageId, readPageIdFromDisk, readPageIdFromSource, withPageIdComment } from "./page-id.ts";

const posix = (p: string) => p.replace(/\\/g, "/");

export type PageSpec = {
  /** Display name (folder or file basename, no extension). */
  name: string;
  /** Project-root-relative module path (posix). */
  modulePath: string;
  /** Stable tldraw page id suffix passed to PageRecordType.createId (from `@solidraw-page-id` in source). */
  tldrawIdKey: string;
};

const INDEX_NAMES = ["index.tsx", "index.jsx"] as const;
const PAGE_EXT = /\.(tsx|jsx)$/;

/** Stable, filesystem-safe page name for UI and new files. */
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

function specForAbsFile(root: string, pagesDir: string, absFile: string, name: string): PageSpec {
  const modulePath = posix(path.relative(root, absFile));
  const tldrawIdKey = readPageIdFromDisk(absFile);
  return { name, modulePath, tldrawIdKey };
}

/**
 * Discover tldraw pages under `pagesDir` (relative to project root).
 * Order: locale-aware natural sort on `name`.
 */
export function discoverPages(root: string, pagesDir = "pages"): PageSpec[] {
  const absDir = path.resolve(root, pagesDir);
  if (!existsSync(absDir) || !statSync(absDir).isDirectory()) return [];

  const specs: PageSpec[] = [];
  for (const ent of readdirSync(absDir, { withFileTypes: true })) {
    if (ent.name.startsWith(".")) continue;
    if (ent.isFile() && isPageFile(ent.name)) {
      const name = ent.name.replace(/\.(tsx|jsx)$/i, "");
      specs.push(specForAbsFile(root, pagesDir, path.join(absDir, ent.name), name));
      continue;
    }
    if (ent.isDirectory()) {
      const idx = indexInDir(path.join(absDir, ent.name));
      if (!idx) continue;
      specs.push(specForAbsFile(root, pagesDir, path.join(absDir, ent.name, idx), ent.name));
    }
  }

  specs.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: "base" }));
  return specs;
}

export function defaultPageComponentSource(pageName: string, pageId: string): string {
  const safe = sanitizePageName(pageName);
  return `/** @solidraw-page-id ${pageId} */
/** SoliDraw page \`${safe}\` — edit on the canvas or in source. */
export default function ${toComponentName(safe)}() {
  return (
    <frame name="${safe}" w={640} h={480}>
      <text x={40} y={40} text="${safe}" />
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

export function resolveUniquePageName(root: string, pagesDir: string, desired: string, excludeModulePath?: string): string {
  const existing = new Set(discoverPages(root, pagesDir).map((p) => p.name));
  if (excludeModulePath) {
    const cur = discoverPages(root, pagesDir).find((p) => p.modulePath === excludeModulePath);
    if (cur) existing.delete(cur.name);
  }
  let name = sanitizePageName(desired);
  if (!existing.has(name)) return name;
  for (let i = 2; i < 1000; i++) {
    const candidate = sanitizePageName(`${name}-${i}`);
    if (!existing.has(candidate)) return candidate;
  }
  return sanitizePageName(`${name}-${Date.now()}`);
}

export function createPageFile(root: string, pagesDir: string, name: string): { ok: true; spec: PageSpec } | { ok: false; error: string } {
  const safe = resolveUniquePageName(root, pagesDir, name);
  const absDir = path.resolve(root, pagesDir);
  mkdirSync(absDir, { recursive: true });
  const fileName = `${safe}.tsx`;
  const absFile = path.join(absDir, fileName);
  if (existsSync(absFile)) return { ok: false, error: `Page file already exists: ${fileName}` };
  const pageId = mintPageId();
  writeFileSync(absFile, defaultPageComponentSource(safe, pageId), "utf8");
  return { ok: true, spec: specForAbsFile(root, pagesDir, absFile, safe) };
}

export function deletePageFile(root: string, pagesDir: string, modulePath: string): { ok: true } | { ok: false; error: string } {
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
  rmSync(abs);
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

/** Rename page on disk (file or folder+index). Page id comment moves with the file. */
export function renamePageFile(
  root: string,
  pagesDir: string,
  modulePath: string,
  newName: string,
): { ok: true; spec: PageSpec } | { ok: false; error: string } {
  const rel = posix(modulePath);
  const abs = path.resolve(root, rel);
  if (!existsSync(abs)) return { ok: false, error: "Page not found" };

  const pageId = readPageIdFromSource(readFileSync(abs, "utf8"));
  if (!pageId) return { ok: false, error: "Page module missing @solidraw-page-id" };

  const safe = resolveUniquePageName(root, pagesDir, newName, rel);
  const pagesAbs = path.resolve(root, pagesDir);
  const parentDir = path.dirname(abs);
  const isIndex = /[/\\]index\.(tsx|jsx)$/i.test(abs);

  if (isIndex && posix(parentDir) !== posix(pagesAbs)) {
    const newDir = path.join(pagesAbs, safe);
    if (existsSync(newDir)) return { ok: false, error: `Page folder already exists: ${safe}` };
    renameSync(parentDir, newDir);
    const newModule = posix(path.join(pagesDir, safe, path.basename(abs)));
    return { ok: true, spec: { name: safe, modulePath: newModule, tldrawIdKey: pageId } };
  }

  const newFile = path.join(pagesAbs, `${safe}${path.extname(abs)}`);
  if (existsSync(newFile)) return { ok: false, error: `Page already exists: ${safe}` };
  renameSync(abs, newFile);
  const newModule = posix(path.join(pagesDir, `${safe}${path.extname(abs)}`));
  return { ok: true, spec: { name: safe, modulePath: newModule, tldrawIdKey: pageId } };
}

export function readPagesManifest(root: string, pagesDir: string) {
  return discoverPages(root, pagesDir);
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
