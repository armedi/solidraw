// @ts-nocheck — parent/sibling layout info for layers panel.
import * as t from "npm:@babel/types@7.28.4";
import {
  elementStableKey,
  findJsxElementPath,
  parseAst,
} from "./jsx-locator.ts";

const LAYOUT_TAGS = new Set(["frame", "rect", "text"]);

function isLockedChildrenList(children) {
  for (const child of children ?? []) {
    if (t.isJSXText(child)) {
      if (child.value.trim() === "") continue;
      continue;
    }
    if (t.isJSXElement(child)) {
      const name = child.openingElement.name;
      if (t.isJSXIdentifier(name) && LAYOUT_TAGS.has(name.name.toLowerCase())) continue;
      return true;
    }
    if (t.isJSXExpressionContainer(child)) {
      const e = child.expression;
      if (t.isJSXElement(e) || t.isStringLiteral(e) || t.isNumericLiteral(e)) continue;
      return true;
    }
    if (t.isJSXSpreadChild(child)) return true;
  }
  return false;
}

export type JsxLayoutResult =
  | {
      ok: true;
      parentLine: number;
      parentColumn: number;
      childrenLocked: boolean;
      ownChildrenLocked: boolean;
      siblings: Array<{ line: number; column: number; key: string; tag: string; stableId?: string }>;
    }
  | { ok: false; error: string };

export function inspectJsxElementLayout(
  source: string,
  line: number,
  column: number,
  stableId?: string,
): JsxLayoutResult {
  const parsed = parseAst(source);
  if (parsed.error) return { ok: false, error: parsed.error };

  const elPath = findJsxElementPath(parsed.ast, { line, column, stableId });
  if (!elPath) return { ok: false, error: `No JSX at ${line}:${column}` };

  const ownChildrenLocked = isLockedChildrenList(elPath.node.children ?? []);

  let parentPath = elPath.parentPath;
  while (parentPath && parentPath.node?.type !== "JSXElement") {
    parentPath = parentPath.parentPath;
  }
  if (!parentPath) return { ok: false, error: "Element has no JSX parent" };

  const parentOpening = parentPath.node.openingElement;
  const children = parentPath.node.children ?? [];
  const siblings = [];
  for (const child of children) {
    if (!t.isJSXElement(child)) continue;
    const name = child.openingElement.name;
    const tag = t.isJSXIdentifier(name) ? name.name : "unknown";
    siblings.push({
      line: child.openingElement.loc.start.line,
      column: child.openingElement.loc.start.column,
      key: elementStableKey(child.openingElement),
      tag,
    });
  }

  return {
    ok: true,
    parentLine: parentOpening.loc.start.line,
    parentColumn: parentOpening.loc.start.column,
    childrenLocked: isLockedChildrenList(children),
    ownChildrenLocked,
    siblings,
  };
}
