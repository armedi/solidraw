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
import { isAtomicTag, LAYOUT_TAGS } from "../shared/shapes.ts";
import { jsxTextChild, richTextParts, TEXT_CONTENT_TAGS } from "./jsx-text.ts";
import { REMOVE_PROP } from "../shared/source-batch.ts";
import { defaultPageFunction, findSceneRootPath, SCENE_ROOT_STABLE_ID, sceneRootJsxNode } from "./scene-root.ts";

export type RemovedJsxElement = { text: string; parentStableId: string; index: number };
export type StructureResult =
  | { ok: true; content: string; line?: number; column?: number; stableId?: string; removed?: RemovedJsxElement }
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
  const fn = defaultPageFunction(ast);
  if (fn) {
    const body = fn.body;
    if (t.isBlockStatement(body)) {
      for (const stmt of body.body) {
        if (t.isReturnStatement(stmt) && stmt.argument === el) {
          stmt.argument = frag;
          break;
        }
      }
    } else if (body === el) {
      fn.body = frag;
    }
  }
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
  children?: string,
) {
  if (hasComputedChildren(container.children)) {
    return { ok: false as const, error: "Parent children are computed — insert locked", locked: true };
  }
  const attrs = Object.entries(props)
    .filter(([, v]) => v !== undefined && v !== REMOVE_PROP)
    .map(([name, v]) => `${name}=${literalText(name, v, true)}`);
  const open = `<${tag}${attrs.length ? " " + attrs.join(" ") : ""}`;
  // `children` is server-generated literal markup (a duplicated table's rows).
  const el = children ? `${open}>${children}</${tag}>` : `${open} />`;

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
  if (orderedKeys.length !== slots.length || new Set(orderedKeys).size !== orderedKeys.length || orderedKeys.some((k) => !byKey.has(k))) {
    return { ok: false, error: "Ordered keys do not match the layout children" };
  }
  let out = source;
  for (let i = slots.length - 1; i >= 0; i--) {
    const target = byKey.get(orderedKeys[i]);
    out = out.slice(0, slots[i].start) + source.slice(target.start, target.end) + out.slice(slots[i].end);
  }
  return { ok: true, content: out };
}

/**
 * A new text-bearing shape arrives with `richText` from `shapeToPatchProps`.
 * Plain labels become JSX children; formatted labels stay as `richText={…}`.
 * A table's generated rows travel through the separate `children` argument.
 */
function prepareInsertProps(
  tag: string,
  props: Record<string, string | number | boolean>,
  children?: string,
): [Record<string, string | number | boolean>, string | undefined] {
  if (!TEXT_CONTENT_TAGS.has(tag) || typeof props.richText !== "string") return [props, children];
  const parts = richTextParts(props.richText);
  if (!parts) return [props, children];
  const { richText: _richText, ...rest } = props;
  if (parts.marked) return [{ ...rest, richText: parts.doc }, children];
  return [rest, children ?? (parts.empty ? undefined : jsxTextChild(parts.plain))];
}

