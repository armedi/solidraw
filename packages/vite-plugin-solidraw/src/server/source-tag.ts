import { parse } from "@babel/parser";
import MagicString from "magic-string";
import { computeStructuralIds, SOLIDRAW_ID_ATTR } from "./ids.ts";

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
  let count = 0;
  for (const { node, id } of computeStructuralIds(ast as never)) {
    const opening = node.openingElement as {
      name: { end: number };
      loc: { start: { line: number; column: number } };
      attributes: Array<{ name?: { name?: string } }>;
    };
    const hasExplicit = opening.attributes.some((a) => a.name?.name === SOLIDRAW_ID_ATTR);
    const attrs = (hasExplicit ? "" : ` ${SOLIDRAW_ID_ATTR}=${JSON.stringify(id)}`) +
      ` data-solidraw-file=${JSON.stringify(relFile)}` +
      ` data-solidraw-loc="${opening.loc.start.line}:${opening.loc.start.column}"`;
    s.appendLeft(opening.name.end, attrs);
    count++;
  }
  if (count === 0) return null;
  return { code: s.toString(), map: s.generateMap({ hires: true, source: relFile.split("/").pop(), includeContent: true }) };
}
