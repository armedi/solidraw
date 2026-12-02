/**
 * The `<table>` shape: one atomic tldraw shape for a whole JSX table.
 *
 * Structure follows `<mermaid>` (one shape, no child shapes), styling follows
 * `<rect>` (tldraw's own style props, edited by the native style panel).
 * Cell text is real rich text: `RichTextLabel` renders it and opens tldraw's
 * native editor on double click, and `RichTextSVG` exports it without a
 * foreignObject of our own.
 *
 * Editing contract: `RichTextLabel` writes the shape's `richText` prop while a
 * cell is being edited. Only the active cell mounts a label — a second label
 * would think it is editing too. `onEditStart` picks the cell from the click
 * point and seeds the buffer; `onEditEnd` folds the buffer into that cell and
 * clears it, so the height reflows once rather than fighting TipTap.
 */
import { useMemo } from "react";
import {
  Box,
  DefaultColorStyle,
  DefaultDashStyle,
  DefaultFillStyle,
  DefaultFontStyle,
  DefaultSizeStyle,
  Editor,
  Rectangle2d,
  ShapeUtil,
  T,
  Vec,
  getFontsFromRichText,
  renderHtmlFromRichText,
  renderHtmlFromRichTextForMeasurement,
  richTextValidator,
  toRichText,
  useColorMode,
  useEditor,
  useValue,
  type SvgExportContext,
  RichTextLabel,
  RichTextSVG,
  type TLFontFace,
  type TLResizeInfo,
  type TLRichText,
  type TLShapeId,
} from "tldraw";
import type { TableCell, TableShape } from "../shared/shapes.ts";
import { TableLabelColorStyle } from "./table-style.ts";
import { isEventHandlerProp } from "../shared/event-props.ts";
import {
  cellAtPoint,
  layoutTable,
  TABLE_CELL_PADDING_X as TABLE_CELL_PADDING_X_DEFAULT,
  TABLE_CELL_PADDING_Y as TABLE_CELL_PADDING_Y_DEFAULT,
  TABLE_MIN_COLUMN_WIDTH,
  type Measure,
  type TableLayout,
} from "../table/layout.ts";
import {
  boldRichText,
  getCellTextStyle,
  getTablePaint,
  TABLE_LABEL_FONT_SIZES,
} from "../table/paint.ts";

const CELL_ALIGN = { start: "start", middle: "middle", end: "end" } as const;
const TEXT_ALIGN = { start: "start", middle: "center", end: "end" } as const;

/**
 * The cell being edited, per shape: its row and its index *within that row*.
 * Client state, because it is not source. A jagged row's padding cells have no
 * source index and can never be the active cell.
 */
export type ActiveCell = { row: number; cell: number };
const activeCells = new Map<TLShapeId, ActiveCell>();

/** The source cell under a table-local point, or undefined for padding/no hit. */
export function activeCellAt(layout: TableLayout, point: { x: number; y: number }): ActiveCell | undefined {
  const hit = cellAtPoint(layout, point);
  if (!hit || hit.cellIndex == null) return undefined;
  return { row: hit.row, cell: hit.cellIndex };
}

/** The active cell's real (unpadded) cell, if it still exists. */
function activeCellOf(rows: TableCell[][], active: ActiveCell | undefined): { row: number; cell: TableCell } | undefined {
  if (!active) return undefined;
  const cell = rows[active.row]?.[active.cell];
  return cell ? { row: active.row, cell } : undefined;
}

/** tldraw's measurement callback, in the shape's own units. */
function measureWith(editor: Editor): Measure {
  return ({ html, fontFamily, fontSize, lineHeight, fontWeight, maxWidth }) => {
    const size = editor.textMeasure.measureHtml(html, {
      fontFamily,
      fontSize,
      lineHeight,
      fontWeight,
      fontStyle: "normal",
      padding: "0px",
      maxWidth,
    });
    return { w: size.w, h: size.h };
  };
}

/** The table's layout at the shape's current content, width and theme. */
export function tableLayoutFor(editor: Editor, shape: TableShape, colorMode?: "light" | "dark"): TableLayout {
  const theme = editor.getCurrentTheme();
  const mode = colorMode ?? editor.getColorMode();
  const props = shape.props;
  const active = activeCells.get(shape.id);
  const buffer = props.richText as TLRichText | undefined;
  const rows = props.rows.map((row) => row.map((cell) => cell));
  // While a cell is edited the buffer is the live text (so the row reflows as
  // the user types); everything else comes from the source-derived grid.
  if (active && buffer && rows[active.row]?.[active.cell]) {
    rows[active.row]![active.cell] = { ...rows[active.row]![active.cell]!, richText: buffer };
  }
  return layoutTable({
    rows,
    width: props.w,
    measure: measureWith(editor),
    html: (cell) => renderHtmlFromRichTextForMeasurement(editor, (cell.richText ?? toRichText("")) as TLRichText),
    cellTheme: (cell) => {
      const style = getCellTextStyle(theme, mode, props, cell);
      return { fontFamily: style.fontFamily, fontSize: style.fontSize * style.scale, lineHeight: style.lineHeight };
    },
  });
}

