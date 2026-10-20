import * as t from "@babel/types";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import recast from "recast";
import type { PageSpec } from "./pages.ts";
import { parseAst, printAst } from "./jsx-locator.ts";

export const META_TS = "_meta.ts";
export const META_JS = "_meta.js";

export type PagesMetaParse =
  | { kind: "literal"; order: string[] }
  | { kind: "non-literal" }
  | { kind: "absent" };

function objectFromDefaultExport(node: t.Node | null | undefined): t.ObjectExpression | null {
  if (!node) return null;
  if (t.isObjectExpression(node)) return node;
  if (t.isTSAsExpression(node) || t.isTSSatisfiesExpression(node)) {
    return objectFromDefaultExport(node.expression);
  }
  return null;
}

function stringLiteralsFromArray(arr: t.ArrayExpression): string[] | null {
  const out: string[] = [];
  for (const el of arr.elements) {
    if (!el || t.isSpreadElement(el)) return null;
    if (!t.isStringLiteral(el)) return null;
    out.push(el.value);
  }
  return out;
}

export function readPagesMetaFromSource(source: string): PagesMetaParse {
  const parsed = parseAst(source);
  if (parsed.error) return { kind: "absent" };

  let order: string[] | null = null;
  let nonLiteral = false;

  recast.types.visit(parsed.ast, {
    visitExportDefaultDeclaration(path) {
      const obj = objectFromDefaultExport(path.node.declaration as t.Node);
      if (!obj) {
        nonLiteral = true;
        this.traverse(path);
        return;
      }
      for (const prop of obj.properties) {
        if (!t.isObjectProperty(prop) || t.isSpreadElement(prop)) continue;
        const key = t.isIdentifier(prop.key) ? prop.key.name : t.isStringLiteral(prop.key) ? prop.key.value : null;
        if (key !== "order") continue;
        if (!t.isArrayExpression(prop.value)) {
          nonLiteral = true;
          continue;
        }
        const literals = stringLiteralsFromArray(prop.value);
        if (literals === null) nonLiteral = true;
        else order = literals;
      }
      this.traverse(path);
    },
  });

  if (order !== null) return { kind: "literal", order };
  if (nonLiteral) return { kind: "non-literal" };
  return { kind: "absent" };
}

export function defaultPagesMetaSource(order: string[]): string {
  const lines = order.map((s) => `  ${JSON.stringify(s)},`).join("\n");
  return `import type { PagesMeta } from "vite-plugin-solidraw";

export default {
  order: [
${lines}
  ],
} satisfies PagesMeta;
`;
}

export function resolvePagesMetaFile(pagesAbs: string, log?: (msg: string) => void): string | null {
  const ts = path.join(pagesAbs, META_TS);
  const js = path.join(pagesAbs, META_JS);
  const hasTs = existsSync(ts);
  const hasJs = existsSync(js);
  if (hasTs && hasJs) {
    log?.("[solidraw] Both pages/_meta.ts and pages/_meta.js exist; using _meta.ts.");
    return ts;
  }
  if (hasTs) return ts;
  if (hasJs) return js;
  return null;
}

export function readPagesMetaFromDisk(pagesAbs: string, log?: (msg: string) => void): PagesMetaParse {
  const file = resolvePagesMetaFile(pagesAbs, log);
  if (!file) return { kind: "absent" };
  return readPagesMetaFromSource(readFileSync(file, "utf8"));
}

export function applyPageOrder(specs: PageSpec[], order: string[] | undefined, log?: (msg: string) => void): PageSpec[] {
  if (!order?.length) {
    return [...specs].sort((a, b) => a.slug.localeCompare(b.slug, undefined, { numeric: true, sensitivity: "base" }));
  }
  const bySlug = new Map(specs.map((s) => [s.slug, s]));
  const out: PageSpec[] = [];
  const used = new Set<string>();
  for (const slug of order) {
    const spec = bySlug.get(slug);
    if (!spec) {
      log?.(`[solidraw] pages/_meta: unknown order entry "${slug}" (ignored)`);
      continue;
    }
    if (used.has(slug)) continue;
    out.push(spec);
    used.add(slug);
  }
  const rest = specs.filter((s) => !used.has(s.slug));
  rest.sort((a, b) => a.slug.localeCompare(b.slug, undefined, { numeric: true, sensitivity: "base" }));
  out.push(...rest);
  return out;
}

export function setPageOrderInMetaSource(
  source: string,
  slugs: string[],
): { ok: true; content: string } | { ok: false; error: string; locked?: boolean } {
  const info = readPagesMetaFromSource(source);
  if (info.kind === "non-literal") {
    return { ok: false, error: "pages/_meta order is not a static string array", locked: true };
  }

  const parsed = parseAst(source);
  if (parsed.error) return { ok: false, error: parsed.error };

  let updated = false;
  recast.types.visit(parsed.ast, {
    visitExportDefaultDeclaration(path) {
      const obj = objectFromDefaultExport(path.node.declaration as t.Node);
      if (!obj) return false;
      let orderProp: t.ObjectProperty | null = null;
      for (const prop of obj.properties) {
        if (!t.isObjectProperty(prop)) continue;
        const key = t.isIdentifier(prop.key) ? prop.key.name : t.isStringLiteral(prop.key) ? prop.key.value : null;
        if (key === "order") orderProp = prop;
      }
      const newArr = t.arrayExpression(slugs.map((s) => t.stringLiteral(s)));
      if (orderProp) {
        orderProp.value = newArr;
      } else {
        obj.properties.push(t.objectProperty(t.identifier("order"), newArr));
      }
      updated = true;
      return false;
    },
  });

  if (!updated) return { ok: false, error: "default export object not found" };
  const printed = printAst(parsed.ast);
  if (printed.error || !printed.content) return { ok: false, error: printed.error ?? "print failed" };
  return { ok: true, content: printed.content };
}

