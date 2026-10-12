// @ts-nocheck — shared JSX element lookup (location + stable id).
import recast from "recast";
import { parse } from "@babel/parser";
import * as t from "@babel/types";
import { annotateStructuralIds, SOLIDRAW_ID_ATTR } from "./ids.ts";

export { SOLIDRAW_ID_ATTR };
export const SOLIDRAW_SOURCE_ATTR = "data-solidraw-source";

export const babelTsParser = {
  parse(source: string) {
    return parse(source, {
      sourceType: "module",
      plugins: ["jsx", "typescript"],
      tokens: true,
    });
  },
};

export function locMatches(node, line: number, column: number) {
  if (!node?.loc) return false;
  return node.loc.start.line === line && node.loc.start.column === column;
}

export function locKey(opening) {
  return `${opening.loc.start.line}:${opening.loc.start.column}`;
}

export function readStringAttr(opening, name: string): string | undefined {
  for (const attr of opening.attributes ?? []) {
    if (!t.isJSXAttribute(attr) || !t.isJSXIdentifier(attr.name)) continue;
    if (attr.name.name !== name) continue;
    if (t.isStringLiteral(attr.value)) return attr.value.value;
    if (t.isJSXExpressionContainer(attr.value) && t.isStringLiteral(attr.value.expression)) {
      return attr.value.expression.value;
    }
  }
  return undefined;
}

/** Structural id (see ids.ts) assigned by `parseAst`; falls back to location. */
export function elementStableKey(opening): string {
  return opening.__solidrawId ?? locKey(opening);
}

export type JsxLocator = {
  line?: number;
  column?: number;
  stableId?: string;
};

export function findJsxElementPath(ast, locator: JsxLocator) {
  let found = null;
  recast.types.visit(ast, {
    visitJSXElement(path) {
      const opening = path.node.openingElement;
      if (locator.stableId) {
        if (opening.__solidrawId === locator.stableId) {
          found = path;
          return false;
        }
      }
      if (!locator.stableId && locator.line != null && locator.column != null && locMatches(opening, locator.line, locator.column)) {
        found = path;
        return false;
      }
      this.traverse(path);
    },
  });
  return found;
}

export function parseAst(source: string) {
  try {
    const ast = recast.parse(source, { parser: babelTsParser });
    annotateStructuralIds(ast);
    return { ast };
  } catch (e) {
    return { error: `Parse error: ${e instanceof Error ? e.message : String(e)}` };
  }
}

export function validateJsxSource(
  source: string,
): { ok: true } | { ok: false; error: string } {
  const parsed = parseAst(source);
  if (parsed.error) return { ok: false, error: parsed.error };
  return { ok: true };
}

/** Best-effort `(line:col)` from a Babel/recast parse error string. */
export function parseErrorLocation(error: string): { line: number; column: number } | null {
  const m = error.match(/\((\d+):(\d+)\)/);
  if (!m) return null;
  return { line: Number(m[1]), column: Number(m[2]) };
}

export function printAst(ast) {
  try {
    return { content: recast.print(ast).code };
  } catch (e) {
    return { error: `Print error: ${e instanceof Error ? e.message : String(e)}` };
  }
}

