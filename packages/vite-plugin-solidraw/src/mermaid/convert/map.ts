/**
 * Freeze an already-displayed Pele SVG into native JSX nodes. Geometry comes
 * from the mounted SVG's resolved outlines; nothing here re-runs a layout
 * engine or a Mermaid renderer.
 */
import {
  DEFAULT_THEME,
  renderHtmlFromRichTextForMeasurement,
  toRichText,
  type Editor,
  type TLRichText,
} from "tldraw";
import { STYLE_COLORS } from "../../shared/shapes.ts";
import { shapeRecord } from "../../renderer/shape-props.ts";
import type { PlanEntry, SolidrawNode } from "../../renderer/reconcile.ts";
import type {
  ConversionMapping, ConversionReport, ConvertedNode, ReportEntry,
} from "./types.ts";
import type { Primitive, RectData, SvgTreeNode, TextData, TextRun } from "./svg-read.ts";
import {
  boundsCenter, boundsError, boundsOfPoints, clamp, densifyRing, dist, fitCircularArc, fitDiamond,
  fitRectangle, fitTriangle, isStraightRoute,
  polylineLength, rotatedEllipseBounds, rotatedRectBounds, round2, simplifyPolyline,
  unionBounds, type Bounds, type Point,
} from "./geometry.ts";
import {
  mapDash, mapFill, mapStroke, mapStrokeColor, parseCssColor, renderedStrokeWidth,
  type FillStyle, type PaletteEntry, type Rgb, type StrokeEntry,
} from "./color.ts";

const TEXT_OUTLINE_MESSAGE =
  "tldraw draws a background-coloured text shadow around every text shape at editor zoom ≥ 0.35 (textShadowLod): white text gains a same-colour fringe, mid-tone text can look pale, and edge pixels thicken. Glyph colour itself is unchanged.";
const MAX_NODES = 5_000;
const MAX_DEPTH = 64;
const MAX_BYTES = 1024 * 1024;
const TEXT_BASE_SIZE = 18; // tldraw 3.15.6 FONT_SIZES.s
const TEXT_LINE_HEIGHT = 1.35;
const TEXT_FONT_FAMILY = "var(--tl-font-sans)";

export class ConversionError extends Error {
  constructor(public reason: "unsupported" | "empty", message: string) {
    super(message);
  }
}

type MappingRecord = {
  primitive: Primitive;
  role: ConversionMapping["role"];
  nodes: ConvertedNode[];
  /** Painted leaves to map when `nodes` is a structural group (multi-colour text). */
  targetNodes?: ConvertedNode[];
  note: string;
  bounds?: Bounds;
};

type Ctx = {
  editor: Editor;
  fills: PaletteEntry[];
  strokes: StrokeEntry[];
  mappings: MappingRecord[];
  approximations: Map<string, ReportEntry>;
  omissions: Map<string, ReportEntry>;
  merges: Map<string, ReportEntry>;
  hasEdgeLabels: boolean;
  nativeHeads: number;
  strokeWidths: Map<string, { kind: "geo" | "line" | "arrow" | "draw"; sourceWidth: number; renderedWidth: number; count: number }>;
};

function hexRgb(value: string): Rgb | null {
  const c = parseCssColor(value);
  return c ? { r: c.r, g: c.g, b: c.b } : null;
}

function paletteFor(isDarkMode: boolean): { fills: PaletteEntry[]; strokes: StrokeEntry[] } {
  const theme = DEFAULT_THEME.colors[isDarkMode ? "dark" : "light"];
  const fills: PaletteEntry[] = [];
  const strokes: StrokeEntry[] = [];
  for (const name of STYLE_COLORS) {
    const color = theme[name] as { solid: string; semi: string; fill: string };
    const solid = hexRgb(color.solid);
    const semi = hexRgb(color.semi);
    const full = hexRgb(color.fill);
    // ShapeFill renders these exact tones: "solid" -> semi, "semi" -> theme.solid,
    // "fill" -> color.fill. Enumerate what tldraw paints, not the style names.
    if (semi) fills.push({ name, fill: "solid", rgb: semi });
    const themeSolid = hexRgb(theme.solid);
    if (themeSolid) fills.push({ name, fill: "semi", rgb: themeSolid });
    if (full) fills.push({ name, fill: "fill", rgb: full });
    if (solid) strokes.push({ name, rgb: solid });
  }
  return { fills, strokes };
}

function addEntry(map: Map<string, ReportEntry>, kind: string, message: string, count = 1) {
  const found = map.get(kind);
  if (found) found.count += count;
  else map.set(kind, { kind, count, message });
}

/** A report item that excuses one specific source primitive, not a whole class. */
function addSourceEntry(
  map: Map<string, ReportEntry>,
  kind: string,
  sourceIndex: number,
  message: string,
  count = 1,
) {
  const key = `${kind}:${sourceIndex}`;
  const found = map.get(key);
  if (found) found.count += count;
  else map.set(key, { kind, count, message, sourceIndex });
}

/** A report item that excuses one specific source run, not a whole class. */
function addScopedEntry(
  map: Map<string, ReportEntry>,
  kind: string,
  sourceIndex: number,
  runIndex: number,
  message: string,
) {
  const key = `${kind}:${sourceIndex}:${runIndex}`;
  const found = map.get(key);
  if (found) found.count++;
  else map.set(key, { kind, count: 1, message, sourceIndex, runIndex });
}

function applyMatrix(m: Primitive["matrix"], x: number, y: number): Point {
  return { x: m.a * x + m.c * y + m.e, y: m.b * x + m.d * y + m.f };
}

function matrixScale(m: Primitive["matrix"]): { sx: number; sy: number; rotation: number; skew: number } {
  const sx = Math.hypot(m.a, m.b), sy = Math.hypot(m.c, m.d);
  const rotation = Math.atan2(m.b, m.a);
  const skew = sx * sy > 0 ? Math.abs(m.a * m.c + m.b * m.d) / (sx * sy) : 1;
  return { sx, sy, rotation, skew };
}

function roundValue(value: unknown): unknown {
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new ConversionError("unsupported", "The diagram produced a non-finite conversion value.");
    return Object.is(value, -0) ? 0 : round2(value);
  }
  if (Array.isArray(value)) return value.map(roundValue);
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) out[k] = roundValue(v);
    return out;
  }
  return value;
}

function node(tag: string, props: Record<string, unknown>, children?: ConvertedNode[]): ConvertedNode {
  const clean = roundValue(props) as Record<string, unknown>;
  return children ? { tag, props: clean, children } : { tag, props: clean };
}

type Paint = {
  color: string;
  fillColor: string;
  fill: "none" | FillStyle;
  dash: "solid" | "dashed" | "dotted";
  size: "s";
  scale: number;
  opacity: number;
  fillVisible: boolean;
  strokeVisible: boolean;
  alphaMismatch: boolean;
  onStroke?: (kind: "geo" | "line" | "arrow" | "draw", scale: number) => void;
};

function recordStroke(
  ctx: Ctx,
  kind: "geo" | "line" | "arrow" | "draw",
  sourceWidth: number,
  scale: number,
) {
  const achieved = renderedStrokeWidth(kind, scale);
  const strokeKey = `${kind}:${round2(sourceWidth)}:${round2(achieved)}`;
  const existing = ctx.strokeWidths.get(strokeKey);
  if (existing) existing.count++;
  else ctx.strokeWidths.set(strokeKey, { kind, sourceWidth: round2(sourceWidth), renderedWidth: round2(achieved), count: 1 });
  if (Math.abs(achieved - sourceWidth) > 0.06) {
    addEntry(ctx.approximations, "stroke-width", `Stroke widths use size s plus scale; this width was matched at ${round2(achieved)} px instead of ${round2(sourceWidth)} px.`);
  }
}

