// @ts-nocheck — AST structure edits (reorder / insert / delete).
import { createHash } from "node:crypto";
import recast from "recast";
import * as t from "@babel/types";
import {
  elementStableKey,
  findJsxElementPath,
  parseAst,
  printAst,
} from "./jsx-locator.ts";
import { literalText } from "./patch-jsx.ts";
import { findSceneRootPath, SCENE_ROOT_STABLE_ID, sceneRootJsxNode } from "./scene-root.ts";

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

function isSceneRootId(stableId?: string) {
  return stableId === SCENE_ROOT_STABLE_ID;
}

function layoutSlotsFromChildren(children) {
  return (children ?? []).filter(
    (c) =>
      t.isJSXElement(c) &&
      t.isJSXIdentifier(c.openingElement.name) &&
      LAYOUT_TAGS.has(c.openingElement.name.name),
  );
}

/** Replace the default-export return JSX with a fragment wrapping the previous root. */
function wrapSceneRootInFragment(ast) {
  const found = findSceneRootPath(ast);
  if (!found?.node || t.isJSXFragment(found.node)) return found?.node ?? null;
  if (!t.isJSXElement(found.node)) return null;
  const el = found.node;
  const frag = t.jsxFragment(
    t.jsxOpeningFragment(),
    t.jsxClosingFragment(),
    [t.jsxText("\n    "), el, t.jsxText("\n  ")],
  );
  recast.types.visit(ast, {
    visitExportDefaultDeclaration(path) {
      const d = path.node.declaration;
      if (d.type !== "FunctionDeclaration" && d.type !== "FunctionExpression" && d.type !== "ArrowFunctionExpression") {
        return this.traverse(path);
      }
      const body = d.body;
      if (t.isBlockStatement(body)) {
        for (const stmt of body.body) {
          if (t.isReturnStatement(stmt) && stmt.argument === el) {
            stmt.argument = frag;
            return false;
          }
        }
      } else if (body === el) {
        d.body = frag;
        return false;
      }
      this.traverse(path);
    },
  });
  return frag;
}

function sceneRootContainerNode(ast, parentStableId?: string) {
  if (!isSceneRootId(parentStableId)) return null;
  return sceneRootJsxNode(ast);
}

function insertIntoJsxContainer(
  source: string,
  container,
  tag: string,
  props: Record<string, string | number | boolean>,
) {
  if (hasComputedChildren(container.children)) {
    return { ok: false as const, error: "Parent children are computed — insert locked", locked: true };
  }
  const attrs = Object.entries(props)
    .filter(([, v]) => v !== undefined)
    .map(([name, v]) => `${name}=${literalText(name, v, true)}`);
  const el = `<${tag}${attrs.length ? " " + attrs.join(" ") : ""} />`;

  let anchorStart: number;
  let parentIndent: string;
  if (t.isJSXElement(container)) {
    const opening = container.openingElement;
    const lineStart = source.lastIndexOf("\n", opening.start - 1) + 1;
    parentIndent = source.slice(lineStart, opening.start).match(/^[ \t]*/)[0];
    const childIndent = parentIndent + "  ";
    let content: string;
    if (opening.selfClosing) {
      const nameText = source.slice(opening.name.start, opening.name.end);
      const head = source.slice(opening.start, opening.end).replace(/\s*\/>$/, ">");
      content =
        source.slice(0, opening.start) +
        head +
        `\n${childIndent}${el}\n${parentIndent}</${nameText}>` +
        source.slice(opening.end);
      return { ok: true as const, content, parentId: container.__solidrawId, containerNode: container };
    }
    const closing = container.closingElement;
    const at = closing.start;
    let ws = at;
    while (ws > 0 && (source[ws - 1] === " " || source[ws - 1] === "\t")) ws--;
    if (ws > 0 && source[ws - 1] === "\n") {
      content = source.slice(0, ws) + `${childIndent}${el}\n` + source.slice(ws);
    } else {
      content = source.slice(0, at) + `\n${childIndent}${el}\n${parentIndent}` + source.slice(at);
    }
    return { ok: true as const, content, parentId: container.__solidrawId, containerNode: container };
  }
  if (t.isJSXFragment(container)) {
    const open = container.openingFragment;
    const close = container.closingFragment;
    anchorStart = open.start;
    const lineStart = source.lastIndexOf("\n", open.start - 1) + 1;
    parentIndent = source.slice(lineStart, open.start).match(/^[ \t]*/)[0];
    const childIndent = parentIndent + "  ";
    let ws = close.start;
    while (ws > 0 && (source[ws - 1] === " " || source[ws - 1] === "\t")) ws--;
    const content =
      ws > 0 && source[ws - 1] === "\n"
        ? source.slice(0, ws) + `${childIndent}${el}\n` + source.slice(ws)
        : source.slice(0, close.start) + `\n${childIndent}${el}\n${parentIndent}` + source.slice(close.start);
    return { ok: true as const, content, parentId: SCENE_ROOT_STABLE_ID, containerNode: container };
  }
  return { ok: false as const, error: "Unsupported parent container" };
}

