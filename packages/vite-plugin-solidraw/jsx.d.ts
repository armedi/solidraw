/**
 * SoliDraw JSX tags (`rect`, `text`, `frame`, …).
 *
 * Source of truth for the intrinsic map. App projects point
 * `"jsxImportSource": "solidraw"` at the CLI re-export (copied from this file)
 * and may still reference `/// <reference types="solidraw/jsx" />` for the
 * event types. `vite-plugin-solidraw/jsx` stays available for the plugin
 * package; the plugin also exposes this file as `/jsx-runtime` and
 * `/jsx-dev-runtime`.
 *
 * Every native tag is derived from the matching `@tldraw/tlschema`
 * `TL*ShapeProps` type, so a field is accepted exactly when tldraw stores it.
 * Structural `TLBaseShape` fields stay implicit: `parentId` and `index` come
 * from JSX nesting/order, `type` is the tag name and `typeName` is `"shape"`.
 * `x`, `y`, `rotation`, `opacity`, `isLocked` and `meta` stay on
 * `LayoutCommon`, alongside SoliDraw's own `ref`, `id` and event handlers.
 */
import type { Element as SolidElement } from "solid-js";
import type {
  TLDrawShapeProps,
  TLDrawShapeSegment,
  TLArrowBindingProps,
  TLArrowShapeProps,
  TLBookmarkShapeProps,
  TLEmbedShapeProps,
  TLFrameShapeProps,
  TLGeoShapeProps,
  TLGroupShapeProps,
  TLHighlightShapeProps,
  TLImageShapeProps,
  TLLineShapeProps,
  TLLineShapePoint,
  TLNoteShapeProps,
  TLRichText,
  TLTextShapeProps,
  TLVideoShapeProps,
  VecModel,
} from "@tldraw/tlschema";

/** Node values produced by the SoliDraw universal renderer. */
type RendererNode = {
  type: string;
  props: Record<string, unknown>;
  children: RendererNode[];
  parent: RendererNode | null;
};

/**
 * Pointer event delivered to shape handlers.
 *
 * `x` / `y` are tldraw page coordinates. `shapeId` is the shape whose handler
 * is running and changes as the event bubbles; `targetShapeId` stays the
 * topmost hit shape. `shapeKey` is the SoliDraw key (`file#structuralId`).
 *
 * `preventDefault()` suppresses the matching tldraw action: on `pointerdown`
 * the gesture never starts (no selection, drag, or resize); on `click` or
 * `pointerup` the in-progress select-tool gesture is cancelled and the
 * selection from before the gesture is restored. `stopPropagation()` stops
 * bubbling to ancestor frames, groups, and other ancestor shapes. It does not
 * affect tldraw.
 *
 * `onDragStart` / `onDrag` / `onDragEnd` fire when the select tool translates
 * the shape that was grabbed (not HTML5 drag-and-drop). They bubble. A
 * translate does not also fire `click`. `pointerenter` / `pointerleave` do
 * not bubble; the other pointer events do, from the hit shape outward.
 */
export interface SolidrawPointerEvent {
  type:
    | "click"
    | "dblclick"
    | "contextmenu"
    | "pointerdown"
    | "pointerup"
    | "pointermove"
    | "pointerenter"
    | "pointerleave"
    | "pointerover"
    | "pointerout"
    | "pointercancel"
    | "dragstart"
    | "drag"
    | "dragend";
  shapeId: string;
  targetShapeId: string;
  currentShapeId: string;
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
  /** 2 on the second click of a double-click, otherwise 1. */
  detail: number;
  bubbles: boolean;
  relatedShapeId: string | null;
  relatedShapeKey: string | null;
  nativeEvent: {
    clientX: number;
    clientY: number;
    altKey: boolean;
    ctrlKey: boolean;
    metaKey: boolean;
    shiftKey: boolean;
    button: number;
    buttons: number;
    pointerId?: number;
    preventDefault(): void;
    stopPropagation(): void;
  } | null;
  defaultPrevented: boolean;
  propagationStopped: boolean;
  preventDefault(): void;
  stopPropagation(): void;
}

/** Solid handler or delegated array form `onClick={[fn, data]}` (`fn(data, event)`). */
export type SolidrawEventHandler<E extends SolidrawPointerEvent = SolidrawPointerEvent> =
  | ((event: E) => void)
  | [(data: any, event: E) => void, any];

export type ShapeEventProps = {
  onClick?: SolidrawEventHandler;
  onclick?: SolidrawEventHandler;
  "on:click"?: SolidrawEventHandler;
  onDblClick?: SolidrawEventHandler;
  ondblclick?: SolidrawEventHandler;
  "on:dblclick"?: SolidrawEventHandler;
  onContextMenu?: SolidrawEventHandler;
  oncontextmenu?: SolidrawEventHandler;
  "on:contextmenu"?: SolidrawEventHandler;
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
  /** Select-tool translation started on this shape. Page coordinates. */
  onDragStart?: SolidrawEventHandler;
  ondragstart?: SolidrawEventHandler;
  "on:dragstart"?: SolidrawEventHandler;
  /** Select-tool translation moved. Page coordinates. */
  onDrag?: SolidrawEventHandler;
  ondrag?: SolidrawEventHandler;
  "on:drag"?: SolidrawEventHandler;
  /** Select-tool translation finished. Page coordinates. */
  onDragEnd?: SolidrawEventHandler;
  ondragend?: SolidrawEventHandler;
  "on:dragend"?: SolidrawEventHandler;
};

