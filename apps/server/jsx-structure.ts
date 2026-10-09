// @ts-nocheck — AST structure edits (reorder / insert / delete).
import recast from "npm:recast@0.23.11";
import { parse } from "npm:@babel/parser@7.28.4";
import * as t from "npm:@babel/types@7.28.4";

export type StructureResult =
  | { ok: true; content: string; line?: number; column?: number }
  | { ok: false; error: string; locked?: boolean };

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

function parseAst(source: string) {
  try {
    return { ast: recast.parse(source, { parser: babelTsParser }) };
  } catch (e) {
    return { error: `Parse error: ${e instanceof Error ? e.message : String(e)}` };
  }
}

function printAst(ast) {
  try {
    return { content: recast.print(ast).code };
  } catch (e) {
    return { error: `Print error: ${e instanceof Error ? e.message : String(e)}` };
  }
}

function findJsxElementPath(ast, line, column) {
  let found = null;
  recast.types.visit(ast, {
    visitJSXElement(path) {
      const opening = path.node.openingElement;
      if (locMatches(opening, line, column)) {
        found = path;
        return false;
      }
      this.traverse(path);
    },
  });
  return found;
}

function parentJsxElementPath(path) {
  let p = path.parentPath;
  while (p) {
    if (p.node?.type === "JSXElement") return p;
    p = p.parentPath;
  }
  return null;
}

