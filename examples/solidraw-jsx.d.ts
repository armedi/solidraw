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
/** Flow direction; `LR` equals `right` and `TB` equals `down`. */
export type Direction = "right" | "down" | "left" | "up" | "LR" | "TB";
export type Side = "top" | "right" | "bottom" | "left" | "center";
/** `ortho` rounds its corners, `elbow` keeps them sharp. */
export type Route = "straight" | "elbow" | "curve" | "ortho";
export type ArrowHead = "none" | "arrow" | "triangle" | "circle" | "diamond" | "bar";
export type FontFamily = "sans" | "serif" | "mono" | "hand";

export type Padding = number | [number, number] | [number, number, number, number];
export type GridColumns = number | (number | "auto" | `${number}fr`)[];
export type FontSize = number | "s" | "m" | "l" | "xl";
export type Weight = number | "normal" | "medium" | "bold";

export type Point = { x: number; y: number };
/**
 * Arrow endpoint: a public page-local element id, or an explicit point in the
 * coordinate space of the arrow's parent (like `x`/`y` of a `canvas` child).
 */
export type Endpoint = string | Point | [number, number];
export type Waypoints = (Point | [number, number])[];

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

export type EventProps = {
  onClick?: SolidrawEventHandler;
  onclick?: SolidrawEventHandler;
  "on:click"?: SolidrawEventHandler;
  onDblClick?: SolidrawEventHandler;
  ondblclick?: SolidrawEventHandler;
  "on:dblclick"?: SolidrawEventHandler;
  onPointerDown?: SolidrawEventHandler;
  onpointerdown?: SolidrawEventHandler;
  "on:pointerdown"?: SolidrawEventHandler;
  onPointerUp?: SolidrawEventHandler;
  onpointerup?: SolidrawEventHandler;
  "on:pointerup"?: SolidrawEventHandler;
  onPointerMove?: SolidrawEventHandler;
  onpointermove?: SolidrawEventHandler;
  "on:pointermove"?: SolidrawEventHandler;
  onPointerEnter?: SolidrawEventHandler;
  onpointerenter?: SolidrawEventHandler;
  "on:pointerenter"?: SolidrawEventHandler;
  onPointerLeave?: SolidrawEventHandler;
  onpointerleave?: SolidrawEventHandler;
  "on:pointerleave"?: SolidrawEventHandler;
  onPointerOver?: SolidrawEventHandler;
  onpointerover?: SolidrawEventHandler;
  "on:pointerover"?: SolidrawEventHandler;
  onPointerOut?: SolidrawEventHandler;
  onpointerout?: SolidrawEventHandler;
  "on:pointerout"?: SolidrawEventHandler;
  onPointerCancel?: SolidrawEventHandler;
  onpointercancel?: SolidrawEventHandler;
  "on:pointercancel"?: SolidrawEventHandler;
  onContextMenu?: SolidrawEventHandler;
  oncontextmenu?: SolidrawEventHandler;
  "on:contextmenu"?: SolidrawEventHandler;
  onDragStart?: SolidrawEventHandler;
  ondragstart?: SolidrawEventHandler;
  "on:dragstart"?: SolidrawEventHandler;
  onDrag?: SolidrawEventHandler;
  ondrag?: SolidrawEventHandler;
  "on:drag"?: SolidrawEventHandler;
  onDragEnd?: SolidrawEventHandler;
  ondragend?: SolidrawEventHandler;
  "on:dragend"?: SolidrawEventHandler;
};

export interface LayoutCommon extends EventProps {
  /** Public, page-local element id used by `solidraw export --element`. */
  id?: string;
  x?: number;
  y?: number;
  dx?: number;
  dy?: number;
  w?: Length;
  h?: Length;
  opacity?: number;
  rotation?: number;
  ref?: unknown;
  /** Marks an intended overlap so `solidraw check` does not warn about it. */
  "data-overlay"?: boolean | string;
  "data-solidraw-id"?: string;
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

export interface ContainerProps extends StyledProps {
  gap?: number;
  pad?: Padding;
  align?: Align;
  justify?: Justify;
  wrap?: boolean;
  cols?: GridColumns;
  direction?: Direction;
  rankGap?: number;
  children?: unknown;
}

export type RowProps = ContainerProps;
export type ColProps = ContainerProps;
export type GridProps = ContainerProps;
export type FlowProps = ContainerProps;
export type FrameProps = ContainerProps & { title?: string };
export type CanvasProps = ContainerProps;

export type BoxProps = TexturedProps & {
  shape?: Shape;
  label?: string;
  gap?: number;
  pad?: Padding;
  align?: Align;
  justify?: Justify;
  children?: unknown;
};

export type TextProps = TexturedProps & {
  /** Alignment inside a table cell; ignored on standalone text. */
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

export type TableProps = TexturedProps & {
  title?: string;
  pad?: Padding;
  children?: unknown;
};
export type TableSectionProps = EventProps & { id?: string; children?: unknown };
export type TableRowProps = TableSectionProps;
export type CellProps = EventProps & {
  id?: string;
  colSpan?: number;
  align?: Align;
  color?: Color;
  fill?: Color;
  stroke?: Color;
  size?: FontSize;
  weight?: Weight;
  font?: FontFamily;
  children?: unknown;
};

export type NoteProps = TexturedProps & {
  title?: string;
  anchor?: string;
  side?: Side;
  gap?: number;
  pad?: Padding;
  align?: Align;
  justify?: Justify;
  wrap?: boolean;
  children?: unknown;
};

export type SvgProps = StyledProps & {
  code?: string;
  src?: string;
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
    flow: FlowProps;
    frame: FrameProps;
    canvas: CanvasProps;
    box: BoxProps;
    text: TextProps;
    arrow: ArrowProps;
    table: TableProps;
    thead: TableSectionProps;
    tbody: TableRowProps;
    tr: TableRowProps;
    th: CellProps;
    td: CellProps;
    note: NoteProps;
    svg: SvgProps;
    image: ImageProps;
  }
}