/**
 * Structural fields SoliDraw places on every native shape tag.
 *
 * `parentId` / `index` / `type` / `typeName` are implicit (see the file header);
 * `x` / `y` / `rotation` / `opacity` / `isLocked` / `meta` map to the tldraw
 * record's own fields. `ref` and `id` are SoliDraw bridges, not tldraw props.
 */
export type LayoutCommon = ShapeEventProps & {
  x?: number;
  y?: number;
  rotation?: number;
  opacity?: number;
  isLocked?: boolean;
  meta?: Record<string, unknown>;
  ref?: unknown;
  "data-solidraw-id"?: string;
  /**
   * Public, page-local element id used by `solidraw export --element`.
   * Must be unique within a page. It does not change the element's canvas identity.
   */
  id?: string;
};

/** Figma-style size: fixed pixels, fit content, or fill the parent. */
export type LayoutSize = number | "hug" | "fill";

export type LayoutPadding = number | [number, number] | [number, number, number, number];

/** Shared Auto Layout props for `<stack>` and flow-enabled `<frame>`. */
export type FlowContainerProps = {
  direction?: "column" | "row";
  gap?: number;
  padding?: LayoutPadding;
  align?: "start" | "middle" | "end";
  justify?: "start" | "middle" | "end" | "space-between";
};

/**
 * Branded string ids (`IndexKey`, `TLAssetId`) cannot be written as JSX
 * literals, so only their brand is removed; every other literal union (colors,
 * dash styles, …) is kept exactly as tldraw defines it.
 */
type Unbrand<T> = T extends string
  ? string extends T
    ? T
    : T extends { __brand: unknown }
      ? string
      : T extends { __type__: unknown }
        ? string
        : T
  : T extends readonly (infer U)[]
    ? Unbrand<U>[]
    : T extends object
      ? { [K in keyof T]: Unbrand<T[K]> }
      : T;

/** A native tldraw shape's props, all optional for JSX attributes. */
type NativeProps<P> = {
  [K in keyof P]?: K extends "w" | "h" ? LayoutSize : Unbrand<P[K]>;
};

/**
 * Geo tags keep the same props as `<geo>`; the five convenience tags fix the
 * `geo` kind (`rect` → rectangle, …) and are reversible on write-back.
 */
export type GeoProps = LayoutCommon & NativeProps<TLGeoShapeProps> & { children?: unknown };

export type TextProps = LayoutCommon & NativeProps<TLTextShapeProps> & { children?: unknown };

export type NoteProps = LayoutCommon & NativeProps<TLNoteShapeProps> & { children?: unknown };

/** A draw/highlight segment as authored in JSX, or the stored base64 form. */
export type DrawSegmentProp =
  | TLDrawShapeSegment
  | { type: "free" | "straight"; points: VecModel[]; dim?: 2 | 3 };

export type DrawProps = LayoutCommon &
  Omit<NativeProps<TLDrawShapeProps>, "segments"> & { segments?: DrawSegmentProp[] };

export type HighlightProps = LayoutCommon &
  Omit<NativeProps<TLHighlightShapeProps>, "segments"> & { segments?: DrawSegmentProp[] };

export type LineProps = LayoutCommon &
  Omit<NativeProps<TLLineShapeProps>, "points"> & {
    /** tldraw's index-keyed point records, or the compact JSX point list. */
    points?: Record<string, Unbrand<TLLineShapePoint>> | Unbrand<VecModel>[];
  };

/** The four binding props `arrow` start/end can carry besides the target. */
export type ArrowBindingProps = Partial<Omit<TLArrowBindingProps, "terminal">>;

/**
 * The value of a `ref={name}` variable when it is given an explicit type.
 * It is intentionally nominal so an object terminal is still checked strictly;
 * an untyped `let boxA;` (the documented pattern) is `any` and also works.
 */
export interface SolidrawShapeRef {
  readonly __solidrawShapeRef?: never;
}

/**
 * A terminal is an unbound point, a shape ref (`start={boxA}`), or a binding
 * object (`start={{ to: boxA, normalizedAnchor: … }}`).
 */
export type ArrowTerminal = VecModel | ({ to: unknown } & ArrowBindingProps) | SolidrawShapeRef;

export type ArrowProps = LayoutCommon &
  Omit<NativeProps<TLArrowShapeProps>, "start" | "end"> & {
    start?: ArrowTerminal;
    end?: ArrowTerminal;
    children?: unknown;
  };

export type FrameProps = LayoutCommon & NativeProps<TLFrameShapeProps> & FlowContainerProps & { children?: unknown };