function jsxElementChildren(path) {
  return path.node.children ?? [];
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

function collectJsxChildElements(children) {
  const out = [];
  for (const child of children) {
    if (t.isJSXElement(child)) out.push(child);
  }
  return out;
}

function locKey(opening) {
  return `${opening.loc.start.line}:${opening.loc.start.column}`;
}

function buildAttrs(tag, props) {
  const attrs = [];
  for (const [name, value] of Object.entries(props)) {
    if (value === undefined) continue;
    if (typeof value === "number") {
      attrs.push(t.jsxAttribute(t.jsxIdentifier(name), t.jsxExpressionContainer(t.numericLiteral(value))));
    } else if (typeof value === "boolean") {
      attrs.push(t.jsxAttribute(t.jsxIdentifier(name), t.jsxExpressionContainer(t.booleanLiteral(value))));
    } else {
      attrs.push(t.jsxAttribute(t.jsxIdentifier(name), t.jsxExpressionContainer(t.stringLiteral(String(value)))));
    }
  }
  return attrs;
}

export function reorderJsxSibling(
  source: string,
  line: number,
  column: number,
  direction: "up" | "down",
): StructureResult {
  const parsed = parseAst(source);
  if (parsed.error) return { ok: false, error: parsed.error };

  const elPath = findJsxElementPath(parsed.ast, line, column);
  if (!elPath) return { ok: false, error: `No JSX at ${line}:${column}` };

  const parentPath = parentJsxElementPath(elPath);
  if (!parentPath) return { ok: false, error: "Element has no JSX parent" };

  const children = jsxElementChildren(parentPath);
  if (isLockedChildrenList(children)) {
    return { ok: false, error: "Parent children are dynamic (e.g. <For>) — reorder locked", locked: true };
  }

  const jsxChildren = collectJsxChildElements(children);
  const selfOpening = elPath.node.openingElement;
  const selfKey = locKey(selfOpening);
  const idx = jsxChildren.findIndex((c) => locKey(c.openingElement) === selfKey);
  if (idx < 0) return { ok: false, error: "Element not found among JSX siblings" };

  const swapWith = direction === "up" ? idx - 1 : idx + 1;
  if (swapWith < 0 || swapWith >= jsxChildren.length) {
    return { ok: false, error: "Already at edge of sibling list" };
  }

  const aKey = locKey(jsxChildren[idx].openingElement);
  const bKey = locKey(jsxChildren[swapWith].openingElement);

  const newChildren = [...children];
  let iA = -1;
  let iB = -1;
  for (let i = 0; i < newChildren.length; i++) {
    if (!t.isJSXElement(newChildren[i])) continue;
    const k = locKey(newChildren[i].openingElement);
    if (k === aKey) iA = i;
    if (k === bKey) iB = i;
  }
  if (iA < 0 || iB < 0) return { ok: false, error: "Failed to locate siblings in AST" };
  const tmp = newChildren[iA];
  newChildren[iA] = newChildren[iB];
  newChildren[iB] = tmp;
  parentPath.node.children = newChildren;

  const printed = printAst(parsed.ast);
  if (printed.error) return { ok: false, error: printed.error };
  return { ok: true, content: printed.content };
}

export function reorderJsxChildrenByKeys(
  source: string,
  parentLine: number,
  parentColumn: number,
  orderedKeys: string[],
): StructureResult {
  const parsed = parseAst(source);
  if (parsed.error) return { ok: false, error: parsed.error };

  const parentPath = findJsxElementPath(parsed.ast, parentLine, parentColumn);
  if (!parentPath) return { ok: false, error: "Parent JSX not found" };

  const children = jsxElementChildren(parentPath);
  if (isLockedChildrenList(children)) {
    return { ok: false, error: "Parent children are dynamic — reorder locked", locked: true };
  }

  const jsxByKey = new Map();
  for (const child of collectJsxChildElements(children)) {
    jsxByKey.set(locKey(child.openingElement), child);
  }

  if (orderedKeys.length !== jsxByKey.size) {
    return { ok: false, error: "Ordered keys do not match JSX siblings count" };
  }
  for (const k of orderedKeys) {
    if (!jsxByKey.has(k)) return { ok: false, error: `Missing sibling ${k}` };
  }

  const jsxOnly = collectJsxChildElements(children);
  const orderMap = new Map(orderedKeys.map((k, i) => [k, i]));
  jsxOnly.sort(
    (a, b) =>
      orderMap.get(locKey(a.openingElement))! - orderMap.get(locKey(b.openingElement))!,
  );

  const jsxIndices = [];
  for (let i = 0; i < children.length; i++) {
    if (t.isJSXElement(children[i])) jsxIndices.push(i);
  }
  if (jsxIndices.length !== jsxOnly.length) {
    return { ok: false, error: "Could not align JSX siblings in AST" };
  }
  const newChildren = [...children];
  for (let j = 0; j < jsxIndices.length; j++) {
    newChildren[jsxIndices[j]] = jsxOnly[j];
  }
  parentPath.node.children = newChildren;

  const printed = printAst(parsed.ast);
  if (printed.error) return { ok: false, error: printed.error };
  return { ok: true, content: printed.content };
}

export function insertJsxChild(
  source: string,
  parentLine: number,
  parentColumn: number,
  tag: string,
  props: Record<string, string | number | boolean>,
): StructureResult {
  const parsed = parseAst(source);
  if (parsed.error) return { ok: false, error: parsed.error };

  const parentPath = findJsxElementPath(parsed.ast, parentLine, parentColumn);
  if (!parentPath) return { ok: false, error: "Parent JSX not found" };

  const children = jsxElementChildren(parentPath);
  if (isLockedChildrenList(children)) {
    return { ok: false, error: "Parent children are dynamic — insert locked", locked: true };
  }

  const opening = parentPath.node.openingElement;
  if (opening.selfClosing) {
    opening.selfClosing = false;
    parentPath.node.closingElement = t.jsxClosingElement(t.jsxIdentifier(String(opening.name.name)));
    parentPath.node.children = [];
  }

  const newEl = t.jsxElement(
    t.jsxOpeningElement(t.jsxIdentifier(tag), buildAttrs(tag, props), true),
    null,
    [],
    false,
  );

  parentPath.node.children = [...(parentPath.node.children ?? []), t.jsxText("\n      "), newEl];

  const printed = printAst(parsed.ast);
  if (printed.error) return { ok: false, error: printed.error };

  // Re-parse to find new element location (last child jsx with matching tag).
  const reparsed = parseAst(printed.content);
  if (reparsed.error) return { ok: true, content: printed.content };
  let lastLine;
  let lastCol;
  recast.types.visit(reparsed.ast, {
    visitJSXElement(path) {
      const name = path.node.openingElement.name;
      if (t.isJSXIdentifier(name) && name.name === tag) {
        lastLine = path.node.openingElement.loc.start.line;
        lastCol = path.node.openingElement.loc.start.column;
      }
      this.traverse(path);
    },
  });

  return { ok: true, content: printed.content, line: lastLine, column: lastCol };
}

export function moveJsxToParent(
  source: string,
  line: number,
  column: number,
  parentLine: number,
  parentColumn: number,
): StructureResult {
  const parsed = parseAst(source);
  if (parsed.error) return { ok: false, error: parsed.error };

  const elPath = findJsxElementPath(parsed.ast, line, column);
  if (!elPath) return { ok: false, error: "Element not found" };

  const oldParent = parentJsxElementPath(elPath);
  if (!oldParent) return { ok: false, error: "No parent to move from" };

  const newParentPath = findJsxElementPath(parsed.ast, parentLine, parentColumn);
  if (!newParentPath) return { ok: false, error: "Target parent not found" };

  const elementNode = elPath.node;
  const selfKey = locKey(elementNode.openingElement);

  const oldChildren = jsxElementChildren(oldParent);
  if (isLockedChildrenList(oldChildren) || isLockedChildrenList(jsxElementChildren(newParentPath))) {
    return { ok: false, error: "Dynamic children — move locked", locked: true };
  }

  oldParent.node.children = oldChildren.filter((child) => {
    if (!t.isJSXElement(child)) return true;
    return locKey(child.openingElement) !== selfKey;
  });

  const newOpening = newParentPath.node.openingElement;
  if (newOpening.selfClosing) {
    newOpening.selfClosing = false;
    newParentPath.node.closingElement = t.jsxClosingElement(
      t.jsxIdentifier(t.isJSXIdentifier(newOpening.name) ? newOpening.name.name : "frame"),
    );
    newParentPath.node.children = [];
  }

  newParentPath.node.children = [
    ...(newParentPath.node.children ?? []),
    t.jsxText("\n      "),
    elementNode,
  ];

  const printed = printAst(parsed.ast);
  if (printed.error) return { ok: false, error: printed.error };
  return { ok: true, content: printed.content, line, column };
}

export function deleteJsxElement(source: string, line: number, column: number): StructureResult {
  const parsed = parseAst(source);
  if (parsed.error) return { ok: false, error: parsed.error };

  const elPath = findJsxElementPath(parsed.ast, line, column);
  if (!elPath) return { ok: false, error: `No JSX at ${line}:${column}` };

  const parentPath = parentJsxElementPath(elPath);
  if (!parentPath) return { ok: false, error: "Cannot delete root JSX element" };

  const children = jsxElementChildren(parentPath);
  if (isLockedChildrenList(children)) {
    return { ok: false, error: "Parent children are dynamic — delete locked", locked: true };
  }

  const selfKey = locKey(elPath.node.openingElement);
  parentPath.node.children = children.filter((child) => {
    if (!t.isJSXElement(child)) return true;
    return locKey(child.openingElement) !== selfKey;
  });

  const printed = printAst(parsed.ast);
  if (printed.error) return { ok: false, error: printed.error };
  return { ok: true, content: printed.content };
}
