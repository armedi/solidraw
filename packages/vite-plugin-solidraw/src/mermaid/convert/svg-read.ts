/**
 * Read the exact displayed Pele SVG into geometry + resolved paint. The SVG is
 * mounted off-screen in the live document (never re-rendered) so computed
 * styles, theme CSS variables, fonts and path lengths are the ones on canvas.
 */
import type { Bounds, Point } from "./geometry.ts";
import { boundsOfPoints, clamp, round2 } from "./geometry.ts";
import { parseCssColor, type Rgba } from "./color.ts";

const PAINT_TAGS = new Set(["path", "rect", "circle", "ellipse", "polygon", "polyline", "line", "text"]);
const OMIT_TAGS = new Set(["image", "use", "foreignObject", "symbol", "marker"]);
const SKIP_TAGS = new Set(["defs", "title", "desc", "style", "metadata", "clipPath", "mask", "pattern", "linearGradient", "radialGradient", "filter"]);
const SEMANTIC_CLASSES = new Set([
  "pele-node", "pele-edge", "pele-edge-label", "pele-cluster", "pele-note",
  "pele-branch", "pele-face", "pele-commit-label",
]);

export type SvgPrimitiveKind = "rect" | "circle" | "ellipse" | "polygon" | "path" | "polyline" | "line" | "text" | "image" | "use" | "other";

export type TextRun = {
  text: string;
  bold: boolean;
  italic: boolean;
  fill: Rgba | null;
  /** Root-space box of this text node, used when a label needs one shape per colour run. */
  box?: Bounds;
};

export type TextData = {
  content: string;
  runs: TextRun[];
  anchor: string;
  fontSize: number;
  fontWeight: number;
  fontStyle: string;
  /** Root-space glyph-box centre, rotation and scale from the element CTM. */
  center: Point;
  rotation: number;
  scaleX: number;
  scaleY: number;
  bbox: Bounds;
};
export type RectData = { x: number; y: number; w: number; h: number; rx: number; ry: number };
export type EllipseData = { cx: number; cy: number; rx: number; ry: number };

export type Primitive = {
  index: number;
  tag: string;
  kind: SvgPrimitiveKind;
  className: string;
  dataId: string | null;
  inEdge: boolean;
  marker: boolean;
  /** Ancestor + own reference features that cannot be reproduced natively. */
  effects: { clip: boolean; mask: boolean; filter: boolean; link: boolean };
  fillRaw: string;
  strokeRaw: string;
  fill: Rgba | null;
  stroke: Rgba | null;
  /** fill/stroke alpha after multiplying fill-opacity / stroke-opacity. */
  fillAlpha: number;
  strokeAlpha: number;
  /** Product of element + SVG-internal ancestor `opacity`. */
  opacity: number;
  /** Effective stroke width in root user units (CTM scale applied). */
  strokeWidth: number;
  dash: string;
  gradient: boolean;
  /** Element → root SVG user space (translate/scale/rotate). */
  matrix: { a: number; b: number; c: number; d: number; e: number; f: number };
  /** Geometry in root (diagram-local) coordinates. */
  bbox: Bounds;
  rect?: RectData;
  ellipse?: EllipseData;
  /** One entry per subpath (paths) or a single outline (polygons/lines). */
  subpaths: Point[][];
  closed: boolean;
  text?: TextData;
};

export type SvgTreeNode =
  | { kind: "group"; classes: string[]; dataId: string | null; children: SvgTreeNode[] }
  | { kind: "primitive"; primitive: Primitive };

type Context = { inEdge: boolean; effects: Primitive["effects"] };

function parseNumber(value: string | null | undefined, fallback = 0): number {
  if (value == null || value === "") return fallback;
  const n = Number.parseFloat(value);
  return Number.isFinite(n) ? n : fallback;
}

function parseStylePx(value: string | null | undefined, fallback = 0): number {
  return parseNumber(value?.replace(/px$/i, ""), fallback);
}

function transformPoint(m: DOMMatrix, p: Point): Point {
  const out = new DOMPoint(p.x, p.y).matrixTransform(m);
  return { x: out.x, y: out.y };
}

function rootMatrix(el: Element, root: SVGSVGElement): DOMMatrix | null {
  const a = (el as SVGGraphicsElement).getScreenCTM?.();
  const b = root.getScreenCTM?.();
  if (!a || !b) return null;
  return b.inverse().multiply(a);
}

