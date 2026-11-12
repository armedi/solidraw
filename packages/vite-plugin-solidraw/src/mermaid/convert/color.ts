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

/** Perceptual-ish weighted sRGB distance; enough to pick a tldraw palette name. */
export function colorDistance(a: Rgb, b: Rgb): number {
  const dr = a.r - b.r, dg = a.g - b.g, db = a.b - b.b;
  return Math.sqrt(2 * dr * dr + 4 * dg * dg + 3 * db * db);
}

export type PaletteEntry = { name: string; kind: "solid" | "semi"; rgb: Rgb };

export function nearestPalette(rgb: Rgb, palette: readonly PaletteEntry[]): { entry: PaletteEntry; distance: number } | null {
  let best: { entry: PaletteEntry; distance: number } | null = null;
  for (const entry of palette) {
    const d = colorDistance(rgb, entry.rgb);
    if (!best || d < best.distance) best = { entry, distance: d };
  }
  return best;
}

export type FillMapping = { color: string; fill: "none" | "solid" | "semi"; opacity: number };

/**
 * Pick a native fill. Opaque Pele pastels often match a tldraw `semi` colour
 * exactly; translucent fills keep their alpha in the shape opacity instead of
 * being flattened onto the page background.
 */
export function mapFill(
  fill: Rgba | null,
  alpha: number,
  palette: readonly PaletteEntry[],
  background: Rgb,
): FillMapping {
  if (!fill || alpha <= 0.001) return { color: "black", fill: "none", opacity: 1 };
  if (alpha < 0.985) {
    const near = nearestPalette(opaque(fill), palette.filter((p) => p.kind === "solid"));
    return { color: near?.entry.name ?? "grey", fill: "solid", opacity: alpha };
  }
  const near = nearestPalette(opaque(fill), palette);
  if (near && near.entry.kind === "semi") return { color: near.entry.name, fill: "semi", opacity: 1 };
  // Exact opaque fills look right as solid; background is a tie-breaker for
  // very light colours that tldraw only offers as a semi variant.
  const solid = nearestPalette(opaque(fill), palette.filter((p) => p.kind === "solid"));
  const semi = nearestPalette(opaque(fill), palette.filter((p) => p.kind === "semi"));
  if (semi && solid && semi.distance + 40 < solid.distance) {
    return { color: semi.entry.name, fill: "semi", opacity: 1 };
  }
  return { color: solid?.entry.name ?? near?.entry.name ?? "grey", fill: "solid", opacity: 1 };
}

/** Stroke colours are always rendered at full alpha by tldraw. */
export function mapStrokeColor(stroke: Rgba | null, palette: readonly PaletteEntry[]): string {
  if (!stroke) return "black";
  const near = nearestPalette(opaque(stroke), palette.filter((p) => p.kind === "solid"));
  return near?.entry.name ?? "black";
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

/** CSS px stroke width → native `size`+`scale` (size s is 2 px at scale 1). */
export function mapStroke(width: number, kind: "geo" | "line" | "arrow" | "draw"): { size: "s"; scale: number } {
  const w = Math.max(0, Number.isFinite(width) ? width : 1);
  const base = kind === "draw" ? 3 : kind === "arrow" ? 2 : 2;
  if (w <= 0.01) return { size: "s", scale: kind === "draw" ? 0.01 : 0.02 };
  return { size: "s", scale: Math.max(0.02, Math.min(4, w / base)) };
}
