import * as t from "@babel/types";
import { isLiteralData } from "./patch-jsx.ts";

/** The whitespace treatment used by Solid's universal JSX compiler. */
export function solidJsxText(raw: string): string {
  if (/^[\r\n]\s*$/.test(raw)) return "";
  let text = raw.replace(/\r/g, "");
  if (text.includes("\n")) text = text.split("\n").map((s, i) => i ? s.replace(/^\s*/, "") : s)
    .filter((s) => !/^\s*$/.test(s)).join(" ");
  return text.replace(/\s+/g, " ");
}

const OMIT = new Set(["loc", "start", "end", "extra", "tokens", "comments", "leadingComments", "trailingComments", "innerComments", "original", "range"]);

function numeric(node: any): number | undefined {
  if (t.isNumericLiteral(node)) return node.value;
  if (t.isUnaryExpression(node) && node.operator === "-" && t.isNumericLiteral(node.argument)) return -node.argument.value;
  return undefined;
}

/** Compare JSX syntax, not its formatting. Only generated nodes may acquire a ref. */
export function equalJsx(actual: t.JSXElement, expected: t.JSXElement, generated = new Set<t.Node>()): boolean {
  function equal(a: any, b: any): boolean {
    if (typeof a === "number" && typeof b === "number") return Math.abs(a - b) <= 1e-6 * Math.max(1, Math.abs(a), Math.abs(b));
    if (a === b) return true;
    if (a == null || b == null || typeof a !== "object" || typeof b !== "object") return false;
    if (t.isTemplateLiteral(a) && !a.expressions.length) a = t.stringLiteral(a.quasis[0].value.cooked ?? "");
    if (t.isTemplateLiteral(b) && !b.expressions.length) b = t.stringLiteral(b.quasis[0].value.cooked ?? "");
    const an = numeric(a), bn = numeric(b);
    if (an !== undefined || bn !== undefined) return an !== undefined && bn !== undefined && equal(an, bn);
    if (Array.isArray(a) || Array.isArray(b)) return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((v, i) => equal(v, b[i]));
    if (t.isJSXElement(a) && t.isJSXElement(b)) {
      if (!equal(a.openingElement.name, b.openingElement.name)) return false;
      let aa = a.openingElement.attributes;
      const ba = b.openingElement.attributes;
      if (generated.has(b) && !ba.some(isRef)) aa = aa.filter((attr) => !(isRef(attr) && t.isJSXExpressionContainer(attr.value) && t.isIdentifier(attr.value.expression)));
      const sorted = (attrs: typeof aa) => [...attrs].sort((x, y) => attrName(x).localeCompare(attrName(y)));
      const children = (el: t.JSXElement) => el.children.filter((c) => !(t.isJSXText(c) && !solidJsxText(c.extra?.raw as string ?? c.value)));
      return equal(sorted(aa), sorted(ba)) && equal(children(a), children(b));
    }
    if (t.isJSXAttribute(a) && t.isJSXAttribute(b)) {
      const value = (attr: t.JSXAttribute) => attr.value == null ? t.booleanLiteral(true) : t.isJSXExpressionContainer(attr.value) ? attr.value.expression : attr.value;
      return equal(a.name, b.name) && equal(value(a), value(b));
    }
    if (t.isJSXText(a) && t.isJSXText(b)) return solidJsxText(a.extra?.raw as string ?? a.value) === solidJsxText(b.extra?.raw as string ?? b.value);
    if (t.isObjectProperty(a) && t.isObjectProperty(b) && !a.computed && !b.computed && !a.shorthand && !b.shorthand) {
      const key = (node: any) => t.isIdentifier(node) ? node.name : t.isStringLiteral(node) || t.isNumericLiteral(node) ? String(node.value) : undefined;
      if (key(a.key) !== undefined && key(b.key) !== undefined) return key(a.key) === key(b.key) && equal(a.value, b.value);
    }
    if (t.isObjectExpression(a) && t.isObjectExpression(b) && isLiteralData(a) && isLiteralData(b)) {
      const properties = (node: t.ObjectExpression) => new Map(node.properties.map((p: any) => [t.isIdentifier(p.key) ? p.key.name : String(p.key.value), p.value]));
      const ap = properties(a), bp = properties(b);
      return ap.size === bp.size && [...ap].every(([key, value]) => bp.has(key) && equal(value, bp.get(key)));
    }
    const keys = (obj: object) => Object.keys(obj).filter((k) => !OMIT.has(k) && !k.startsWith("__") && (obj as any)[k] != null).sort();
    const ak = keys(a), bk = keys(b);
    return equal(ak, bk) && ak.every((k) => equal(a[k], b[k]));
  }
  return equal(actual, expected);
}

function isRef(attr: t.JSXAttribute | t.JSXSpreadAttribute): attr is t.JSXAttribute {
  return t.isJSXAttribute(attr) && t.isJSXIdentifier(attr.name, { name: "ref" });
}

function attrName(attr: t.JSXAttribute | t.JSXSpreadAttribute): string {
  if (!t.isJSXAttribute(attr)) return "...";
  return t.isJSXIdentifier(attr.name) ? attr.name.name : `${attr.name.namespace.name}:${attr.name.name.name}`;
}

export function walkJsxNodes(node: t.Node, visit: (node: t.Node, ancestors: t.Node[]) => void, ancestors: t.Node[] = []): void {
  visit(node, ancestors);
  for (const key of t.VISITOR_KEYS[node.type] ?? []) {
    const value = (node as any)[key];
    for (const child of Array.isArray(value) ? value : [value]) if (child?.type) walkJsxNodes(child, visit, [...ancestors, node]);
  }
}
