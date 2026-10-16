/**
 * Structural element ids: SoliDraw identifies a layout JSX element by its
 * position in the file's tree of layout elements (`frame` / `rect` / `text`),
 * e.g. `0`, `0.2`, `1.0.3`. The id is computed — identically — by the Vite
 * transform (to tag rendered nodes) and by the server-side AST patchers (to
 * find the node to edit), so nothing has to be written into user source.
 *
 * Ids survive every prop edit, formatting change, comment, or edit elsewhere
 * in the file. Only structural edits (insert / delete / reorder of layout
 * siblings) renumber the affected siblings, and the canvas reconciles those.
 */
import { LAYOUT_TAGS as ALL_LAYOUT_TAGS } from "../shared/shapes.ts";

export const LAYOUT_TAGS = ALL_LAYOUT_TAGS;
/** Optional explicit override a user may write by hand; never auto-inserted. */
export const SOLIDRAW_ID_ATTR = "data-solidraw-id";

type AnyNode = { type?: string; [k: string]: unknown };

export function jsxTagName(el: AnyNode): string | null {
  const opening = el.openingElement as AnyNode | undefined;
  const name = opening?.name as AnyNode | undefined;
  if (name?.type === "JSXIdentifier") return String(name.name);
  return null;
}

export function isLayoutElement(node: AnyNode): boolean {
  if (node?.type !== "JSXElement") return false;
  const tag = jsxTagName(node);
  return tag != null && LAYOUT_TAGS.has(tag);
}

function explicitId(el: AnyNode): string | undefined {
  const opening = el.openingElement as { attributes?: AnyNode[] };
  for (const a of opening.attributes ?? []) {
    if (a.type !== "JSXAttribute") continue;
    const n = a.name as AnyNode;
    if (n?.type !== "JSXIdentifier" || n.name !== SOLIDRAW_ID_ATTR) continue;
    const v = a.value as AnyNode | null;
    if (v?.type === "StringLiteral") return String(v.value);
    const e = (v as { expression?: AnyNode } | null)?.expression;
    if (v?.type === "JSXExpressionContainer" && e?.type === "StringLiteral") return String(e.value);
  }
  return undefined;
}

function startOf(n: AnyNode): number {
  const loc = n.loc as { start?: { line: number; column: number } } | undefined;
  if (typeof n.start === "number") return n.start as number;
  if (loc?.start) return loc.start.line * 1e6 + loc.start.column;
  return 0;
}

const SKIP_KEYS = new Set(["loc", "start", "end", "tokens", "comments", "leadingComments", "trailingComments", "innerComments", "extra", "original", "range"]);

function childNodes(node: AnyNode): AnyNode[] {
  const out: AnyNode[] = [];
  for (const key of Object.keys(node)) {
    if (SKIP_KEYS.has(key) || key.startsWith("__")) continue;
    const v = node[key];
    if (Array.isArray(v)) {
      for (const c of v) if (c && typeof c === "object" && typeof (c as AnyNode).type === "string") out.push(c as AnyNode);
    } else if (v && typeof v === "object" && typeof (v as AnyNode).type === "string") {
      out.push(v as AnyNode);
    }
  }
  // Source order regardless of AST key order (Babel and recast agree on positions).
  return out.sort((a, b) => startOf(a) - startOf(b));
}

/**
 * Walk the AST in source order and return every layout JSXElement with its
 * structural id. Works on plain Babel ASTs and recast-wrapped ASTs.
 */
export function computeStructuralIds(ast: AnyNode): Array<{ node: AnyNode; id: string }> {
  const out: Array<{ node: AnyNode; id: string }> = [];
  const visit = (node: AnyNode, parentId: string | null, counter: { n: number }) => {
    if (isLayoutElement(node)) {
      const own = explicitId(node);
      const id = own ?? (parentId == null ? String(counter.n) : `${parentId}.${counter.n}`);
      counter.n++;
      out.push({ node, id });
      const inner = { n: 0 };
      for (const c of childNodes(node)) visit(c, id, inner);
      return;
    }
    for (const c of childNodes(node)) visit(c, parentId, counter);
  };
  visit(ast, null, { n: 0 });
  return out;
}

/** Attach `__solidrawId` to each layout JSXElement (and its opening element). */
export function annotateStructuralIds(ast: AnyNode): Map<string, AnyNode> {
  const byId = new Map<string, AnyNode>();
  for (const { node, id } of computeStructuralIds(ast)) {
    Object.defineProperty(node, "__solidrawId", { value: id, enumerable: false, configurable: true });
    const opening = node.openingElement as AnyNode;
    Object.defineProperty(opening, "__solidrawId", { value: id, enumerable: false, configurable: true });
    byId.set(id, node);
  }
  return byId;
}
