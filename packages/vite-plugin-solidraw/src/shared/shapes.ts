/**
 * JSX tag ↔ native tldraw shape mapping shared by renderer, canvas sync, ids, and AST tools.
 */
import type {
  TLDefaultColorStyle,
  TLDefaultDashStyle,
  TLDefaultFillStyle,
  TLDefaultSizeStyle,
  TLShape,
} from "tldraw";

/** Stored props of the `<mermaid>` diagram shape. */
export type MermaidShapeProps = {
  source: string;
  w: number;
  h: number;
  fontReady: boolean;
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

declare module "tldraw" {
  export interface TLGlobalShapePropsMap {
    "solidraw-mermaid": MermaidShapeProps;
    "solidraw-rect": SolidrawRectShapeProps;
  }
}

export type MermaidShape = TLShape<"solidraw-mermaid">;
export type SolidrawRectShape = TLShape<"solidraw-rect">;

/** Native tldraw geo kinds (GeoShapeGeoStyle). */
export const GEO_KINDS = [
  "rectangle",
  "ellipse",
  "triangle",
  "diamond",
  "pentagon",
  "hexagon",
  "octagon",
  "star",
  "rhombus",
  "rhombus-2",
  "oval",
  "trapezoid",
  "heart",
  "cloud",
  "x-box",
  "check-box",
  "arrow-up",
  "arrow-down",
  "arrow-left",
  "arrow-right",
] as const;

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
  "image",
  "video",
  "bookmark",
  "embed",
  "mermaid",
]);

/** Shapes that may wrap layout children in JSX (tldraw parent containers). */
export const CONTAINER_TAGS = new Set(["frame", "group"]);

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
  if (LAYOUT_TAGS.has(type)) return type;
  return null;
}

export const STYLE_COLORS = [
  "black",
  "grey",
  "light-violet",
  "violet",
  "blue",
  "light-blue",
  "yellow",
  "orange",
  "green",
  "light-green",
  "light-red",
  "red",
  "white",
] as const;

export const STYLE_FILLS = ["none", "semi", "solid", "pattern", "fill", "lined-fill"] as const;
export const STYLE_DASHES = ["draw", "solid", "dashed", "dotted", "none"] as const;
export const STYLE_SIZES = ["s", "m", "l", "xl"] as const;
export const STYLE_FONTS = ["draw", "sans", "serif", "mono"] as const;
export const STYLE_ALIGNS = ["start", "middle", "end", "start-legacy", "end-legacy", "middle-legacy"] as const;
export const STYLE_VERTICAL_ALIGNS = ["start", "middle", "end"] as const;
export const STYLE_TEXT_ALIGNS = ["start", "middle", "end", "start-legacy", "end-legacy"] as const;

export const ARROW_KINDS = ["arc", "elbow"] as const;
export const ARROW_HEADS = ["none", "arrow", "triangle", "square", "dot", "diamond", "inverted", "bar", "pipe"] as const;
export const LINE_SPLINES = ["line", "cubic"] as const;

export function pickStyle(v: unknown, allowed: readonly string[], fallback: string): string {
  const s = String(v ?? "");
  return allowed.includes(s) ? s : fallback;
}
