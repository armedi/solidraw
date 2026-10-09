/**
 * AST-preserving JSX attribute patches for canvas -> code edits.
 * Uses recast + Babel TSX parser so formatting and comments survive.
 */
// @ts-nocheck — recast ast-types and @babel/types typings diverge; runtime is validated by tests.
import recast from "npm:recast@0.23.11";
import { parse } from "npm:@babel/parser@7.28.4";
import * as t from "npm:@babel/types@7.28.4";

const babelTsParser = {
  parse(source: string) {
    return parse(source, {
      sourceType: "module",
      plugins: ["jsx", "typescript"],
      tokens: true,
    });
  },
};

export type PatchResult =
  | { ok: true; content: string }
  | { ok: false; error: string; locked?: boolean };

const NUMERIC_PROPS = new Set(["x", "y", "w", "h", "width", "height", "rotation", "r"]);

function literalFromValue(prop: string, value: string | number | boolean) {
  if (typeof value === "boolean") return t.booleanLiteral(value);
  if (typeof value === "number" || NUMERIC_PROPS.has(prop)) {
    const n = typeof value === "number" ? value : Number(value);
    if (Number.isNaN(n)) return t.jsxExpressionContainer(t.stringLiteral(String(value)));
    return t.numericLiteral(Math.round(n * 100) / 100);
  }
  return t.stringLiteral(String(value));
}

function isLockedAttribute(attr) {
  if (t.isJSXSpreadAttribute(attr)) return true;
  if (!attr.value) return false;
  if (t.isStringLiteral(attr.value)) return false;
  if (t.isJSXExpressionContainer(attr.value)) {
    const expr = attr.value.expression;
    if (t.isStringLiteral(expr) || t.isNumericLiteral(expr) || t.isBooleanLiteral(expr)) {
      return false;
    }
    return true;
  }
  return false;
}

function locMatches(node, line, column) {
  if (!node?.loc) return false;
  return node.loc.start.line === line && node.loc.start.column === column;
}

export function patchJsxAttribute(
  source: string,
  line: number,
  column: number,
  propName: string,
  value: string | number | boolean,
): PatchResult {
  let ast;
  try {
    ast = recast.parse(source, { parser: babelTsParser });
  } catch (e) {
    return { ok: false, error: `Parse error: ${e instanceof Error ? e.message : String(e)}` };
  }

  let patched = false;
  let locked = false;

  recast.types.visit(ast, {
    visitJSXOpeningElement(path) {
      const opening = path.node;
      if (!locMatches(opening, line, column)) {
        this.traverse(path);
        return;
      }

      const attrs = opening.attributes ?? [];
      let found = false;
      for (const attr of attrs) {
        if (!t.isJSXAttribute(attr) || !t.isJSXIdentifier(attr.name)) continue;
        if (attr.name.name !== propName) continue;
        found = true;
        if (isLockedAttribute(attr)) {
          locked = true;
          return false;
        }
        const lit = literalFromValue(propName, value);
        if (t.isJSXExpressionContainer(lit)) attr.value = lit;
        else attr.value = t.jsxExpressionContainer(lit);
        patched = true;
        break;
      }

      if (!found && !locked) {
        const lit = literalFromValue(propName, value);
        opening.attributes = attrs;
        opening.attributes.push(
          t.jsxAttribute(t.jsxIdentifier(propName), t.jsxExpressionContainer(lit)),
        );
        patched = true;
      }
      return false;
    },
  });

  if (locked) {
    return { ok: false, error: `Property "${propName}" is computed and read-only`, locked: true };
  }
  if (!patched) {
    return { ok: false, error: `No JSX element at ${line}:${column}` };
  }

  try {
    return { ok: true, content: recast.print(ast).code };
  } catch (e) {
    return { ok: false, error: `Print error: ${e instanceof Error ? e.message : String(e)}` };
  }
}
