/**
 * SoliDraw v2 JSX declarations for the lowercase intrinsic schema.
 *
 * Point a project's `jsxImportSource` at `solidraw` (and materialize this file
 * as its JSX typings) so `tsc --noEmit` checks scenes against the v2 schema.
 */
import type { Element as SolidElement } from "solid-js";

/** Shape of the default export of `pages/_meta.ts`. */
export type PagesMeta = {
  /** Page slugs (file/folder names), not display titles from `export const name`. */
  order?: string[];
};

/** A fixed, percentage, fill, or hug layout length. */
export type Length = number | "fill" | "hug" | `${number}%`;

/** Named palette colors shared with `solidraw_core::Theme`. */
export type PaletteColor =
  | "gray"
  | "red"
  | "orange"
  | "yellow"
  | "green"
  | "teal"
  | "blue"
  | "violet"
  | "pink";

/** Palette colors, CSS keywords, or hex colors. */
export type Color = PaletteColor | "black" | "white" | "transparent" | `#${string}`;

export type Shape = "rect" | "pill" | "diamond" | "ellipse" | "cylinder";
export type Align = "start" | "center" | "end" | "stretch" | "baseline";
export type Justify = "start" | "center" | "end" | "between" | "around" | "evenly";
export type Side = "top" | "right" | "bottom" | "left" | "center";
/** `elbow` keeps crisp orthogonal corners; `curve` draws a smooth curve. */
export type Route = "straight" | "elbow" | "curve";
export type ArrowHead = "none" | "arrow" | "triangle" | "circle" | "diamond" | "bar";
export type FontFamily = "sans" | "mono";

export type Padding = number | [number, number] | [number, number, number, number];
export type GridColumns = number | (number | "auto" | `${number}fr`)[];
export type FontSize = "s" | "m" | "l" | "xl";
export type Weight = "normal" | "medium" | "bold";

/**
 * Arrow endpoint: a public page-local element id, or an explicit `[x, y]`
 * point in the coordinate space of the arrow's parent (like `x`/`y` of a
 * `canvas` child).
 */
export type Endpoint = string | [number, number];
export type Waypoints = [number, number][];

/** Pointer event delivered to scene handlers. */
export interface SolidrawPointerEvent {
  type: string;
  nodeId: number;
  targetNodeId: number;
  shapeKey: string;
  targetShapeKey: string;
  x: number;
  y: number;
  clientX: number;
  clientY: number;
  altKey: boolean;
  ctrlKey: boolean;
  metaKey: boolean;
  shiftKey: boolean;
  button: number;
  buttons: number;
  pointerId: number;
  defaultPrevented: boolean;
  propagationStopped: boolean;
  preventDefault(): void;
  stopPropagation(): void;
}

export type SolidrawEventHandler<E extends SolidrawPointerEvent = SolidrawPointerEvent> =
  | ((event: E) => void)
  | [(data: any, event: E) => void, any];

/** Canonical camelCase event handlers. */
export type EventProps = {
  onClick?: SolidrawEventHandler;
  onDblClick?: SolidrawEventHandler;
  onPointerDown?: SolidrawEventHandler;
  onPointerUp?: SolidrawEventHandler;
  onPointerMove?: SolidrawEventHandler;
  onPointerEnter?: SolidrawEventHandler;
  onPointerLeave?: SolidrawEventHandler;
  onPointerOver?: SolidrawEventHandler;
  onPointerOut?: SolidrawEventHandler;
  onPointerCancel?: SolidrawEventHandler;
  onContextMenu?: SolidrawEventHandler;
  onDragStart?: SolidrawEventHandler;
  onDrag?: SolidrawEventHandler;
  onDragEnd?: SolidrawEventHandler;
};