function cumulativeOpacity(el: Element, root: Element): number {
  let opacity = 1;
  let node: Element | null = el;
  while (node && node !== root.parentElement) {
    const value = Number.parseFloat(getComputedStyle(node).opacity || "1");
    if (Number.isFinite(value)) opacity *= value;
    if (node === root) break;
    node = node.parentElement;
  }
  return opacity;
}

function hiddenByAncestor(el: Element, root: Element): boolean {
  let node: Element | null = el;
  while (node) {
    if (node !== el) {
      const cs = getComputedStyle(node);
      if (cs.display === "none") return true;
    }
    if (node === root) break;
    node = node.parentElement;
  }
  const cs = getComputedStyle(el);
  return cs.display === "none" || cs.visibility === "hidden" || cs.visibility === "collapse";
}

/** Average the stops of a referenced SVG gradient into one opaque-ish colour. */
function gradientColor(el: Element, raw: string): Rgba | null {
  const m = raw.trim().match(/url\(\s*["']?#([^)"']+)["']?\s*\)/);
  if (!m) return null;
  const id = m[1]!;
  const host = (el as SVGElement).ownerSVGElement ?? el;
  const def = (host.ownerDocument ?? document).getElementById(id) ?? (host as ParentNode).querySelector?.(`#${CSS.escape(id)}`);
  if (!def || !("querySelectorAll" in def)) return null;
  const stops = [...def.querySelectorAll("stop")];
  if (!stops.length) return null;
  let r = 0, g = 0, b = 0, weight = 0, alpha = 0;
  for (const stop of stops) {
    const cs = getComputedStyle(stop);
    const c = parseCssColor(cs.stopColor || stop.getAttribute("stop-color"));
    if (!c) continue;
    const a = c.a * parseAlpha(cs.stopOpacity || stop.getAttribute("stop-opacity"));
    r += c.r * a; g += c.g * a; b += c.b * a; alpha += a; weight += 1;
  }
  if (!weight || alpha <= 0) return null;
  return { r: r / weight, g: g / weight, b: b / weight, a: alpha / weight };
}

function parseAlpha(value: string | null | undefined): number {
  if (value == null || value === "") return 1;
  const n = Number.parseFloat(value);
  return Number.isFinite(n) ? clamp(n, 0, 1) : 1;
}

function resolvePaint(el: Element, raw: string): { color: Rgba | null; gradient: boolean } {
  if (raw.trim().startsWith("url(")) {
    const color = gradientColor(el, raw);
    if (color) return { color, gradient: true };
    // SVG allows `url(#gradient) <fallback-colour>`; use the fallback if the
    // gradient definition cannot be resolved.
    const fallback = raw.replace(/^url\([^)]*\)\s*/, "");
    return { color: parseCssColor(fallback), gradient: true };
  }
  return { color: parseCssColor(raw), gradient: false };
}

function attrPoints(value: string | null): Point[] {
  if (!value) return [];
  const numbers = value.match(/-?(?:\d+\.?\d*|\.\d+)(?:e[-+]?\d+)?/gi)?.map(Number) ?? [];
  const out: Point[] = [];
  for (let i = 0; i + 1 < numbers.length; i += 2) out.push({ x: numbers[i]!, y: numbers[i + 1]! });
  return out;
}

/** Sample one path element into root-space subpaths, splitting at `M` jumps. */
function samplePath(el: SVGPathElement, m: DOMMatrix): Point[][] {
  let total = 0;
  try { total = el.getTotalLength(); } catch { return []; }
  if (!Number.isFinite(total) || total <= 0.001) return [];
  // Fine sampling keeps each `M` subpath endpoint within a fraction of a px;
  // `getPointAtLength` does not expose exact subpath boundaries.
  const step = clamp(total / 4000, 0.25, 0.5);
  const gap = Math.max(1.5, step * 3);
  const count = Math.max(2, Math.ceil(total / step));
  const subpaths: Point[][] = [];
  let current: Point[] = [];
  let last: Point | null = null;
  for (let i = 0; i <= count; i++) {
    const at = Math.min(total, (i / count) * total);
    let local: Point;
    try {
      const p = el.getPointAtLength(at);
      local = transformPoint(m, { x: p.x, y: p.y });
    } catch { continue; }
    if (last && Math.hypot(local.x - last.x, local.y - last.y) > gap) {
      if (current.length >= 2) subpaths.push(current);
      current = [];
    }
    current.push(local);
    last = local;
  }
  if (current.length) subpaths.push(current);
  return subpaths.filter((s) => s.length >= 2);
}

function isClosedSubpath(points: Point[], step = 1): boolean {
  if (points.length < 3) return false;
  const a = points[0]!, b = points[points.length - 1]!;
  return Math.hypot(a.x - b.x, a.y - b.y) <= Math.max(1, step * 1.5);
}