function paintFor(p: Primitive, ctx: Ctx, kind: "geo" | "line" | "arrow" | "draw"): Paint {
  const fillVisible = !!p.fill && p.fillAlpha > 0.001;
  const strokeVisible = !!p.stroke && p.strokeAlpha > 0.001 && p.strokeWidth > 0.001;
  const strokeColor = mapStrokeColor(p.stroke, ctx.strokes);
  // Prefer a fill variant whose colour name agrees with the stroke, so a single
  // geo shape can often carry both resolved strokes and fills.
  const mapped = mapFill(p.fill, p.fillAlpha, ctx.fills, strokeColor);
  const fillColor = mapped.color;
  let opacity = p.opacity;
  let alphaMismatch = false;
  if (fillVisible && strokeVisible) {
    const fillOpacity = p.opacity * p.fillAlpha;
    const strokeOpacity = p.opacity * p.strokeAlpha;
    alphaMismatch = Math.abs(fillOpacity - strokeOpacity) > 0.02;
    opacity = fillOpacity;
  } else if (fillVisible) {
    opacity = p.opacity * p.fillAlpha;
  } else if (strokeVisible) {
    opacity = p.opacity * p.strokeAlpha;
  }
  const width = strokeVisible ? p.strokeWidth : 0;
  const stroke = mapStroke(width, kind);
  return {
    color: strokeVisible ? strokeColor : fillColor,
    fillColor,
    fill: fillVisible ? mapped.fill : "none",
    dash: mapDash(p.dash),
    size: stroke.size,
    scale: strokeVisible ? stroke.scale : 0.01,
    opacity,
    fillVisible,
    strokeVisible,
    alphaMismatch,
    onStroke: strokeVisible ? (strokeKind, scale) => recordStroke(ctx, strokeKind, width, scale) : undefined,
  };
}

function noteApprox(p: Primitive, ctx: Ctx, style: Paint) {
  if (p.gradient) {
    addEntry(ctx.approximations, "gradient-fill", "Gradient fills were approximated with the nearest solid tldraw palette colour.");
  }
  if (p.effects.clip) addEntry(ctx.approximations, "clip-path", "Clip-path effects are not reproduced; the unclipped geometry is shown.");
  if (p.effects.mask) addEntry(ctx.approximations, "mask", "Mask effects are not reproduced; the unmasked geometry is shown.");
  if (p.effects.filter) addEntry(ctx.approximations, "filter", "SVG filter effects are not reproduced.");
  if (p.effects.link) addEntry(ctx.approximations, "link", "SVG links are not carried over; the shapes remain ordinary canvas shapes.");
}

function geoNode(
  tag: "rect" | "oval" | "diamond" | "triangle" | "ellipse",
  fit: { x: number; y: number; w: number; h: number; rotation: number },
  style: Paint,
): ConvertedNode {
  const w = Math.max(0.01, fit.w), h = Math.max(0.01, fit.h);
  if (style.scale > 0.02) style.onStroke?.("geo", style.scale);
  return node(tag, {
    x: fit.x, y: fit.y, w, h,
    ...(Math.abs(fit.rotation) > 0.0001 ? { rotation: (fit.rotation * 180) / Math.PI } : {}),
    color: style.color, fill: style.fill, dash: style.dash, size: style.size, scale: style.scale,
    opacity: style.opacity, font: "sans",
  });
}

function geoOutline(tag: "rect" | "oval" | "diamond" | "triangle" | "ellipse", fit: { x: number; y: number; w: number; h: number; rotation: number }): Point[] {
  const w = Math.max(0.01, fit.w), h = Math.max(0.01, fit.h);
  let local: Point[];
  if (tag === "ellipse") {
    local = Array.from({ length: 64 }, (_, i) => {
      const a = (i / 64) * Math.PI * 2;
      return { x: w / 2 + Math.cos(a) * w / 2, y: h / 2 + Math.sin(a) * h / 2 };
    });
    local.push(local[0]!);
  } else if (tag === "diamond") {
    local = [{ x: w / 2, y: 0 }, { x: w, y: h / 2 }, { x: w / 2, y: h }, { x: 0, y: h / 2 }, { x: w / 2, y: 0 }];
  } else if (tag === "triangle") {
    local = [{ x: w / 2, y: 0 }, { x: 0, y: h }, { x: w, y: h }, { x: w / 2, y: 0 }];
  } else if (tag === "oval") {
    const r = Math.min(w, h) / 2;
    const ring = roundedRectRing({ x: 0, y: 0, w, h, rx: r, ry: r }, { a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 });
    local = ring;
  } else {
    local = [{ x: 0, y: 0 }, { x: w, y: 0 }, { x: w, y: h }, { x: 0, y: h }, { x: 0, y: 0 }];
  }
  const c = Math.cos(fit.rotation), sn = Math.sin(fit.rotation);
  return local.map((q) => ({ x: fit.x + q.x * c - q.y * sn, y: fit.y + q.x * sn + q.y * c }));
}

function paintGeoNodes(
  tag: "rect" | "oval" | "diamond" | "triangle" | "ellipse",
  fit: { x: number; y: number; w: number; h: number; rotation: number },
  style: Paint,
  p: Primitive,
  ctx: Ctx,
): ConvertedNode[] {
  const split = style.fillVisible && style.strokeVisible && (style.fillColor !== style.color || style.alphaMismatch);
  if (!split) {
    if (style.alphaMismatch) {
      addEntry(ctx.approximations, "alpha", "Fill and stroke alpha differ in the Pele picture; one native shape opacity is used, so one of them is approximate.");
    }
    return [geoNode(tag, fit, style)];
  }
  const fill = geoNode(tag, fit, {
    ...style,
    color: style.fillColor,
    scale: 0.01,
    opacity: p.opacity * p.fillAlpha,
  });
  const lineStyle: Paint = {
    ...style,
    color: style.color,
    fill: "none",
    scale: mapStroke(p.strokeWidth, "line").scale,
    opacity: p.opacity * p.strokeAlpha,
  };
  const outline = lineNode(geoOutline(tag, fit), lineStyle, true);
  addEntry(ctx.approximations, "fill-stroke-split", "Fill and stroke need different tldraw paint (colour or alpha); the shape is split into a fill shape and an exact outline shape.");
  return [node("group", {}, [fill, outline])];
}

type TextRunGroup = {
  color: string;
  runs: TextRun[];
  /** Index of the first source run in this colour group. */
  runIndex: number;
  text: string;
  chars: number;
  box?: Bounds;
};

function trimRunTexts(runs: TextRun[]): TextRun[] {
  const out = runs.map((run) => ({ ...run }));
  while (out.length && !out[0]!.text.trim()) out.shift();
  while (out.length && !out[out.length - 1]!.text.trim()) out.pop();
  if (!out.length) return out;
  out[0]!.text = out[0]!.text.replace(/^\s+/, "");
  out[out.length - 1]!.text = out[out.length - 1]!.text.replace(/\s+$/, "");
  return out;
}

function richMarkedRuns(runs: TextRun[]): boolean {
  return runs.some((r) => r.bold || r.italic);
}