export function insertJsxChild(
  source: string,
  parentLine: number,
  parentColumn: number,
  tag: string,
  props: Record<string, string | number | boolean>,
  parentStableId?: string,
  children?: string,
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

  const inserted = insertIntoJsxContainer(source, container, tag, ...prepareInsertProps(tag, props, children));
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

  // Wrap BEFORE removing the element. The previous AST implementation printed
  // the tree after removal, then looked up the old positional id in that tree.
  if (isSceneRootId(parentStableId)) {
    const root = sceneRootContainerNode(parsed.ast, parentStableId);
    if (!root) return { ok: false, error: "Scene root not found" };
    if (t.isJSXElement(root)) {
      source = source.slice(0, root.start) + "<>" + source.slice(root.start, root.end) + "</>" + source.slice(root.end);
      parsed = parseAst(source);
      if (parsed.error) return { ok: false, error: parsed.error };
      elPath = findJsxByLocator(parsed.ast, line, column + 2, stableId);
    }
  }
  if (!elPath) return { ok: false, error: "Element not found after wrap" };
  const node = elPath.node;
  const oldParent = elPath.parentPath?.node;
  const parent = isSceneRootId(parentStableId) ? sceneRootContainerNode(parsed.ast, parentStableId) : findJsxByLocator(parsed.ast, parentLine, parentColumn, parentStableId)?.node;
  if (!oldParent || !["JSXElement", "JSXFragment"].includes(oldParent.type) || !parent) return { ok: false, error: "Move requires direct layout children", locked: true };
  if (oldParent === parent) return { ok: true, content: source, line: node.loc.start.line, column: node.loc.start.column, stableId: node.__solidrawId };
  if (node.start <= parent.start && parent.end <= node.end) return { ok: false, error: "Cannot move an element into itself" };
  if (hasComputedChildren(oldParent.children) || hasComputedChildren(parent.children)) return { ok: false, error: "Dynamic children — move locked", locked: true };
  const text = source.slice(node.start, node.end);
  const opening = parent.openingElement ?? parent.openingFragment;
  const selfClosing = opening.selfClosing;
  const at = selfClosing ? opening.end - 2 : (parent.closingElement ?? parent.closingFragment).start;
  const insert = selfClosing ? `>\n      ${text}\n    </${source.slice(opening.name.start, opening.name.end)}>` : `\n    ${text}\n`;
  const edits = [{ start: node.start, end: node.end, text: "" }, { start: at, end: selfClosing ? opening.end : at, text: insert }];
  let content = source;
  for (const e of edits.sort((a, b) => b.start - a.start)) content = content.slice(0, e.start) + e.text + content.slice(e.end);
  const insertedAt = at + insert.indexOf(text) - (node.start < at ? node.end - node.start : 0);
  const final = parseAst(content);
  if (final.error) return { ok: false, error: final.error };
  let moved;
  recast.types.visit(final.ast, { visitJSXElement(p) {
    if (p.node.start === insertedAt) { moved = p.node; return false; }
    this.traverse(p);
  } });
  if (!moved) return { ok: false, error: "Moved element could not be located" };
  return { ok: true, content, line: moved.loc.start.line, column: moved.loc.start.column, stableId: moved.__solidrawId };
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
  if (!parentPath && sceneRootJsxNode(parsed.ast) === elPath.node) {
    return { ok: true, content: source.slice(0, elPath.node.start) + "<></>" + source.slice(elPath.node.end), removed: {
      text: source.slice(elPath.node.start, elPath.node.end), parentStableId: SCENE_ROOT_STABLE_ID, index: 0,
    } };
  }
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
  const slots = layoutSlotsFromChildren(parentNode.children);
  const index = slots.indexOf(elPath.node);
  if (index < 0) return { ok: false, error: "Only layout children can be deleted" };
  return { ok: true, content, removed: {
    text: source.slice(elPath.node.start, elPath.node.end),
    parentStableId: inSceneRootFragment ? SCENE_ROOT_STABLE_ID : elementStableKey(parentNode.openingElement),
    index,
  } };
}

