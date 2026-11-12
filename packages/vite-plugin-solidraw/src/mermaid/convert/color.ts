/** Pure CSS colour/dash/stroke maths shared by the SVG converter. */

export type Rgba = { r: number; g: number; b: number; a: number };
export type Rgb = { r: number; g: number; b: number };

const NAMED: Record<string, Rgb> = {
  black: { r: 0, g: 0, b: 0 },
  white: { r: 255, g: 255, b: 255 },
  gray: { r: 128, g: 128, b: 128 },
  grey: { r: 128, g: 128, b: 128 },
  red: { r: 255, g: 0, b: 0 },
  green: { r: 0, g: 128, b: 0 },
  blue: { r: 0, g: 0, b: 255 },
  yellow: { r: 255, g: 255, b: 0 },
  orange: { r: 255, g: 165, b: 0 },
  violet: { r: 238, g: 130, b: 238 },
};

function clampByte(n: number) {
  return Math.max(0, Math.min(255, n));
}

function parseAlpha(raw: string | undefined): number {
  if (raw == null || raw === "") return 1;
  if (raw.endsWith("%")) return Math.max(0, Math.min(1, Number(raw.slice(0, -1)) / 100));
  const n = Number(raw);
  return Number.isFinite(n) ? Math.max(0, Math.min(1, n)) : 1;
}

/** Parse the computed CSS colours Chromium emits for SVG fill/stroke. */
export function parseCssColor(value: string | null | undefined): Rgba | null {
  if (!value) return null;
  const s = value.trim().toLowerCase();
  if (!s || s === "none" || s === "transparent") return s === "transparent" ? { r: 0, g: 0, b: 0, a: 0 } : null;
  if (s.startsWith("url(")) return null;
  if (s.startsWith("#")) {
    const hex = s.slice(1);
    if (!/^[0-9a-f]+$/.test(hex)) return null;
    if (hex.length === 3 || hex.length === 4) {
      const r = parseInt(hex[0]! + hex[0]!, 16), g = parseInt(hex[1]! + hex[1]!, 16), b = parseInt(hex[2]! + hex[2]!, 16);
      return { r, g, b, a: hex.length === 4 ? parseInt(hex[3]! + hex[3]!, 16) / 255 : 1 };
    }
    if (hex.length === 6 || hex.length === 8) {
      return {
        r: parseInt(hex.slice(0, 2), 16), g: parseInt(hex.slice(2, 4), 16), b: parseInt(hex.slice(4, 6), 16),
        a: hex.length === 8 ? parseInt(hex.slice(6, 8), 16) / 255 : 1,
      };
    }
    return null;
  }
  const rgb = s.match(/^rgba?\(\s*([\d.]+)\s*[,\s]\s*([\d.]+)\s*[,\s]\s*([\d.]+)\s*(?:[,/]\s*([\d.]+%?))?\s*\)$/);
  if (rgb) {
    return { r: clampByte(Number(rgb[1])), g: clampByte(Number(rgb[2])), b: clampByte(Number(rgb[3])), a: parseAlpha(rgb[4]) };
  }
  if (NAMED[s]) return { ...NAMED[s]!, a: 1 };
  // Computed display-p3 / lab colours: treat as unknown so callers report them.
  return null;
}

export function opaque(c: Rgba): Rgb {
  return { r: c.r, g: c.g, b: c.b };
}

function linearize(v: number): number {
  const s = v / 255;
  return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
}

function labF(t: number): number {
  return t > 216 / 24389 ? Math.cbrt(t) : (841 / 108) * t + 4 / 29;
}

/** CIE L*a*b* (D65) for a displayed sRGB colour. */
export function rgbToLab(rgb: Rgb): { l: number; a: number; b: number } {
  const r = linearize(rgb.r), g = linearize(rgb.g), b = linearize(rgb.b);
  const x = (r * 0.4124564 + g * 0.3575761 + b * 0.1804375) / 0.95047;
  const y = r * 0.2126729 + g * 0.7151522 + b * 0.072175;
  const z = (r * 0.0193339 + g * 0.119192 + b * 0.9503041) / 1.08883;
  const fx = labF(x), fy = labF(y), fz = labF(z);
  return { l: 116 * fy - 16, a: 500 * (fx - fy), b: 200 * (fy - fz) };
}