function fontWeightOf(cell: TableCell) {
  return cell.header ? "bold" : "normal";
}

export class TableShapeUtil extends ShapeUtil<TableShape> {
  static override type = "solidraw-table" as const;
  static override props = {
    w: T.number,
    color: DefaultColorStyle,
    labelColor: TableLabelColorStyle,
    fill: DefaultFillStyle,
    dash: DefaultDashStyle,
    font: DefaultFontStyle,
    size: DefaultSizeStyle,
    rows: T.arrayOf(
      T.arrayOf(
        T.object({
          richText: richTextValidator,
          span: T.number,
          header: T.boolean,
          path: T.string.optional(),
          bare: T.boolean.optional(),
          color: T.string.optional(),
          font: T.string.optional(),
          size: T.string.optional(),
          textAlign: T.string.optional(),
          scale: T.number.optional(),
        }),
      ),
    ),
    richText: richTextValidator,
  };

  getDefaultProps(): TableShape["props"] {
    return {
      w: 0,
      color: "black",
      labelColor: "black",
      fill: "none",
      dash: "solid",
      font: "sans",
      size: "s",
      rows: [],
      richText: toRichText(""),
    };
  }

  getGeometry(shape: TableShape) {
    const layout = tableLayoutFor(this.editor, shape);
    return new Rectangle2d({ width: Math.max(1, layout.width), height: Math.max(1, layout.height), isFilled: true });
  }

  override canEdit() {
    return true;
  }

  /** Horizontal resize only; height always follows the wrapped rows. */
  override onResize(shape: TableShape, info: TLResizeInfo<TableShape>) {
    const { newPoint, handle, scaleX, initialBounds, initialShape } = info;
    if (handle !== "left" && handle !== "right") {
      // Corners and vertical edges never change the height: a table is sized by
      // its wrapped rows. Keep the origin too, so dragging a corner is a no-op
      // rather than a jump.
      return { id: shape.id, type: shape.type, x: initialShape.x, y: initialShape.y, props: { ...shape.props } };
    }
    const layout = tableLayoutFor(this.editor, initialShape);
    const minWidth = Math.max(TABLE_MIN_COLUMN_WIDTH, layout.columns.length * TABLE_MIN_COLUMN_WIDTH);
    const rawWidth = Math.abs(initialBounds.width * scaleX);
    const nextWidth = Math.max(minWidth, rawWidth);
    // Anchor the edge the user is not dragging: a right-hand drag keeps x, a
    // left-hand drag moves x so the right edge stays put, even when the width
    // is clamped at the minimum.
    const delta = nextWidth - rawWidth;
    const offset = handle === "left" ? Vec.FromAngle(shape.rotation).mul(delta) : Vec.FromAngle(shape.rotation).mul(0);
    const anchor = handle === "left" ? Vec.Sub(newPoint, offset) : newPoint;
    return { id: shape.id, type: shape.type, x: anchor.x, y: anchor.y, props: { ...shape.props, w: nextWidth } };
  }

  override onEditStart(shape: TableShape) {
    const layout = tableLayoutFor(this.editor, shape);
    const point = this.editor.getPointInShapeSpace(shape, this.editor.inputs.getCurrentPagePoint());
    const hit = cellAtPoint(layout, point);
    // A click on a jagged row's padding, or outside the grid, must not borrow
    // another cell's text: enter editing with nothing active so no label mounts
    // and no commit can write. Enter-to-edit (no pointer on the shape) falls
    // back to the previous cell or the first one.
    if (hit && hit.cellIndex == null) {
      activeCells.delete(shape.id);
      this.editor.updateShape({ id: shape.id, type: shape.type, props: { richText: toRichText("") } });
      return;
    }
    const active = (hit ? { row: hit.row, cell: hit.cellIndex! } : undefined) ?? activeCells.get(shape.id) ?? { row: 0, cell: 0 };
    const found = activeCellOf(shape.props.rows, active);
    if (!found) return;
    activeCells.set(shape.id, active);
    this.editor.updateShape({
      id: shape.id,
      type: shape.type,
      props: { richText: (found.cell.richText ?? toRichText("")) as TLRichText },
    });
  }