/** Restore an exact source element at its previous layout-sibling slot. */
export function restoreJsxElement(
  source: string, parentLine: number, parentColumn: number, parentStableId: string,
  index: number, text: string,
): StructureResult {
  if (typeof text !== "string" || !Number.isInteger(index) || index < 0) return { ok: false, error: "Invalid deleted element or layout index" };
  const fragment = parseAst(`const restored = (${text});`);
  if (fragment.error) return { ok: false, error: fragment.error };
  const element = fragment.ast.program.body[0]?.declarations?.[0]?.init;
  if (!t.isJSXElement(element) || !t.isJSXIdentifier(element.openingElement.name) || !LAYOUT_TAGS.has(element.openingElement.name.name)) return { ok: false, error: "Restore text must be one layout JSX element" };
  let parsed = parseAst(source);
  if (parsed.error) return { ok: false, error: parsed.error };
  let container = isSceneRootId(parentStableId) ? sceneRootContainerNode(parsed.ast, parentStableId) : findJsxByLocator(parsed.ast, parentLine, parentColumn, parentStableId)?.node;
  if (isSceneRootId(parentStableId) && t.isJSXElement(container)) {
    source = source.slice(0, container.start) + "<>" + source.slice(container.start, container.end) + "</>" + source.slice(container.end);
    parsed = parseAst(source);
    if (parsed.error) return { ok: false, error: parsed.error };
    container = sceneRootContainerNode(parsed.ast, parentStableId);
  }
  if (!container || !(t.isJSXElement(container) || t.isJSXFragment(container))) return { ok: false, error: "Restore parent JSX not found" };
  if (hasComputedChildren(container.children)) return { ok: false, error: "Parent children are computed — restore locked", locked: true };
  const slots = layoutSlotsFromChildren(container.children);
  if (index > slots.length) return { ok: false, error: "Restore index is outside the parent's layout children" };
  const open = container.openingElement ?? container.openingFragment;
  const parentIndent = source.slice(source.lastIndexOf("\n", open.start - 1) + 1, open.start).match(/^[ \t]*/)[0];
  const indent = parentIndent + "  ";
  let content: string, insertedAt: number;
  if (t.isJSXElement(container) && open.selfClosing) {
    const head = source.slice(open.start, open.end).replace(/\s*\/>$/, ">");
    insertedAt = open.start + head.length + 1 + indent.length;
    const replacement = `${head}\n${indent}${text}\n${parentIndent}</${source.slice(open.name.start, open.name.end)}>`;
    content = source.slice(0, open.start) + replacement + source.slice(open.end);
  } else if (slots[index]) {
    const at = slots[index].start;
    insertedAt = at;
    content = source.slice(0, at) + text + `\n${indent}` + source.slice(at);
  } else {
    const close = container.closingElement ?? container.closingFragment;
    insertedAt = close.start + 1 + indent.length;
    content = source.slice(0, close.start) + `\n${indent}${text}\n${parentIndent}` + source.slice(close.start);
  }
  const reparsed = parseAst(content);
  if (reparsed.error) return { ok: false, error: reparsed.error };
  let restored;
  recast.types.visit(reparsed.ast, { visitJSXElement(p) {
    if (p.node.start === insertedAt) { restored = p.node; return false; }
    this.traverse(p);
  } });
  if (!restored) return { ok: false, error: "Restored element could not be located" };
  return { ok: true, content, line: restored.loc.start.line, column: restored.loc.start.column, stableId: restored.__solidrawId };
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
  const atomic = new Set([...LAYOUT_TAGS].filter((tag) => isAtomicTag(tag)));
  recast.types.visit(parsed.ast, {
    visitJSXElement(path) {
      for (const c of path.node.children ?? []) {
        if (!t.isJSXElement(c)) continue;
        const n = c.openingElement.name;
        if (!t.isJSXIdentifier(n) || !LAYOUT_TAGS.has(n.name)) continue;
        const slice = source.slice(c.start, c.end).replace(/\s+/g, " ").trim();
        slots.push(slotHash(slice));
      }
      // An atomic shape's content is not layout: a cell `<text>` is not a slot,
      // so the visit stops here rather than descending into the table.
      const name = path.node.openingElement.name;
      if (t.isJSXIdentifier(name) && atomic.has(name.name)) return false;
      this.traverse(path);
    },
  });
  return { slots: slots.join("|"), slotSet: [...slots].sort().join("|") };
}
function readNumericJsxAttr(opening, name: string): number {
  for (const attr of opening.attributes ?? []) {
    if (!t.isJSXAttribute(attr) || !t.isJSXIdentifier(attr.name) || attr.name.name !== name) continue;
    if (!attr.value || !t.isJSXExpressionContainer(attr.value)) continue;
    const e = attr.value.expression;
    if (t.isNumericLiteral(e)) return e.value;
  }
  return 0;
}

