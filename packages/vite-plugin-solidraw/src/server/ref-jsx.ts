// @ts-nocheck
import * as t from "@babel/types";
import recast from "recast";
import { findJsxElementPath, parseAst } from "./jsx-locator.ts";
import { arrowTerminalExpression, isLiteralData } from "./jsx-text.ts";
import { LAYOUT_TAGS } from "../shared/shapes.ts";

export type RefPatchResult =
  | { ok: true; content: string; refName: string }
  | { ok: false; error: string; locked?: boolean };

/** Ensure a layout element has `ref={name}` and `let name;` in the enclosing function. */
export function ensureRefOnElement(
  source: string,
  line: number,
  column: number,
  stableId?: string,
  preferredName?: string,
): RefPatchResult {
  const parsed = parseAst(source);
  if (parsed.error) return { ok: false, error: parsed.error };
  const elPath = findJsxElementPath(parsed.ast, { line, column, stableId });
  if (!elPath) return { ok: false, error: "Element not found" };

  const opening = elPath.node.openingElement;
  if (!t.isJSXIdentifier(opening.name) || !LAYOUT_TAGS.has(opening.name.name) || opening.name.name === "arrow") return { ok: false, error: "Ref target must be a non-arrow layout element" };
  for (const a of opening.attributes ?? []) {
    if (t.isJSXAttribute(a) && t.isJSXIdentifier(a.name) && a.name.name === "ref") {
      const refName = refIdentifierName(a);
      if (refName) return { ok: true, content: source, refName };
      return { ok: false, error: "ref is computed", locked: true };
    }
  }

  const refName = preferredName ?? suggestRefName(opening, elPath, parsed.ast);
  let content = source;
  const anchor = opening.attributes?.length ? opening.attributes[opening.attributes.length - 1].end : opening.name.end;
  content = content.slice(0, anchor) + ` ref={${refName}}` + content.slice(anchor);

  content = insertLetDeclaration(content, elPath, refName);
  const reparsed = parseAst(content);
  if (reparsed.error) return { ok: false, error: reparsed.error };
  return { ok: true, content, refName };
}

function refIdentifierName(attr) {
  if (!attr.value || !t.isJSXExpressionContainer(attr.value)) return null;
  const e = attr.value.expression;
  if (t.isIdentifier(e)) return e.name;
  return null;
}

function suggestRefName(opening, elPath, ast) {
  const tag = t.isJSXIdentifier(opening.name) ? opening.name.name : "shape";
  const sid = elPath?.node?.__solidrawId;
  const base = typeof sid === "string" && sid ? `${tag}${sid.replace(/\W/g, "_")}` : `${tag}Ref`;
  const used = new Set();
  recast.types.visit(ast, { visitIdentifier(p) { used.add(p.node.name); this.traverse(p); } });
  let name = base, n = 2;
  while (used.has(name)) name = `${base}_${n++}`;
  return name;
}

function insertLetDeclaration(source: string, elPath, name: string) {
  let fnPath = elPath;
  while (fnPath && fnPath.node?.type !== "FunctionDeclaration" && fnPath.node?.type !== "FunctionExpression" && fnPath.node?.type !== "ArrowFunctionExpression") {
    fnPath = fnPath.parentPath;
  }
  if (!fnPath?.node?.body) return source;
  const body = fnPath.node.body;
  if (t.isBlockStatement(body)) {
    const insertAt = body.body[0]?.start ?? body.start + 1;
    return source.slice(0, insertAt) + `let ${name};\n  ` + source.slice(insertAt);
  }
  return source;
}

/** An existing terminal that may be replaced: a bare ref or a literal point/binding object. */
function isEditableTerminal(value: unknown): boolean {
  if (!value || !t.isJSXExpressionContainer(value)) return true;
  const expr = value.expression;
  if (t.isIdentifier(expr)) return true;
  if (!t.isObjectExpression(expr)) return isLiteralData(expr);
  return expr.properties.every((prop) => {
    if (!t.isObjectProperty(prop) || prop.computed) return false;
    const key = t.isIdentifier(prop.key) ? prop.key.name : t.isStringLiteral(prop.key) ? prop.key.value : null;
    if (key === "to") return t.isIdentifier(prop.value);
    return isLiteralData(prop.value);
  });
}

/** Patch arrow `start`/`end` to a ref identifier, binding object, or point literal. */
export function patchArrowTerminal(
  source: string,
  line: number,
  column: number,
  prop: "start" | "end",
  value: string,
  stableId?: string,
): RefPatchResult {
  const parsed = parseAst(source);
  if (parsed.error) return { ok: false, error: parsed.error };
  const elPath = findJsxElementPath(parsed.ast, { line, column, stableId });
  if (!elPath) return { ok: false, error: "Arrow element not found" };
  const opening = elPath.node.openingElement;
  if (!t.isJSXIdentifier(opening.name, { name: "arrow" }) || !["start", "end"].includes(prop)) return { ok: false, error: "Arrow terminal edits require an <arrow> and start/end" };
  const terminal = arrowTerminalExpression(value);
  if (!terminal) return { ok: false, error: "Arrow terminal value is not a ref, binding object, or point" };
  const attrs = opening.attributes ?? [];
  const attr = attrs.find((a) => t.isJSXAttribute(a) && t.isJSXIdentifier(a.name) && a.name.name === prop);
  if (attr?.value && !isEditableTerminal(attr.value)) {
    return { ok: false, error: "Arrow terminal is computed and read-only", locked: true };
  }
  const expr = terminal.expr;
  let next: string;
  if (attr?.value) {
    next = source.slice(0, attr.value.start) + expr + source.slice(attr.value.end);
  } else {
    const anchor = attrs.length ? attrs[attrs.length - 1].end : opening.name.end;
    next = source.slice(0, anchor) + ` ${prop}=${expr}` + source.slice(anchor);
  }
  const reparsed = parseAst(next);
  if (reparsed.error) return { ok: false, error: reparsed.error };
  return { ok: true, content: next, refName: terminal.refName };
}
