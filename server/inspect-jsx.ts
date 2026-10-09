// @ts-nocheck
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

export type InspectProp = {
  name: string;
  locked: boolean;
  value?: string | number | boolean;
};

export type InspectResult =
  | { ok: true; tag: string; props: InspectProp[] }
  | { ok: false; error: string };

function locMatches(node, line, column) {
  if (!node?.loc) return false;
  return node.loc.start.line === line && node.loc.start.column === column;
}

function readLiteral(attr) {
  if (!attr?.value) return { locked: false, value: true };
  if (t.isStringLiteral(attr.value)) return { locked: false, value: attr.value.value };
  if (t.isJSXExpressionContainer(attr.value)) {
    const expr = attr.value.expression;
    if (t.isStringLiteral(expr)) return { locked: false, value: expr.value };
    if (t.isNumericLiteral(expr)) return { locked: false, value: expr.value };
    if (t.isBooleanLiteral(expr)) return { locked: false, value: expr.value };
    return { locked: true };
  }
  return { locked: true };
}

export function inspectJsxElement(
  source: string,
  line: number,
  column: number,
): InspectResult {
  let ast;
  try {
    ast = recast.parse(source, { parser: babelTsParser });
  } catch (e) {
    return { ok: false, error: `Parse error: ${e instanceof Error ? e.message : String(e)}` };
  }

  let found = false;
  let tag = "";
  const props: InspectProp[] = [];

  recast.types.visit(ast, {
    visitJSXOpeningElement(path) {
      const opening = path.node;
      if (!locMatches(opening, line, column)) {
        this.traverse(path);
        return;
      }
      found = true;
      if (t.isJSXIdentifier(opening.name)) tag = opening.name.name;
      else tag = "unknown";
      for (const attr of opening.attributes ?? []) {
        if (!t.isJSXAttribute(attr) || !t.isJSXIdentifier(attr.name)) continue;
        if (attr.name.name.startsWith("data-solidraw")) continue;
        const { locked, value } = readLiteral(attr);
        props.push({ name: attr.name.name, locked, value });
      }
      return false;
    },
  });

  if (!found) return { ok: false, error: `No JSX at ${line}:${column}` };
  return { ok: true, tag, props };
}