function jsxElementChildren(path) {
  return path.node.children ?? [];
}

const LAYOUT_TAGS = new Set(["frame", "rect", "text"]);

function isLockedChildrenList(children) {
  return hasComputedChildren(children);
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

/**
 * Reorder the parent's direct layout children (`frame`/`rect`/`text`) to match
 * `orderedKeys` (structural ids, canvas z-order). Other children (components,
 * whitespace) keep their slots. Implemented as a text splice: each layout slot
 * receives the source text of the element that now belongs there.
 */
export function reorderJsxChildrenByKeys(
  source: string,
  parentLine: number,
  parentColumn: number,
  orderedKeys: string[],
  parentStableId?: string,
): StructureResult {
  const parsed = parseAst(source);
  if (parsed.error) return { ok: false, error: parsed.error };

  let children;
  if (isSceneRootId(parentStableId)) {
    const root = sceneRootContainerNode(parsed.ast, parentStableId);
    if (!root) return { ok: false, error: "Scene root not found" };
    children = root.children ?? [];
  } else {
    const parentPath = findJsxByLocator(parsed.ast, parentLine, parentColumn, parentStableId);
    if (!parentPath) return { ok: false, error: "Parent JSX not found" };
    children = jsxElementChildren(parentPath);
  }

  if (hasComputedChildren(children)) {
    return { ok: false, error: "Parent children are computed — reorder locked", locked: true };
  }
  const slots = layoutSlotsFromChildren(children);
  const byKey = new Map(slots.map((c) => [elementStableKey(c.openingElement), c]));
  if (orderedKeys.length !== slots.length || orderedKeys.some((k) => !byKey.has(k))) {
    return { ok: false, error: "Ordered keys do not match the layout children" };
  }
  let out = source;
  for (let i = slots.length - 1; i >= 0; i--) {
    const target = byKey.get(orderedKeys[i]);
    out = out.slice(0, slots[i].start) + source.slice(target.start, target.end) + out.slice(slots[i].end);
  }
  return { ok: true, content: out };
}

export function insertJsxChild(
  source: string,
  parentLine: number,
  parentColumn: number,
  tag: string,
  props: Record<string, string | number | boolean>,
  parentStableId?: string,
): StructureResult {
  let parsed = parseAst(source);
  if (parsed.error) return { ok: false, error: parsed.error };

  let container;
  if (isSceneRootId(parentStableId)) {
    container = sceneRootContainerNode(parsed.ast, parentStableId);
    if (!container) return { ok: false, error: "Scene root not found" };
    if (t.isJSXElement(container)) {
      wrapSceneRootInFragment(parsed.ast);
      const printed = printAst(parsed.ast);
      if (printed.error) return { ok: false, error: printed.error };
      source = printed.content;
      parsed = parseAst(source);
      if (parsed.error) return { ok: false, error: parsed.error };
      container = sceneRootContainerNode(parsed.ast, parentStableId);
      if (!container || !t.isJSXFragment(container)) {
        return { ok: false, error: "Failed to wrap scene root in fragment" };
      }
    }
  } else {
    const parentPath = findJsxByLocator(parsed.ast, parentLine, parentColumn, parentStableId);
    if (!parentPath) return { ok: false, error: "Parent JSX not found" };
    container = parentPath.node;
  }

  const inserted = insertIntoJsxContainer(source, container, tag, props);
  if (!inserted.ok) return inserted;
  let content = inserted.content;

  const reparsed = parseAst(content);
  if (reparsed.error) return { ok: false, error: reparsed.error };
  const parentId = inserted.parentId;
  let lastLine;
  let lastCol;
  let stableId;
  recast.types.visit(reparsed.ast, {
    visitJSXElement(path) {
      const id = path.node.__solidrawId;
      if (parentId === SCENE_ROOT_STABLE_ID) {
        const root = sceneRootJsxNode(reparsed.ast);
        const slots = layoutSlotsFromChildren(root?.children);
        const last = slots[slots.length - 1];
        if (last && path.node === last) {
          stableId = id;
          lastLine = path.node.openingElement.loc.start.line;
          lastCol = path.node.openingElement.loc.start.column;
        }
      } else if (
        parentId != null &&
        typeof id === "string" &&
        id.startsWith(parentId + ".") &&
        !id.slice(parentId.length + 1).includes(".")
      ) {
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
  let parsed = parseAst(source);
  if (parsed.error) return { ok: false, error: parsed.error };

  let elPath = findJsxByLocator(parsed.ast, line, column, stableId);
  if (!elPath) return { ok: false, error: "Element not found" };

  const oldParentEl = parentJsxElementPath(elPath);
  const oldParentFrag =
    elPath.parentPath?.node?.type === "JSXFragment" && sceneRootJsxNode(parsed.ast) === elPath.parentPath.node
      ? elPath.parentPath.node
      : null;
  if (!oldParentEl && !oldParentFrag) return { ok: false, error: "No parent to move from" };

  const elementNode = elPath.node;
  const selfKey = elementStableKey(elementNode.openingElement);

  const oldChildren = oldParentEl ? jsxElementChildren(oldParentEl) : oldParentFrag?.children ?? [];
  if (isLockedChildrenList(oldChildren)) {
    return { ok: false, error: "Dynamic children — move locked", locked: true };
  }

  const without = oldChildren.filter((child) => {
    if (!t.isJSXElement(child)) return true;
    return elementStableKey(child.openingElement) !== selfKey;
  });
  if (oldParentEl) oldParentEl.node.children = without;
  else if (oldParentFrag) oldParentFrag.children = without;

  if (isSceneRootId(parentStableId)) {
    let root = sceneRootContainerNode(parsed.ast, parentStableId);
    if (!root) return { ok: false, error: "Scene root not found" };
    if (t.isJSXElement(root)) {
      wrapSceneRootInFragment(parsed.ast);
      const printedWrap = printAst(parsed.ast);
      if (printedWrap.error) return { ok: false, error: printedWrap.error };
      parsed = parseAst(printedWrap.content);
      if (parsed.error) return { ok: false, error: parsed.error };
      elPath = findJsxByLocator(parsed.ast, line, column, stableId);
      if (!elPath) return { ok: false, error: "Element not found after wrap" };
      root = sceneRootContainerNode(parsed.ast, parentStableId);
    }
    if (!root || !t.isJSXFragment(root)) return { ok: false, error: "Scene root is not a fragment" };
    if (hasComputedChildren(root.children)) {
      return { ok: false, error: "Dynamic children — move locked", locked: true };
    }
    root.children = [...(root.children ?? []), t.jsxText("\n    "), elPath.node];
  } else {
    const newParentPath = findJsxByLocator(parsed.ast, parentLine, parentColumn, parentStableId);
    if (!newParentPath) return { ok: false, error: "Target parent not found" };
    if (isLockedChildrenList(jsxElementChildren(newParentPath))) {
      return { ok: false, error: "Dynamic children — move locked", locked: true };
    }
    const newOpening = newParentPath.node.openingElement;
    if (newOpening.selfClosing) {
      newOpening.selfClosing = false;
      newParentPath.node.closingElement = t.jsxClosingElement(
        t.jsxIdentifier(t.isJSXIdentifier(newOpening.name) ? newOpening.name.name : "frame"),
      );
      newParentPath.node.children = [];
    }
    newParentPath.node.children = [...(newParentPath.node.children ?? []), t.jsxText("\n      "), elementNode];
  }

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
  const parentNode = parentPath?.node ?? elPath.parentPath?.node;
  const inSceneRootFragment =
    parentNode?.type === "JSXFragment" && sceneRootJsxNode(parsed.ast) === parentNode;
  if (!parentPath && !inSceneRootFragment) return { ok: false, error: "Cannot delete root JSX element" };
  // Only a literal, direct child can be removed by a plain splice; elements
  // inside expressions (`{cond && <rect/>}`, `.map(...)`) are code, not layout.
  if (parentPath && elPath.parentPath?.node !== parentPath.node) {
    return { ok: false, error: "Element is inside an expression — delete locked", locked: true };
  }
  if (inSceneRootFragment && elPath.parentPath?.node !== parentNode) {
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

const slotHash = (s: string) => createHash("sha1").update(s).digest("hex");

/**
 * Ordered hashes of every direct layout child (`frame`/`rect`/`text`) under each JSX
 * parent, in source order. Reorders permute `slots` but keep `slotSet` stable; prop
 * edits change both.
 */
export function layoutSlotFingerprint(source: string): { slots: string; slotSet: string } {
  const parsed = parseAst(source);
  if (parsed.error) return { slots: "", slotSet: "" };
  const slots: string[] = [];
  recast.types.visit(parsed.ast, {
    visitJSXElement(path) {
      for (const c of path.node.children ?? []) {
        if (!t.isJSXElement(c)) continue;
        const n = c.openingElement.name;
        if (!t.isJSXIdentifier(n) || !LAYOUT_TAGS.has(n.name)) continue;
        const slice = source.slice(c.start, c.end).replace(/\s+/g, " ").trim();
        slots.push(slotHash(slice));
      }
      this.traverse(path);
    },
  });
  return { slots: slots.join("|"), slotSet: [...slots].sort().join("|") };
}