function richTextForRuns(runs: TextRun[]): TLRichText {
  const trimmed = trimRunTexts(runs);
  const joined = trimmed.map((r) => r.text).join("");
  if (!richMarkedRuns(trimmed)) return toRichText(joined);
  const spans = trimmed.map((run) => {
    const marks: Array<Record<string, unknown>> = [];
    if (run.bold) marks.push({ type: "bold" });
    if (run.italic) marks.push({ type: "italic" });
    return { type: "text", text: run.text, ...(marks.length ? { marks } : {}) };
  });
  return { type: "doc", content: [{ type: "paragraph", content: spans }] } as TLRichText;
}

function textColorGroups(text: TextData, p: Primitive, ctx: Ctx): TextRunGroup[] {
  const groups: TextRunGroup[] = [];
  text.runs.forEach((run, runIndex) => {
    // Read the glyph fill of this run. Never inherit a sibling/ancestor fill
    // that does not belong to the glyph itself.
    const color = mapStrokeColor(run.fill ?? p.fill, ctx.strokes);
    const last = groups[groups.length - 1];
    if (last && last.color === color) last.runs.push(run);
    else groups.push({ color, runs: [run], runIndex, text: "", chars: 0 });
  });
  for (const group of groups) {
    const trimmed = trimRunTexts(group.runs);
    group.runs = trimmed;
    group.text = trimmed.map((r) => r.text).join("");
    group.chars = group.text.replace(/\s+/g, "").length;
    const boxes = trimmed.map((r) => r.box).filter((b): b is Bounds => !!b);
    group.box = boxes.length ? unionBounds(boxes) ?? undefined : undefined;
  }
  return groups.filter((group) => group.text.trim().length > 0);
}

function canSplitText(text: TextData, groups: TextRunGroup[]): boolean {
  if (groups.length < 2 || groups.length > 8) return false;
  if (Math.abs(text.rotation) > 0.01) return false;
  if (groups.some((g) => !g.box || g.box.w < 0.5 || g.box.h < 0.5)) return false;
  const boxes = groups.map((g) => g.box!);
  const centersY = boxes.map((b) => b.y + b.h / 2);
  if (Math.max(...centersY) - Math.min(...centersY) > Math.max(2, text.bbox.h * 0.35)) return false;
  const sorted = [...boxes].sort((a, b) => a.x - b.x);
  for (let i = 1; i < sorted.length; i++) {
    if (sorted[i]!.x < sorted[i - 1]!.x + sorted[i - 1]!.w - 1) return false;
  }
  const union = unionBounds(sorted)!;
  return Math.abs(union.x - text.bbox.x) <= 2.5 &&
    Math.abs(union.w - text.bbox.w) <= 2.5 &&
    Math.abs((union.y + union.h / 2) - (text.bbox.y + text.bbox.h / 2)) <= 2.5;
}

function textShape(
  editor: Editor,
  text: TextData,
  group: TextRunGroup | null,
  rich: TLRichText,
  color: string,
  scale: number,
  opacity: number,
  align: "start" | "middle" | "end",
): { node: ConvertedNode; bounds: Bounds } {
  const measured = measureText(editor, rich, scale);
  const center = group?.box
    ? { x: group.box.x + group.box.w / 2, y: group.box.y + group.box.h / 2 }
    : text.center;
  const rotation = text.rotation;
  const x = center.x - (Math.cos(rotation) * measured.w - Math.sin(rotation) * measured.h) / 2;
  const y = center.y - (Math.sin(rotation) * measured.w + Math.cos(rotation) * measured.h) / 2;
  const props: Record<string, unknown> = {
    x, y, w: measured.w / scale,
    ...(richMarkedRuns(group?.runs ?? text.runs) ? { richText: rich } : {}),
    color, size: "s", font: "sans",
    textAlign: align,
    scale,
    ...(Math.abs(text.rotation) > 0.0001 ? { rotation: (text.rotation * 180) / Math.PI } : {}),
    opacity,
  };
  const output = node("text", props);
  // A plain label is JSX children, never a `text` prop.
  if (!richMarkedRuns(group?.runs ?? text.runs)) output.text = group?.text ?? text.content;
  const box = rotatedRectBounds(measured.w, measured.h, rotation);
  return { node: output, bounds: { x: x + box.x, y: y + box.y, w: box.w, h: box.h } };
}

function textNode(p: Primitive, ctx: Ctx): { node: ConvertedNode; bounds: Bounds; targetNodes?: ConvertedNode[] } | null {
  const text = p.text;
  if (!text) return null;
  const scaleAvg = (text.scaleX + text.scaleY) / 2;
  const fontPx = text.fontSize * scaleAvg;
  if (!Number.isFinite(fontPx) || fontPx < 1) return null;
  const scale = clamp(fontPx / TEXT_BASE_SIZE, 0.05, 20);
  const opacity = p.opacity * (p.fillAlpha > 0 && p.fillAlpha < 0.985 ? p.fillAlpha : 1);
  const groups = textColorGroups(text, p, ctx);
  if (!groups.length) return null;

  if (canSplitText(text, groups)) {
    const pieces = groups.map((group) => textShape(
      ctx.editor, text, group, richTextForRuns(group.runs), group.color, scale, opacity, "middle",
    ));
    addSourceEntry(ctx.approximations, "text-outline", p.index,
      `${TEXT_OUTLINE_MESSAGE} Source label: "${text.content.replace(/\s+/g, " ").trim()}".`, pieces.length);
    return {
      node: node("group", {}, pieces.map((piece) => piece.node)),
      bounds: unionBounds(pieces.map((piece) => piece.bounds))!,
      targetNodes: pieces.map((piece) => piece.node),
    };
  }

  const dominant = groups.reduce((best, group) =>
    group.chars > best.chars ||
      (group.chars === best.chars && (group.box?.w ?? 0) > (best.box?.w ?? 0))
      ? group : best,
  );
  for (const group of groups) {
    if (group.color === dominant.color) continue;
    addScopedEntry(ctx.approximations, "text-colour", p.index, group.runIndex,
      `Text run "${group.text}" uses ${group.color}, but this label cannot be split within the text tolerance; the dominant "${dominant.text}" run (${dominant.chars} characters) sets the single text colour.`);
  }
  const built = textShape(
    ctx.editor, text, null, richTextForRuns(text.runs), dominant.color, scale, opacity, textAlignFor(text.anchor),
  );
  addSourceEntry(ctx.approximations, "text-outline", p.index,
    `${TEXT_OUTLINE_MESSAGE} Source label: "${text.content.replace(/\s+/g, " ").trim()}".`);
  return { node: built.node, bounds: built.bounds };
}

function textAlignFor(anchor: string): "start" | "middle" | "end" {
  if (anchor === "middle") return "middle";
  if (anchor === "end") return "end";
  return "start";
}

function measureText(editor: Editor, richText: TLRichText, scale: number): { w: number; h: number } {
  const html = renderHtmlFromRichTextForMeasurement(editor, richText);
  const measured = editor.textMeasure.measureHtml(html, {
    fontFamily: TEXT_FONT_FAMILY,
    fontStyle: "normal",
    fontWeight: "normal",
    fontSize: TEXT_BASE_SIZE,
    lineHeight: TEXT_LINE_HEIGHT,
    padding: "0px",
    maxWidth: null,
  } as never);
  return {
    w: Math.max(16, measured.w + 1) * scale,
    h: Math.max(TEXT_BASE_SIZE, measured.h) * scale,
  };
}