function findLayoutParentPathForChildKeys(ast, orderedChildStableIds: string[]) {
  let found: ReturnType<typeof findJsxByLocator> = null;
  recast.types.visit(ast, {
    visitJSXElement(path) {
      const children = jsxElementChildren(path);
      const layoutKids = children.filter(
        (c) =>
          t.isJSXElement(c) &&
          t.isJSXIdentifier(c.openingElement.name) &&
          LAYOUT_TAGS.has(c.openingElement.name.name),
      );
      const byKey = new Map(layoutKids.map((c) => [elementStableKey(c.openingElement), c]));
      if (orderedChildStableIds.every((k) => byKey.has(k))) {
        found = path;
        return false;
      }
      this.traverse(path);
    },
  });
  return found;
}

/**
 * Wrap direct layout siblings in a `<group>` (canvas Ctrl+G). Children keep their
 * relative positions; `groupProps` supplies the group origin.
 */
export function wrapJsxChildrenInGroup(
  source: string,
  parentLine: number,
  parentColumn: number,
  orderedChildStableIds: string[],
  groupProps: Record<string, string | number | boolean>,
  parentStableId?: string,
): StructureResult {
  const parsed = parseAst(source);
  if (parsed.error) return { ok: false, error: parsed.error };
  if (orderedChildStableIds.length < 1 || new Set(orderedChildStableIds).size !== orderedChildStableIds.length) return { ok: false, error: "Choose distinct children to wrap" };

  let parentPath = isSceneRootId(parentStableId) ? { node: sceneRootContainerNode(parsed.ast, parentStableId) } : findJsxByLocator(parsed.ast, parentLine, parentColumn, parentStableId);
  if (!parentPath?.node) parentPath = null;
  let children = parentPath ? jsxElementChildren(parentPath) : null;
  if (!parentPath || !children) {
    parentPath = findLayoutParentPathForChildKeys(parsed.ast, orderedChildStableIds);
    if (!parentPath) return { ok: false, error: "Parent JSX not found" };
    children = jsxElementChildren(parentPath);
  }
  if (hasComputedChildren(children)) {
    return { ok: false, error: "Parent children are computed — group wrap locked", locked: true };
  }

  const layoutKids = children.filter(
    (c) =>
      t.isJSXElement(c) &&
      t.isJSXIdentifier(c.openingElement.name) &&
      LAYOUT_TAGS.has(c.openingElement.name.name),
  );
  const byKey = new Map(layoutKids.map((c) => [elementStableKey(c.openingElement), c]));
  let picked = orderedChildStableIds.map((k) => byKey.get(k)).filter(Boolean);
  if (picked.length !== orderedChildStableIds.length) {
    parentPath = findLayoutParentPathForChildKeys(parsed.ast, orderedChildStableIds);
    if (!parentPath) return { ok: false, error: "Group children not found under parent" };
    children = jsxElementChildren(parentPath);
    if (hasComputedChildren(children)) {
      return { ok: false, error: "Parent children are computed — group wrap locked", locked: true };
    }
    const layoutKids2 = children.filter(
      (c) =>
        t.isJSXElement(c) &&
        t.isJSXIdentifier(c.openingElement.name) &&
        LAYOUT_TAGS.has(c.openingElement.name.name),
    );
    const byKey2 = new Map(layoutKids2.map((c) => [elementStableKey(c.openingElement), c]));
    picked = orderedChildStableIds.map((k) => byKey2.get(k)).filter(Boolean);
    if (picked.length !== orderedChildStableIds.length) {
      return { ok: false, error: "Group children not found under parent" };
    }
  }

  picked.sort((a, b) => children.indexOf(a) - children.indexOf(b));
  const toWrap = new Set(picked);
  const firstIdx = children.indexOf(picked[0]!);
  let insertAt = 0;
  for (let i = 0; i < firstIdx; i++) if (!toWrap.has(children[i])) insertAt++;

  const { attrs } = buildAttrs("group", groupProps);
  const groupEl = t.jsxElement(
    t.jsxOpeningElement(t.jsxIdentifier("group"), attrs, false),
    t.jsxClosingElement(t.jsxIdentifier("group")),
    [t.jsxText("\n      "), ...picked, t.jsxText("\n      ")],
  );

  const filtered = children.filter((c) => !toWrap.has(c));
  filtered.splice(insertAt, 0, t.jsxText("\n      "), groupEl, t.jsxText("\n      "));
  parentPath.node.children = filtered;

  const printed = printAst(parsed.ast);
  if (printed.error) return { ok: false, error: printed.error };

  const reparsed = parseAst(printed.content);
  if (reparsed.error) return { ok: false, error: reparsed.error };

  let parentPath2 = isSceneRootId(parentStableId) ? { node: sceneRootContainerNode(reparsed.ast, parentStableId) } : findJsxByLocator(reparsed.ast, parentLine, parentColumn, parentStableId);
  if (!parentPath2 && parentStableId) {
    recast.types.visit(reparsed.ast, {
      visitJSXElement(path) {
        if (path.node.openingElement.__solidrawId === parentStableId) {
          parentPath2 = path;
          return false;
        }
        this.traverse(path);
      },
    });
  }
  if (!parentPath2) return { ok: false, error: "Parent JSX not found after wrap" };

  const wantX = Number(groupProps.x ?? 0);
  const wantY = Number(groupProps.y ?? 0);
  const wantKids = orderedChildStableIds.length;
  let line: number | undefined;
  let column: number | undefined;
  let stableId: string | undefined;
  let bestLine = -1;

  for (const child of jsxElementChildren(parentPath2)) {
    if (!t.isJSXElement(child)) continue;
    const name = child.openingElement.name;
    if (!t.isJSXIdentifier(name) || name.name !== "group") continue;
    const inner = (child.children ?? []).filter(
      (c) =>
        t.isJSXElement(c) &&
        t.isJSXIdentifier(c.openingElement.name) &&
        LAYOUT_TAGS.has(c.openingElement.name.name),
    );
    if (inner.length !== wantKids) continue;
    const gx = readNumericJsxAttr(child.openingElement, "x");
    const gy = readNumericJsxAttr(child.openingElement, "y");
    if (Math.abs(gx - wantX) > 0.5 || Math.abs(gy - wantY) > 0.5) continue;
    const gl = child.openingElement.loc?.start.line ?? 0;
    if (gl < bestLine) continue;
    bestLine = gl;
    line = gl;
    column = child.openingElement.loc?.start.column;
    stableId = child.openingElement.__solidrawId;
  }
  if (line == null || column == null || !stableId) {
    return { ok: false, error: "Wrapped group not found after print" };
  }

  return { ok: true, content: printed.content, line, column, stableId };
}

