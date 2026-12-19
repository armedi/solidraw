/**
 * JSX tag ↔ native tldraw shape mapping shared by renderer, canvas sync, ids, and AST tools.
 */
import type { TLDefaultColorStyle, TLDefaultDashStyle, TLDefaultFillStyle, TLDefaultFontStyle, TLDefaultSizeStyle, TLRichText, TLShape } from "tldraw";
import {
  ArrowShapeArrowheadEndStyle,
  ArrowShapeArrowheadStartStyle,
  ArrowShapeKindStyle,
  DefaultColorStyle,
  DefaultDashStyle,
  DefaultFillStyle,
  DefaultFontStyle,
  DefaultHorizontalAlignStyle,
  DefaultSizeStyle,
  DefaultTextAlignStyle,
  DefaultVerticalAlignStyle,
  GeoShapeGeoStyle,
  LineShapeSplineStyle,
} from "@tldraw/tlschema";

/** Stored props of the `<mermaid>` diagram shape. */
export type MermaidShapeProps = {
  source: string;
  w: number;
  h: number;
  fontReady: boolean;
  /** Author CSS scoped to this one diagram. */
  css: string;
};

/** Stored props of the legacy `solidraw-rect` canvas shape. */
export type SolidrawRectShapeProps = {
  w: number;
  h: number;
  r: number;
  color: TLDefaultColorStyle;
  fill: TLDefaultFillStyle;
  dash: TLDefaultDashStyle;
  size: TLDefaultSizeStyle;
};

/** Stored props of the `<stack>` Auto Layout container shape. */
export type StackShapeProps = {
  /** Resolved outer size (layout keywords live only in JSX). */
  w: number;
  h: number;
  color: TLDefaultColorStyle;
  fill: TLDefaultFillStyle;
  dash: TLDefaultDashStyle;
  size: TLDefaultSizeStyle;
  /** Border style was set in JSX (or by the style panel); see StackShapeUtil. */
  outline: boolean;
};

/**
 * One table cell, already normalized from JSX (`<td>Hi</td>` and
 * `<td><text>Hi</text></td>` both arrive as rich text).
 *
 * Style fields are present only when the cell's own `<text>` sets them; an
 * absent field means "use the table's `labelColor` / `font` / `size`". Keeping
 * them absent (never `undefined`) matters: shape props are compared as JSON and
 * validated as a closed object.
 */
export type TableCell = {
  richText: TLRichText;
  /** `colSpan`, clamped to >= 1 by the renderer. */
  span: number;
  /** `<th>`, or any cell inside `<thead>`. */
  header: boolean;
  /**
   * Static source path `row.column` used to address the cell for writeback.
   * Absent when the cell is produced by code (dynamic, therefore read-only).
   */
  path?: string;
  /** The cell had no explicit `<text>`; source writeback rewrites its children. */
  bare?: boolean;
  color?: TLDefaultColorStyle;
  font?: TLDefaultFontStyle;
  size?: TLDefaultSizeStyle;
  textAlign?: "start" | "middle" | "end";
  scale?: number;
};

/** Stored props of the `<table>` shape. */
export type TableShapeProps = {
  /** Declared total width; `0` means "size to content". */
  w: number;
  color: TLDefaultColorStyle;
  labelColor: TLDefaultColorStyle;
  fill: TLDefaultFillStyle;
  dash: TLDefaultDashStyle;
  font: TLDefaultFontStyle;
  size: TLDefaultSizeStyle;
  rows: TableCell[][];
  /**
   * Editing buffer only: while a cell is being edited tldraw writes this (see
   * `RichTextLabel`), and `onEditEnd` folds it into the active cell. Empty when
   * no cell is being edited. It is never written back to source.
   */
  richText: TLRichText;
};

declare module "tldraw" {
  export interface TLGlobalShapePropsMap {
    "solidraw-mermaid": MermaidShapeProps;
    "solidraw-rect": SolidrawRectShapeProps;
    "solidraw-table": TableShapeProps;
    "solidraw-stack": StackShapeProps;
  }
}

export type MermaidShape = TLShape<"solidraw-mermaid">;
export type SolidrawRectShape = TLShape<"solidraw-rect">;
export type TableShape = TLShape<"solidraw-table">;
export type StackShape = TLShape<"solidraw-stack">;

/** Native tldraw geo kinds (GeoShapeGeoStyle). */
export const GEO_KINDS = GeoShapeGeoStyle.values;

export type GeoKind = (typeof GEO_KINDS)[number];