  override onEditEnd(shape: TableShape) {
    const active = activeCells.get(shape.id);
    activeCells.delete(shape.id);
    const found = activeCellOf(shape.props.rows, active);
    if (!found || !active) return;
    const rows = shape.props.rows.map((row, r) =>
      r === active.row ? row.map((cell, c) => (c === active.cell ? { ...cell, richText: shape.props.richText } : cell)) : row,
    );
    this.editor.updateShape({ id: shape.id, type: shape.type, props: { rows, richText: toRichText("") } });
  }

  override getFontFaces(shape: TableShape): TLFontFace[] {
    const faces = new Map<string, TLFontFace>();
    const theme = this.editor.getCurrentTheme();
    for (const row of shape.props.rows) {
      for (const cell of row) {
        const style = getCellTextStyle(theme, this.editor.getColorMode(), shape.props, cell);
        for (const face of getFontsFromRichText(this.editor, (cell.richText ?? toRichText("")) as TLRichText, {
          family: `tldraw_${cell.font ?? shape.props.font}`,
          weight: style.fontWeight,
          style: "normal",
        })) {
          faces.set(`${face.family}/${face.style}/${face.weight}`, face);
        }
      }
    }
    return [...faces.values()];
  }

  component(shape: TableShape) {
    return <TableView shape={shape} />;
  }

  getIndicatorPath(shape: TableShape) {
    const layout = tableLayoutFor(this.editor, shape);
    const path = new Path2D();
    path.rect(0, 0, Math.max(1, layout.width), Math.max(1, layout.height));
    return path;
  }

  override toSvg(shape: TableShape, ctx: SvgExportContext) {
    const layout = tableLayoutFor(this.editor, shape, ctx.colorMode);
    const theme = this.editor.getCurrentTheme();
    const paint = getTablePaint(theme, ctx.colorMode, shape.props);
    const lines = gridLines(layout, shape.props.dash);
    return (
      <g>
        <rect width={layout.width} height={layout.height} fill={paint.bodyFill} />
        {layout.cells.filter((c) => c.cell.header).map((c, i) => (
          <rect key={`h${i}`} x={c.x} y={c.y} width={c.w} height={c.h} fill={paint.headerFill} />
        ))}
        {lines.map((line, i) => (
          <line
            key={`l${i}`}
            x1={line.x1}
            y1={line.y1}
            x2={line.x2}
            y2={line.y2}
            stroke={paint.stroke}
            strokeWidth={paint.strokeWidth}
            strokeDasharray={dashArray(shape.props.dash, paint.strokeWidth)}
            strokeLinecap="round"
          />
        ))}
        {layout.cells.map((c, i) => {
          const style = getCellTextStyle(theme, ctx.colorMode, shape.props, c.cell);
          const richText = c.cell.header ? boldRichText(c.cell.richText) : ((c.cell.richText ?? toRichText("")) as TLRichText);
          return (
            <RichTextSVG
              key={`t${i}`}
              richText={richText}
              bounds={new Box(
                c.x + TABLE_CELL_PADDING_X / 2,
                c.y + TABLE_CELL_PADDING_Y / 2,
                Math.max(1, c.w - TABLE_CELL_PADDING_X),
                Math.max(1, c.h - TABLE_CELL_PADDING_Y),
              )}
              fontSize={style.fontSize * style.scale}
              fontFamily={style.fontFamily}
              lineHeight={style.lineHeight}
              textAlign={TEXT_ALIGN[style.textAlign]}
              verticalAlign="middle"
              labelColor={style.color}
              padding={0}
              showTextOutline={false}
            />
          );
        })}
      </g>
    );
  }
}

const TABLE_CELL_PADDING_X = TABLE_CELL_PADDING_X_DEFAULT;
const TABLE_CELL_PADDING_Y = TABLE_CELL_PADDING_Y_DEFAULT;

/**
 * Grid lines: every row boundary across the full width, and a vertical border
 * at each cell edge except where a spanning cell covers it (so a `colSpan`
 * cell's interior has no line, exactly like HTML's border collapse).
 */
function gridLines(layout: TableLayout, dash: string) {
  if (dash === "none") return [];
  const lines: Array<{ x1: number; y1: number; x2: number; y2: number }> = [];
  for (const y of [...layout.rowOffsets, layout.height]) lines.push({ x1: 0, y1: y, x2: layout.width, y2: y });
  layout.cells.forEach((cell) => {
    const left = layout.columnOffsets[cell.col] ?? cell.x;
    const right = left + cell.w;
    lines.push({ x1: left, y1: cell.y, x2: left, y2: cell.y + cell.h });
    lines.push({ x1: right, y1: cell.y, x2: right, y2: cell.y + cell.h });
  });
  return lines;
}