/** Stable id of the `<group>` at or below `minY` with the latest source line. */
export function findWrappedGroupStableId(source: string, minY = 500): string | undefined {
  const parsed = parseAst(source);
  if (parsed.error) return undefined;
  let found: string | undefined;
  let bestLine = -1;
  recast.types.visit(parsed.ast, {
    visitJSXElement(path) {
      const opening = path.node.openingElement;
      if (!t.isJSXIdentifier(opening.name) || opening.name.name !== "group") {
        this.traverse(path);
        return;
      }
      const gy = readNumericJsxAttr(opening, "y");
      if (gy < minY) {
        this.traverse(path);
        return;
      }
      const line = opening.loc?.start.line ?? 0;
      if (line >= bestLine) {
        bestLine = line;
        found = opening.__solidrawId;
      }
      this.traverse(path);
    },
  });
  return found;
}

/** Stable id of the `<group>` with the latest source line (newest wrap). */
export function findNewestGroupStableId(source: string): string | undefined {
  const parsed = parseAst(source);
  if (parsed.error) return undefined;
  let found: string | undefined;
  let bestLine = -1;
  recast.types.visit(parsed.ast, {
    visitJSXElement(path) {
      const opening = path.node.openingElement;
      if (!t.isJSXIdentifier(opening.name) || opening.name.name !== "group") {
        this.traverse(path);
        return;
      }
      const line = opening.loc?.start.line ?? 0;
      if (line >= bestLine) {
        bestLine = line;
        found = opening.__solidrawId;
      }
      this.traverse(path);
    },
  });
  return found;
}

