// @ts-nocheck — AST structure edits (reorder / insert / delete).
import recast from "recast";
import * as t from "@babel/types";
import {
  elementStableKey,
  findJsxElementPath,
  parseAst,
  printAst,
} from "./jsx-locator.ts";

export type StructureResult =
  | { ok: true; content: string; line?: number; column?: number; stableId?: string }
  | { ok: false; error: string; locked?: boolean };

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

/** Children produced by code (`{list.map(...)}`, `<For>`, conditionals) — insert is ambiguous. */
function hasComputedChildren(children) {
  for (const child of children ?? []) {
    if (t.isJSXExpressionContainer(child)) {
      const e = child.expression;
      if (t.isJSXEmptyExpression(e) || t.isJSXElement(e) || t.isStringLiteral(e) || t.isNumericLiteral(e)) continue;
      return true;
    }
    if (t.isJSXSpreadChild(child)) return true;
    if (t.isJSXElement(child) && t.isJSXIdentifier(child.openingElement.name)) {
      const n = child.openingElement.name.name;
      if (n === "For" || n === "Index" || n === "Show" || n === "Switch" || n === "Dynamic") return true;
    }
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
  return { attrs };
}

function findJsxByLocator(ast, line: number, column: number, stableId?: string) {
  return findJsxElementPath(ast, { line, column, stableId });
}

export function reorderJsxSibling(
  source: string,
  line: number,
  column: number,
  direction: "up" | "down",
  stableId?: string,
): StructureResult {
  const parsed = parseAst(source);
  if (parsed.error) return { ok: false, error: parsed.error };

  const elPath = findJsxByLocator(parsed.ast, line, column, stableId);
  if (!elPath) return { ok: false, error: `No JSX at ${line}:${column}` };

  const parentPath = parentJsxElementPath(elPath);
  if (!parentPath) return { ok: false, error: "Element has no JSX parent" };

  const children = jsxElementChildren(parentPath);
  if (isLockedChildrenList(children)) {
    return { ok: false, error: "Parent children are dynamic (e.g. <For>) — reorder locked", locked: true };
  }

  const jsxChildren = collectJsxChildElements(children);
  const selfOpening = elPath.node.openingElement;
  const selfKey = elementStableKey(selfOpening);
  const idx = jsxChildren.findIndex((c) => elementStableKey(c.openingElement) === selfKey);
  if (idx < 0) return { ok: false, error: "Element not found among JSX siblings" };

  const swapWith = direction === "up" ? idx - 1 : idx + 1;
  if (swapWith < 0 || swapWith >= jsxChildren.length) {
    return { ok: false, error: "Already at edge of sibling list" };
  }

  const aKey = elementStableKey(jsxChildren[idx].openingElement);
  const bKey = elementStableKey(jsxChildren[swapWith].openingElement);

  const newChildren = [...children];
  let iA = -1;
  let iB = -1;
  for (let i = 0; i < newChildren.length; i++) {
    if (!t.isJSXElement(newChildren[i])) continue;
    const k = elementStableKey(newChildren[i].openingElement);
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
  parentStableId?: string,
): StructureResult {
  const parsed = parseAst(source);
  if (parsed.error) return { ok: false, error: parsed.error };

  const parentPath = findJsxByLocator(parsed.ast, parentLine, parentColumn, parentStableId);
  if (!parentPath) return { ok: false, error: "Parent JSX not found" };

  const children = jsxElementChildren(parentPath);
  if (isLockedChildrenList(children)) {
    return { ok: false, error: "Parent children are dynamic — reorder locked", locked: true };
  }

  const jsxByKey = new Map();
  for (const child of collectJsxChildElements(children)) {
    jsxByKey.set(elementStableKey(child.openingElement), child);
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
      orderMap.get(elementStableKey(a.openingElement))! - orderMap.get(elementStableKey(b.openingElement))!,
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
  parentStableId?: string,
): StructureResult {
  const parsed = parseAst(source);
  if (parsed.error) return { ok: false, error: parsed.error };

  const parentPath = findJsxByLocator(parsed.ast, parentLine, parentColumn, parentStableId);
  if (!parentPath) return { ok: false, error: "Parent JSX not found" };

  if (hasComputedChildren(parentPath.node.children)) {
    return { ok: false, error: "Parent children are computed — insert locked", locked: true };
  }

  const attrs = Object.entries(props)
    .filter(([, v]) => v !== undefined)
    .map(([name, v]) => {
      if (typeof v === "number") return `${name}={${Math.round(v * 100) / 100}}`;
      if (typeof v === "boolean") return `${name}={${v}}`;
      return `${name}={${JSON.stringify(String(v))}}`;
    });
  const el = `<${tag}${attrs.length ? " " + attrs.join(" ") : ""} />`;

  const node = parentPath.node;
  const opening = node.openingElement;
  const lineStart = source.lastIndexOf("\n", opening.start - 1) + 1;
  const parentIndent = source.slice(lineStart, opening.start).match(/^[ \t]*/)[0];
  const childIndent = parentIndent + "  ";
  let content: string;
  if (opening.selfClosing) {
    // <frame ... />  →  <frame ...>\n  <rect />\n</frame>
    const nameText = source.slice(opening.name.start, opening.name.end);
    const head = source.slice(opening.start, opening.end).replace(/\s*\/>$/, ">");
    content = source.slice(0, opening.start) + head + `\n${childIndent}${el}\n${parentIndent}</${nameText}>` +
      source.slice(opening.end);
  } else {
    const closing = node.closingElement;
    const at = closing.start;
    let ws = at;
    while (ws > 0 && (source[ws - 1] === " " || source[ws - 1] === "\t")) ws--;
    if (ws > 0 && source[ws - 1] === "\n") {
      // Closing tag on its own line: new child goes on the line above it.
      content = source.slice(0, ws) + `${childIndent}${el}\n` + source.slice(ws);
    } else {
      content = source.slice(0, at) + `\n${childIndent}${el}\n${parentIndent}` + source.slice(at);
    }
  }

  const reparsed = parseAst(content);
  if (reparsed.error) return { ok: false, error: reparsed.error };
  // The new element is the parent's last layout child.
  const parentId = node.__solidrawId;
  let lastLine;
  let lastCol;
  let stableId;
  recast.types.visit(reparsed.ast, {
    visitJSXElement(path) {
      const id = path.node.__solidrawId;
      if (parentId != null && typeof id === "string" && id.startsWith(parentId + ".") && !id.slice(parentId.length + 1).includes(".")) {
        stableId = id;
        lastLine = path.node.openingElement.loc.start.line;
        lastCol = path.node.openingElement.loc.start.column;
      }
      this.traverse(path);
    },
  });
  return { ok: true, content, line: lastLine, column: lastCol, stableId };
}

export function moveJsxToParent(
  source: string,
  line: number,
  column: number,
  parentLine: number,
  parentColumn: number,
  stableId?: string,
  parentStableId?: string,
): StructureResult {
  const parsed = parseAst(source);
  if (parsed.error) return { ok: false, error: parsed.error };

  const elPath = findJsxByLocator(parsed.ast, line, column, stableId);
  if (!elPath) return { ok: false, error: "Element not found" };

  const oldParent = parentJsxElementPath(elPath);
  if (!oldParent) return { ok: false, error: "No parent to move from" };

  const newParentPath = findJsxByLocator(parsed.ast, parentLine, parentColumn, parentStableId);
  if (!newParentPath) return { ok: false, error: "Target parent not found" };

  const elementNode = elPath.node;
  const selfKey = elementStableKey(elementNode.openingElement);

  const oldChildren = jsxElementChildren(oldParent);
  if (isLockedChildrenList(oldChildren) || isLockedChildrenList(jsxElementChildren(newParentPath))) {
    return { ok: false, error: "Dynamic children — move locked", locked: true };
  }

  oldParent.node.children = oldChildren.filter((child) => {
    if (!t.isJSXElement(child)) return true;
    return elementStableKey(child.openingElement) !== selfKey;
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
  return { ok: true, content: printed.content, line, column, stableId };
}

export function deleteJsxElement(
  source: string,
  line: number,
  column: number,
  stableId?: string,
): StructureResult {
  const parsed = parseAst(source);
  if (parsed.error) return { ok: false, error: parsed.error };

  const elPath = findJsxByLocator(parsed.ast, line, column, stableId);
  if (!elPath) return { ok: false, error: `No JSX at ${line}:${column}` };

  const parentPath = parentJsxElementPath(elPath);
  if (!parentPath) return { ok: false, error: "Cannot delete root JSX element" };
  // Only a literal, direct child can be removed by a plain splice; elements
  // inside expressions (`{cond && <rect/>}`, `.map(...)`) are code, not layout.
  if (elPath.parentPath?.node !== parentPath.node) {
    return { ok: false, error: "Element is inside an expression — delete locked", locked: true };
  }

  // Splice the element out (plus its now-empty line); the rest of the file is untouched.
  let start = elPath.node.start;
  let end = elPath.node.end;
  let ls = start;
  while (ls > 0 && (source[ls - 1] === " " || source[ls - 1] === "\t")) ls--;
  let le = end;
  while (le < source.length && (source[le] === " " || source[le] === "\t")) le++;
  if ((ls === 0 || source[ls - 1] === "\n") && source[le] === "\n") {
    start = ls;
    end = le + 1;
  }
  const content = source.slice(0, start) + source.slice(end);
  return { ok: true, content };
}
