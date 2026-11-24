// @ts-nocheck — Babel AST attribute typing vs runtime parse.
import { parse } from "@babel/parser";
import MagicString from "magic-string";
import * as t from "@babel/types";
import { computeStructuralIds, jsxTagName, SOLIDRAW_ID_ATTR } from "./ids.ts";
import { sourceRevision } from "./source-revision.ts";

function refAttrName(opening: { attributes?: t.JSXAttribute[] }): string | null {
  for (const a of opening.attributes ?? []) {
    if (!t.isJSXAttribute(a) || !t.isJSXIdentifier(a.name) || a.name.name !== "ref") continue;
    if (a.value && t.isJSXExpressionContainer(a.value) && t.isIdentifier(a.value.expression)) {
      return a.value.expression.name;
    }
  }
  return null;
}

/**
 * Arrow terminals written as a bare identifier (`start={geo0}`) point at a
 * `ref={geo0}` sibling. Solid 2's compiler evaluates that identifier when the
 * element is created, before refs are assigned, so the renderer cannot see the
 * node. Record the variable name and let the renderer resolve it against the
 * rendered tree instead.
 */
function terminalVarName(opening: { attributes?: t.JSXAttribute[] }, terminal: "start" | "end"): string | null {
  for (const a of opening.attributes ?? []) {
    if (!t.isJSXAttribute(a) || !t.isJSXIdentifier(a.name) || a.name.name !== terminal) continue;
    if (a.value && t.isJSXExpressionContainer(a.value) && t.isIdentifier(a.value.expression)) {
      return a.value.expression.name;
    }
  }
  return null;
}

export function parseModule(code: string) {
  return parse(code, { sourceType: "module", plugins: ["jsx", "typescript"], errorRecovery: false });
}

/**
 * Tag each layout element with its structural id and file, in the compiled
 * module only (the user's file on disk is never touched).
 */
export function tagLayoutElements(code: string, relFile: string) {
  const ast = parseModule(code);
  const s = new MagicString(code);
  const revision = sourceRevision(code);
  let count = 0;
  for (const { node, id } of computeStructuralIds(ast as never)) {
    const opening = node.openingElement as {
      name: { end: number };
      loc: { start: { line: number; column: number } };
      attributes: Array<{ name?: { name?: string } }>;
    };
    const hasExplicit = opening.attributes.some((a) => a.name?.name === SOLIDRAW_ID_ATTR);
    const refName = refAttrName(opening as { attributes?: t.JSXAttribute[] });
    const startVar = jsxTagName(node) === "arrow" ? terminalVarName(opening as { attributes?: t.JSXAttribute[] }, "start") : null;
    const endVar = jsxTagName(node) === "arrow" ? terminalVarName(opening as { attributes?: t.JSXAttribute[] }, "end") : null;
    const attrs = (hasExplicit ? "" : ` ${SOLIDRAW_ID_ATTR}=${JSON.stringify(id)}`) +
      ` data-solidraw-file=${JSON.stringify(relFile)}` +
      ` data-solidraw-loc="${opening.loc.start.line}:${opening.loc.start.column}"` +
      (refName ? ` data-solidraw-ref=${JSON.stringify(refName)}` : "") +
      (startVar ? ` data-solidraw-start-ref=${JSON.stringify(startVar)}` : "") +
      (endVar ? ` data-solidraw-end-ref=${JSON.stringify(endVar)}` : "");
    s.appendLeft(opening.name.end, attrs);
    // Append the revision after user props (including spreads), keeping the
    // existing locator prefix intact and making this server-owned value win.
    s.appendLeft(opening.end - (opening.selfClosing ? 2 : 1), ` data-solidraw-revision=${JSON.stringify(revision)}`);
    count++;
  }
  if (count === 0) return null;
  return { code: s.toString(), map: s.generateMap({ hires: true, source: relFile.split("/").pop(), includeContent: true }) };
}