function lineNode(points: Point[], style: Paint, closed: boolean): ConvertedNode {
  if (style.scale > 0.02) style.onStroke?.("line", style.scale);
  const rounded = points.map((p) => ({ x: round2(p.x), y: round2(p.y) }));
  if (closed && rounded.length > 2 && dist(rounded[0]!, rounded[rounded.length - 1]!) > 0.01) rounded.push({ ...rounded[0]! });
  return node("line", {
    x: 0, y: 0, points: rounded, spline: "line",
    color: style.color, dash: style.dash, size: style.size, scale: style.scale,
    opacity: style.opacity,
  });
}

function drawNode(points: Point[], style: Paint, opts: { closed: boolean; fill: FillStyle; opacity: number; strokeScale: number; color: string }): ConvertedNode {
  const ring = points.map((p) => ({ x: round2(p.x), y: round2(p.y), z: 0.5 }));
  if (opts.closed && ring.length > 2 && dist(ring[0]!, ring[ring.length - 1]!) < 0.01) ring.pop();
  if (opts.strokeScale > 0.02) style.onStroke?.("draw", opts.strokeScale);
  return node("draw", {
    x: 0, y: 0,
    segments: [{ type: "free", points: ring }],
    color: opts.color, fill: opts.fill, dash: "solid", size: "s", scale: opts.strokeScale,
    isComplete: true, isClosed: opts.closed, isPen: false,
    opacity: opts.opacity,
  });
}

function closedFallback(p: Primitive, ring: Point[], style: Paint, ctx: Ctx): ConvertedNode[] {
  if (ring.some((q) => !Number.isFinite(q.x) || !Number.isFinite(q.y))) {
    throw new ConversionError("unsupported", "The diagram contains an outline with non-finite coordinates.");
  }
  const simplified = simplifyPolyline(ring, 0.12);
  const dense = densifyRing(ring);
  if (style.fillVisible && style.strokeVisible) {
    addEntry(ctx.approximations, "fill-outline-split", "Filled shapes without an exact native geo equivalent use a filled draw shape plus a crisp line outline.");
    const fill = drawNode(dense, style, {
      closed: true, fill: style.fill === "none" ? "solid" : style.fill,
      opacity: p.opacity * p.fillAlpha, strokeScale: 0.01, color: style.fillColor,
    });
    const lineStyle: Paint = { ...style, opacity: p.opacity * p.strokeAlpha, color: mapStrokeColor(p.stroke, ctx.strokes) };
    const outline = lineNode(simplified, lineStyle, true);
    return [node("group", {}, [fill, outline])];
  }
  if (style.fillVisible) {
    addEntry(ctx.approximations, "draw-fill", "Filled shapes without a native fill use tldraw's smoothed freehand fill; curved or sharp edges can differ from the SVG outline.");
    return [drawNode(dense, style, {
      closed: true, fill: style.fill === "none" ? "solid" : style.fill,
      opacity: p.opacity * p.fillAlpha, strokeScale: 0.01, color: style.fillColor,
    })];
  }
  return [lineNode(simplified, style, true)];
}

function closedShapeFromPrimitive(p: Primitive, ring: Point[], ctx: Ctx): ConvertedNode[] {
  const style = paintFor(p, ctx, "geo");
  noteApprox(p, ctx, style);
  const rect = fitRectangle(ring);
  if (rect && p.kind === "rect") {
    const minSide = Math.min(rect.w, rect.h);
    const rx = p.rect?.rx ?? 0, ry = p.rect?.ry ?? 0;
    if (Math.max(rx, ry) >= minSide / 2 - 0.5) {
      return paintGeoNodes("oval", rect, style, p, ctx);
    }
    if (Math.max(rx, ry) > 0.5) {
      addEntry(ctx.approximations, "rounded-corners", "Rounded rectangle corners were mapped to a square-corner tldraw rectangle.");
    }
    return paintGeoNodes("rect", rect, style, p, ctx);
  }
  const diamond = fitDiamond(ring);
  if (diamond) return paintGeoNodes("diamond", diamond, style, p, ctx);
  const triangle = fitTriangle(ring);
  if (triangle) return paintGeoNodes("triangle", triangle, style, p, ctx);
  if (rect) {
    if (p.kind === "path" && p.rect === undefined) {
      return paintGeoNodes("rect", rect, style, p, ctx);
    }
  }
  return closedFallback(p, ring, style, ctx);
}

function ellipseNode(p: Primitive, ctx: Ctx): ConvertedNode[] {
  const e = p.ellipse!;
  const style = paintFor(p, ctx, "geo");
  noteApprox(p, ctx, style);
  const m = matrixScale(p.matrix);
  if (m.skew > 0.01 || m.sx <= 0.0001 || m.sy <= 0.0001) {
    addEntry(ctx.approximations, "ellipse-transform", "A skewed circle/ellipse was mapped to an unskewed native ellipse.");
    const b = p.bbox;
    return paintGeoNodes("ellipse", { x: b.x, y: b.y, w: b.w, h: b.h, rotation: 0 }, style, p, ctx);
  }
  const center = applyMatrix(p.matrix, e.cx, e.cy);
  const w = 2 * Math.abs(e.rx) * m.sx, h = 2 * Math.abs(e.ry) * m.sy;
  const rotation = m.rotation;
  const x = center.x - (Math.cos(rotation) * w - Math.sin(rotation) * h) / 2;
  const y = center.y - (Math.sin(rotation) * w + Math.cos(rotation) * h) / 2;
  return paintGeoNodes("ellipse", { x, y, w, h, rotation }, style, p, ctx);
}

function rectNode(p: Primitive, ctx: Ctx): ConvertedNode[] {
  const r = p.rect!;
  const style = paintFor(p, ctx, "geo");
  noteApprox(p, ctx, style);
  const m = matrixScale(p.matrix);
  if (m.skew > 0.01 || m.sx <= 0.0001 || m.sy <= 0.0001) {
    addEntry(ctx.approximations, "rect-transform", "A skewed rectangle was mapped to its axis-aligned bounds.");
    const b = p.bbox;
    return paintGeoNodes("rect", { x: b.x, y: b.y, w: b.w, h: b.h, rotation: 0 }, style, p, ctx);
  }
  const origin = applyMatrix(p.matrix, r.x, r.y);
  const w = Math.abs(r.w) * m.sx, h = Math.abs(r.h) * m.sy;
  const rotation = m.rotation;
  const fit = { x: origin.x, y: origin.y, w, h, rotation };
  const minSide = Math.min(w, h);
  if (![r.x, r.y, r.w, r.h, r.rx, r.ry, w, h].every(Number.isFinite)) {
    return paintGeoNodes("rect", { x: p.bbox.x, y: p.bbox.y, w: p.bbox.w, h: p.bbox.h, rotation: 0 }, style, p, ctx);
  }
  const radius = Math.max(r.rx, r.ry);
  if (radius >= minSide / 2 - 0.5) return paintGeoNodes("oval", fit, style, p, ctx);
  if (radius > 3.5) {
    // Large rounded corners cannot be represented by a square geo shape
    // within tolerance; keep an exact outline and a dense fill instead.
    const ring = roundedRectRing(r, p.matrix);
    return closedFallback(p, ring, style, ctx);
  }
  if (radius > 0.5) {
    addEntry(ctx.approximations, "rounded-corners", "Rounded rectangle corners were mapped to a square-corner tldraw rectangle.");
  }
  return paintGeoNodes("rect", fit, style, p, ctx);
}