export interface LayoutCommon extends EventProps {
  /** Public, page-local element id used by `solidraw export --element`. */
  id?: string;
  /** Free-positioning coordinates; honored only for direct `<canvas>` children. */
  x?: number;
  /** Free-positioning coordinates; honored only for direct `<canvas>` children. */
  y?: number;
  w?: Length;
  h?: Length;
  opacity?: number;
  rotation?: number;
  ref?: unknown;
  /** Marks an intended overlap so `solidraw check` does not warn about it. */
  "data-overlay"?: boolean | string;
  "data-solidraw-id"?: string;
  /** Column span; honored only on direct children of `<tr>`. */
  colSpan?: number;
  /** Row span; honored only on direct children of `<tr>`. */
  rowSpan?: number;
}

export interface StyledProps extends LayoutCommon {
  fill?: Color;
  stroke?: Color;
  color?: Color;
  radius?: number;
}

export interface TexturedProps extends StyledProps {
  size?: FontSize;
  weight?: Weight;
  font?: FontFamily;
}

/** Layout-only flex/grid containers draw no surface, border, padding, or title. */
export interface ContainerProps extends LayoutCommon {
  gap?: number;
  align?: Align;
  justify?: Justify;
  wrap?: boolean;
  children?: unknown;
}

export type RowProps = ContainerProps;
export type ColProps = ContainerProps;
export type GridProps = ContainerProps & {
  cols?: GridColumns;
};

export type FrameProps = LayoutCommon & {
  title?: string;
  pad?: Padding;
  gap?: number;
  align?: Align;
  justify?: Justify;
  wrap?: boolean;
  fill?: Color;
  stroke?: Color;
  children?: unknown;
};

export type CanvasProps = StyledProps & {
  pad?: Padding;
  children?: unknown;
};

export type BoxProps = TexturedProps & {
  shape?: Shape;
  pad?: Padding;
  gap?: number;
  align?: Align;
  justify?: Justify;
  wrap?: boolean;
  children?: unknown;
};

export type TextProps = TexturedProps & {
  /** Horizontal alignment of the text inside its box or table cell. */
  align?: Align;
  children?: unknown;
};

export type ArrowProps = StyledProps & {
  from: Endpoint;
  to: Endpoint;
  fromPort?: Side;
  toPort?: Side;
  route?: Route;
  label?: string;
  startHead?: ArrowHead;
  endHead?: ArrowHead;
  bend?: number;
  waypoints?: Waypoints;
  children?: never;
};

export type TableBorders = "rows" | "grid" | "none";

export type ColumnDef = {
  label?: string;
  w?: number | "auto" | `${number}fr`;
  align?: "start" | "center" | "end";
  font?: FontFamily;
  weight?: Weight;
  color?: Color;
};

export type TableProps = StyledProps & {
  columns: ColumnDef[];
  w?: Length;
  title?: string;
  striped?: boolean;
  borders?: TableBorders;
  children?: unknown;
};

export type TableRowProps = EventProps & {
  id?: string;
  ref?: unknown;
  footer?: boolean;
  section?: boolean;
  fill?: Color;
  children?: unknown;
};

export type NoteProps = Omit<TexturedProps, "x" | "y"> & {
  title?: string;
  /** Required public element id this callout attaches beside. */
  anchor: string;
  side?: Side;
  gap?: number;
  pad?: Padding;
  align?: Align;
  justify?: Justify;
  wrap?: boolean;
  children?: unknown;
};

export type SvgProps = StyledProps & {
  children?: unknown;
};

export type MermaidProps = LayoutCommon & {
  /** Author CSS scoped to this diagram, applied after Pele's theme variables. */
  css?: string;
  /** Mermaid diagram source, passed as children only. */
  children?: unknown;
};

export type ImageProps = StyledProps & {
  src: string;
  children?: never;
};

export namespace JSX {
  export type Element = SolidElement;
  export interface ElementChildrenAttribute {
    children: {};
  }

  export interface IntrinsicElements {
    row: RowProps;
    col: ColProps;
    grid: GridProps;
    frame: FrameProps;
    canvas: CanvasProps;
    box: BoxProps;
    text: TextProps;
    arrow: ArrowProps;
    table: TableProps;
    tr: TableRowProps;
    note: NoteProps;
    svg: SvgProps;
    mermaid: MermaidProps;
    image: ImageProps;
  }
}