function rangeBox(node: Node, root: SVGSVGElement): Bounds | undefined {
  const range = document.createRange();
  range.selectNodeContents(node);
  const rects = [...range.getClientRects()].filter((r) => r.width > 0.01 || r.height > 0.01);
  if (!rects.length) return undefined;
  const ctm = root.getScreenCTM();
  if (!ctm) return undefined;
  const inv = ctm.inverse();
  const corners: Point[] = [];
  for (const r of rects) {
    for (const [x, y] of [[r.left, r.top], [r.right, r.top], [r.left, r.bottom], [r.right, r.bottom]]) {
      const p = new DOMPoint(x!, y!).matrixTransform(inv);
      corners.push({ x: p.x, y: p.y });
    }
  }
  const b = boundsOfPoints(corners);
  return { x: round2(b.x), y: round2(b.y), w: round2(b.w), h: round2(b.h) };
}

function readText(el: SVGTextElement, m: DOMMatrix, root: SVGSVGElement): TextData | null {
  const content = el.textContent ?? "";
  if (!content.trim()) return null;
  const runs: TextRun[] = [];
  const walk = (node: Node, inherited: { bold: boolean; italic: boolean; fill: Rgba | null }) => {
    if (node.nodeType === Node.TEXT_NODE) {
      const text = node.textContent ?? "";
      if (text) runs.push({
        text, bold: inherited.bold, italic: inherited.italic, fill: inherited.fill,
        box: rangeBox(node, root),
      });
      return;
    }
    if (node.nodeType !== Node.ELEMENT_NODE) return;
    const child = node as Element;
    if (child.tagName.toLowerCase() === "tspan") {
      const cs = getComputedStyle(child);
      const weight = Number.parseInt(cs.fontWeight, 10);
      const fill = parseCssColor(cs.fill);
      const next = {
        bold: Number.isFinite(weight) ? weight >= 600 : inherited.bold,
        italic: cs.fontStyle === "italic" || cs.fontStyle === "oblique" ? true : inherited.italic,
        fill: fill ?? inherited.fill,
      };
      for (const nested of child.childNodes) walk(nested, next);
    } else {
      for (const nested of child.childNodes) walk(nested, inherited);
    }
  };
  const textStyle = getComputedStyle(el);
  const weight = Number.parseInt(textStyle.fontWeight, 10);
  const initial = {
    bold: Number.isFinite(weight) ? weight >= 600 : false,
    italic: textStyle.fontStyle === "italic" || textStyle.fontStyle === "oblique",
    fill: parseCssColor(textStyle.fill),
  };
  for (const childNode of el.childNodes) walk(childNode, initial);
  // Whitespace-only formatting nodes are not runs.
  const meaningful = runs.filter((r) => r.text.trim().length > 0 || r.text.trim() === "" && r.text.length === 0);
  if (!meaningful.length) return null;
  const bbox = (el as SVGGraphicsElement).getBBox();
  const center = transformPoint(m, { x: bbox.x + bbox.width / 2, y: bbox.y + bbox.height / 2 });
  const bboxWorld = boundsOfPoints([
    transformPoint(m, { x: bbox.x, y: bbox.y }),
    transformPoint(m, { x: bbox.x + bbox.width, y: bbox.y }),
    transformPoint(m, { x: bbox.x, y: bbox.y + bbox.height }),
    transformPoint(m, { x: bbox.x + bbox.width, y: bbox.y + bbox.height }),
  ]);
  return {
    content,
    runs: meaningful,
    anchor: textStyle.textAnchor || "start",
    fontSize: parseStylePx(textStyle.fontSize, 16),
    fontWeight: Number.isFinite(weight) ? weight : 400,
    fontStyle: textStyle.fontStyle || "normal",
    center,
    rotation: Math.atan2(m.b, m.a),
    scaleX: Math.hypot(m.a, m.b),
    scaleY: Math.hypot(m.c, m.d),
    bbox: bboxWorld,
  };
}

