/**
 * AST-preserving JSX attribute patches for canvas -> code edits.
 * Uses recast + Babel TSX parser so formatting and comments survive.
 */
// @ts-nocheck — recast ast-types and @babel/types typings diverge; runtime is validated by tests.
import * as t from "@babel/types";
import { findJsxElementPath, parseAst } from "./jsx-locator.ts";

export type PatchResult =
  | { ok: true; content: string }
  | { ok: false; error: string; locked?: boolean };

const NUMERIC_PROPS = new Set(["x", "y", "w", "h", "width", "height", "r", "bend", "scale", "growY", "labelPosition", "opacity"]);
const FULL_PRECISION_NUMERIC = new Set(["rotation"]);

/** Data literals are editable; executable expressions remain source-owned. */
export function isLiteralData(expr): boolean {
  if (t.isStringLiteral(expr) || t.isNumericLiteral(expr) || t.isBooleanLiteral(expr) || t.isNullLiteral(expr)) return true;
  if (t.isUnaryExpression(expr) && expr.operator === "-" && t.isNumericLiteral(expr.argument)) return true;
  if (t.isTemplateLiteral(expr)) return expr.expressions.length === 0;
  if (t.isArrayExpression(expr)) return expr.elements.every((e) => e != null && isLiteralData(e));
  if (t.isObjectExpression(expr)) return expr.properties.every((p) =>
    t.isObjectProperty(p) && !p.computed && !p.shorthand &&
    (t.isIdentifier(p.key) || t.isStringLiteral(p.key) || t.isNumericLiteral(p.key)) && isLiteralData(p.value));
  return false;
}

function isLockedAttribute(attr) {
  if (t.isJSXSpreadAttribute(attr)) return true;
  if (!attr.value) return false;
  if (t.isStringLiteral(attr.value)) return false;
  if (t.isJSXExpressionContainer(attr.value)) {
    const expr = attr.value.expression;
    return !isLiteralData(expr);
  }
  return false;
}

export function patchJsxAttribute(
  source: string,
  line: number,
  column: number,
  propName: string,
  value: string | number | boolean,
  stableId?: string,
): PatchResult {
  const parsed = parseAst(source);
  if (parsed.error) return { ok: false, error: parsed.error };

  const elPath = findJsxElementPath(parsed.ast, { line, column, stableId });
  if (!elPath) {
    return { ok: false, error: stableId ? `No JSX with id ${stableId}` : `No JSX element at ${line}:${column}` };
  }

  const opening = elPath.node.openingElement;
  const attrs = opening.attributes ?? [];
  const attr = attrs.find((a) => t.isJSXAttribute(a) && t.isJSXIdentifier(a.name) && a.name.name === propName);
  if (attrs.some((a) => t.isJSXSpreadAttribute(a)) && !attr) {
    return { ok: false, error: `Element spreads props; "${propName}" is read-only`, locked: true };
  }
  if (attr && isLockedAttribute(attr)) {
    return { ok: false, error: `Property "${propName}" is computed and read-only`, locked: true };
  }

  // Minimal text splice: only the attribute value bytes change, so the rest of
  // the user's formatting (and every other line of the file) is untouched.
  const preferQuoted = !attr || attr.value == null || t.isStringLiteral(attr.value);
  const text = literalText(propName, value, preferQuoted);
  let next: string;
  if (attr) {
    if (attr.value) next = source.slice(0, attr.value.start) + text + source.slice(attr.value.end);
    else next = source.slice(0, attr.name.end) + "=" + text + source.slice(attr.name.end);
  } else {
    const anchor = attrs.length ? attrs[attrs.length - 1].end : opening.name.end;
    next = source.slice(0, anchor) + ` ${propName}=${text}` + source.slice(anchor);
  }
  return { ok: true, content: next };
}

export function literalText(prop: string, value: unknown, preferQuoted: boolean): string {
  if (value != null && typeof value === "object") return `{${JSON.stringify(value)}}`;
  if (typeof value === "boolean") return `{${value}}`;
  if (typeof value === "number" || NUMERIC_PROPS.has(prop) || FULL_PRECISION_NUMERIC.has(prop)) {
    const n = typeof value === "number" ? value : Number(value);
    if (Number.isFinite(n)) {
      if (FULL_PRECISION_NUMERIC.has(prop)) return `{${n}}`;
      return `{${Number.isFinite(n * 100) ? Math.round(n * 100) / 100 : n}}`;
    }
  }
  if ((prop === "start" || prop === "end" || prop === "points" || prop === "segments" || prop === "richText") && typeof value === "string") {
    // Canvas patches send JSON strings for these props. They need a JSX
    // expression wrapper even when the JSON itself starts with an object.
    if (value.startsWith("{")) return `{${value}}`;
    if (prop === "richText") return `{${value}}`;
    if (value.startsWith("[")) return `{${value}}`;
  }
  if ((prop === "start" || prop === "end") && typeof value === "string" && value.startsWith("@ref:")) {
    return `{${value.slice(5)}}`;
  }
  const str = String(value);
  // JSX attribute strings have no escapes; fall back to an expression when needed.
  if (preferQuoted && !/["\\\n\r{}<>&]/.test(str)) return `"${str}"`;
  return `{${JSON.stringify(str)}}`;
}
