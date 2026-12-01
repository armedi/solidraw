/**
 * Table layout: column widths and wrapped row heights.
 *
 * Deterministic and DOM-free apart from the injected `measure` callback, so
 * canvas, export and unit tests share one rule. The shape util passes tldraw's
 * `editor.textMeasure`; tests pass a fake, which is why this file never touches
 * `document`.
 *
 * Rules:
 * - every column is at least its widest unbreakable cell content, and at most
 *   `MAX_COLUMN_W` when the table has no declared width;
 * - no declared width: each column is its natural width (clamped), and the
 *   table is the sum plus padding/borders;
 * - declared width: columns are distributed proportionally to their natural
 *   width, HTML `table-layout: auto` style, never below their minimum;
 * - a row is as tall as its tallest cell after wrapping at its column width;
 * - jagged rows are padded so the outer border stays rectangular.
 */
import type { TableCell } from "../shared/shapes.ts";

export type MeasureRequest = {
  /** Rich text as measurement HTML (see `renderHtmlFromRichTextForMeasurement`). */
  html: string;
  fontFamily: string;
  fontSize: number;
  lineHeight: number;
  fontWeight: string;
  /** `null` measures the natural single-line width. */
  maxWidth: number | null;
};
export type MeasureResult = { w: number; h: number };
export type Measure = (request: MeasureRequest) => MeasureResult;

export type TableTheme = {
  /** Table text defaults, resolved by the shape util from its style props. */
  fontFamily: string;
  fontSize: number;
  lineHeight: number;
};

export type TableLayoutOptions = {
  rows: TableCell[][];
  /** Declared total width, or 0 for content sizing. */
  width: number;
  measure: Measure;
  /** Resolve a cell's rich text to measurement HTML. */
  html: (cell: TableCell) => string;
  /** Resolve per-cell font overrides through the same style resolution as the shape. */
  cellTheme: (cell: TableCell) => TableTheme;
  /** Total horizontal padding of one cell (left + right). */
  cellPaddingX?: number;
  cellPaddingY?: number;
  /** Per-column minimum width when the table is squeezed. */
  minColumnWidth?: number;
  /** Soft cap for a naturally sized column. */
  maxColumnWidth?: number;
};

export type CellBox = {
  /** Row/column index and grid placement (columns cover spans). */
  row: number;
  col: number;
  span: number;
  cell: TableCell;
  x: number;
  y: number;
  w: number;
  h: number;
  /**
   * Index of this cell in its own row, or `undefined` for a synthetic cell that
   * only pads a jagged row. Padding cells are drawn (so the border is
   * rectangular) but never edited or written back.
   */
  cellIndex?: number;
};

export type TableLayout = {
  width: number;
  height: number;
  columns: number[];
  columnOffsets: number[];
  rowHeights: number[];
  rowOffsets: number[];
  cells: CellBox[];
  /** Resolved natural width of each column, before any declared width. */
  naturalColumns: number[];
};

export const TABLE_CELL_PADDING_X = 20;
export const TABLE_CELL_PADDING_Y = 12;
export const TABLE_MIN_COLUMN_WIDTH = 48;
export const TABLE_MAX_COLUMN_WIDTH = 280;

type GridCell = { cell: TableCell; cellIndex?: number };

/** Every row padded to the widest one; padding cells carry no source index. */
function normalizeRows(rows: TableCell[][]): GridCell[][] {
  const columns = Math.max(0, ...rows.map((row) => row.reduce((n, cell) => n + cell.span, 0)));
  return rows.map((row) => {
    const cells: GridCell[] = row.map((cell, cellIndex) => ({ cell, cellIndex }));
    const covered = row.reduce((n, cell) => n + cell.span, 0);
    const missing = Math.max(0, columns - covered);
    const empty = { richText: { type: "doc", content: [] }, span: 1, header: false } as TableCell;
    for (let i = 0; i < missing; i++) cells.push({ cell: empty });
    return cells;
  });
}