function readPrimitive(el: Element, root: SVGSVGElement, index: number, ctx: Context): Primitive | null {
  if (hiddenByAncestor(el, root)) return null;
  const tag = el.tagName.toLowerCase();
  const kind: SvgPrimitiveKind = (["rect", "circle", "ellipse", "polygon", "path", "polyline", "line", "text", "image", "use"] as const).includes(tag as never)
    ? (tag as SvgPrimitiveKind)
    : "other";
  const m = rootMatrix(el, root);
  if (!m) return null;
  const cs = getComputedStyle(el);
  const opacity = cumulativeOpacity(el, root);
  const fillRaw = cs.fill || "none";
  const strokeRaw = cs.stroke || "none";
  const fillResolved = resolvePaint(el, fillRaw);
  const strokeResolved = resolvePaint(el, strokeRaw);
  const fillOpacity = parseAlpha(cs.fillOpacity);
  const strokeOpacity = parseAlpha(cs.strokeOpacity);
  const fill = fillResolved.color ? { ...fillResolved.color, a: fillResolved.color.a * fillOpacity } : null;
  const stroke = strokeResolved.color ? { ...strokeResolved.color, a: strokeResolved.color.a * strokeOpacity } : null;
  const scale = Math.max(0.0001, Math.hypot(m.a, m.b));
  const rawStrokeWidth = parseStylePx(cs.strokeWidth, 1);
  const strokeWidth = stroke && stroke.a > 0.001 ? rawStrokeWidth * scale : 0;
  const classes = (el.getAttribute("class") ?? "").split(/\s+/).filter(Boolean);
  const effects = {
    clip: ctx.effects.clip || !!el.getAttribute("clip-path") || !!cs.clipPath && cs.clipPath !== "none",
    mask: ctx.effects.mask || !!el.getAttribute("mask") || (!!cs.mask && cs.mask !== "none"),
    filter: ctx.effects.filter || !!el.getAttribute("filter") || (!!cs.filter && cs.filter !== "none"),
    link: ctx.effects.link || tag === "a",
  };
  const bboxRaw = (el as SVGGraphicsElement).getBBox();
  const corners = [
    transformPoint(m, { x: bboxRaw.x, y: bboxRaw.y }),
    transformPoint(m, { x: bboxRaw.x + bboxRaw.width, y: bboxRaw.y }),
    transformPoint(m, { x: bboxRaw.x, y: bboxRaw.y + bboxRaw.height }),
    transformPoint(m, { x: bboxRaw.x + bboxRaw.width, y: bboxRaw.y + bboxRaw.height }),
  ];
  const bbox = boundsOfPoints(corners);

  const primitive: Primitive = {
    index,
    tag,
    kind,
    className: classes.join(" "),
    dataId: el.getAttribute("data-id"),
    inEdge: ctx.inEdge,
    marker: classes.includes("pele-marker"),
    effects,
    fillRaw,
    strokeRaw,
    fill,
    stroke,
    fillAlpha: fill?.a ?? 0,
    strokeAlpha: stroke?.a ?? 0,
    opacity,
    strokeWidth,
    dash: cs.strokeDasharray || "none",
    gradient: fillResolved.gradient || strokeResolved.gradient,
    matrix: { a: m.a, b: m.b, c: m.c, d: m.d, e: m.e, f: m.f },
    bbox: { x: round2(bbox.x), y: round2(bbox.y), w: round2(bbox.w), h: round2(bbox.h) },
    subpaths: [],
    closed: false,
  };

  switch (kind) {
    case "rect": {
      const x = parseNumber(el.getAttribute("x"));
      const y = parseNumber(el.getAttribute("y"));
      const w = parseNumber(el.getAttribute("width"));
      const h = parseNumber(el.getAttribute("height"));
      let rx = parseStylePx(el.getAttribute("rx") ?? cs.getPropertyValue("rx"), 0);
      let ry = parseStylePx(el.getAttribute("ry") ?? cs.getPropertyValue("ry"), 0);
      if (rx && !ry) ry = rx;
      if (ry && !rx) rx = ry;
      primitive.rect = { x, y, w, h, rx, ry };
      primitive.subpaths = [[
        transformPoint(m, { x, y }),
        transformPoint(m, { x: x + w, y }),
        transformPoint(m, { x: x + w, y: y + h }),
        transformPoint(m, { x, y: y + h }),
      ]];
      primitive.closed = true;
      break;
    }
    case "circle":
    case "ellipse": {
      const cx = parseNumber(el.getAttribute("cx"));
      const cy = parseNumber(el.getAttribute("cy"));
      const rx = kind === "circle" ? parseNumber(el.getAttribute("r")) : parseNumber(el.getAttribute("rx"));
      const ry = kind === "circle" ? rx : parseNumber(el.getAttribute("ry"));
      primitive.ellipse = { cx, cy, rx, ry };
      const steps = 64;
      const ring: Point[] = [];
      for (let i = 0; i < steps; i++) {
        const a = (i / steps) * Math.PI * 2;
        ring.push(transformPoint(m, { x: cx + Math.cos(a) * rx, y: cy + Math.sin(a) * ry }));
      }
      ring.push(ring[0]!);
      primitive.subpaths = [ring];
      primitive.closed = true;
      break;
    }
    case "polygon":
    case "polyline": {
      const pts = attrPoints(el.getAttribute("points")).map((p) => transformPoint(m, p));
      primitive.subpaths = pts.length >= 2 ? [pts] : [];
      primitive.closed = kind === "polygon";
      break;
    }
    case "line": {
      const p1 = transformPoint(m, { x: parseNumber(el.getAttribute("x1")), y: parseNumber(el.getAttribute("y1")) });
      const p2 = transformPoint(m, { x: parseNumber(el.getAttribute("x2")), y: parseNumber(el.getAttribute("y2")) });
      primitive.subpaths = [[p1, p2]];
      primitive.closed = false;
      break;
    }
    case "path": {
      const subpaths = samplePath(el as SVGPathElement, m);
      const d = el.getAttribute("d") ?? "";
      primitive.subpaths = subpaths;
      primitive.closed = /z/i.test(d);
      break;
    }
    case "text": {
      const text = readText(el as SVGTextElement, m, root);
      if (!text) return null;
      primitive.text = text;
      primitive.bbox = {
        x: round2(text.bbox.x), y: round2(text.bbox.y),
        w: round2(text.bbox.w), h: round2(text.bbox.h),
      };
      break;
    }
    case "image":
    case "use":
    case "other":
      break;
  }
  const painted = kind === "text"
    ? !!primitive.text && (primitive.fillAlpha > 0.001 || primitive.strokeAlpha > 0.001)
    : kind === "image" || kind === "use"
      ? true
      : (primitive.fillAlpha > 0.001 && !!primitive.fill) || (primitive.strokeWidth > 0.001 && primitive.strokeAlpha > 0.001 && !!primitive.stroke);
  if (!painted) return null;
  return primitive;
}