function roundedRectRing(r: RectData, m: Primitive["matrix"]): Point[] {
  const x = r.x, y = r.y, w = r.w, h = r.h;
  const rx = Math.min(Number.isFinite(r.rx) ? Math.abs(r.rx) : 0, Math.abs(w) / 2);
  const ry = Math.min(Number.isFinite(r.ry) ? Math.abs(r.ry) : 0, Math.abs(h) / 2);
  const pts: Point[] = [];
  const arc = (cx: number, cy: number, start: number, end: number) => {
    for (let i = 0; i <= 8; i++) {
      const a = start + ((end - start) * i) / 8;
      pts.push(applyMatrix(m, cx + Math.cos(a) * rx, cy + Math.sin(a) * ry));
    }
  };
  pts.push(applyMatrix(m, x + rx, y));
  pts.push(applyMatrix(m, x + w - rx, y));
  arc(x + w - rx, y + ry, -Math.PI / 2, 0);
  pts.push(applyMatrix(m, x + w, y + h - ry));
  arc(x + w - rx, y + h - ry, 0, Math.PI / 2);
  pts.push(applyMatrix(m, x + rx, y + h));
  arc(x + rx, y + h - ry, Math.PI / 2, Math.PI);
  pts.push(applyMatrix(m, x, y + ry));
  arc(x + rx, y + ry, Math.PI, (Math.PI * 3) / 2);
  pts.push(pts[0]!);
  return pts;
}

function classifyMarker(p: Primitive): { kind: "arrow" | "triangle" | "square" | "dot" | "diamond" | "bar"; tip: Point; filled: boolean } | null {
  if (p.ellipse) {
    const m = matrixScale(p.matrix);
    const c = applyMatrix(p.matrix, p.ellipse.cx, p.ellipse.cy);
    return { kind: "dot", tip: c, filled: p.fillAlpha > 0.001 };
  }
  const ring = p.subpaths[0];
  if (!ring || ring.length < 2) return null;
  const simplified = simplifyPolyline(ring, 0.4);
  const closed = isClosedRing(simplified);
  const pts = closed ? simplified.slice(0, -1) : simplified;
  if (closed && pts.length === 3) {
    // Any tri acts as a filled triangle marker; native triangle heads are
    // isosceles, so leave scalene ones explicit.
    const fit = fitTriangle(pts, 0.6);
    if (fit) return { kind: "triangle", tip: fit.apex, filled: p.fillAlpha > 0.001 };
    return null;
  }
  if (closed && pts.length === 4) {
    const d = fitDiamond(pts, 0.8);
    if (d) {
      const b = boundsOfPoints(pts);
      return { kind: "diamond", tip: { x: b.x + b.w / 2, y: b.y }, filled: p.fillAlpha > 0.001 };
    }
    if (fitRectangle(pts, 0.6)) {
      const b = boundsOfPoints(pts);
      return { kind: "square", tip: { x: b.x + b.w / 2, y: b.y }, filled: p.fillAlpha > 0.001 };
    }
  }
  if (!closed && pts.length >= 2) {
    if (pts.length === 2) {
      const b = boundsOfPoints(pts);
      if (b.w <= 2 || b.h <= 2) {
        const far = dist(pts[0]!, pts[1]!) > 0 ? pts[1]! : pts[0]!;
        return { kind: "bar", tip: far, filled: false };
      }
      return { kind: "arrow", tip: pts[pts.length - 1]!, filled: false };
    }
    return { kind: "arrow", tip: pts[pts.length - 1]!, filled: false };
  }
  return null;
}

function isClosedRing(points: Point[]): boolean {
  return points.length > 2 && dist(points[0]!, points[points.length - 1]!) <= Math.max(0.6, polylineLength(points) * 0.01);
}

function endpointForMarker(p: Primitive, marker: { kind: string; tip: Point }, routeStart: Point, routeEnd: Point): "start" | "end" {
  const c = marker.kind === "dot" ? marker.tip : boundsCenter(p.bbox);
  return dist(c, routeEnd) <= dist(c, routeStart) ? "end" : "start";
}

type EdgeOutcome = {
  nodes: ConvertedNode[];
  routeNodes: ConvertedNode[];
  routeBounds?: Bounds;
  markers: Map<Primitive, { role: "merged" | "converted" | "omitted"; nodes: ConvertedNode[]; note: string }>;
};

function nativeHeadFits(marker: Primitive, classified: { kind: string }, start: Point, end: Point, strokeWidth: number): boolean {
  const u = { x: end.x - start.x, y: end.y - start.y };
  const length = Math.hypot(u.x, u.y) || 1;
  const dir = { x: u.x / length, y: u.y / length };
  const perp = { x: -dir.y, y: dir.x };
  const onEnd = dist(boundsCenter(marker.bbox), end) <= dist(boundsCenter(marker.bbox), start);
  const anchor = onEnd ? end : start;
  const sign = onEnd ? 1 : -1;
  let along = 0, half = 0;
  for (const corner of [
    { x: marker.bbox.x, y: marker.bbox.y },
    { x: marker.bbox.x + marker.bbox.w, y: marker.bbox.y },
    { x: marker.bbox.x, y: marker.bbox.y + marker.bbox.h },
    { x: marker.bbox.x + marker.bbox.w, y: marker.bbox.y + marker.bbox.h },
  ]) {
    const dx = corner.x - anchor.x, dy = corner.y - anchor.y;
    along = Math.max(along, sign * (dx * dir.x + dy * dir.y));
    half = Math.max(half, Math.abs(dx * perp.x + dy * perp.y));
  }
  const headLength = clamp(length / 5, Math.max(0.1, strokeWidth), Math.max(0.1, strokeWidth * 3));
  const tan30 = Math.tan(Math.PI / 6);
  const expectedHalf = {
    arrow: headLength * tan30,
    triangle: headLength * tan30,
    square: headLength * 0.425,
    diamond: headLength * 0.53,
    dot: headLength * 0.45,
    bar: headLength * 0.5,
  }[classified.kind] ?? headLength * tan30;
  const expectedAlong = classified.kind === "bar" ? 0 : classified.kind === "dot" ? headLength * 0.45 : headLength;
  return Math.abs(along - expectedAlong) <= 3.5 && Math.abs(half - expectedHalf) <= 1.5;
}