/** Convenience JSX tags that map to `geo` with a fixed kind (reversible on write-back). */
export const GEO_CONVENIENCE: Record<string, GeoKind> = {
  rect: "rectangle",
  ellipse: "ellipse",
  triangle: "triangle",
  diamond: "diamond",
  pentagon: "pentagon",
  hexagon: "hexagon",
  octagon: "octagon",
  star: "star",
  rhombus: "rhombus",
  rhombus2: "rhombus-2",
  oval: "oval",
  trapezoid: "trapezoid",
  heart: "heart",
  cloud: "cloud",
  xbox: "x-box",
  checkbox: "check-box",
  arrowup: "arrow-up",
  arrowdown: "arrow-down",
  arrowleft: "arrow-left",
  arrowright: "arrow-right",
};

/** Tags that participate in structural ids and canvas layout. */
export const LAYOUT_TAGS = new Set([
  "geo",
  ...Object.keys(GEO_CONVENIENCE),
  "text",
  "note",
  "arrow",
  "line",
  "draw",
  "highlight",
  "frame",
  "group",
  "stack",
  "image",
  "video",
  "bookmark",
  "embed",
  "mermaid",
  "table",
]);

/**
 * Tags rendered as one atomic tldraw shape whose JSX children are *content*,
 * not separate shapes. They take a structural id and a slot like any other
 * layout element, but nothing inside them is a layout element: the renderer
 * does not descend, structural ids are not minted for descendants, and a cell's
 * `<text>` is never a slot for reorder/group/insert.
 */
export const ATOMIC_TAGS = new Set(["mermaid", "table"]);

export function isAtomicTag(tag: string): boolean {
  return ATOMIC_TAGS.has(tag.toLowerCase());
}

/** `<table>` structure tags. Content of a table; never layout elements themselves. */
export const TABLE_STRUCTURE_TAGS = new Set(["thead", "tbody", "tr", "th", "td"]);

export function isTableStructureTag(tag: string): boolean {
  return TABLE_STRUCTURE_TAGS.has(tag.toLowerCase());
}

/** Shapes that may wrap layout children in JSX (tldraw parent containers). */
export const CONTAINER_TAGS = new Set(["frame", "group", "stack"]);

export function isLayoutTag(tag: string): boolean {
  return LAYOUT_TAGS.has(tag.toLowerCase());
}

export function geoKindForTag(tag: string): GeoKind | null {
  const t = tag.toLowerCase();
  if (t === "geo") return null;
  return GEO_CONVENIENCE[t] ?? null;
}

/** JSX tag → tldraw shape `type`, or null if not a drawable layout element. */
export function tagToTldrawType(tag: string): string | null {
  const t = tag.toLowerCase();
  if (geoKindForTag(t) || t === "geo") return "geo";
  if (
    t === "text" ||
    t === "note" ||
    t === "arrow" ||
    t === "line" ||
    t === "draw" ||
    t === "highlight" ||
    t === "frame" ||
    t === "group" ||
    t === "image" ||
    t === "video" ||
    t === "bookmark" ||
    t === "embed"
  ) {
    return t;
  }
  if (t === "mermaid") return "solidraw-mermaid";
  if (t === "table") return "solidraw-table";
  if (t === "stack") return "solidraw-stack";
  return null;
}

/** Preferred JSX tag for a tldraw shape (geo kinds use convenience tags when unambiguous). */
export function tagFromTldrawShape(type: string, props?: Record<string, unknown>): string | null {
  if (type === "geo") {
    const geo = String(props?.geo ?? "rectangle");
    for (const [tag, kind] of Object.entries(GEO_CONVENIENCE)) {
      if (kind === geo) return tag;
    }
    return "geo";
  }
  if (type === "solidraw-rect") return "rect"; // legacy shapes on canvas
  if (type === "solidraw-mermaid") return "mermaid";
  if (type === "solidraw-table") return "table";
  if (type === "solidraw-stack") return "stack";
  if (LAYOUT_TAGS.has(type)) return type;
  return null;
}

export const STYLE_COLORS = DefaultColorStyle.values;
export const STYLE_FILLS = DefaultFillStyle.values;
export const STYLE_DASHES = DefaultDashStyle.values;
export const STYLE_SIZES = DefaultSizeStyle.values;
export const STYLE_FONTS = DefaultFontStyle.values;

export const STYLE_ALIGNS = DefaultHorizontalAlignStyle.values;
export const STYLE_VERTICAL_ALIGNS = DefaultVerticalAlignStyle.values;
export const STYLE_TEXT_ALIGNS = DefaultTextAlignStyle.values;

export const ARROW_KINDS = ArrowShapeKindStyle.values;
export const ARROW_HEADS = Array.from(
  new Set([...ArrowShapeArrowheadStartStyle.values, ...ArrowShapeArrowheadEndStyle.values]),
);
export const LINE_SPLINES = LineShapeSplineStyle.values;

export function pickStyle(v: unknown, allowed: readonly string[], fallback: string): string {
  const s = String(v ?? "");
  return allowed.includes(s) ? s : fallback;
}
