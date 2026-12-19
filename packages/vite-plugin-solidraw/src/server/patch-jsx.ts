/**
 * AST-preserving JSX attribute patches for canvas -> code edits.
 * Uses recast + Babel TSX parser so formatting and comments survive.
 */
// @ts-nocheck — recast ast-types and @babel/types typings diverge; runtime is validated by tests.
import * as t from "@babel/types";
import { findJsxElementPath, parseAst } from "./jsx-locator.ts";
import {
  arrowTerminalExpression,
  isLiteralData,
  rewriteTextElement,
  TEXT_CONTENT_TAGS,
} from "./jsx-text.ts";
import { REMOVE_PROP } from "../shared/source-batch.ts";

export { isLiteralData };

export type PatchResult =
  | { ok: true; content: string }
  | { ok: false; error: string; locked?: boolean };

const NUMERIC_PROPS = new Set([
  "x", "y", "w", "h", "bend", "scale", "scaleX", "scaleY", "growY",
  "labelPosition", "elbowMidPoint", "fontSizeAdjustment", "time", "opacity",
]);
const FULL_PRECISION_NUMERIC = new Set(["rotation"]);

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

const REMOVABLE_PROPS = new Set(["crop", "x", "y", "w", "h"]);
/**
 * Attributes whose mere presence means something on one tag: any border
 * attribute turns a stack's outline on, and `autoSize` on text overrides the
 * sizing layout picks. Turning that back off has to remove the attribute.
 */
const REMOVABLE_BY_TAG: Record<string, ReadonlySet<string>> = {
  stack: new Set(["color", "dash", "size"]),
  text: new Set(["autoSize"]),
};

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
  const tag = t.isJSXIdentifier(opening.name) ? opening.name.name : "";
  // Rich text on a text-bearing shape is its content, not a plain attribute:
  // plain values become children, formatted values become `richText={…}`.
  if (propName === "richText" && TEXT_CONTENT_TAGS.has(tag)) {
    return rewriteTextElement(source, elPath.node, value);
  }
  const attrs = opening.attributes ?? [];
  // A removable value clears an attribute the JSX no longer needs (an image's
  // crop, when the canvas removes it). Only that optional object prop is
  // removable; every other value is written literally.
  if (value === REMOVE_PROP) {
    if (!REMOVABLE_PROPS.has(propName) && !REMOVABLE_BY_TAG[tag]?.has(propName)) {
      return { ok: false, error: `Property "${propName}" cannot be removed`, locked: true };
    }
    const attr = attrs.find((a) => t.isJSXAttribute(a) && t.isJSXIdentifier(a.name) && a.name.name === propName);
    if (!attr) {
      return attrs.some((a) => t.isJSXSpreadAttribute(a))
        ? { ok: false, error: `Element spreads props; "${propName}" is read-only`, locked: true }
        : { ok: true, content: source };
    }
    if (isLockedAttribute(attr)) {
      return { ok: false, error: `Property "${propName}" is computed and read-only`, locked: true };
    }
    let start = Number(attr.start);
    while (start > 0 && /\s/.test(source[start - 1]!)) start--;
    return { ok: true, content: source.slice(0, start) + source.slice(Number(attr.end)) };
  }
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
  if ((prop === "w" || prop === "h") && (value === "fill" || value === "hug")) return `"${value}"`;
  if (value != null && typeof value === "object") return `{${JSON.stringify(value)}}`;
  if (typeof value === "boolean") return `{${value}}`;
  if (typeof value === "number" || NUMERIC_PROPS.has(prop) || FULL_PRECISION_NUMERIC.has(prop)) {
    const n = typeof value === "number" ? value : Number(value);
    if (Number.isFinite(n)) {
      if (FULL_PRECISION_NUMERIC.has(prop)) return `{${n}}`;
      return `{${Number.isFinite(n * 100) ? Math.round(n * 100) / 100 : n}}`;
    }
  }
  if ((prop === "start" || prop === "end" || prop === "points" || prop === "segments" || prop === "richText" || prop === "crop" || prop === "padding") && typeof value === "string") {
    // Canvas patches send JSON strings for these props. They need a JSX
    // expression wrapper even when the JSON itself starts with an object.
    if (value.startsWith("{")) return `{${value}}`;
    if (prop === "richText") return `{${value}}`;
    if (value.startsWith("[")) return `{${value}}`;
  }
  if ((prop === "start" || prop === "end") && typeof value === "string") {
    const terminal = arrowTerminalExpression(value);
    if (terminal) return terminal.expr;
  }
  const str = String(value);
  // JSX attribute strings have no escapes; fall back to an expression when needed.
  if (preferQuoted && !/["\\\n\r{}<>&]/.test(str)) return `"${str}"`;
  return `{${JSON.stringify(str)}}`;
}