/** Closest `<group>` by origin (allows small canvas vs JSX rounding drift). */
export function findGroupStableIdNear(source: string, x: number, y: number, ySlack = 120): string | undefined {
  const parsed = parseAst(source);
  if (parsed.error) return undefined;
  let found: string | undefined;
  let best = Infinity;
  recast.types.visit(parsed.ast, {
    visitJSXElement(path) {
      const opening = path.node.openingElement;
      if (!t.isJSXIdentifier(opening.name) || opening.name.name !== "group") {
        this.traverse(path);
        return;
      }
      const gy = readNumericJsxAttr(opening, "y");
      const gx = readNumericJsxAttr(opening, "x");
      if (Math.abs(gy - y) > ySlack) {
        this.traverse(path);
        return;
      }
      const d = Math.abs(gx - x) + Math.abs(gy - y);
      if (d < best) {
        best = d;
        found = opening.__solidrawId;
      }
      this.traverse(path);
    },
  });
  return found;
}

/** Locate a `<group>` stable id by origin (for tests / tooling after external edits). */
export function findGroupStableIdByOrigin(source: string, y: number, x?: number): string | undefined {
  const parsed = parseAst(source);
  if (parsed.error) return undefined;
  let found: string | undefined;
  recast.types.visit(parsed.ast, {
    visitJSXElement(path) {
      const opening = path.node.openingElement;
      if (!t.isJSXIdentifier(opening.name) || opening.name.name !== "group") {
        this.traverse(path);
        return;
      }
      const gy = readNumericJsxAttr(opening, "y");
      const gx = readNumericJsxAttr(opening, "x");
      if (Math.abs(gy - y) > 0.5 || (x != null && Math.abs(gx - x) > 0.5)) {
        this.traverse(path);
        return;
      }
      found = opening.__solidrawId;
      return false;
    },
  });
  return found;
}

