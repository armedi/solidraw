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

/** Active cell per shape. Client state: it must not be a prop (it is not source). */
const activeCells = new Map<TLShapeId, number>();

/** Flat index of a cell in reading order (row-major within its row). */
export function cellIndexAt(layout: TableLayout, point: { x: number; y: number }): number | undefined {
  const hit = cellAtPoint(layout, point);
  if (!hit) return undefined;
  return layout.cells.indexOf(hit);
}

/** Resolve a cell by flat index (reading order). */
export function cellOf(rows: TableCell[][], index: number): { row: number; col: number; cell: TableCell } | undefined {
  let i = 0;
  for (let r = 0; r < rows.length; r++) {
    const row = rows[r]!;
    for (let c = 0; c < row.length; c++) {
      if (i === index) return { row: r, col: c, cell: row[c]! };
      i++;
    }
  }
  return undefined;
}

function flatCellIndex(rows: TableCell[][], row: number, col: number): number {
  let i = 0;
  for (let r = 0; r < row; r++) i += rows[r]!.length;
  return i + col;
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
  // While a cell is edited the buffer is the live text; everything else comes
  // from the source-derived grid.
  if (active != null && buffer) {
    const found = cellOf(rows, active);
    if (found) found.cell = { ...found.cell, richText: buffer };
  }
  return layoutTable({
    rows,
    width: props.w,
    measure: measureWith(editor),
    html: (cell) => renderHtmlFromRichTextForMeasurement(editor, (cell.richText ?? toRichText("")) as TLRichText),
    cellTheme: (cell) => {
      const style = getCellTextStyle(theme, mode, props, cell);
      return { fontFamily: style.fontFamily, fontSize: style.fontSize, lineHeight: style.lineHeight };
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
      // Corners and vertical edges keep the established height, and the canvas
      // places the shape by its anchor like any other shape.
      return { id: shape.id, type: shape.type, x: shape.x, y: shape.y, props: { ...shape.props } };
    }
    const layout = tableLayoutFor(this.editor, initialShape);
    const minWidth = Math.max(48, layout.columns.length * 48);
    const nextWidth = Math.max(minWidth, Math.abs(initialBounds.width * scaleX));
    const { x, y } = scaleX < 0 ? Vec.Sub(newPoint, Vec.FromAngle(shape.rotation).mul(nextWidth)) : newPoint;
    return { id: shape.id, type: shape.type, x, y, props: { ...shape.props, w: nextWidth } };
  }

  override onEditStart(shape: TableShape) {
    const layout = tableLayoutFor(this.editor, shape);
    const point = this.editor.getPointInShapeSpace(shape, this.editor.inputs.getCurrentPagePoint());
    const index = cellIndexAt(layout, point) ?? activeCells.get(shape.id) ?? 0;
    const found = cellOf(shape.props.rows, index);
    if (!found) return;
    activeCells.set(shape.id, index);
    this.editor.updateShape({
      id: shape.id,
      type: shape.type,
      props: { richText: (found.cell.richText ?? toRichText("")) as TLRichText },
    });
  }

  override onEditEnd(shape: TableShape) {
    const index = activeCells.get(shape.id);
    if (index == null) return;
    activeCells.delete(shape.id);
    const found = cellOf(shape.props.rows, index);
    if (!found) return;
    const rows = shape.props.rows.map((row, r) =>
      row.map((cell, c) => (r === found.row && c === found.col ? { ...cell, richText: shape.props.richText } : cell)),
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
    const lines = gridLines(layout);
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
          const padding = TABLE_CELL_PADDING;
          const richText = c.cell.header ? boldRichText(c.cell.richText) : ((c.cell.richText ?? toRichText("")) as TLRichText);
          return (
            <RichTextSVG
              key={`t${i}`}
              richText={richText}
              bounds={new Box(c.x + padding / 2, c.y + padding / 2, Math.max(1, c.w - padding), Math.max(1, c.h - padding))}
              fontSize={style.fontSize * style.scale}
              fontFamily={style.fontFamily}
              lineHeight={style.lineHeight}
              textAlign={TEXT_ALIGN[style.textAlign]}
              verticalAlign="middle"
              labelColor={style.color}
              padding={0}
            />
          );
        })}
      </g>
    );
  }
}

const TABLE_CELL_PADDING = 20;

/** Grid lines of a table: every column boundary, every row boundary, outer box. */
function gridLines(layout: TableLayout) {
  const lines: Array<{ x1: number; y1: number; x2: number; y2: number }> = [];
  for (const x of [...layout.columnOffsets, layout.width]) lines.push({ x1: x, y1: 0, x2: x, y2: layout.height });
  for (const y of [...layout.rowOffsets, layout.height]) lines.push({ x1: 0, y1: y, x2: layout.width, y2: y });
  return lines;
}

function dashArray(dash: string, strokeWidth: number): string | undefined {
  switch (dash) {
    case "dashed": return `${strokeWidth * 4} ${strokeWidth * 3}`;
    case "dotted": return `${strokeWidth} ${strokeWidth * 2}`;
    case "none": return undefined;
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
  const lines = gridLines(layout);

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
          padding: TABLE_CELL_PADDING / 2,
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
        if (editing && active === i) {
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
                textWidth={c.w - TABLE_CELL_PADDING}
                textHeight={c.h - TABLE_CELL_PADDING}
                padding={TABLE_CELL_PADDING / 2}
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