function edgeNodes(route: Primitive, markers: Primitive[], ctx: Ctx): EdgeOutcome {
  const sub = route.subpaths[0];
  const outcome: EdgeOutcome = { nodes: [], routeNodes: [], markers: new Map() };
  if (!sub || sub.length < 2) {
    for (const marker of markers) {
      const nodes = markerNodes(marker, ctx);
      outcome.markers.set(marker, nodes.length
        ? { role: "converted", nodes, note: "Marker shape." }
        : { role: "omitted", nodes: [], note: "Marker had no drawable geometry." });
    }
    return outcome;
  }
  const style = paintFor(route, ctx, "arrow");
  noteApprox(route, ctx, style);
  const straight = isStraightRoute(sub);
  const arc = straight ? null : fitCircularArc(sub);
  const useArrow = (straight || (arc !== null && arc.deviation <= 1.0)) && route.subpaths.length === 1;
  const start = sub[0]!, end = sub[sub.length - 1]!;

  if (!useArrow) {
    const out: ConvertedNode[] = [];
    for (const s of route.subpaths) {
      const pts = simplifyPolyline(s, 0.12);
      if (pts.length >= 2) out.push(lineNode(pts, style, false));
    }
    outcome.routeNodes = [...out];
    outcome.routeBounds = route.bbox;
    for (const marker of markers) {
      const nodes = markerNodes(marker, ctx);
      if (nodes.length) out.push(...nodes);
      outcome.markers.set(marker, nodes.length
        ? { role: "converted", nodes, note: "Marker shape on a long route." }
        : { role: "omitted", nodes: [], note: "Marker had no drawable geometry." });
    }
    outcome.nodes = out.length > 1 ? [node("group", {}, out)] : out;
    return outcome;
  }

  const heads: Record<"start" | "end", { kind: string; filled: boolean; tip: Point } | null> = { start: null, end: null };
  const explicit: Primitive[] = [];
  for (const marker of markers) {
    const classified = classifyMarker(marker);
    if (!classified) { explicit.push(marker); continue; }
    const side = endpointForMarker(marker, classified, start, end);
    const endpoint = side === "end" ? end : start;
    const b = marker.bbox;
    // A cardinality dot/circle can sit along the route rather than at its end;
    // moving the arrow endpoint to it would truncate the displayed route.
    const straddlesEndpoint =
      endpoint.x >= b.x - 1.5 && endpoint.x <= b.x + b.w + 1.5 &&
      endpoint.y >= b.y - 1.5 && endpoint.y <= b.y + b.h + 1.5;
    const markerFill = mapFill(marker.fill, marker.fillAlpha, ctx.fills, style.color);
    if (!straddlesEndpoint || markerFill.fill !== "none" && markerFill.color !== style.color ||
      !nativeHeadFits(marker, classified, start, end, renderedStrokeWidth("arrow", style.scale))) {
      explicit.push(marker);
      continue;
    }
    if (heads[side]) { explicit.push(marker); continue; }
    heads[side] = classified;
    outcome.markers.set(marker, { role: "merged", nodes: [], note: "Marker folded into a native arrowhead." });
    addEntry(ctx.merges, "marker-arrowhead", "Edge markers were folded into native tldraw arrowheads.");
  }

  const arrowStart = heads.start ? heads.start.tip : start;
  const arrowEnd = heads.end ? heads.end.tip : end;
  const filled = [heads.start, heads.end].some((h) => h?.filled);
  if (style.scale > 0.02) style.onStroke?.("arrow", style.scale);
  const arrow = node("arrow", {
    x: 0, y: 0,
    start: { x: arrowStart.x, y: arrowStart.y },
    end: { x: arrowEnd.x, y: arrowEnd.y },
    kind: "arc",
    bend: arc ? arc.bend : 0,
    color: style.color,
    // ShapeFill's full-strength tone; "solid"/"semi" are pale in tldraw.
    fill: filled ? "fill" : "none",
    dash: style.dash,
    size: "s",
    // Keep the edge stroke identical to line output; markers that cannot fit
    // at this stroke width become explicit shapes instead of fattening the edge.
    scale: style.scale,
    arrowheadStart: heads.start ? heads.start.kind : "none",
    arrowheadEnd: heads.end ? heads.end.kind : "none",
    opacity: style.opacity,
    font: "sans",
  });
  for (const marker of markers) {
    const merged = outcome.markers.get(marker);
    if (merged?.role === "merged") merged.nodes = [arrow];
  }
  if (heads.start || heads.end) ctx.nativeHeads += (heads.start ? 1 : 0) + (heads.end ? 1 : 0);
  outcome.routeNodes = [arrow];
  const mergedBounds = markers
    .filter((m) => outcome.markers.get(m)?.role === "merged")
    .map((m) => m.bbox);
  outcome.routeBounds = unionBounds([route.bbox, ...mergedBounds]) ?? route.bbox;
  const extras: ConvertedNode[] = [];
  for (const marker of explicit) {
    const nodes = markerNodes(marker, ctx);
    if (nodes.length) extras.push(...nodes);
    outcome.markers.set(marker, nodes.length
      ? { role: "converted", nodes, note: "Marker shape grouped with the edge route." }
      : { role: "omitted", nodes: [], note: "Marker had no drawable geometry." });
  }
  outcome.nodes = extras.length ? [node("group", {}, [arrow, ...extras])] : [arrow];
  return outcome;
}

function markerNodes(p: Primitive, ctx: Ctx): ConvertedNode[] {
  if (p.ellipse) {
    const nodes = ellipseNode(p, ctx);
    return nodes;
  }
  const out: ConvertedNode[] = [];
  const style = paintFor(p, ctx, "geo");
  noteApprox(p, ctx, style);
  for (const sub of p.subpaths) {
    if (sub.length < 2) continue;
    const closed = isClosedRing(sub);
    if (closed) {
      const triangle = fitTriangle(sub, 0.8);
      if (triangle) { out.push(...paintGeoNodes("triangle", triangle, style, p, ctx)); continue; }
      out.push(...closedFallback(p, sub, style, ctx));
    } else {
      const pts = simplifyPolyline(sub, 0.12);
      if (pts.length >= 2) out.push(lineNode(pts, style, false));
    }
  }
  return out;
}

function primitiveNodes(p: Primitive, ctx: Ctx): ConvertedNode[] {
  if (p.kind === "text") {
    const built = textNode(p, ctx);
    return built ? [built.node] : [];
  }
  if (p.kind === "image" || p.kind === "use" || p.kind === "other") {
    addEntry(ctx.omissions, p.kind, p.kind === "image"
      ? "Embedded SVG images have no native shape equivalent and were omitted."
      : "Unsupported SVG elements were omitted.");
    return [];
  }
  if (p.rect) return rectNode(p, ctx);
  if (p.ellipse) return ellipseNode(p, ctx);
  const out: ConvertedNode[] = [];
  for (const sub of p.subpaths) {
    if (sub.length < 2) continue;
    const closed = p.kind === "polygon" || isClosedRing(sub);
    if (closed) out.push(...closedShapeFromPrimitive(p, sub, ctx));
    else {
      const style = paintFor(p, ctx, "line");
      noteApprox(p, ctx, style);
      const pts = simplifyPolyline(sub, 0.12);
      if (pts.length >= 2) out.push(lineNode(pts, style, false));
    }
  }
  if (out.length > 1) return [node("group", {}, out)];
  return out;
}