/** Stroke dash pattern for a table border. `none` draws no lines at all. */
function dashArray(dash: string, strokeWidth: number): string | undefined {
  switch (dash) {
    case "dashed": return `${strokeWidth * 4} ${strokeWidth * 3}`;
    case "dotted": return `${strokeWidth} ${strokeWidth * 2}`;
    default: return undefined;
  }
}

/** One label per table: the active cell while editing, otherwise the whole grid as HTML. */
function TableView({ shape }: { shape: TableShape }) {
  const editor = useEditor();
  const colorMode = useColorMode();
  const isSelected = useValue("table selected", () => editor.getOnlySelectedShapeId() === shape.id, [editor, shape.id]);
  const editing = useValue("table editing", () => editor.getEditingShapeId() === shape.id, [editor, shape.id]);
  const layout = useMemo(
    () => tableLayoutFor(editor, shape, colorMode),
    // The layout depends on the props that carry content or width, plus the
    // color mode (theme) and the switch into/out of editing.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [editor, shape.props.rows, shape.props.w, shape.props.font, shape.props.size, colorMode, editing],
  );
  const theme = editor.getCurrentTheme();
  const paint = getTablePaint(theme, colorMode, shape.props);
  const active = activeCells.get(shape.id);
  const lines = gridLines(layout, shape.props.dash);

  return (
    <div style={{ position: "absolute", inset: 0, width: layout.width, height: layout.height }}>
      <svg
        width={layout.width}
        height={layout.height}
        style={{ position: "absolute", inset: 0, pointerEvents: "none" }}
        aria-hidden="true"
      >
        <rect width={layout.width} height={layout.height} fill={paint.bodyFill} />
        {layout.cells.filter((c) => c.cell.header).map((c, i) => (
          <rect key={`h${i}`} x={c.x} y={c.y} width={c.w} height={c.h} fill={paint.headerFill} />
        ))}
        {lines.map((line, i) => (
          <line
            key={`l${i}`}
            x1={line.x1}
            y1={line.y1}
            x2={line.x2}
            y2={line.y2}
            stroke={paint.stroke}
            strokeWidth={paint.strokeWidth}
            strokeDasharray={dashArray(shape.props.dash, paint.strokeWidth)}
            strokeLinecap="round"
          />
        ))}
      </svg>
      {layout.cells.map((c, i) => {
        const style = getCellTextStyle(theme, colorMode, shape.props, c.cell);
        const html = renderHtmlFromRichText(editor, c.cell.header ? boldRichText(c.cell.richText) : ((c.cell.richText ?? toRichText("")) as TLRichText));
        const box: React.CSSProperties = {
          position: "absolute",
          left: c.x,
          top: c.y,
          width: c.w,
          height: c.h,
          boxSizing: "border-box",
          padding: `${TABLE_CELL_PADDING_Y / 2}px ${TABLE_CELL_PADDING_X / 2}px`,
          display: "flex",
          alignItems: "center",
          justifyContent: style.textAlign === "middle" ? "center" : style.textAlign === "end" ? "flex-end" : "flex-start",
          fontFamily: style.fontFamily,
          fontSize: style.fontSize * style.scale,
          lineHeight: style.lineHeight,
          color: style.color,
          textAlign: TEXT_ALIGN[style.textAlign],
          wordBreak: "break-word",
          overflowWrap: "anywhere",
          whiteSpace: "pre-wrap",
          pointerEvents: "none",
        };
        const isActive = editing && !!active && c.row === active.row && c.cellIndex === active.cell;
        if (isActive) {
          // The single live editor for this table, inside the cell being edited.
          // Only its own buffer is shown: the label is the whole table's editor,
          // and `onEditEnd` folds the buffer back into this cell.
          return (
            <div key={`c${i}`} style={{ ...box, padding: 0, pointerEvents: "all" }}>
              <RichTextLabel
                shapeId={shape.id}
                type={shape.type}
                richText={shape.props.richText as TLRichText}
                labelColor={style.color}
                fontFamily={style.fontFamily}
                fontSize={style.fontSize * style.scale}
                lineHeight={style.lineHeight}
                textAlign={TEXT_ALIGN[style.textAlign]}
                verticalAlign="middle"
                textWidth={c.w - TABLE_CELL_PADDING_X}
                textHeight={c.h - TABLE_CELL_PADDING_Y}
                padding={0}
                isSelected={isSelected}
                wrap
                showTextOutline={false}
              />
            </div>
          );
        }
        return (
          <div key={`c${i}`} style={box} data-table-cell={i} data-table-path={c.cell.path ?? ""}>
            <div dangerouslySetInnerHTML={{ __html: html }} />
          </div>
        );
      })}
    </div>
  );
}
