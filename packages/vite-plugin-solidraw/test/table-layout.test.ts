import { describe, expect, test } from "vitest";
import { cellAtPoint, layoutTable, tableMinWidth, TABLE_MAX_COLUMN_WIDTH, TABLE_MIN_COLUMN_WIDTH } from "../src/table/layout.ts";
import type { TableCell } from "../src/shared/shapes.ts";

/** A fake measurer: one character is `size` px wide, `lineHeight` tall per wrapped line. */
function fakeMeasure(charWidth = 8, lineHeight = 20) {
  return ({ html, maxWidth }: { html: string; maxWidth: number | null }) => {
    const text = html.replace(/<[^>]*>/g, "").replace(/&nbsp;/g, " ");
    const natural = Math.max(0, text.length) * charWidth;
    if (maxWidth == null) return { w: natural, h: lineHeight };
    const perLine = Math.max(1, Math.floor(maxWidth / charWidth));
    const lines = Math.max(1, Math.ceil(Math.max(1, text.length) / perLine));
    return { w: Math.min(natural, maxWidth), h: lines * lineHeight };
  };
}

const theme = { fontFamily: "tldraw_sans", fontSize: 14, lineHeight: 1.35 };
const opts = (rows: TableCell[][], width = 0, measure = fakeMeasure()) => ({
  rows,
  width,
  measure,
  html: (cell: TableCell) => {
    const doc = cell.richText as { content?: Array<{ content?: Array<{ text?: string }> }> };
    return (doc?.content ?? []).flatMap((b) => b.content ?? []).map((s) => s.text ?? "").join("");
  },
  cellTheme: () => theme,
});
const cell = (text: string, extra: Partial<TableCell> = {}): TableCell => ({
  richText: { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text }] }] },
  span: 1,
  header: false,
  ...extra,
});

describe("table layout: auto width", () => {
  test("columns size to content and are capped by the soft wrap width", () => {
    const layout = layoutTable(opts([[cell("a"), cell("bbbbb")], [cell("a"), cell("cc")]]));
    // Natural content width, but never below the column minimum (a 1-char cell
    // measures 8 + 20 and is lifted to the 48px minimum).
    expect(layout.columns).toEqual([TABLE_MIN_COLUMN_WIDTH, 5 * 8 + 20]);
    const long = layoutTable(opts([[cell("x".repeat(100))]]));
    expect(long.columns[0]).toBe(TABLE_MAX_COLUMN_WIDTH);
  });

  test("padding keeps every column at its minimum, and empty cells keep one line", () => {
    const layout = layoutTable(opts([["".padEnd(0)].map(() => cell("")), [cell("hi")]]));
    expect(layout.columns[0]).toBeGreaterThanOrEqual(TABLE_MIN_COLUMN_WIDTH);
    expect(layout.rowHeights[0]).toBeGreaterThanOrEqual(20 + 12);
  });
});

describe("table layout: declared width", () => {
  test("columns distribute proportionally and sum to the declared width", () => {
    const layout = layoutTable(opts([[cell("aaaaaaaaaa"), cell("bbbb")]], 400));
    expect(layout.width).toBeCloseTo(400, 5);
    expect(layout.columns.reduce((a, b) => a + b, 0)).toBeCloseTo(400, 5);
    // Natural widths are content + padding: 10 chars (80 + 20) and 4 chars
    // (32 + 20); the declared width keeps that ratio.
    expect(layout.columns[0]! / layout.columns[1]!).toBeCloseTo(100 / 52, 1);
  });

  test("wrapping grows the row height and never clips content", () => {
    const text = "word ".repeat(40).trim();
    const narrow = layoutTable(opts([[cell(text)]], 120));
    const wide = layoutTable(opts([[cell(text)]], 600));
    expect(narrow.rowHeights[0]!).toBeGreaterThan(wide.rowHeights[0]!);
    expect(narrow.height).toBe(narrow.rowHeights[0]);
  });
});

describe("table layout: colSpan and jagged rows", () => {
  test("a spanning cell covers several columns and its row uses the widest placement", () => {
    const layout = layoutTable(opts([[cell("a"), cell("b")], [cell("wide", { span: 2 })]]));
    expect(layout.cells.at(-1)).toMatchObject({ col: 0, span: 2, w: layout.columns[0]! + layout.columns[1]! });
  });

  test("jagged rows are padded so the outer border stays rectangular", () => {
    const layout = layoutTable(opts([[cell("a"), cell("b"), cell("c")], [cell("only")]]));
    const last = layout.cells.filter((c) => c.row === 1);
    expect(last).toHaveLength(3);
    const right = Math.max(...last.map((c) => c.x + c.w));
    expect(right).toBeCloseTo(layout.width, 5);
  });

  test("an empty table has zero columns and no cells", () => {
    const layout = layoutTable(opts([]));
    expect(layout.columns).toEqual([]);
    expect(layout.cells).toEqual([]);
    expect(layout.height).toBe(0);
  });
});

test("cellAtPoint finds the cell at a local point", () => {
  const layout = layoutTable(opts([[cell("a"), cell("b")], [cell("c"), cell("d")]]));
  expect(cellAtPoint(layout, { x: 1, y: 1 })?.row).toBe(0);
  expect(cellAtPoint(layout, { x: layout.width - 1, y: layout.height - 1 })?.row).toBe(1);
  expect(cellAtPoint(layout, { x: -5, y: -5 })).toBeUndefined();
});

test("tableMinWidth is the sum of the column minimums", () => {
  expect(tableMinWidth([100, 200])).toBe(TABLE_MIN_COLUMN_WIDTH * 2);
});

test("a squeezed table stays at the declared width even when a column hits its minimum", () => {
  // One narrow and one wide column, squeezed below the proportional minimum of
  // the wide one: the total must still be the declared width, not overflow it.
  const layout = layoutTable(opts([[cell("aaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"), cell("b")]], 160));
  expect(layout.columns.reduce((a, b) => a + b, 0)).toBeCloseTo(160, 5);
  expect(layout.width).toBeCloseTo(160, 5);
  expect(layout.columns[1]).toBeGreaterThanOrEqual(TABLE_MIN_COLUMN_WIDTH);
});

test("padding cells have no source index, so they cannot be edited", () => {
  const layout = layoutTable(opts([[cell("only")], [cell("a"), cell("b"), cell("c")]]));
  const padded = layout.cells.filter((c) => c.row === 0);
  expect(padded.map((c) => c.cellIndex)).toEqual([0, undefined, undefined]);
  const real = layout.cells.filter((c) => c.row === 1);
  expect(real.map((c) => c.cellIndex)).toEqual([0, 1, 2]);
});
