/**
 * Table presentation: theme colors, per-cell text style resolution and the
 * header's bold copy. Shared by the canvas shape util and the SVG export so
 * the two cannot drift.
 *
 * All of it is pure: the style values come from tldraw's theme, and the
 * measurement/label components stay in the shape util.
 */
import {
  DefaultColorStyle,
  DefaultDashStyle,
  DefaultFillStyle,
  DefaultFontStyle,
  DefaultSizeStyle,
  getColorValue,
  getFontFamily,
  type TLDefaultColorStyle,
  type TLDefaultDashStyle,
  type TLDefaultFontStyle,
  type TLDefaultFillStyle,
  type TLDefaultSizeStyle,
  type TLTheme,
  type TLRichText,
} from "tldraw";
import type { TableCell } from "../shared/shapes.ts";

/** tldraw's own label font sizes (`LABEL_FONT_SIZES`, which is not exported). */
export const TABLE_LABEL_FONT_SIZES: Record<string, number> = { s: 1.125, m: 1.375, l: 1.625, xl: 2 };

/** tldraw's stroke widths per size (`STROKE_SIZES`, which is not exported). */
export const TABLE_STROKE_SIZES: Record<string, number> = { s: 1, m: 1.75, l: 2.5, xl: 5 };

export type TableStyleValues = {
  color: TLDefaultColorStyle;
  labelColor: TLDefaultColorStyle;
  fill: TLDefaultFillStyle;
  dash: TLDefaultDashStyle;
  font: TLDefaultFontStyle;
  size: TLDefaultSizeStyle;
};

export type TablePaint = {
  /** Border stroke, from `color`. */
  stroke: string;
  /** Header tint (`color.semi`): subtle, and dark-mode aware for free. */
  headerFill: string;
  /** Body background, from `fill`. */
  bodyFill: string;
  /** Default label color, from `labelColor`. */
  label: string;
  strokeWidth: number;
  /** Font family for the table's default font. */
  fontFamily: string;
  fontSize: number;
  lineHeight: number;
};

export function getTablePaint(theme: TLTheme, colorMode: "light" | "dark", props: TableStyleValues): TablePaint {
  const colors = theme.colors[colorMode];
  const fill = props.fill;
  return {
    stroke: getColorValue(colors, props.color, "solid"),
    headerFill: getColorValue(colors, props.color, "semi"),
    // `none` is transparent; every other fill style uses tldraw's own value.
    bodyFill: fill === "none" ? "transparent" : getColorValue(colors, props.color, fill === "lined-fill" ? "linedFill" : "fill"),
    label: getColorValue(colors, props.labelColor, "solid"),
    strokeWidth: TABLE_STROKE_SIZES[props.size] ?? TABLE_STROKE_SIZES.m!,
    fontFamily: getFontFamily(theme, props.font),
    fontSize: theme.fontSize * (TABLE_LABEL_FONT_SIZES[props.size] ?? TABLE_LABEL_FONT_SIZES.s!),
    lineHeight: theme.lineHeight,
  };
}

export type CellTextStyle = {
  color: string;
  fontFamily: string;
  fontSize: number;
  lineHeight: number;
  textAlign: "start" | "middle" | "end";
  scale: number;
  fontWeight: string;
};

/**
 * One cell's resolved text style: the table's defaults, overridden by the
 * cell's explicit `<text>` props. Header cells are bold for display, export and
 * measurement; the *source* rich text is never marked up.
 */
export function getCellTextStyle(theme: TLTheme, colorMode: "light" | "dark", props: TableStyleValues, cell: TableCell): CellTextStyle {
  const paint = getTablePaint(theme, colorMode, props);
  const colors = theme.colors[colorMode];
  const size = (cell.size ?? props.size) as TLDefaultSizeStyle;
  return {
    color: cell.color ? getColorValue(colors, cell.color, "solid") : paint.label,
    fontFamily: getFontFamily(theme, cell.font ?? props.font),
    fontSize: theme.fontSize * (TABLE_LABEL_FONT_SIZES[size] ?? TABLE_LABEL_FONT_SIZES.s!),
    lineHeight: theme.lineHeight,
    textAlign: cell.textAlign ?? "start",
    scale: cell.scale ?? 1,
    fontWeight: cell.header ? "bold" : "normal",
  };
}

/** Deep copy of a rich text document with `bold` added to every text span. */
export function boldRichText(richText: unknown): TLRichText {
  const doc = (richText ?? { type: "doc", content: [] }) as {
    type: string;
    content?: Array<{ type?: string; content?: Array<Record<string, unknown>> }>;
  };
  const content = (doc.content ?? []).map((block) => ({
    ...block,
    content: (block.content ?? []).map((span) => {
      const marks = Array.isArray(span.marks) ? [...(span.marks as Array<{ type?: string }>)] : [];
      if (!marks.some((mark) => mark.type === "bold")) marks.push({ type: "bold" });
      return { ...span, marks };
    }),
  }));
  return { ...doc, type: "doc", content } as TLRichText;
}

export { DefaultColorStyle, DefaultDashStyle, DefaultFillStyle, DefaultFontStyle, DefaultSizeStyle };