/** Remove a `<group>` and hoist its layout children to the parent (canvas ungroup). */
export function unwrapJsxGroup(
  source: string,
  line: number,
  column: number,
  stableId?: string,
): StructureResult {
  const parsed = parseAst(source);
  if (parsed.error) return { ok: false, error: parsed.error };

  let groupPath = stableId ? null : findJsxByLocator(parsed.ast, line, column, stableId);
  if (stableId) {
    recast.types.visit(parsed.ast, {
      visitJSXElement(path) {
        const opening = path.node.openingElement;
        if (
          opening.__solidrawId === stableId &&
          t.isJSXIdentifier(opening.name) &&
          opening.name.name === "group"
        ) {
          groupPath = path;
          return false;
        }
        this.traverse(path);
      },
    });
  }
  if (!groupPath && !stableId) groupPath = findJsxByLocator(parsed.ast, line, column);
  if (!groupPath) return { ok: false, error: "Group JSX not found" };
  const opening = groupPath.node.openingElement;
  if (!t.isJSXIdentifier(opening.name) || opening.name.name !== "group") {
    return { ok: false, error: "Element is not a group" };
  }

  const directParent = groupPath.parentPath?.node;
  const root = sceneRootJsxNode(parsed.ast);
  const atSceneRoot = root === groupPath.node;
  const parentNode = directParent?.type === "JSXElement" || (directParent?.type === "JSXFragment" && directParent === root) ? directParent : null;
  if (!parentNode && !atSceneRoot) return { ok: false, error: "Group must be a direct layout child or scene-root child to ungroup", locked: true };

  const parentChildren = parentNode?.children ?? [];
  if (isLockedChildrenList(parentChildren)) {
    return { ok: false, error: "Dynamic children — unwrap locked", locked: true };
  }

  try {
    const read = (op, name, fallback) => {
      if (op.attributes.some((a) => t.isJSXSpreadAttribute(a))) throw new Error("Spread props prevent safe ungrouping; write the transform explicitly first");
      const attr = op.attributes.find((a) => t.isJSXAttribute(a) && t.isJSXIdentifier(a.name, { name }));
      if (!attr) return fallback;
      const e = t.isJSXExpressionContainer(attr.value) ? attr.value.expression : attr.value;
      const value = t.isNumericLiteral(e) ? e.value : t.isUnaryExpression(e, { operator: "-" }) && t.isNumericLiteral(e.argument) ? -e.argument.value : t.isStringLiteral(e) ? Number(e.value) : NaN;
      if (!Number.isFinite(value)) throw new Error(`Computed ${name} prevents safe ungrouping; use a numeric literal first`);
      return value;
    };
    for (const attr of opening.attributes) {
      if (!t.isJSXAttribute(attr) || !t.isJSXIdentifier(attr.name) || !["x", "y", "rotation", "opacity", "name"].includes(attr.name.name) && !attr.name.name.startsWith("data-solidraw-")) throw new Error("Group has behavior or props that cannot be hoisted safely; remove them before ungrouping");
    }
    const gx = read(opening, "x", 0), gy = read(opening, "y", 0), gr = read(opening, "rotation", 0);
    const go = Math.max(0, Math.min(1, read(opening, "opacity", 1)));
    const cos = Math.cos(gr * Math.PI / 180), sin = Math.sin(gr * Math.PI / 180);
    const edits = [];
    let count = 0;
    for (const child of groupPath.node.children ?? []) {
      if (t.isJSXText(child) && !child.value.trim() || t.isJSXExpressionContainer(child) && t.isJSXEmptyExpression(child.expression)) continue;
      if (!t.isJSXElement(child) || !t.isJSXIdentifier(child.openingElement.name) || !LAYOUT_TAGS.has(child.openingElement.name.name)) throw new Error("Group contains non-layout or computed children; move them out before ungrouping (nothing was removed)");
      count++;
      const op = child.openingElement;
      const cx = read(op, "x", 0), cy = read(op, "y", 0), cr = read(op, "rotation", 0), co = Math.max(0, Math.min(1, read(op, "opacity", 1)));
      // Every shape uses x/y as its origin. Arrow start/end, line points and
      // draw segments stay LOCAL to that origin (shape-props.ts).
      const values = { x: gx + cos * cx - sin * cy, y: gy + sin * cx + cos * cy, ...(gr ? { rotation: gr + cr } : {}), ...(go !== 1 ? { opacity: go * co } : {}) };
      let append = "";
      for (const [name, value] of Object.entries(values)) {
        const attr = op.attributes.find((a) => t.isJSXAttribute(a) && t.isJSXIdentifier(a.name, { name }));
        const text = `{${value}}`;
        if (attr?.value) edits.push({ start: attr.value.start, end: attr.value.end, text });
        else if (attr) throw new Error(`Boolean ${name} prevents safe ungrouping`);
        else append += ` ${name}=${text}`;
      }
      if (append) edits.push({ start: op.name.end, end: op.name.end, text: append });
    }
    if (!count) return { ok: false, error: "Group has no layout children" };
    const start = opening.end, end = groupPath.node.closingElement.start;
    let inner = source.slice(start, end);
    for (const edit of edits.sort((a, b) => b.start - a.start)) inner = inner.slice(0, edit.start - start) + edit.text + inner.slice(edit.end - start);
    return { ok: true, content: source.slice(0, groupPath.node.start) + (atSceneRoot ? `<>${inner}</>` : inner) + source.slice(groupPath.node.end) };
  } catch (e) { return { ok: false, error: e.message, locked: true }; }
}