/** CIE76 ΔE: a perceptual comparison, not raw RGB distance. */
export function colorDistance(a: Rgb, b: Rgb): number {
  const la = rgbToLab(a), lb = rgbToLab(b);
  return Math.hypot(la.l - lb.l, la.a - lb.a, la.b - lb.b);
}

export type FillStyle = "solid" | "semi" | "fill";

/**
 * One tldraw palette variant with the colour tldraw actually paints.
 *
 * tldraw's fill names are counter-intuitive (ShapeFill.mjs):
 *   fill="solid" -> theme[color].semi (pale)
 *   fill="semi"  -> theme.solid (the near-background theme colour)
 *   fill="fill"  -> theme[color].fill (full strength)
 */
export type PaletteEntry = { name: string; fill: FillStyle; rgb: Rgb };
export type StrokeEntry = { name: string; rgb: Rgb };

export function nearestPalette(
  rgb: Rgb,
  palette: readonly PaletteEntry[],
  preferredColor?: string,
): { entry: PaletteEntry; distance: number } | null {
  let best: { entry: PaletteEntry; distance: number } | null = null;
  for (const entry of palette) {
    const distance = colorDistance(rgb, entry.rgb);
    if (!best || distance < best.distance - 1e-9 ||
      (Math.abs(distance - best.distance) <= 1e-9 && preferredColor && entry.name === preferredColor && best.entry.name !== preferredColor)) {
      best = { entry, distance };
    }
  }
  return best;
}

export type FillMapping = { color: string; fill: "none" | FillStyle; opacity: number };

/**
 * Pick the (colour, fill style) pair that paints closest to the resolved source
 * fill. Alpha stays on the shape opacity so the fill still composites over
 * whatever is behind it instead of being flattened onto one page background.
 */
export function mapFill(
  fill: Rgba | null,
  alpha: number,
  palette: readonly PaletteEntry[],
  preferredColor?: string,
): FillMapping {
  if (!fill || alpha <= 0.001) return { color: "black", fill: "none", opacity: 1 };
  const near = nearestPalette(opaque(fill), palette, preferredColor);
  return {
    color: near?.entry.name ?? "black",
    fill: near?.entry.fill ?? "fill",
    opacity: Math.max(0, Math.min(1, alpha)),
  };
}

/** Stroke and text colours both render as theme[color].solid. */
export function mapStrokeColor(stroke: Rgba | null, palette: readonly StrokeEntry[]): string {
  if (!stroke) return "black";
  let best: { name: string; distance: number } | null = null;
  const rgb = opaque(stroke);
  for (const entry of palette) {
    const distance = colorDistance(rgb, entry.rgb);
    if (!best || distance < best.distance) best = { name: entry.name, distance };
  }
  return best?.name ?? "black";
}

/** Map SVG dash arrays to the nearest native dash style. */
export function mapDash(dasharray: string | null | undefined): "solid" | "dashed" | "dotted" {
  const s = (dasharray ?? "").trim().toLowerCase();
  if (!s || s === "none") return "solid";
  const values = s.split(/[\s,]+/).map((v) => Number.parseFloat(v)).filter((n) => Number.isFinite(n) && n > 0);
  if (!values.length) return "solid";
  const max = Math.max(...values);
  const min = Math.min(...values);
  if (min <= 2 && max <= 3.5) return "dotted";
  return "dashed";
}

export type StrokeKind = "geo" | "line" | "arrow" | "draw";

/** What tldraw renders for size "s" at a given scale. */
export function renderedStrokeWidth(kind: StrokeKind, scale: number): number {
  return (kind === "draw" ? 3 : 2) * scale;
}

/** CSS px stroke width → native `size`+`scale` (size s is 2 px at scale 1). */
export function mapStroke(width: number, kind: StrokeKind): { size: "s"; scale: number } {
  const w = Math.max(0, Number.isFinite(width) ? width : 1);
  const base = kind === "draw" ? 3 : 2;
  if (w <= 0.01) return { size: "s", scale: kind === "draw" ? 0.01 : 0.02 };
  return { size: "s", scale: Math.max(0.02, Math.min(4, w / base)) };
}
