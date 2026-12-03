/**
 * Table source model shared by the Vite transform (Babel, in memory) and the
 * server AST patchers (recast). Both must agree on exactly one rule:
 *
 *   a table's rows are the `<tr>` elements that are direct children of the
 *   `<table>`, or direct children of a `<thead>`/`<tbody>` that is a direct
 *   child of the table, in source order; a row's cells are the `<th>`/`<td>`
 *   elements that are direct children of that row.
 *
 * A cell reached through anything else (an expression container, a component,
 * `.map()`) has no static path and is read-only on the canvas. Paths are
 * `row.column` (both zero-based) and are only meaningful in the file revision
 * that produced them, which is exactly what a source batch carries.
 */
// @ts-nocheck — Babel and recast ASTs are structurally compatible here; runtime is tested.
import * as t from "@babel/types";
import {
  hasDynamicChildren,
  jsxTextChild,
  plainTextOfLiteral,
  richTextParts,
  rewriteTextElement,
  type RichTextParts,
} from "./jsx-text.ts";

export { hasDynamicChildren, plainTextOfLiteral } from "./jsx-text.ts";

export type TableCellKind = "explicit" | "bare" | "empty";

export type TableRowInfo = {
  /** The `<tr>` element and its cells, in source order. */
  row: unknown;
  cells: unknown[];
};

/** The `<tr>` elements of a table, in source order (bare and sectioned rows). */
export function tableRows(table: unknown): TableRowInfo[] {
  const rows: TableRowInfo[] = [];
  const isElement = (n: unknown, name: string) =>
    t.isJSXElement(n) &&
    t.isJSXIdentifier((n as t.JSXElement).openingElement.name) &&
    (n as t.JSXElement).openingElement.name.name === name;
  const cellsOf = (row: t.JSXElement): unknown[] =>
    (row.children ?? []).filter((c) => isElement(c, "th") || isElement(c, "td"));
  const element = table as t.JSXElement | null;
  if (!t.isJSXElement(element)) return rows;
  for (const child of element.children ?? []) {
    if (isElement(child, "tr")) {
      rows.push({ row: child, cells: cellsOf(child as t.JSXElement) });
    } else if (isElement(child, "thead") || isElement(child, "tbody")) {
      for (const inner of (child as t.JSXElement).children ?? []) {
        if (isElement(inner, "tr")) rows.push({ row: inner, cells: cellsOf(inner as t.JSXElement) });
      }
    }
  }
  return rows;
}

/** The row/column the given cell element occupies, or undefined if it has no static path. */
export function cellPathOf(table: unknown, cell: unknown): string | undefined {
  const rows = tableRows(table);
  for (let r = 0; r < rows.length; r++) {
    const c = rows[r]!.cells.indexOf(cell);
    if (c >= 0) return `${r}.${c}`;
  }
  return undefined;
}

/** The cell element at a static path, or undefined. */
export function cellAtPath(table: unknown, path: string): unknown | undefined {
  const match = /^(\d+)\.(\d+)$/.exec(path);
  if (!match) return undefined;
  const row = tableRows(table)[Number(match[1])];
  return row?.cells[Number(match[2])];
}

/** Whether a cell belongs to a `<thead>` (or is a `<th>`), for header styling. */
export function isHeaderCell(table: unknown, cell: unknown): boolean {
  const element = cell as t.JSXElement;
  if (t.isJSXIdentifier(element?.openingElement?.name) && element.openingElement.name.name === "th") return true;
  const parent = tableRows(table).find((r) => r.cells.includes(cell))?.row as t.JSXElement | undefined;
  if (!parent) return false;
  const container = (table as t.JSXElement | null)?.children?.find((c) => t.isJSXElement(c) && c.children?.includes(parent));
  return !!container && t.isJSXIdentifier((container as t.JSXElement).openingElement.name) && (container as t.JSXElement).openingElement.name.name === "thead";
}

export type CellContent =
  | { kind: "explicit"; text: t.JSXElement }
  | { kind: "bare"; children: unknown[] }
  | { kind: "empty" };

/**
 * Classify a cell's children. `<td><text>…</text></td>` is explicit;
 * a cell with no children is empty; anything else is bare content that the
 * canvas edit rewrites in place.
 */
export function cellContent(cell: unknown): CellContent {
  const element = cell as t.JSXElement | null;
  if (!t.isJSXElement(element)) return { kind: "empty" };
  if (element.openingElement.selfClosing) return { kind: "empty" };
  const children = (element.children ?? []).filter(
    (c) => !(t.isJSXText(c) && !c.value.trim()) && !(t.isJSXExpressionContainer(c) && t.isJSXEmptyExpression(c.expression)),
  );
  if (children.length === 0) return { kind: "empty" };
  if (
    children.length === 1 &&
    t.isJSXElement(children[0]) &&
    t.isJSXIdentifier(children[0].openingElement.name) &&
    children[0].openingElement.name.name === "text"
  ) {
    return { kind: "explicit", text: children[0] };
  }
  return { kind: "bare", children };
}

export type CellPatchResult =
  | { ok: true; content: string }
  | { ok: false; error: string; locked?: boolean };

/**
 * Rewrite one cell's content. The cell is a literal `<th>`/`<td>`; anything
 * authored in code refuses rather than guessing.
 *
 * - explicit `<text>`: rewrite that element through the ordinary text writer
 *   (plain edits become children, formatted edits become `richText={…}`);
 * - bare literal / empty cell: children become plain JSX text, or a `<text
 *   richText={…} />` child when the edit carries marks or multiple blocks.
 *
 * A `text="…"` attribute is never emitted.
 */
export function patchTableCell(source: string, cell: unknown, richTextValue: string): CellPatchResult {
  const element = cell as t.JSXElement;
  if (!t.isJSXElement(element)) return { ok: false, error: "Cell not found", locked: true };
  const parts = richTextParts(richTextValue);
  if (!parts) return { ok: false, error: "Cell text is not valid rich text" };

  const content = cellContent(element);
  if (content.kind === "explicit") {
    return rewriteTextElement(source, content.text, richTextValue);
  }
  if (content.kind === "bare" && hasDynamicChildren(content.children)) {
    return { ok: false, error: "This cell is computed and read-only", locked: true };
  }
  return replaceCellChildren(source, element, parts);
}

/** Replace a bare cell's children with plain content or a rich `<text>` child. */
function replaceCellChildren(source: string, element: t.JSXElement, parts: RichTextParts): CellPatchResult {
  const opening = element.openingElement;
  const tag = source.slice(opening.name.start, opening.name.end);
  const bracket = opening.end - (opening.selfClosing ? 2 : 1);
  const head = source.slice(opening.start, bracket).replace(/\s+$/, "");
  const value = parts.marked
    ? `<text richText={${parts.doc}} />`
    : parts.empty
      ? ""
      : jsxTextChild(parts.plain);
  const next = value ? head + ">" + value + `</${tag}>` : head + " />";
  return { ok: true, content: source.slice(0, element.start) + next + source.slice(element.end) };
}