export function layoutTable(options: TableLayoutOptions): TableLayout {
  const paddingX = options.cellPaddingX ?? TABLE_CELL_PADDING_X;
  const paddingY = options.cellPaddingY ?? TABLE_CELL_PADDING_Y;
  const minColumn = options.minColumnWidth ?? TABLE_MIN_COLUMN_WIDTH;
  const maxColumn = options.maxColumnWidth ?? TABLE_MAX_COLUMN_WIDTH;
  const rows = normalizeRows(options.rows);
  const columnCount = Math.max(0, ...rows.map((row) => row.reduce((n, { cell }) => n + cell.span, 0)));

  // Natural width of every column: the widest single-span cell, and for a
  // spanning cell, whatever it needs beyond the columns it already covers.
  const natural: number[] = Array.from({ length: columnCount }, () => 0);
  const minWidths: number[] = Array.from({ length: columnCount }, () => minColumn);
  const measureCell = (cell: TableCell, maxWidth: number | null) => {
    const theme = options.cellTheme(cell);
    return options.measure({
      html: options.html(cell),
      fontFamily: theme.fontFamily,
      fontSize: theme.fontSize,
      lineHeight: theme.lineHeight,
      fontWeight: cell.header ? "bold" : "normal",
      maxWidth,
    });
  };

  for (const row of rows) {
    let col = 0;
    for (const { cell } of row) {
      if (cell.span === 1) {
        const size = measureCell(cell, null);
        // Soft wrap cap: a naturally sized column stops at `maxColumn` and the
        // cell wraps instead, so a long label cannot push a table off a frame.
        natural[col] = Math.max(natural[col]!, Math.min(maxColumn, size.w + paddingX));
        minWidths[col] = Math.max(minWidths[col]!, Math.min(minColumn, size.w + paddingX));
      }
      col += cell.span;
    }
  }
  // Spanning cells: grow the last covered column if the span needs more room.
  for (const row of rows) {
    let col = 0;
    for (const { cell } of row) {
      if (cell.span > 1) {
        const size = measureCell(cell, null);
        const need = Math.min(maxColumn * cell.span, size.w + paddingX);
        let have = 0;
        for (let i = col; i < col + cell.span; i++) have += natural[i]!;
        if (have < need) natural[col + cell.span - 1] += need - have;
      }
      col += cell.span;
    }
  }
  for (let i = 0; i < columnCount; i++) natural[i] = Math.max(minWidths[i]!, natural[i]!);

  const naturalTotal = natural.reduce((a, b) => a + b, 0);
  const target = options.width > 0 ? options.width : naturalTotal;
  let columns: number[];
  if (options.width > 0 && naturalTotal > 0) {
    // Proportional distribution (HTML table-layout: auto), clamped to each
    // column's minimum, then the leftover redistributed so the total is exact.
    columns = natural.map((w, i) => Math.max(minWidths[i]!, (w / naturalTotal) * target));
    for (let pass = 0; pass < 4; pass++) {
      const total = columns.reduce((a, b) => a + b, 0);
      const deficit = target - total;
      if (Math.abs(deficit) < 0.01) break;
      if (deficit > 0) {
        const pool = columns.reduce((a, b) => a + b, 0);
        columns = columns.map((w) => w + (w / pool) * deficit);
      } else {
        const room = columns.reduce((a, b, i) => a + Math.max(0, b - minWidths[i]!), 0);
        if (room < 0.01) break;
        columns = columns.map((w, i) => w - Math.max(0, w - minWidths[i]!) * (-deficit / room));
      }
    }
  } else {
    columns = natural.slice();
  }
  // Round to hundredths so canvas, export and unit tests agree exactly.
  columns = columns.map((w, i) => Math.max(minWidths[i]!, Math.round(w * 100) / 100));

  const columnOffsets: number[] = [];
  let x = 0;
  for (const w of columns) {
    columnOffsets.push(x);
    x += w;
  }
  const width = x;

  const rowHeights: number[] = [];
  for (const row of rows) {
    let height = 0;
    let col = 0;
    for (const { cell } of row) {
      const cellWidth = columns.slice(col, col + cell.span).reduce((a, b) => a + b, 0);
      const size = measureCell(cell, Math.max(1, cellWidth - paddingX));
      // Empty cells keep one line of height, plus padding.
      height = Math.max(height, size.h + paddingY);
      col += cell.span;
    }
    rowHeights.push(Math.max(1, Math.round(height * 100) / 100));
  }
  const rowOffsets: number[] = [];
  let y = 0;
  for (const h of rowHeights) {
    rowOffsets.push(y);
    y += h;
  }

  const cells: CellBox[] = [];
  rows.forEach((row, rowIndex) => {
    let col = 0;
    for (const { cell, cellIndex } of row) {
      const cellWidth = columns.slice(col, col + cell.span).reduce((a, b) => a + b, 0);
      cells.push({
        row: rowIndex, col, span: cell.span, cell, cellIndex,
        x: columnOffsets[col]!, y: rowOffsets[rowIndex]!,
        w: cellWidth, h: rowHeights[rowIndex]!,
      });
      col += cell.span;
    }
  });

  return {
    width: Math.round(width * 100) / 100,
    height: Math.round(y * 100) / 100,
    columns, columnOffsets, rowHeights, rowOffsets, cells,
    naturalColumns: natural.map((w) => Math.round(w * 100) / 100),
  };
}

/** The cell under a point in table-local coordinates, or undefined. */
export function cellAtPoint(layout: TableLayout, point: { x: number; y: number }): CellBox | undefined {
  return layout.cells.find(
    (cell) => point.x >= cell.x && point.x <= cell.x + cell.w && point.y >= cell.y && point.y <= cell.y + cell.h,
  );
}

/** The smallest width the table can be squeezed to. */
export function tableMinWidth(columns: number[], minColumnWidth = TABLE_MIN_COLUMN_WIDTH): number {
  return Math.max(minColumnWidth, ...columns.map(() => minColumnWidth)) * Math.max(1, columns.length);
}
