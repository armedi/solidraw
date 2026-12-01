/**
 * `<table>` model extraction: SolidrawNode children → rows of cells.
 *
 * The Vite transform already normalized bare cell content into a synthetic
 * `<text>` node, so both authorship styles arrive here the same way:
 * `<td>Auth</td>` and `<td><text>Auth</text></td>` are both rich text. The only
 * difference that survives is whether the cell had an explicit `<text>`: a bare
 * cell is written back by rewriting the cell's children, an explicit one by
 * patching its `<text>`.
 *
 * A cell's static path (`row.column`) comes from `data-solidraw-cell`, which
 * only static source cells carry. Cells produced by `<For>` / `.map()` have no
 * path and are read-only on the canvas.
 */
import type { TLDefaultColorStyle, TLDefaultFontStyle, TLDefaultSizeStyle } from "tldraw";
import { richTextFromProp } from "../shared/rich-text.ts";
import { pickStyle, STYLE_COLORS, STYLE_FONTS, STYLE_SIZES, STYLE_TEXT_ALIGNS } from "../shared/shapes.ts";
import type { TableCell } from "../shared/shapes.ts";
import { textOf, type SolidrawNode as Node } from "../renderer/reconcile.ts";

function tagOf(node: Node): string {
  return node.type.toLowerCase();
}

/** Rows of a table, including rows inside a direct-child `<thead>` / `<tbody>`. */
export function tableRowNodes(table: Node): Node[] {
  const rows: Node[] = [];
  for (const child of table.children) {
    if (child.type === "#text") continue;
    const tag = tagOf(child);
    if (tag === "tr") rows.push(child);
    else if (tag === "thead" || tag === "tbody") {
      for (const inner of child.children) if (inner.type !== "#text" && tagOf(inner) === "tr") rows.push(inner);
    }
  }
  return rows;
}

/** The cell's `<text>` element: explicit, or the synthetic one the transform added. */
function cellTextNode(cell: Node): Node | null {
  const elements = cell.children.filter((c) => c.type !== "#text");
  const texts = elements.filter((c) => tagOf(c) === "text");
  if (texts.length === 1) return texts[0]!;
  return null;
}

function isBareCell(cell: Node): boolean {
  // The transform marks the synthetic wrapper; an explicit `<text>` never has it.
  const text = cellTextNode(cell);
  return !!text && text.props["data-solidraw-cell-bare"] != null;
}

function staticPath(table: Node, cell: Node): string | undefined {
  const raw = cell.props["data-solidraw-cell"];
  if (typeof raw !== "string" || !raw) return undefined;
  const tableId = table.props["data-solidraw-id"];
  if (typeof tableId === "string" && raw.startsWith(`${tableId}.`)) return raw.slice(tableId.length + 1);
  // An explicit table id and the transform's prefix always agree; if they do
  // not, the path is not trustworthy and the cell is treated as dynamic.
  return undefined;
}

function spanOf(cell: Node): number {
  const raw = cell.props.colSpan;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 1 ? Math.floor(n) : 1;
}

function cellTextProps(text: Node | null, bare: boolean) {
  const p = text?.props ?? {};
  const out: Partial<TableCell> = {};
  if (!bare && p.color != null) out.color = pickStyle(p.color, STYLE_COLORS, "black") as TLDefaultColorStyle;
  if (!bare && p.font != null) out.font = pickStyle(p.font, STYLE_FONTS, "sans") as TLDefaultFontStyle;
  if (!bare && (p.size != null || p.fontSize != null)) out.size = pickStyle(p.size ?? p.fontSize, STYLE_SIZES, "s") as TLDefaultSizeStyle;
  if (!bare && p.textAlign != null) {
    const align = pickStyle(p.textAlign, STYLE_TEXT_ALIGNS, "start");
    out.textAlign = align === "middle" ? "middle" : align === "end" ? "end" : "start";
  }
  if (!bare && p.scale != null) {
    const scale = Number(p.scale);
    if (Number.isFinite(scale) && scale > 0) out.scale = scale;
  }
  return out;
}

function richTextOf(cell: Node, text: Node | null) {
  if (text) {
    return richTextFromProp(text.props.richText, text.children as never, textOf(text) || textOf(cell));
  }
  return richTextFromProp(undefined, cell.children as never, textOf(cell));
}

/** Extract the serialized cell model for a `<table>` node. */
export function tableCells(table: Node): TableCell[][] {
  const rows: TableCell[][] = [];
  tableRowNodes(table).forEach((row) => {
    const inHeader = row.parent != null && tagOf(row.parent) === "thead";
    const cells: TableCell[] = [];
    for (const cell of row.children) {
      if (cell.type === "#text") continue;
      const tag = tagOf(cell);
      if (tag !== "th" && tag !== "td") continue;
      const text = cellTextNode(cell);
      const bare = isBareCell(cell);
      const path = staticPath(table, cell);
      cells.push({
        richText: richTextOf(cell, text),
        span: spanOf(cell),
        header: tag === "th" || inHeader,
        ...(path ? { path } : {}),
        ...(bare ? { bare: true } : {}),
        ...cellTextProps(text, bare),
      });
    }
    rows.push(cells);
  });
  return rows;
}

/** Column count of a table (sum of spans per row, maximum). */
export function tableColumnCount(rows: TableCell[][]): number {
  let count = 0;
  for (const row of rows) count = Math.max(count, row.reduce((n, cell) => n + cell.span, 0));
  return count;
}

/** Content digest for the shape signature, so identical attributes are still distinct tables. */
export function tableSignature(cells: TableCell[][]): string {
  return JSON.stringify(cells.map((row) => row.map((cell) => [
    cell.span, cell.header ? 1 : 0, cell.path ?? "", cell.bare ? 1 : 0,
    cell.color ?? "", cell.font ?? "", cell.size ?? "", cell.textAlign ?? "", cell.scale ?? 0,
    cell.richText,
  ])));
}

