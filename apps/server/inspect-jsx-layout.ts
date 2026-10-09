// @ts-nocheck — parent/sibling layout info for layers panel.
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

function locMatches(node, line, column) {
  if (!node?.loc) return false;
  return node.loc.start.line === line && node.loc.start.column === column;
}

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

function locKey(opening) {
  return `${opening.loc.start.line}:${opening.loc.start.column}`;
}

export type JsxLayoutResult =
  | {
      ok: true;
      parentLine: number;
      parentColumn: number;
      childrenLocked: boolean;
      siblings: Array<{ line: number; column: number; key: string; tag: string }>;
    }
  | { ok: false; error: string };

export function inspectJsxElementLayout(
  source: string,
  line: number,
  column: number,
): JsxLayoutResult {
  let ast;
  try {
    ast = recast.parse(source, { parser: babelTsParser });
  } catch (e) {
    return { ok: false, error: `Parse error: ${e instanceof Error ? e.message : String(e)}` };
  }

  let elPath = null;
  recast.types.visit(ast, {
    visitJSXElement(path) {
      const opening = path.node.openingElement;
      if (locMatches(opening, line, column)) {
        elPath = path;
        return false;
      }
      this.traverse(path);
    },
  });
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
      key: locKey(child.openingElement),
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