function isSemanticGroup(el: Element): boolean {
  const classes = (el.getAttribute("class") ?? "").split(/\s+/).filter(Boolean);
  if (classes.some((c) => SEMANTIC_CLASSES.has(c))) return true;
  return !!el.getAttribute("data-id");
}

function walkChildren(el: Element, root: SVGSVGElement, ctx: Context, state: { index: number }): SvgTreeNode[] {
  const out: SvgTreeNode[] = [];
  for (const child of el.children) {
    const tag = child.tagName.toLowerCase();
    if (SKIP_TAGS.has(tag)) continue;
    if (tag === "g" || tag === "svg" || tag === "a") {
      const classes = (child.getAttribute("class") ?? "").split(/\s+/).filter(Boolean);
      const next: Context = {
        inEdge: ctx.inEdge || classes.includes("pele-edge"),
        effects: {
          clip: ctx.effects.clip || !!child.getAttribute("clip-path"),
          mask: ctx.effects.mask || !!child.getAttribute("mask"),
          filter: ctx.effects.filter || !!child.getAttribute("filter"),
          link: ctx.effects.link || tag === "a",
        },
      };
      const kids = walkChildren(child, root, next, state);
      if (tag === "g" && isSemanticGroup(child)) {
        out.push({ kind: "group", classes, dataId: child.getAttribute("data-id"), children: kids });
      } else {
        out.push(...kids);
      }
      continue;
    }
    if (PAINT_TAGS.has(tag) || OMIT_TAGS.has(tag)) {
      const primitive = readPrimitive(child, root, state.index, ctx);
      if (primitive) {
        state.index++;
        out.push({ kind: "primitive", primitive });
      }
    }
  }
  return out;
}

export type ReadResult = { nodes: SvgTreeNode[]; primitives: Primitive[]; root: SVGSVGElement };

/**
 * Walk the mounted SVG. The caller owns the host element and must remove it
 * after conversion; all geometry/paint is plain data before this returns.
 */
export function readSvgTree(svgHost: HTMLElement, root: SVGSVGElement): ReadResult {
  const state = { index: 0 };
  const nodes = walkChildren(root, root, { inEdge: false, effects: { clip: false, mask: false, filter: false, link: false } }, state);
  const primitives: Primitive[] = [];
  const collect = (list: SvgTreeNode[]) => {
    for (const n of list) {
      if (n.kind === "primitive") primitives.push(n.primitive);
      else collect(n.children);
    }
  };
  collect(nodes);
  return { nodes, primitives: primitives.sort((a, b) => a.index - b.index), root };
}
