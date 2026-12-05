import { readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import path from "node:path";
import { createRequire, isBuiltin } from "node:module";
import * as t from "@babel/types";
import type { ApiContext } from "./api.ts";
import { computeStructuralIds, jsxTagName } from "./ids.ts";
import { solidJsxText, walkJsxNodes } from "./jsx-equality.ts";
import { discoverPageModulePaths } from "./pages.ts";
import { parseModule } from "./source-tag.ts";
import { defaultPageFunction } from "./scene-root.ts";

export type BlockReason = "dynamic-source" | "spread-props" | "not-page-component" | "not-single-instance" | "imported-page" | "not-mermaid" | "not-found";
export type Block = { ok: false; reason: BlockReason; error: string };
export type MermaidLocator = { file: string; line?: number; column?: number; stableId?: string };

const messages: Record<BlockReason, string> = {
  "dynamic-source": "This diagram's source is computed; replace it with literal text before converting.",
  "spread-props": "This diagram spreads props; write its attributes explicitly before converting.",
  "not-page-component": "This diagram is in a reusable component, not a page's default component; move a single literal instance into a page before converting.",
  "not-single-instance": "This diagram is inside a component, callback, or conditional; move it directly into the page's returned JSX before converting.",
  "imported-page": "Safe single use of this page could not be established; remove other imports or uses of this page before converting.",
  "not-mermaid": "The selected source element is not a Mermaid diagram; select the diagram again.",
  "not-found": "The diagram could not be found in the current source; reload the page and select it again.",
};
const block = (reason: BlockReason): Block => ({ ok: false, reason, error: messages[reason] });

/** Literal `css` value on a `<mermaid>` tag; undefined means computed/dynamic. */
export function mermaidCssOf(element: t.JSXElement): string | undefined {
  // Solid keeps the last duplicate attribute, matching `sourceOf`.
  const attr = element.openingElement.attributes.filter(
    (candidate): candidate is t.JSXAttribute => t.isJSXAttribute(candidate) && t.isJSXIdentifier(candidate.name, { name: "css" }),
  ).at(-1);
  if (!attr) return "";
  return literalString(attr.value);
}

function literalString(value: t.Node | null | undefined): string | undefined {
  if (t.isStringLiteral(value)) return value.value;
  if (t.isJSXExpressionContainer(value)) return literalString(value.expression);
  if (t.isTemplateLiteral(value) && !value.expressions.length) return value.quasis[0].value.cooked ?? undefined;
  return undefined;
}

function sourceOf(el: t.JSXElement): string | undefined {
  const attrs = el.openingElement.attributes;
  const attr = (name: string) => attrs.filter((a): a is t.JSXAttribute => t.isJSXAttribute(a) && t.isJSXIdentifier(a.name, { name })).at(-1);
  const code = attr("code"), source = attr("source");
  function value(attribute: t.JSXAttribute | undefined): { known: boolean; value?: unknown } {
    if (!attribute) return { known: true };
    if (!attribute.value) return { known: true, value: true };
    const str = literalString(attribute.value);
    if (str !== undefined) return { known: true, value: str };
    const expr = t.isJSXExpressionContainer(attribute.value) ? attribute.value.expression : attribute.value;
    if (t.isNullLiteral(expr)) return { known: true, value: null };
    if (t.isBooleanLiteral(expr) || t.isNumericLiteral(expr)) return { known: true, value: expr.value };
    return { known: false };
  }
  const first = value(code);
  if (!first.known) return undefined;
  const selected = first.value == null ? value(source) : first;
  if (!selected.known) return undefined;
  // Solid can materialize an intrinsic's children prop as runtime children.
  // It is not one of the literal JSX child forms this operation supports.
  if (attr("children")) return undefined;
  // Children can still render as layout shapes even when code/source supplies
  // the diagram text (buildPlan walks them after the expanded parts). Anything
  // computed there would be flattened silently, so refuse it.
  for (const child of el.children) {
    if (t.isJSXText(child)) continue;
    if (t.isJSXExpressionContainer(child)) {
      if (t.isJSXEmptyExpression(child.expression)) continue;
      if (literalString(child) !== undefined) continue;
      return undefined;
    }
    return undefined;
  }
  let raw = typeof selected.value === "string" ? selected.value : "";
  if (!raw.trim()) {
    raw = "";
    for (const child of el.children) {
      if (t.isJSXText(child)) raw += solidJsxText(child.value);
      else if (t.isJSXExpressionContainer(child) && t.isJSXEmptyExpression(child.expression)) continue;
      else {
        const text = literalString(child);
        if (text === undefined) return undefined;
        // Solid 2 compiles statically evaluated text expressions verbatim.
        // mermaidSourceOf unescapes `&lt;` / `&gt;` / `&amp;` after concatenation.
        raw += text;
      }
    }
  }
  return raw.replace(/^\n/, "").replace(/\s+$/, "").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
}

/** Only direct, unconditional JSX children on the way to the page's return. */
function isSingleInstance(el: t.JSXElement, ancestors: t.Node[], fn: t.Function): boolean {
  let child: t.Node = el;
  for (let i = ancestors.length - 1; i >= 0; i--) {
    const parent = ancestors[i];
    if (parent === fn) return t.isArrowFunctionExpression(fn) && fn.body === child;
    if (t.isJSXElement(parent)) {
      if (!t.isJSXIdentifier(parent.openingElement.name) || !/^[a-z]/.test(parent.openingElement.name.name) || !parent.children.includes(child as never)) return false;
    } else if (t.isJSXFragment(parent)) {
      if (!parent.children.includes(child as never)) return false;
    } else if (t.isJSXExpressionContainer(parent) || t.isParenthesizedExpression(parent)) {
      if (parent.expression !== child) return false;
    } else if (t.isReturnStatement(parent)) {
      return parent.argument === child && ancestors[i - 1] === fn.body && ancestors[i - 2] === fn;
    } else return false;
    child = parent;
  }
  return false;
}

/** A page may recursively render itself, or alias itself without an import. */
function pageIsLocallyReused(ast: t.File, fn: t.Function): boolean {
  const names = new Set<string>();
  if ((t.isFunctionDeclaration(fn) || t.isFunctionExpression(fn)) && fn.id) names.add(fn.id.name);
  walkJsxNodes(ast, (node) => {
    if (t.isVariableDeclarator(node) && node.init === fn && t.isIdentifier(node.id)) names.add(node.id.name);
  });
  if (!names.size) return false;
  let reused = false;
  walkJsxNodes(ast, (node, parents) => {
    const parent = parents.at(-1);
    if (t.isJSXOpeningElement(node) && t.isJSXIdentifier(node.name) && names.has(node.name.name)) reused = true;
    if (t.isIdentifier(node) && names.has(node.name) && parent && !t.isExportDefaultDeclaration(parent) && t.isReferenced(node, parent, parents.at(-2))) reused = true;
  });
  return reused;
}

const SKIP_DIRS = new Set(["node_modules", "dist", "build", "out", "coverage", "test-results", "playwright-report"]);
const SOURCE_EXT = /\.(?:[cm]?[jt]sx?|vue|svelte)$/i;

/** Node's require resolver does not see packages with import-only exports. */
function resolveBareImport(from: string, spec: string): string | undefined {
  try { return realpathSync(createRequire(from).resolve(spec)); } catch { /* try ESM conditions */ }
  const parts = spec.split("/");
  const count = spec.startsWith("@") ? 2 : 1;
  const packageName = parts.slice(0, count).join("/");
  const key = parts.length === count ? "." : "./" + parts.slice(count).join("/");
  function importTarget(value: unknown): string | undefined {
    if (typeof value === "string") return value;
    if (Array.isArray(value)) return value.map(importTarget).find((v) => v !== undefined);
    if (value && typeof value === "object") for (const [condition, target] of Object.entries(value)) {
      if (["node", "import", "default"].includes(condition)) {
        const found = importTarget(target);
        if (found !== undefined) return found;
      }
    }
    return undefined;
  }
  for (let dir = path.dirname(from); ; dir = path.dirname(dir)) {
    const pkg = path.join(dir, "node_modules", packageName);
    try {
      const manifest = JSON.parse(readFileSync(path.join(pkg, "package.json"), "utf8"));
      const exports = manifest.exports;
      const value = exports && typeof exports === "object" && Object.keys(exports).some((k) => k.startsWith(".")) ? exports[key] : key === "." ? exports : undefined;
      const target = importTarget(value);
      if (!target?.startsWith("./")) return undefined;
      return realpathSync(path.resolve(pkg, target));
    } catch { /* package not present at this level */ }
    if (path.dirname(dir) === dir) return undefined;
  }
}

// A bounded, fail-closed scan: at most 5,000 modules, 10,000 entries, 32 MiB.
function pageIsUsedElsewhere(root: string, page: string): boolean {
  const target = realpathSync(page);
  let files = 0, entries = 0, bytes = 0;
  const dirs = [root];
  const resolve = (from: string, spec: string): boolean => {
    const clean = spec.split(/[?#]/)[0];
    if (!clean.startsWith(".") && !clean.startsWith("/")) {
      if (isBuiltin(clean)) return false;
      const resolved = resolveBareImport(from, clean);
      // Unknown bare specifiers may be Vite/TS aliases to this page. Without
      // the runtime resolver we cannot establish single use, so fail closed.
      return resolved === undefined || resolved === target;
    }
    const raw = clean.startsWith("/") ? path.join(root, clean.slice(1)) : path.resolve(path.dirname(from), clean);
    const bases = [raw, ...(clean.startsWith("/") ? [path.resolve(clean.replace(/^\/@fs/, ""))] : []), ...(/\.jsx?$/.test(raw) ? [raw.replace(/\.jsx?$/, ".tsx"), raw.replace(/\.jsx?$/, ".ts")] : [])];
    for (const base of bases) for (const ext of ["", ".tsx", ".jsx", ".ts", ".js", "/index.tsx", "/index.jsx", "/index.ts", "/index.js"]) {
      try { if (realpathSync(base + ext) === target) return true; } catch { /* unresolved candidate */ }
    }
    return false;
  };
  while (dirs.length) {
    const dir = dirs.pop()!;
    for (const ent of readdirSync(dir, { withFileTypes: true })) {
      if (++entries > 10_000) return true;
      if (ent.name.startsWith(".") || SKIP_DIRS.has(ent.name)) continue;
      const full = path.join(dir, ent.name);
      if (ent.isSymbolicLink()) return true; // Cannot prove a symlinked subtree is unused.
      if (ent.isDirectory()) { dirs.push(full); continue; }
      if (!ent.isFile() || !SOURCE_EXT.test(ent.name)) continue;
      if (++files > 5_000 || (bytes += statSync(full).size) > 32 * 1024 * 1024) return true;
      const source = readFileSync(full, "utf8");
      let ast: t.File;
      try { ast = parseModule(source); } catch {
        const stem = path.basename(page).replace(/\.[^.]+$/, "");
        if (source.includes(stem) || source.includes(path.basename(path.dirname(page)))) return true;
        continue;
      }
      let used = false;
      walkJsxNodes(ast, (node) => {
        if (t.isImportDeclaration(node) || t.isExportNamedDeclaration(node) || t.isExportAllDeclaration(node)) {
          const typeOnly = t.isImportDeclaration(node)
            ? node.importKind === "type" || node.specifiers.length > 0 && node.specifiers.every((s) => t.isImportSpecifier(s) && s.importKind === "type")
            : node.exportKind === "type";
          // Type-only external packages (often types-only exports) cannot
          // render this page and need no runtime package resolution. Still
          // conservatively reject explicit project imports of the page.
          if (typeOnly && node.source && !node.source.value.startsWith(".") && !node.source.value.startsWith("/")) return;
          if (node.source && resolve(full, node.source.value)) used = true;
        } else if (t.isCallExpression(node) && (node.callee.type === "Import" || t.isIdentifier(node.callee, { name: "require" }))) {
          const spec = node.arguments[0];
          const value = literalString(spec);
          if (value === undefined || resolve(full, value)) used = true;
        } else if (node.type === "ImportExpression") {
          const value = literalString(node.source);
          if (value === undefined || resolve(full, value)) used = true;
        }
      });
      if (used) return true;
    }
  }
  return false;
}

export function analyzeMermaid(ctx: ApiContext, full: string, text: string, locator: MermaidLocator): Block | {
  ok: true; source: string; element: t.JSXElement; stableId: string; ast: t.File;
} {
  let ast: t.File;
  try { ast = parseModule(text); } catch { return block("not-found"); }
  const layouts = computeStructuralIds(ast as never).map(({ node, id }) => ({ node: node as unknown as t.JSXElement, id }));
  let element: t.JSXElement | undefined;
  let ancestors: t.Node[] = [];
  walkJsxNodes(ast, (node, parents) => {
    if (!t.isJSXElement(node)) return;
    const id = layouts.find((entry) => entry.node === node)?.id;
    if (locator.stableId ? id === locator.stableId : node.loc?.start.line === locator.line && node.loc?.start.column === locator.column) {
      element = node; ancestors = parents;
    }
  });
  if (!element) return block("not-found");
  if (jsxTagName(element as never) !== "mermaid") return block("not-mermaid");
  if (element.openingElement.attributes.some((a) => t.isJSXSpreadAttribute(a))) return block("spread-props");
  const source = sourceOf(element);
  if (source === undefined) {
    if (element.openingElement.attributes.some((a) => t.isJSXAttribute(a) && t.isJSXIdentifier(a.name, { name: "children" }))) return { ok: false, reason: "dynamic-source", error: "This diagram uses a children prop; move its literal diagram text between the Mermaid tags before converting." };
    return block("dynamic-source");
  }
  const fn = defaultPageFunction(ast);
  if (!fn || !ancestors.includes(fn) || !discoverPageModulePaths(ctx.root, ctx.pagesDir ?? "pages").some((p) => path.resolve(ctx.root, p) === full)) return block("not-page-component");
  if (!isSingleInstance(element, ancestors, fn)) return block("not-single-instance");
  if (pageIsLocallyReused(ast, fn)) return { ok: false, reason: "not-single-instance", error: "This page component is reused inside its own module; remove its other renderings or aliases before converting a single diagram instance." };
  try { if (pageIsUsedElsewhere(ctx.root, full)) return block("imported-page"); } catch { return block("imported-page"); }
  const stableId = layouts.find((entry) => entry.node === element)?.id;
  if (!stableId) return block("not-found");
  return { ok: true, source, element, stableId, ast };
}