function convertList(nodes: SvgTreeNode[], ctx: Ctx): ConvertedNode[] {
  const out: ConvertedNode[] = [];
  for (const entry of nodes) {
    if (entry.kind === "primitive") {
      const before = ctx.mappings.length;
      const prim = entry.primitive;
      let converted: ConvertedNode[];
      if (prim.kind === "image" || prim.kind === "use" || prim.kind === "other") {
        converted = [];
      } else if (prim.kind === "text") {
        converted = primitiveNodes(prim, ctx);
      } else {
        converted = primitiveNodes(prim, ctx);
      }
      if (!ctx.mappings.slice(before).some((m) => m.primitive === prim)) {
        if (!converted.length) {
          ctx.mappings.push({ primitive: prim, role: "omitted", nodes: [], note: "Omitted with no native equivalent." });
        } else {
          const targetNodes = prim.kind === "text"
            ? converted.flatMap((n) => n.tag === "group" ? (n.children ?? []) : [n]).filter((n) => n.tag === "text")
            : undefined;
          ctx.mappings.push({
            primitive: prim, role: "converted", nodes: converted,
            ...(targetNodes?.length ? { targetNodes } : {}),
            note: "Converted to native shapes.",
          });
        }
      }
      out.push(...converted);
      continue;
    }
    const isEdge = entry.classes.includes("pele-edge");
    if (isEdge) {
      const prims = flattenPrimitives(entry.children);
      const route = prims.find((p) => !p.marker && p.kind !== "text" && p.kind !== "image" && p.kind !== "use");
      const markers = prims.filter((p) => p !== route);
      if (route) {
        const outcome = edgeNodes(route, markers, ctx);
        ctx.mappings.push({ primitive: route, role: outcome.routeNodes.length ? "converted" : "omitted", nodes: outcome.routeNodes, note: "Edge route.", bounds: outcome.routeBounds });
        for (const marker of markers) {
          const result = outcome.markers.get(marker) ?? { role: "omitted" as const, nodes: [], note: "Marker had no drawable geometry." };
          ctx.mappings.push({ primitive: marker, role: result.role, nodes: result.nodes, note: result.note });
        }
        out.push(...outcome.nodes);
        continue;
      }
    }
    if (entry.classes.includes("pele-edge-label")) ctx.hasEdgeLabels = true;
    const children = convertList(entry.children, ctx);
    if (children.length >= 2) out.push(node("group", {}, children));
    else out.push(...children);
  }
  return out;
}

function flattenPrimitives(nodes: SvgTreeNode[]): Primitive[] {
  const out: Primitive[] = [];
  for (const n of nodes) {
    if (n.kind === "primitive") out.push(n.primitive);
    else out.push(...flattenPrimitives(n.children));
  }
  return out;
}

function walkAssignPaths(nodes: ConvertedNode[], prefix: string, paths: Map<ConvertedNode, string>, stats: { groups: number; nodes: number; depth: number }, depth: number) {
  nodes.forEach((n, i) => {
    const path = prefix ? `${prefix}/${i}` : String(i);
    paths.set(n, path);
    stats.nodes++;
    stats.depth = Math.max(stats.depth, depth);
    if (n.tag === "group") {
      stats.groups++;
      if (!n.children || n.children.length < 2) throw new ConversionError("unsupported", `Conversion produced a group with fewer than two children at ${path}.`);
      if (n.children.length > MAX_NODES) throw new ConversionError("unsupported", "Conversion produced an oversized group.");
      walkAssignPaths(n.children, path, paths, stats, depth + 1);
    } else if (n.children?.length) {
      throw new ConversionError("unsupported", `Native ${n.tag} shapes cannot contain children.`);
    }
  });
}

function validateRecords(editor: Editor, children: ConvertedNode[]): string | undefined {
  let seq = 0;
  const visit = (list: ConvertedNode[], parentId: string): string | undefined => {
    for (const child of list) {
      const id = `shape:solidraw-convert-${seq++}`;
      const raw: SolidrawNode = {
        type: child.tag,
        props: { ...child.props, "data-solidraw-loc": "0:0" },
        children: [],
        parent: null,
      };
      const entry: PlanEntry = {
        key: `convert#${seq}`, sourceId: `convert-${seq}`, file: "convert",
        node: raw, parentKey: null, siblingIndex: 0,
      };
      let record: Record<string, unknown>;
      try {
        record = shapeRecord(entry, parentId as never) as unknown as Record<string, unknown>;
      } catch (e) {
        return `Native ${child.tag} props were rejected by the renderer mapping: ${e instanceof Error ? e.message : String(e)}`;
      }
      const full = {
        typeName: "shape", id, type: record.type, x: record.x, y: record.y,
        rotation: record.rotation, index: "a1", parentId, props: record.props, meta: record.meta,
        opacity: record.opacity, isLocked: record.isLocked,
      };
      try {
        editor.store.schema.validateRecord(editor.store, full as never, "createRecord", null);
      } catch (e) {
        return `Native ${child.tag} shape failed tldraw's store validation: ${e instanceof Error ? e.message : String(e)}`;
      }
      if (child.children?.length) {
        const err = visit(child.children, id);
        if (err) return err;
      }
    }
    return undefined;
  };
  return visit(children, "page:page");
}

function countNodes(children: ConvertedNode[]): number {
  let n = 1; // outer group created by T2
  const walk = (list: ConvertedNode[]) => {
    for (const child of list) {
      n++;
      if (child.children) walk(child.children);
    }
  };
  walk(children);
  return n;
}

function jsxBytes(children: ConvertedNode[]): number {
  const serialize = (node: ConvertedNode): string =>
    `<${node.tag} ${Object.keys(node.props).length} ${node.children?.length ?? 0} ${node.text?.length ?? 0}>${(node.children ?? []).map(serialize).join("")}</${node.tag}>`;
  return new TextEncoder().encode(children.map(serialize).join("")).length +
    new TextEncoder().encode(JSON.stringify(children)).length;
}

function predictedBoundsOf(nodeValue: ConvertedNode): Bounds {
  switch (nodeValue.tag) {
    case "rect":
    case "oval": {
      const p = nodeValue.props as { x: number; y: number; w: number; h: number; rotation?: number };
      const rot = ((p.rotation ?? 0) * Math.PI) / 180;
      const b = rotatedRectBounds(p.w, p.h, rot);
      return { x: p.x + b.x, y: p.y + b.y, w: b.w, h: b.h };
    }
    case "diamond":
    case "triangle": {
      const p = nodeValue.props as { x: number; y: number; w: number; h: number; rotation?: number };
      const rot = ((p.rotation ?? 0) * Math.PI) / 180;
      const local = nodeValue.tag === "triangle"
        ? [{ x: p.w / 2, y: 0 }, { x: 0, y: p.h }, { x: p.w, y: p.h }]
        : [{ x: p.w / 2, y: 0 }, { x: p.w, y: p.h / 2 }, { x: p.w / 2, y: p.h }, { x: 0, y: p.h / 2 }];
      const c = Math.cos(rot), sn = Math.sin(rot);
      const pts = local.map((q) => ({ x: p.x + q.x * c - q.y * sn, y: p.y + q.x * sn + q.y * c }));
      return boundsOfPoints(pts);
    }
    case "ellipse": {
      const p = nodeValue.props as { x: number; y: number; w: number; h: number; rotation?: number };
      const rot = ((p.rotation ?? 0) * Math.PI) / 180;
      const r = rotatedEllipseBounds(p.w, p.h, rot);
      const c = { x: p.x + (Math.cos(rot) * p.w - Math.sin(rot) * p.h) / 2, y: p.y + (Math.sin(rot) * p.w + Math.cos(rot) * p.h) / 2 };
      return { x: c.x - r.w / 2, y: c.y - r.h / 2, w: r.w, h: r.h };
    }
    case "line": {
      const p = nodeValue.props as { points: Point[] };
      return boundsOfPoints(p.points.map((q) => ({ x: q.x, y: q.y })));
    }
    case "draw": {
      const p = nodeValue.props as { segments: Array<{ points: Point[] }> };
      return boundsOfPoints(p.segments.flatMap((s) => s.points.map((q) => ({ x: q.x, y: q.y }))));
    }
    case "arrow": {
      const p = nodeValue.props as { start: Point; end: Point; bend: number; arrowheadStart?: string; arrowheadEnd?: string; scale?: number };
      const points = [p.start, p.end];
      if (p.bend) {
        const u = { x: p.end.x - p.start.x, y: p.end.y - p.start.y };
        const l = Math.hypot(u.x, u.y) || 1;
        const mid = { x: (p.start.x + p.end.x) / 2 + (u.y / l) * p.bend, y: (p.start.y + p.end.y) / 2 - (u.x / l) * p.bend };
        points.splice(1, 0, mid);
      }
      const length = Math.hypot(p.end.x - p.start.x, p.end.y - p.start.y);
      const headLength = clamp(length / 5, 2, 6);
      const halfWidth = headLength * Math.tan(Math.PI / 6);
      const u = { x: p.end.x - p.start.x, y: p.end.y - p.start.y };
      const l = Math.hypot(u.x, u.y) || 1;
      const perp = { x: -u.y / l, y: u.x / l };
      for (const [head, tip] of [[p.arrowheadStart, p.start], [p.arrowheadEnd, p.end]] as const) {
        if (!head || head === "none") continue;
        points.push({ x: tip.x + perp.x * halfWidth, y: tip.y + perp.y * halfWidth });
        points.push({ x: tip.x - perp.x * halfWidth, y: tip.y - perp.y * halfWidth });
      }
      return boundsOfPoints(points);
    }
    case "text": {
      const p = nodeValue.props as { x: number; y: number; w: number; h?: number; rotation?: number; scale: number };
      const h = TEXT_BASE_SIZE * TEXT_LINE_HEIGHT * p.scale;
      const rot = ((p.rotation ?? 0) * Math.PI) / 180;
      const b = rotatedRectBounds(p.w * p.scale, h, rot);
      return { x: p.x + b.x, y: p.y + b.y, w: b.w, h: b.h };
    }
    case "group": {
      const union = unionBounds((nodeValue.children ?? []).map(predictedBoundsOf));
      return union ?? { x: 0, y: 0, w: 0, h: 0 };
    }
    default:
      return { x: 0, y: 0, w: 0, h: 0 };
  }
}

