/**
 * SoliDraw JSX tags (`rect`, `text`, `frame`, …).
 *
 * Source of truth for the intrinsic map. App projects point
 * `"jsxImportSource": "solidraw"` at the CLI re-export (copied from this file)
 * and may still reference `/// <reference types="solidraw/jsx" />` for the
 * event types. `vite-plugin-solidraw/jsx` stays available for the plugin
 * package; the plugin also exposes this file as `/jsx-runtime` and
 * `/jsx-dev-runtime`.
 */
import type { Element as SolidElement } from "solid-js";

/** Node values produced by the SoliDraw universal renderer. */
type RendererNode = {
  type: string;
  props: Record<string, unknown>;
  children: RendererNode[];
  parent: RendererNode | null;
};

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

type GeoKind =
  | "rectangle"
  | "ellipse"
  | "triangle"
  | "diamond"
  | "pentagon"
  | "hexagon"
  | "octagon"
  | "star"
  | "rhombus"
  | "rhombus-2"
  | "oval"
  | "trapezoid"
  | "heart"
  | "cloud"
  | "x-box"
  | "check-box"
  | "arrow-up"
  | "arrow-down"
  | "arrow-left"
  | "arrow-right";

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

type ShapeEventProps = {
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

type LayoutCommon = ShapeEventProps & {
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

type BoxProps = LayoutCommon & {
  w?: number;
  h?: number;
  width?: number;
  height?: number;
};

type GeoProps = BoxProps & {
  geo?: GeoKind;
  color?: SolidrawStyleColor | string;
  labelColor?: SolidrawStyleColor | string;
  fill?: "none" | "semi" | "solid" | "pattern" | "fill" | "lined-fill";
  dash?: "draw" | "solid" | "dashed" | "dotted" | "none";
  size?: "s" | "m" | "l" | "xl";
  font?: "draw" | "sans" | "serif" | "mono";
  align?: "start" | "middle" | "end" | "start-legacy" | "end-legacy" | "middle-legacy";
  verticalAlign?: "start" | "middle" | "end";
  growY?: number;
  scale?: number;
  url?: string;
  text?: string;
  /** @deprecated Native tldraw geo has no corner radius; ignored at render time. */
  r?: number;
};

type TextProps = LayoutCommon & {
  w?: number;
  text?: string;
  /** Serialized rich text (tldraw doc JSON); what a formatted cell edit writes. */
  richText?: unknown;
  color?: SolidrawStyleColor | string;
  fontSize?: "s" | "m" | "l" | "xl" | string;
  size?: "s" | "m" | "l" | "xl" | string;
  font?: "draw" | "sans" | "serif" | "mono";
  textAlign?: "start" | "middle" | "end" | "start-legacy" | "end-legacy";
  scale?: number;
  autoSize?: boolean;
  children?: unknown;
};

export namespace JSX {
  export type Element = SolidElement | RendererNode | ArrayElement;
  export interface ArrayElement extends Array<Element> {}
  export interface ElementChildrenAttribute {
    children: {};
  }

  export interface IntrinsicElements {
      geo: GeoProps & { children?: unknown };
      rect: GeoProps;
      ellipse: GeoProps;
      triangle: GeoProps;
      diamond: GeoProps;
      star: GeoProps;
      text: TextProps;
      note: TextProps &
        BoxProps & {
          labelColor?: SolidrawStyleColor | string;
          fontSizeAdjustment?: number;
        };
      arrow: LayoutCommon & {
        start?: { x: number; y: number } | unknown;
        end?: { x: number; y: number } | unknown;
        bend?: number;
        text?: string;
        label?: string;
        kind?: "arc" | "elbow";
        color?: SolidrawStyleColor | string;
        labelColor?: SolidrawStyleColor | string;
        fill?: string;
        dash?: string;
        size?: string;
        font?: string;
        arrowheadStart?: string;
        arrowheadEnd?: string;
        startHead?: string;
        endHead?: string;
        labelPosition?: number;
        scale?: number;
      };
      line: LayoutCommon & {
        w?: number;
        h?: number;
        color?: string;
        dash?: string;
        size?: string;
        spline?: "line" | "cubic";
        scale?: number;
        points?: Array<{ x: number; y: number }>;
      };
      draw: LayoutCommon & {
        color?: string;
        fill?: string;
        dash?: string;
        size?: string;
        scale?: number;
        isComplete?: boolean;
        isClosed?: boolean;
        isPen?: boolean;
        segments?: unknown[];
      };
      highlight: LayoutCommon & {
        color?: string;
        size?: string;
        scale?: number;
        isComplete?: boolean;
        isPen?: boolean;
        segments?: unknown[];
      };
      frame: BoxProps & {
        name?: string;
        color?: SolidrawStyleColor | string;
        children?: unknown;
      };
      group: LayoutCommon & { children?: unknown };
      image: BoxProps & { src?: string; url?: string; altText?: string; playing?: boolean; flipX?: boolean; flipY?: boolean };
      video: BoxProps & { src?: string; url?: string; altText?: string; playing?: boolean; autoplay?: boolean; time?: number };
      bookmark: BoxProps & { url?: string };
      embed: BoxProps & { url?: string };
      /**
       * Mermaid syntax rendered locally by Pele as one non-resizable diagram.
       * Source is `code` / `source` or text children. Canvas edits write only
       * x/y/rotation/opacity; deleting the object removes this tag.
       *
       * The explicit "Convert to editable shapes" action replaces this tag in
       * the page source with a `<group>` of ordinary shape tags, frozen from
       * the displayed picture. Retained attributes (x/y/rotation/opacity,
       * handlers, `ref`, and others) move verbatim to that `<group>`; the
       * original Mermaid source is not kept and there is no reverse action.
       * Dynamic/reused tags, render errors, and ambiguous instances are
       * blocked with an explanation instead of being flattened.
       */
      mermaid: LayoutCommon & { code?: string; source?: string; children?: unknown };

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
        w?: number;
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

type InlineTextProps = {
  children?: unknown;
  href?: string;
  url?: string;
};