export function writePageOrderToMeta(
  root: string,
  pagesDir: string,
  slugs: string[],
  log?: (msg: string) => void,
): { ok: true; metaPath: string } | { ok: false; error: string; locked?: boolean } {
  const pagesAbs = path.resolve(root, pagesDir);
  let metaFile = resolvePagesMetaFile(pagesAbs, log) ?? path.join(pagesAbs, META_TS);
  if (!existsSync(metaFile)) {
    writeFileSync(metaFile, defaultPagesMetaSource(slugs), "utf8");
    return { ok: true, metaPath: path.relative(root, metaFile).replace(/\\/g, "/") };
  }
  const src = readFileSync(metaFile, "utf8");
  const patched = setPageOrderInMetaSource(src, slugs);
  if (!patched.ok) return patched;
  writeFileSync(metaFile, patched.content, "utf8");
  return { ok: true, metaPath: path.relative(root, metaFile).replace(/\\/g, "/") };
}

export function removeSlugFromMetaSource(source: string, slug: string): { ok: true; content: string } | { ok: false; error: string } {
  const info = readPagesMetaFromSource(source);
  if (info.kind !== "literal") return { ok: true, content: source };
  return setPageOrderInMetaSource(
    source,
    info.order.filter((s) => s !== slug),
  );
}

export function renameSlugInMetaSource(source: string, fromSlug: string, toSlug: string): { ok: true; content: string } | { ok: false; error: string } {
  const info = readPagesMetaFromSource(source);
  if (info.kind !== "literal") return { ok: true, content: source };
  return setPageOrderInMetaSource(
    source,
    info.order.map((s) => (s === fromSlug ? toSlug : s)),
  );
}

export function appendSlugToMetaSource(source: string, slug: string): { ok: true; content: string } | { ok: false; error: string } {
  const info = readPagesMetaFromSource(source);
  if (info.kind === "non-literal") return { ok: false, error: "non-literal order" };
  const order = info.kind === "literal" ? [...info.order] : [];
  if (!order.includes(slug)) order.push(slug);
  return setPageOrderInMetaSource(source, order);
}

export function insertSlugInMetaSource(
  source: string,
  slug: string,
  insertIndex: number,
): { ok: true; content: string } | { ok: false; error: string } {
  const info = readPagesMetaFromSource(source);
  if (info.kind === "non-literal") return { ok: false, error: "non-literal order" };
  const order = info.kind === "literal" ? [...info.order] : [];
  if (order.includes(slug)) return { ok: true, content: source };
  const idx = Math.max(0, Math.min(insertIndex, order.length));
  order.splice(idx, 0, slug);
  return setPageOrderInMetaSource(source, order);
}

export function patchMetaForSlugDelete(root: string, pagesDir: string, slug: string, log?: (msg: string) => void): void {
  const pagesAbs = path.resolve(root, pagesDir);
  const metaFile = resolvePagesMetaFile(pagesAbs, log);
  if (!metaFile) return;
  const src = readFileSync(metaFile, "utf8");
  const out = removeSlugFromMetaSource(src, slug);
  if (out.ok && out.content !== src) writeFileSync(metaFile, out.content, "utf8");
}

export function patchMetaForSlugRename(
  root: string,
  pagesDir: string,
  fromSlug: string,
  toSlug: string,
  log?: (msg: string) => void,
): void {
  const pagesAbs = path.resolve(root, pagesDir);
  const metaFile = resolvePagesMetaFile(pagesAbs, log);
  if (!metaFile) return;
  const src = readFileSync(metaFile, "utf8");
  const out = renameSlugInMetaSource(src, fromSlug, toSlug);
  if (out.ok && out.content !== src) writeFileSync(metaFile, out.content, "utf8");
}

export function patchMetaForSlugCreate(
  root: string,
  pagesDir: string,
  slug: string,
  log?: (msg: string) => void,
  insertIndex?: number,
): void {
  const pagesAbs = path.resolve(root, pagesDir);
  const metaFile = resolvePagesMetaFile(pagesAbs, log);
  if (!metaFile) return;
  const src = readFileSync(metaFile, "utf8");
  const out =
    insertIndex != null && insertIndex >= 0
      ? insertSlugInMetaSource(src, slug, insertIndex)
      : appendSlugToMetaSource(src, slug);
  if (out.ok && out.content !== src) writeFileSync(metaFile, out.content, "utf8");
}

export function isMetaModulePath(pagesDir: string, modulePath: string): boolean {
  const base = path.basename(modulePath);
  return modulePath === `${pagesDir}/${META_TS}` || modulePath === `${pagesDir}/${META_JS}` || base === META_TS || base === META_JS;
}
