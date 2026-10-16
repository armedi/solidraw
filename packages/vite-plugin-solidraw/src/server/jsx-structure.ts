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

import { LAYOUT_TAGS } from "../shared/shapes.ts";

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

  const parentPath = findJsxByLocator(parsed.ast, parentLine, parentColumn, parentStableId);
  if (!parentPath) return { ok: false, error: "Parent JSX not found" };

  const children = jsxElementChildren(parentPath);
  if (hasComputedChildren(children)) {
    return { ok: false, error: "Parent children are computed — reorder locked", locked: true };
  }
  const slots = children.filter((c) =>
    t.isJSXElement(c) && t.isJSXIdentifier(c.openingElement.name) && LAYOUT_TAGS.has(c.openingElement.name.name)
  );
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
  const parsed = parseAst(source);
  if (parsed.error) return { ok: false, error: parsed.error };

  const parentPath = findJsxByLocator(parsed.ast, parentLine, parentColumn, parentStableId);
  if (!parentPath) return { ok: false, error: "Parent JSX not found" };

  if (hasComputedChildren(parentPath.node.children)) {
    return { ok: false, error: "Parent children are computed — insert locked", locked: true };
  }

  const node = parentPath.node;
  const opening = node.openingElement;
  const lineStart = source.lastIndexOf("\n", opening.start - 1) + 1;
  const parentIndent = source.slice(lineStart, opening.start).match(/^[ \t]*/)[0];
  const childIndent = parentIndent + "  ";
  const attrs = Object.entries(props)
    .filter(([, v]) => v !== undefined)
    .map(([name, v]) => `${name}=${literalText(name, v, true)}`);
  const el =
    attrs.length > 4
      ? `<${tag}\n${childIndent}  ${attrs.join("\n" + childIndent + "  ")}\n${childIndent}/>`
      : `<${tag}${attrs.length ? " " + attrs.join(" ") : ""} />`;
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

function readNumericJsxAttr(opening, name: string): number {
  for (const attr of opening.attributes ?? []) {
    if (!t.isJSXAttribute(attr) || !t.isJSXIdentifier(attr.name) || attr.name.name !== name) continue;
    if (!attr.value || !t.isJSXExpressionContainer(attr.value)) continue;
    const e = attr.value.expression;
    if (t.isNumericLiteral(e)) return e.value;
  }
  return 0;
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
  if (orderedChildStableIds.length < 1) return { ok: false, error: "No children to wrap" };

  const parentPath = findJsxByLocator(parsed.ast, parentLine, parentColumn, parentStableId);
  if (!parentPath) return { ok: false, error: "Parent JSX not found" };

  const children = jsxElementChildren(parentPath);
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
  const picked = orderedChildStableIds.map((k) => byKey.get(k)).filter(Boolean);
  if (picked.length !== orderedChildStableIds.length) {
    return { ok: false, error: "Group children not found under parent" };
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

  let parentPath2 = findJsxByLocator(reparsed.ast, parentLine, parentColumn, parentStableId);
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

  const parentPath = parentJsxElementPath(groupPath);
  if (!parentPath) return { ok: false, error: "Group has no parent" };

  const parentChildren = jsxElementChildren(parentPath);
  if (isLockedChildrenList(parentChildren)) {
    return { ok: false, error: "Dynamic children — unwrap locked", locked: true };
  }

  const gx = readNumericJsxAttr(opening, "x");
  const gy = readNumericJsxAttr(opening, "y");

  const hoisted: t.JSXElement[] = [];
  for (const child of groupPath.node.children ?? []) {
    if (!t.isJSXElement(child)) continue;
    const n = child.openingElement.name;
    if (!t.isJSXIdentifier(n) || !LAYOUT_TAGS.has(n.name)) continue;
    const cx = readNumericJsxAttr(child.openingElement, "x");
    const cy = readNumericJsxAttr(child.openingElement, "y");
    const newX = Math.round((cx + gx) * 100) / 100;
    const newY = Math.round((cy + gy) * 100) / 100;
    let hasX = false;
    let hasY = false;
    for (const attr of child.openingElement.attributes ?? []) {
      if (!t.isJSXAttribute(attr) || !t.isJSXIdentifier(attr.name)) continue;
      if (attr.name.name === "x" && attr.value && t.isJSXExpressionContainer(attr.value) && t.isNumericLiteral(attr.value.expression)) {
        attr.value.expression.value = newX;
        hasX = true;
      }
      if (attr.name.name === "y" && attr.value && t.isJSXExpressionContainer(attr.value) && t.isNumericLiteral(attr.value.expression)) {
        attr.value.expression.value = newY;
        hasY = true;
      }
    }
    if (!hasX) child.openingElement.attributes.push(t.jsxAttribute(t.jsxIdentifier("x"), t.jsxExpressionContainer(t.numericLiteral(newX))));
    if (!hasY) child.openingElement.attributes.push(t.jsxAttribute(t.jsxIdentifier("y"), t.jsxExpressionContainer(t.numericLiteral(newY))));
    hoisted.push(child);
  }
  if (!hoisted.length) return { ok: false, error: "Group has no layout children" };

  const idx = parentChildren.indexOf(groupPath.node);
  if (idx < 0) return { ok: false, error: "Group not in parent children" };

  const nextChildren = parentChildren.filter((c) => c !== groupPath.node);
  const insertAt = parentChildren.slice(0, idx).filter((c) => c !== groupPath.node).length;
  nextChildren.splice(insertAt, 0, ...hoisted.flatMap((n, i) => (i ? [t.jsxText("\n      "), n] : [n])));
  parentPath.node.children = nextChildren;

  const printed = printAst(parsed.ast);
  if (printed.error) return { ok: false, error: printed.error };
  return { ok: true, content: printed.content };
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
