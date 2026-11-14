// @ts-nocheck — Babel AST attribute typing vs runtime parse.
import { parse } from "@babel/parser";
import MagicString from "magic-string";
import * as t from "@babel/types";
import { computeStructuralIds, SOLIDRAW_ID_ATTR } from "./ids.ts";
import { rememberSource } from "./source-revision.ts";

function refAttrName(opening: { attributes?: t.JSXAttribute[] }): string | null {
  for (const a of opening.attributes ?? []) {
    if (!t.isJSXAttribute(a) || !t.isJSXIdentifier(a.name) || a.name.name !== "ref") continue;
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
  // This is the revision the client's locators will be read from.
  const revision = rememberSource(code);
  let count = 0;
  for (const { node, id } of computeStructuralIds(ast as never)) {
    const opening = node.openingElement as {
      name: { end: number };
      loc: { start: { line: number; column: number } };
      attributes: Array<{ name?: { name?: string } }>;
    };
    const hasExplicit = opening.attributes.some((a) => a.name?.name === SOLIDRAW_ID_ATTR);
    const refName = refAttrName(opening as { attributes?: t.JSXAttribute[] });
    const attrs = (hasExplicit ? "" : ` ${SOLIDRAW_ID_ATTR}=${JSON.stringify(id)}`) +
      ` data-solidraw-file=${JSON.stringify(relFile)}` +
      ` data-solidraw-loc="${opening.loc.start.line}:${opening.loc.start.column}"` +
      (refName ? ` data-solidraw-ref=${JSON.stringify(refName)}` : "");
    s.appendLeft(opening.name.end, attrs);
    // Append the revision after user props (including spreads), keeping the
    // existing locator prefix intact and making this server-owned value win.
    s.appendLeft(opening.end - (opening.selfClosing ? 2 : 1), ` data-solidraw-revision=${JSON.stringify(revision)}`);
    count++;
  }
  if (count === 0) return null;
  return { code: s.toString(), map: s.generateMap({ hires: true, source: relFile.split("/").pop(), includeContent: true }) };
}
