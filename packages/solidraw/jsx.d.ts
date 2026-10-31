/**
 * SoliDraw JSX tags (`rect`, `text`, `frame`, …).
 *
 * Optional types for a project whose only runtime dependency is `solid-js`.
 * Install `solidraw` as a devDependency and add:
 *
 *   /// <reference types="solidraw/jsx" />
 *
 * Generated from vite-plugin-solidraw/jsx.d.ts. Do not edit by hand.
 */
import "solid-js";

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

type LayoutCommon = {
  x?: number;
  y?: number;
  rotation?: number;
  opacity?: number;
  isLocked?: boolean;
  meta?: Record<string, unknown>;
  ref?: unknown;
  "data-solidraw-id"?: string;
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
  fill?: "none" | "semi" | "solid" | "pattern" | "fill";
  dash?: "draw" | "solid" | "dashed" | "dotted";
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
  color?: SolidrawStyleColor | string;
  fontSize?: "s" | "m" | "l" | "xl" | string;
  size?: "s" | "m" | "l" | "xl" | string;
  font?: "draw" | "sans" | "serif" | "mono";
  textAlign?: "start" | "middle" | "end" | "start-legacy" | "end-legacy";
  scale?: number;
  autoSize?: boolean;
  children?: unknown;
};

declare module "solid-js" {
  namespace JSX {
    interface IntrinsicElements {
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
       * Mermaid diagram, laid out by SoliDraw and drawn as native tldraw shapes.
       * The diagram source is the child string (or `code`). `x`/`y` place the
       * whole diagram. Canvas moves write `x`/`y` back; the generated shapes are
       * one unit and are not written back individually.
       */
      mermaid: LayoutCommon & { code?: string; children?: unknown };
    }
  }
}