export type MapResult = { children: ConvertedNode[]; report: ConversionReport };

export function mapPrimitives(
  editor: Editor,
  tree: SvgTreeNode[],
  meta: { source: string; type: string; width: number; height: number; isDarkMode: boolean; textRuns: number },
): MapResult {
  const { fills, strokes } = paletteFor(meta.isDarkMode);
  const ctx: Ctx = {
    editor, fills, strokes,
    mappings: [],
    approximations: new Map(),
    omissions: new Map(),
    merges: new Map(),
    hasEdgeLabels: false,
    nativeHeads: 0,
    strokeWidths: new Map(),
  };
  let children = convertList(tree, ctx);
  // T2 needs at least two top-level nodes. Hoist single groups repeatedly; a
  // lone primitive cannot become a group.
  while (children.length === 1 && children[0]!.tag === "group") children = children[0]!.children ?? [];
  if (!children.length) throw new ConversionError("empty", "This diagram contains no painted shapes to convert.");

  // Attach text-mapping details (the primitive loop already recorded the nodes).
  const paths = new Map<ConvertedNode, string>();
  const stats = { groups: 0, nodes: 0, depth: 0 };
  walkAssignPaths(children, "", paths, stats, 1);
  if (stats.nodes + 1 > MAX_NODES) {
    throw new ConversionError("unsupported", `This diagram needs ${stats.nodes + 1} shapes, above the 5,000-shape conversion limit.`);
  }
  if (stats.depth + 1 > MAX_DEPTH) {
    throw new ConversionError("unsupported", "This diagram's group nesting exceeds the depth-64 conversion limit.");
  }
  if (jsxBytes(children) > MAX_BYTES) {
    throw new ConversionError("unsupported", "The converted shapes exceed the 1 MiB conversion size limit.");
  }

  const validation = validateRecords(editor, children);
  if (validation) throw new ConversionError("unsupported", validation);

  // Resolve the source→output ledger and predicted bounds.
  const mapping: ConversionMapping[] = [];
  for (const rec of ctx.mappings) {
    const mappedNodes = rec.targetNodes ?? rec.nodes;
    const targetPaths = [...new Set(mappedNodes.map((n) => paths.get(n)).filter((p): p is string => !!p))];
    if (rec.role === "converted" && !targetPaths.length) {
      throw new ConversionError("unsupported", `A painted ${rec.primitive.tag} element was neither converted nor reported.`);
    }
    let error = 0;
    if (rec.role === "converted" && rec.primitive.kind !== "text" && rec.nodes.length) {
      const targetBounds = rec.nodes.map(predictedBoundsOf);
      const union = unionBounds(targetBounds);
      if (union) error = Math.round(boundsError(union, rec.bounds ?? rec.primitive.bbox) * 100) / 100;
    }
    mapping.push({
      sourceIndex: rec.primitive.index,
      source: {
        tag: rec.primitive.tag,
        className: rec.primitive.className,
        dataId: rec.primitive.dataId,
        bbox: [rec.primitive.bbox.x, rec.primitive.bbox.y, rec.primitive.bbox.w, rec.primitive.bbox.h],
      },
      targetPaths,
      role: rec.role,
      note: rec.note,
      boundsError: error,
    });
  }
  const converted = mapping.filter((m) => m.role === "converted").length;
  const merged = mapping.filter((m) => m.role === "merged").length;
  const omitted = mapping.filter((m) => m.role === "omitted").length;
  if (converted + merged + omitted !== ctx.mappings.length) {
    throw new ConversionError("unsupported", "Internal accounting failed: not every painted primitive was classified.");
  }
  const painted = converted + merged + omitted;
  const maxBoundsError = mapping.reduce((n, m) => Math.max(n, m.boundsError), 0);

  if (ctx.hasEdgeLabels) {
    addEntry(ctx.approximations, "edge-label-stacking", "Edge labels are separate from their edges to preserve Pele's paint order; moving an edge does not move its label.");
  }
  if (ctx.nativeHeads) {
    addEntry(ctx.approximations, "native-arrowheads", "Native tldraw arrowheads follow their stroke width and route length, so their exact size differs from Pele markers.");
  }
  const notes = [
    "Colours, fonts and stroke widths are approximated with the nearest tldraw palette and style values.",
    "Connectors are not attached to nodes; moving a node will not move an arrow. Drag an arrow end onto a shape to bind it and hand routing to tldraw.",
    "Long routes are lines with separate arrowhead shapes; they keep the frozen route until edited.",
    "Labels are separate text shapes. They are grouped with their node or edge-label background where the SVG groups them.",
    "The replacement group's bounds are the union of its content, so they are smaller than the diagram picture's padded viewport.",
  ];
  const report: ConversionReport = {
    version: 1,
    diagramType: meta.type,
    width: round2(meta.width),
    height: round2(meta.height),
    painted,
    converted,
    merged,
    omitted,
    textRuns: meta.textRuns,
    groups: stats.groups,
    shapes: countNodes(children),
    strokes: [...ctx.strokeWidths.values()].sort((a, b) => a.kind.localeCompare(b.kind) || a.sourceWidth - b.sourceWidth),
    approximations: [...ctx.approximations.values()],
    omissions: [...ctx.omissions.values()],
    merges: [...ctx.merges.values()],
    notes,
    mapping,
    maxBoundsError: round2(maxBoundsError),
  };
  return { children, report };
}