export type StackProps = LayoutCommon &
  FlowContainerProps & {
    w?: LayoutSize;
    h?: LayoutSize;
    color?: SolidrawStyleColor | string;
    fill?: "none" | "semi" | "solid" | "pattern" | "fill" | "lined-fill";
    dash?: "draw" | "solid" | "dashed" | "dotted" | "none";
    size?: "s" | "m" | "l" | "xl";
    children?: unknown;
  };

export type GroupProps = LayoutCommon & NativeProps<TLGroupShapeProps> & { children?: unknown };

/** `src` is SoliDraw's bridge: it creates the TLAsset record a shape points at. */
export type ImageProps = LayoutCommon & NativeProps<TLImageShapeProps> & { src?: string };

export type VideoProps = LayoutCommon & NativeProps<TLVideoShapeProps> & { src?: string };

export type BookmarkProps = LayoutCommon & NativeProps<TLBookmarkShapeProps>;

export type EmbedProps = LayoutCommon & NativeProps<TLEmbedShapeProps>;

export namespace JSX {
  export type Element = SolidElement | RendererNode | ArrayElement;
  export interface ArrayElement extends Array<Element> {}
  export interface ElementChildrenAttribute {
    children: {};
  }

  export interface IntrinsicElements {
    geo: GeoProps;
    rect: GeoProps;
    ellipse: GeoProps;
    triangle: GeoProps;
    diamond: GeoProps;
    star: GeoProps;
    text: TextProps;
    note: NoteProps;
    arrow: ArrowProps;
    line: LineProps;
    draw: DrawProps;
    highlight: HighlightProps;
    frame: FrameProps;
    group: GroupProps;
    image: ImageProps;
    video: VideoProps;
    bookmark: BookmarkProps;
    embed: EmbedProps;
    /**
     * Figma-style Auto Layout container (tldraw shape `solidraw-stack`).
     * Flows its children as a column by default; transparent unless `color`,
     * `fill`, `dash` or `size` are set. A child with explicit `x` or `y` (or
     * an `<arrow>`) is excluded from flow; `<text w="fill">` wraps
     * automatically (`autoSize={false}`).
     */
    stack: StackProps;

    /**
     * Mermaid syntax rendered locally by Pele as one non-resizable diagram.
     * Source is `code` / `source` or text children. `css` styles this one
     * diagram; it is scoped to the rendered SVG. Canvas edits write only
     * x/y/rotation/opacity; deleting the object removes this tag.
     *
     * The explicit "Convert to editable shapes" action replaces this tag in
     * the page source with a `<group>` of ordinary shape tags, frozen from
     * the displayed picture. Retained attributes (x/y/rotation/opacity,
     * handlers, `ref`, and others) move verbatim to that `<group>`; the
     * original Mermaid source is not kept and there is no reverse action.
     * Dynamic/reused tags, render errors, and ambiguous instances are
     * blocked with an explanation instead of being flattened. `css` is baked
     * into the generated shapes and dropped from the replacement `<group>`.
     */
    mermaid: LayoutCommon & { code?: string; source?: string; css?: string; children?: unknown };

    /**
     * A grid of cells rendered as one atomic shape. Rows are `<tr>` children
     * of `<table>` (bare, or inside `<thead>`/`<tbody>`); cells are `<th>` /
     * `<td>`. There is no `h`: the height always follows the wrapped rows.
     *
     * Cell text is `<text>` content. Write it bare (`<td>Auth</td>`) or
     * explicitly (`<td><text textAlign="end">12ms</text></td>`); bare cells get
     * the table's defaults and an explicit `<text>` overrides them per cell.
     */
    table: LayoutCommon & {
      w?: LayoutSize;
      color?: SolidrawStyleColor | string;
      labelColor?: SolidrawStyleColor | string;
      fill?: "none" | "semi" | "solid" | "pattern" | "fill" | "lined-fill";
      dash?: "draw" | "solid" | "dashed" | "dotted" | "none";
      font?: "draw" | "sans" | "serif" | "mono";
      size?: "s" | "m" | "l" | "xl";
      children?: unknown;
    };
    thead: { children?: unknown };
    tbody: { children?: unknown };
    tr: { children?: unknown };
    th: { colSpan?: number; children?: unknown };
    td: { colSpan?: number; children?: unknown };

    /* Inline text tags: rendered into tldraw richText by the text/geo/note tags. */
    b: InlineTextProps;
    strong: InlineTextProps;
    i: InlineTextProps;
    em: InlineTextProps;
    u: InlineTextProps;
    s: InlineTextProps;
    strike: InlineTextProps;
    a: InlineTextProps;
    code: InlineTextProps;
    br: { children?: never };
  }
}

type SolidrawStyleColor =
  | "black"
  | "grey"
  | "light-violet"
  | "violet"
  | "blue"
  | "light-blue"
  | "yellow"
  | "orange"
  | "green"
  | "light-green"
  | "light-red"
  | "red"
  | "white";

type InlineTextProps = {
  children?: unknown;
  href?: string;
  url?: string;
};

export type { TLRichText, TLShapeCrop } from "@tldraw/tlschema";
