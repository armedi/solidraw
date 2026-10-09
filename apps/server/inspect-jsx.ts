// @ts-nocheck
import * as t from "npm:@babel/types@7.28.4";
import { findJsxElementPath, parseAst } from "./jsx-locator.ts";

export type InspectProp = {
  name: string;
  locked: boolean;
  value?: string | number | boolean;
};

export type InspectResult =
  | { ok: true; tag: string; props: InspectProp[] }
  | { ok: false; error: string };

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
  stableId?: string,
): InspectResult {
  const parsed = parseAst(source);
  if (parsed.error) return { ok: false, error: parsed.error };

  const elPath = findJsxElementPath(parsed.ast, { line, column, stableId });
  if (!elPath) return { ok: false, error: `No JSX at ${line}:${column}` };

  const opening = elPath.node.openingElement;
  let tag = "";
  if (t.isJSXIdentifier(opening.name)) tag = opening.name.name;
  else tag = "unknown";

  const props: InspectProp[] = [];
  for (const attr of opening.attributes ?? []) {
    if (!t.isJSXAttribute(attr) || !t.isJSXIdentifier(attr.name)) continue;
    if (attr.name.name.startsWith("data-solidraw")) continue;
    const { locked, value } = readLiteral(attr);
    props.push({ name: attr.name.name, locked, value });
  }

  return { ok: true, tag, props };
}
