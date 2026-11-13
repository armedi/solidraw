/**
 * Real-browser proof for the Pele-SVG → native-shape converter.
 *
 * For each representative diagram: record the displayed SVG's painted leaf
 * bounds/outlines in page space, freeze the displayed result through the
 * converter hook, post it through T2's source transaction, wait for the live
 * canvas to show the native group, then compare the shapes tldraw actually
 * rendered against the recorded source primitives using the converter's own
 * many-to-many mapping.
 */
import { randomUUID } from "node:crypto";
import path from "node:path";
import { expect, test, type Page } from "@playwright/test";
import { registerExampleIsolation } from "./example-isolation.ts";
import {
  ARTIFACTS, expectEditorSyncIdle, expectParses, openEditor, read, reloadEditor, save,
} from "./helpers.ts";
import { colorDistance, parseCssColor, type Rgb } from "../packages/vite-plugin-solidraw/src/mermaid/convert/color.ts";
import { STYLE_COLORS } from "../packages/vite-plugin-solidraw/src/shared/shapes.ts";

registerExampleIsolation();

const FILE = path.resolve("examples/basic/pages/diagrams.tsx");
const file = "pages/diagrams.tsx";
const BOUNDS_TOL = 1.5;
const OUTLINE_TOL = 1.5;
const TEXT_POS_TOL = 3;
const TEXT_SIZE_TOL = 0.10;

type Point = { x: number; y: number };
type Bounds = [number, number, number, number];
type SourceRun = { text: string; fill: string; pageBbox: Bounds };
type SourceItem = {
  tag: string; className: string; dataId: string | null; text?: string;
  localBbox: Bounds; pageBbox: Bounds; fontSize?: number;
  points: Point[][]; closed: boolean; rounded?: boolean; rotation?: number;
  fill: string; stroke: string; fillOpacity: number; strokeOpacity: number;
  opacity: number; strokeWidth: number; fillVisible: boolean; strokeVisible: boolean;
  gradient: boolean;
  runs?: SourceRun[];
  fillSample?: Point; strokeSample?: Point;
};
type TargetItem = {
  stable: string; type: string; bounds: Bounds; outline: Point[][]; strokeWidths: number[];
  start?: Point; end?: Point; arrowheadStart?: string; arrowheadEnd?: string;
  scale?: number; text?: string; color?: string; bindings: number;
};
type ConversionResult = {
  ok: boolean; reason?: string; error?: string; source?: string;
  children?: any[]; report?: any;
};

const CUSTOM_FLOWCHART = `flowchart LR
  A[(Database)] --> B{Decide}
  B -->|yes| C((Done))
  B -.->|no| D([Later])
  C --> E{{Hex}}
  subgraph grp [Cluster]
    E --> F[/Para/]
  end
  D -->|retry| A`;

function scene(jsx: string) {
  return `/** @solidraw-page-id mermaid-convert-fidelity */\nexport const name = "Diagrams";\nexport default function Diagrams() { return (<>${jsx}</>); }\n`;
}

function templateSource(source: string) {
  const escaped = source.replace(/\\/g, "\\\\").replace(/`/g, "\\`").replace(/\$\{/g, "\\${");
  return `<mermaid x={40} y={40}>{\`${escaped}\`}</mermaid>`;
}

function extractedSources(): string[] {
  return [...read(FILE).matchAll(/<mermaid[^>]*>\{`([\s\S]*?)`\}<\/mermaid>/g)].map((m) => m[1]!);
}

function pickSource(prefix: string): string {
  const found = extractedSources().find((s) => s.startsWith(prefix));
  if (!found) throw new Error(`No example Mermaid source starting with ${prefix}`);
  return found;
}

async function call(page: Page, method: string, body: Record<string, unknown>) {
  const response = await page.request.post(`/__solidraw/api/${method}`, { data: body });
  expect(response.ok(), `${method} HTTP ${response.status()}`).toBe(true);
  return response.json();
}

async function zoomToShape(page: Page, id: string) {
  await page.evaluate((shapeId) => {
    const ed = (window as any).__solidrawEditor;
    const b = ed.getShapePageBounds(shapeId);
    if (b) ed.zoomToBounds(b, { animation: { duration: 0 }, inset: 72 });
  }, id);
  await page.waitForTimeout(120);
}

/** Read every painted leaf from the exact SVG displayed on the canvas. */
async function recordSource(page: Page) {
  return page.evaluate(() => {
    const ed = (window as any).__solidrawEditor;
    const shape = ed.getCurrentPageShapes().find((s: any) => s.type === "solidraw-mermaid");
    if (!shape) throw new Error("mermaid shape not found");
    const pic = document.querySelector(`[data-mermaid-shape-id="${shape.id}"]`);
    const root = pic?.querySelector("svg");
    if (!root) throw new Error("displayed SVG not found");
    const rootInv = root.getScreenCTM().inverse();
    const pageMat = ed.getShapePageTransform(shape.id);
    const painted = (el: Element) => {
      let n: Element | null = el;
      while (n) {
        const cs = getComputedStyle(n);
        if (cs.display === "none" || cs.visibility === "hidden") return false;
        if (n.tagName.toLowerCase() === "defs") return false;
        n = n.parentElement;
      }
      if (el.tagName.toLowerCase() === "text") return (el.textContent ?? "").trim().length > 0;
      const cs = getComputedStyle(el);
      return (cs.fill !== "none" && cs.fill !== "" && Number(cs.fillOpacity) > 0) ||
        (cs.stroke !== "none" && cs.stroke !== "" && parseFloat(cs.strokeWidth) > 0 && Number(cs.strokeOpacity) > 0);
    };
    const items: any[] = [];
    const bboxOf = (pts: any[]) => {
      const xs = pts.map((p) => p.x), ys = pts.map((p) => p.y);
      return [Math.min(...xs), Math.min(...ys), Math.max(...xs) - Math.min(...xs), Math.max(...ys) - Math.min(...ys)];
    };
    for (const el of root.querySelectorAll("path,rect,circle,ellipse,polygon,polyline,line,text")) {
      if (!painted(el)) continue;
      const m = rootInv.multiply(el.getScreenCTM());
      const toRoot = (x: number, y: number) => { const p = new DOMPoint(x, y).matrixTransform(m); return { x: p.x, y: p.y }; };
      const toPage = (x: number, y: number) => { const p = new DOMPoint(x, y).matrixTransform(m); return pageMat.applyToPoint({ x: p.x, y: p.y }); };
      const tag = el.tagName.toLowerCase();
      const bb = el.getBBox();
      const localCorners = [[bb.x, bb.y], [bb.x + bb.width, bb.y], [bb.x, bb.y + bb.height], [bb.x + bb.width, bb.y + bb.height]].map(([x, y]: any) => toRoot(x, y));
      const pageCorners = [[bb.x, bb.y], [bb.x + bb.width, bb.y], [bb.x, bb.y + bb.height], [bb.x + bb.width, bb.y + bb.height]].map(([x, y]: any) => toPage(x, y));
      let points: any[][] = [];
      let closed = false;
      let rounded = false;
      if (tag === "rect") {
        const x = parseFloat(el.getAttribute("x") || "0"), y = parseFloat(el.getAttribute("y") || "0");
        const w = parseFloat(el.getAttribute("width") || "0"), h = parseFloat(el.getAttribute("height") || "0");
        const cs = getComputedStyle(el);
        const rx = Math.min(parseFloat(el.getAttribute("rx") || cs.getPropertyValue("rx") || "0") || 0, w / 2);
        const ry = Math.min(parseFloat(el.getAttribute("ry") || cs.getPropertyValue("ry") || "0") || rx, h / 2);
        const ring: any[] = [];
        const arc = (cx: number, cy: number, ax: number, ay: number, start: number, end: number) => {
          for (let i = 0; i <= 8; i++) {
            const a = start + ((end - start) * i) / 8;
            ring.push(toPage(cx + Math.cos(a) * ax, cy + Math.sin(a) * ay));
          }
        };
        if (rx <= 0 || ry <= 0) {
          ring.push(toPage(x, y), toPage(x + w, y), toPage(x + w, y + h), toPage(x, y + h), toPage(x, y));
        } else {
          ring.push(toPage(x + rx, y), toPage(x + w - rx, y));
          arc(x + w - rx, y + ry, rx, ry, -Math.PI / 2, 0);
          ring.push(toPage(x + w, y + h - ry));
          arc(x + w - rx, y + h - ry, rx, ry, 0, Math.PI / 2);
          ring.push(toPage(x + rx, y + h));
          arc(x + rx, y + h - ry, rx, ry, Math.PI / 2, Math.PI);
          ring.push(toPage(x, y + ry));
          arc(x + rx, y + ry, rx, ry, Math.PI, (Math.PI * 3) / 2);
          ring.push(ring[0]);
        }
        points = [ring]; closed = true; rounded = rx > 0 || ry > 0;
      } else if (tag === "polygon" || tag === "polyline") {
        const nums = (el.getAttribute("points") || "").match(/-?(?:\d+\.?\d*|\.\d+)/g)?.map(Number) ?? [];
        const pts = [];
        for (let i = 0; i + 1 < nums.length; i += 2) pts.push(toPage(nums[i]!, nums[i + 1]!));
        points = [tag === "polygon" ? [...pts, pts[0]] : pts]; closed = tag === "polygon";
      } else if (tag === "line") {
        points = [[
          toPage(parseFloat(el.getAttribute("x1") || "0"), parseFloat(el.getAttribute("y1") || "0")),
          toPage(parseFloat(el.getAttribute("x2") || "0"), parseFloat(el.getAttribute("y2") || "0")),
        ]];
      } else if (tag === "circle" || tag === "ellipse") {
        const cx = parseFloat(el.getAttribute("cx") || "0"), cy = parseFloat(el.getAttribute("cy") || "0");
        const rx = tag === "circle" ? parseFloat(el.getAttribute("r") || "0") : parseFloat(el.getAttribute("rx") || "0");
        const ry = tag === "circle" ? rx : parseFloat(el.getAttribute("ry") || "0");
        const ring = [];
        for (let i = 0; i < 64; i++) { const a = (i / 64) * Math.PI * 2; ring.push(toPage(cx + Math.cos(a) * rx, cy + Math.sin(a) * ry)); }
        ring.push(ring[0]); points = [ring]; closed = true;
      } else if (tag === "path") {
        const len = (el as any).getTotalLength();
        const n = Math.max(2, Math.ceil(len / 1.5));
        const raw: any[] = [];
        for (let i = 0; i <= n; i++) {
          const p = (el as any).getPointAtLength(Math.min(len, (i / n) * len));
          raw.push(toPage(p.x, p.y));
        }
        let cur: any[] = [];
        for (const p of raw) {
          if (cur.length && Math.hypot(p.x - cur[cur.length - 1].x, p.y - cur[cur.length - 1].y) > 2.5) {
            points.push(cur); cur = [];
          }
          cur.push(p);
        }
        if (cur.length) points.push(cur);
        closed = /z/i.test(el.getAttribute("d") || "");
      }
      const cs = getComputedStyle(el);
      const fontPx = tag === "text" ? parseFloat(cs.fontSize) * Math.hypot(m.a, m.b) : undefined;
      const rotation = tag === "text" ? Math.atan2(m.b, m.a) : undefined;
      let cumulativeOpacity = 1;
      for (let n: Element | null = el; n; n = n.parentElement) {
        cumulativeOpacity *= Number.parseFloat(getComputedStyle(n).opacity || "1") || 1;
        if (n === root) break;
      }
      const fillRaw = cs.fill;
      const strokeRaw = cs.stroke;
      const fillOpacity = Number.parseFloat(cs.fillOpacity || "1") || 1;
      const strokeOpacity = Number.parseFloat(cs.strokeOpacity || "1") || 1;
      const effectiveStrokeWidth = parseFloat(cs.strokeWidth || "0") * Math.hypot(m.a, m.b);
      let runs: SourceRun[] | undefined;
      if (tag === "text") {
        runs = [];
        const walkRuns = (node: Node) => {
          if (node.nodeType === Node.TEXT_NODE) {
            const runText = node.textContent ?? "";
            if (!runText) return;
            const runFill = getComputedStyle(node.parentElement!).fill;
            const range = document.createRange();
            range.selectNodeContents(node);
            const rects = [...range.getClientRects()].filter((r) => r.width > 0.01 || r.height > 0.01);
            if (!rects.length) return;
            const corners: Point[] = [];
            for (const rect of rects) {
              for (const [x, y] of [[rect.left, rect.top], [rect.right, rect.top], [rect.left, rect.bottom], [rect.right, rect.bottom]]) {
                const p = new DOMPoint(x!, y!).matrixTransform(rootInv);
                corners.push(pageMat.applyToPoint({ x: p.x, y: p.y }));
              }
            }
            runs!.push({ text: runText, fill: runFill, pageBbox: bboxOf(corners) as Bounds });
            return;
          }
          if (node.nodeType !== Node.ELEMENT_NODE) return;
          for (const child of (node as Element).childNodes) walkRuns(child);
        };
        for (const child of el.childNodes) walkRuns(child);
      }
      items.push({
        tag, className: el.getAttribute("class") ?? "", dataId: el.getAttribute("data-id"),
        text: el.textContent ?? "", localBbox: bboxOf(localCorners), pageBbox: bboxOf(pageCorners),
        fontSize: fontPx, points, closed, rounded, rotation,
        fill: fillRaw, stroke: strokeRaw, fillOpacity, strokeOpacity,
        opacity: cumulativeOpacity, strokeWidth: effectiveStrokeWidth,
        fillVisible: fillRaw !== "none" && fillRaw !== "" && fillOpacity * cumulativeOpacity > 0.001 &&
          (tag === "rect" || tag === "circle" || tag === "ellipse" || tag === "polygon" || closed),
        strokeVisible: strokeRaw !== "none" && strokeRaw !== "" && effectiveStrokeWidth > 0.001 && strokeOpacity * cumulativeOpacity > 0.001,
        gradient: fillRaw.startsWith("url(") || strokeRaw.startsWith("url("),
        ...(runs ? { runs } : {}),
      });
    }
    return { shapeId: shape.id, meta: shape.meta, items };
  });
}

function union(boxes: Bounds[]): Bounds {
  const x = Math.min(...boxes.map((b) => b[0]));
  const y = Math.min(...boxes.map((b) => b[1]));
  const r = Math.max(...boxes.map((b) => b[0] + b[2]));
  const b = Math.max(...boxes.map((b) => b[1] + b[3]));
  return [x, y, r - x, b - y];
}

function boxError(a: Bounds, b: Bounds): number {
  return Math.max(
    Math.abs(a[0] - b[0]), Math.abs(a[1] - b[1]),
    Math.abs(a[0] + a[2] - (b[0] + b[2])), Math.abs(a[1] + a[3] - (b[1] + b[3])),
  );
}

function pointSeg(px: number, py: number, a: Point, b: Point): number {
  const dx = b.x - a.x, dy = b.y - a.y;
  const l2 = dx * dx + dy * dy;
  if (l2 < 1e-12) return Math.hypot(px - a.x, py - a.y);
  let t = ((px - a.x) * dx + (py - a.y) * dy) / l2;
  t = Math.max(0, Math.min(1, t));
  return Math.hypot(px - (a.x + dx * t), py - (a.y + dy * t));
}

function oneWay(points: Point[], polys: Point[][]): number {
  let max = 0;
  for (const p of points) {
    let best = Infinity;
    for (const poly of polys) {
      for (let i = 0; i + 1 < poly.length; i++) best = Math.min(best, pointSeg(p.x, p.y, poly[i]!, poly[i + 1]!));
    }
    max = Math.max(max, best);
  }
  return max;
}

function hausdorff(a: Point[][], b: Point[][]): number {
  const ap = a.flat(), bp = b.flat();
  if (!ap.length || !bp.length) return Infinity;
  return Math.max(oneWay(ap, b), oneWay(bp, a));
}

function pointInPolygon(p: Point, poly: Point[]): boolean {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const a = poly[i]!, b = poly[j]!;
    if ((a.y > p.y) !== (b.y > p.y) && p.x < ((b.x - a.x) * (p.y - a.y)) / (b.y - a.y) + a.x) inside = !inside;
  }
  return inside;
}

function sampleFillPoint(item: SourceItem, items: SourceItem[]): Point | undefined {
  if (!item.points.length) return undefined;
  const polys = item.points.filter((p) => p.length >= 3);
  if (!polys.length) return undefined;
  const textBoxes = items.filter((x) => x.tag === "text").map((x) => x.pageBbox);
  const b = item.pageBbox;
  const margin = Math.min(3, Math.max(0.6, Math.min(b[2], b[3]) * 0.12));
  let best: { p: Point; score: number } | null = null;
  let bestAny: { p: Point; score: number } | null = null;
  for (let gy = 0; gy <= 30; gy++) {
    for (let gx = 0; gx <= 30; gx++) {
      const p = { x: b[0] + (b[2] * gx) / 30, y: b[1] + (b[3] * gy) / 30 };
      if (!polys.some((poly) => pointInPolygon(p, poly))) continue;
      let edge = Infinity;
      for (const poly of polys) for (let i = 0; i + 1 < poly.length; i++) edge = Math.min(edge, pointSeg(p.x, p.y, poly[i]!, poly[i + 1]!));
      if (textBoxes.some((t) => p.x >= t[0] - 0.75 && p.x <= t[0] + t[2] + 0.75 && p.y >= t[1] - 0.75 && p.y <= t[1] + t[3] + 0.75)) continue;
      if (!bestAny || edge > bestAny.score) bestAny = { p, score: edge };
      if (edge >= margin && (!best || edge > best.score)) best = { p, score: edge };
    }
  }
  return (best ?? bestAny)?.p ?? { x: b[0] + b[2] / 2, y: b[1] + b[3] / 2 };
}

function sampleStrokePoints(item: SourceItem, items: SourceItem[]): Point[] {
  if (!item.points.length) return [];
  const textBoxes = items.filter((x) => x.tag === "text").map((x) => x.pageBbox);
  const path = [...item.points].sort((a, b) => polylineLengthLocal(b) - polylineLengthLocal(a))[0];
  if (!path || path.length < 2) return [];
  const length = polylineLengthLocal(path);
  const out: Point[] = [];
  for (const f of [0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8]) {
    const p = pointAtLengthLocal(path, length * f);
    if (!textBoxes.some((t) => p.x >= t[0] - 1.5 && p.x <= t[0] + t[2] + 1.5 && p.y >= t[1] - 1.5 && p.y <= t[1] + t[3] + 1.5)) out.push(p);
  }
  return out.length ? out : [pointAtLengthLocal(path, length * 0.5)];
}

function polylineLengthLocal(points: Point[]): number {
  let n = 0;
  for (let i = 1; i < points.length; i++) n += Math.hypot(points[i]!.x - points[i - 1]!.x, points[i]!.y - points[i - 1]!.y);
  return n;
}

function pointAtLengthLocal(points: Point[], length: number): Point {
  let left = length;
  for (let i = 1; i < points.length; i++) {
    const a = points[i - 1]!, b = points[i]!;
    const d = Math.hypot(b.x - a.x, b.y - a.y);
    if (left <= d) return { x: a.x + ((b.x - a.x) * left) / d, y: a.y + ((b.y - a.y) * left) / d };
    left -= d;
  }
  return { ...points[points.length - 1]! };
}

type Palette = {
  fills: Array<{ name: string; fill: string; rgb: Rgb }>;
  strokes: Array<{ name: string; rgb: Rgb }>;
  background: Rgb;
};

async function readPalette(page: Page): Promise<Palette> {
  const theme = await page.evaluate(() => (window as any).__solidrawConvertTheme());
  const rgb = (value: string): Rgb => { const c = parseCssColor(value)!; return { r: c.r, g: c.g, b: c.b }; };
  const fills: Palette["fills"] = [];
  const strokes: Palette["strokes"] = [];
  for (const name of STYLE_COLORS) {
    const color = theme[name] as { semi: string; fill: string; solid: string };
    fills.push({ name, fill: "solid", rgb: rgb(color.semi) });
    fills.push({ name, fill: "semi", rgb: rgb(theme.solid) });
    fills.push({ name, fill: "fill", rgb: rgb(color.fill) });
    strokes.push({ name, rgb: rgb(color.solid) });
  }
  return { fills, strokes, background: rgb(theme.background) };
}

function nearestRenderedColor(rgb: Rgb, entries: Array<{ rgb: Rgb }>): number {
  return Math.min(...entries.map((e) => colorDistance(rgb, e.rgb)));
}

function nearestRenderedEntry<T extends { rgb: Rgb }>(rgb: Rgb, entries: T[]): { entry: T; distance: number } | null {
  let best: { entry: T; distance: number } | null = null;
  for (const entry of entries) {
    const distance = colorDistance(rgb, entry.rgb);
    if (!best || distance < best.distance) best = { entry, distance };
  }
  return best;
}

function nearestPixel(patches: Rgb[][], target: Rgb): Rgb {
  let best: { color: Rgb; distance: number } | null = null;
  for (const patch of patches) for (const color of patch) {
    const distance = colorDistance(color, target);
    if (!best || distance < best.distance) best = { color, distance };
  }
  return best?.color ?? target;
}

async function samplePng(page: Page, png: Buffer, points: Point[]): Promise<Rgb[]> {
  const data = png.toString("base64");
  return page.evaluate(async ({ data, points }) => {
    const img = new Image();
    img.src = `data:image/png;base64,${data}`;
    await img.decode();
    const canvas = document.createElement("canvas");
    canvas.width = img.naturalWidth; canvas.height = img.naturalHeight;
    const ctx = canvas.getContext("2d")!;
    ctx.drawImage(img, 0, 0);
    return points.map((p) => {
      const d = ctx.getImageData(Math.max(0, Math.min(canvas.width - 1, Math.round(p.x))), Math.max(0, Math.min(canvas.height - 1, Math.round(p.y))), 1, 1).data;
      return { r: d[0]!, g: d[1]!, b: d[2]! };
    });
  }, { data, points });
}

async function samplePatchPixels(page: Page, png: Buffer, points: Point[], radius = 2): Promise<Rgb[][]> {
  const data = png.toString("base64");
  return page.evaluate(async ({ data, points, radius }) => {
    const img = new Image();
    img.src = `data:image/png;base64,${data}`;
    await img.decode();
    const canvas = document.createElement("canvas");
    canvas.width = img.naturalWidth; canvas.height = img.naturalHeight;
    const ctx = canvas.getContext("2d")!;
    ctx.drawImage(img, 0, 0);
    return points.map((p) => {
      const cx = Math.max(0, Math.min(canvas.width - 1, Math.round(p.x)));
      const cy = Math.max(0, Math.min(canvas.height - 1, Math.round(p.y)));
      const out: Array<{ r: number; g: number; b: number }> = [];
      for (let y = cy - radius; y <= cy + radius; y++) {
        for (let x = cx - radius; x <= cx + radius; x++) {
          if (x < 0 || y < 0 || x >= canvas.width || y >= canvas.height) continue;
          const d = ctx.getImageData(x, y, 1, 1).data;
          out.push({ r: d[0]!, g: d[1]!, b: d[2]! });
        }
      }
      return out;
    });
  }, { data, points, radius });
}

type GlyphStats = { glyph: Rgb; nearest: Rgb; backdrop: Rgb; nonBg: number; ring: number };

/**
 * Measure glyph ink inside a screen-space text box. The glyph colour is the
 * bucket farthest from the dominant backdrop (with enough pixels to ignore
 * antialias outliers), so tldraw's pale text-shadow is never mistaken for the
 * glyph. `ring` is the fraction of pixels close to the theme background but
 * distinct from both the glyph and its backdrop: tldraw's outline signature.
 */
async function glyphStats(page: Page, png: Buffer, box: Bounds, background: Rgb, expected: Rgb): Promise<GlyphStats> {
  const data = png.toString("base64");
  return page.evaluate(async ({ data, box, background, expected }) => {
    const img = new Image();
    img.src = `data:image/png;base64,${data}`;
    await img.decode();
    const canvas = document.createElement("canvas");
    canvas.width = img.naturalWidth; canvas.height = img.naturalHeight;
    const ctx = canvas.getContext("2d")!;
    ctx.drawImage(img, 0, 0);
    const x0 = Math.max(0, Math.floor(box[0])), y0 = Math.max(0, Math.floor(box[1]));
    const w = Math.max(1, Math.min(canvas.width - x0, Math.ceil(box[2])));
    const h = Math.max(1, Math.min(canvas.height - y0, Math.ceil(box[3])));
    const pixels = ctx.getImageData(x0, y0, w, h).data;
    const buckets = new Map<string, { r: number; g: number; b: number; n: number }>();
    let nearest: { r: number; g: number; b: number } | null = null;
    let nearestD = Infinity;
    for (let i = 0; i < pixels.length; i += 4) {
      const r = pixels[i]!, g = pixels[i + 1]!, b = pixels[i + 2]!;
      const dExpected = (r - expected.r) ** 2 + (g - expected.g) ** 2 + (b - expected.b) ** 2;
      if (dExpected < nearestD) { nearestD = dExpected; nearest = { r, g, b }; }
      const key = `${r >> 4},${g >> 4},${b >> 4}`;
      const cur = buckets.get(key) ?? { r: 0, g: 0, b: 0, n: 0 };
      cur.r += r; cur.g += g; cur.b += b; cur.n++;
      buckets.set(key, cur);
    }
    const all = [...buckets.values()].map((v) => ({
      rgb: { r: Math.round(v.r / v.n), g: Math.round(v.g / v.n), b: Math.round(v.b / v.n) }, n: v.n,
    }));
    if (!all.length) throw new Error("empty text sample");
    const total = all.reduce((n, v) => n + v.n, 0);
    const backdrop = [...all].sort((a, b) => b.n - a.n)[0]!;
    const dist = (a: { r: number; g: number; b: number }, b: { r: number; g: number; b: number }) => {
      const lin = (v: number) => { const s = v / 255; return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4; };
      const f = (t: number) => t > 216 / 24389 ? Math.cbrt(t) : (841 / 108) * t + 4 / 29;
      const lab = (c: { r: number; g: number; b: number }) => {
        const r = lin(c.r), g = lin(c.g), b = lin(c.b);
        const x = (r * 0.4124564 + g * 0.3575761 + b * 0.1804375) / 0.95047;
        const y = r * 0.2126729 + g * 0.7151522 + b * 0.072175;
        const z = (r * 0.0193339 + g * 0.119192 + b * 0.9503041) / 1.08883;
        const fx = f(x), fy = f(y), fz = f(z);
        return { l: 116 * fy - 16, a: 500 * (fx - fy), b: 200 * (fy - fz) };
      };
      const la = lab(a), lb = lab(b);
      return Math.hypot(la.l - lb.l, la.a - lb.a, la.b - lb.b);
    };
    const minCount = Math.max(6, total * 0.004);
    const candidates = all.filter((v) => v.n >= minCount && dist(v.rgb, backdrop.rgb) > 3);
    const glyph = (candidates.length ? candidates : all)
      .map((v) => ({ ...v, score: dist(v.rgb, backdrop.rgb) * Math.sqrt(v.n) }))
      .sort((a, b) => b.score - a.score)[0]!;
    let nonBg = 0, ring = 0;
    for (const v of all) {
      const dBackdrop = dist(v.rgb, backdrop.rgb);
      if (dBackdrop <= 6) continue;
      nonBg += v.n;
      if (dist(v.rgb, background) <= 4 && dist(v.rgb, nearest!) > 8) ring += v.n;
    }
    return { glyph: glyph.rgb, nearest: nearest!, backdrop: backdrop.rgb, nonBg: nonBg / total, ring: ring / total };
  }, { data, box, background, expected });
}

async function screenBox(page: Page, box: Bounds): Promise<Bounds> {
  return page.evaluate((b) => {
    const ed = (window as any).__solidrawEditor;
    const a = ed.pageToScreen({ x: b[0], y: b[1] });
    const c = ed.pageToScreen({ x: b[0] + b[2], y: b[1] + b[3] });
    return [a.x, a.y, c.x - a.x, c.y - a.y] as [number, number, number, number];
  }, box);
}

type SourceColorGroup = {
  color: string;
  runs: SourceRun[];
  text: string;
  chars: number;
  box: Bounds;
  runIndex: number;
};

function sourceTextGroups(item: SourceItem, palette: Palette): SourceColorGroup[] {
  if (!item.runs?.length) return [];
  const groups: SourceColorGroup[] = [];
  item.runs.forEach((run, runIndex) => {
    if (!run.text.trim()) return;
    const rgb = rgbOf(run.fill) ?? rgbOf(item.fill);
    if (!rgb) return;
    const nearest = nearestRenderedEntry(rgb, palette.strokes);
    if (!nearest) return;
    const last = groups[groups.length - 1];
    if (last && last.color === nearest.entry.name) last.runs.push(run);
    else groups.push({ color: nearest.entry.name, runs: [run], text: "", chars: 0, box: run.pageBbox, runIndex });
  });
  for (const group of groups) {
    group.text = group.runs.map((r) => r.text).join("").trim();
    group.chars = group.text.replace(/\s+/g, "").length;
    group.box = union(group.runs.map((r) => r.pageBbox));
  }
  return groups.filter((g) => g.text.length > 0);
}

function rgbOf(value: string | null | undefined): Rgb | null {
  const c = parseCssColor(value);
  return c ? { r: c.r, g: c.g, b: c.b } : null;
}

function plainText(target: TargetItem): string {
  return (target.text ?? "").replace(/\s+/g, " ").trim();
}

/** Resolve T2's structural ids to live shapes and read what tldraw rendered. */
async function measureTargets(page: Page, ids: string[], children: any[], report: any) {
  return page.evaluate(({ ids, children, report }) => {
    const ed = (window as any).__solidrawEditor;
    const pathToStable = new Map<string, string>();
    let pre = 0;
    const walk = (list: any[], prefix: string) => {
      list.forEach((n: any, i: number) => {
        const p = prefix ? `${prefix}/${i}` : String(i);
        pathToStable.set(p, ids[1 + pre++]);
        if (n.children) walk(n.children, p);
      });
    };
    walk(children, "");
    const shapeByStable = (stable: string) =>
      ed.getCurrentPageShapes().find((s: any) => s.meta?.solidrawStableId === stable);
    const outlinePolys = (shape: any) => {
      const target = shape.type === "group" ? null : shape;
      const polys: any[][] = [];
      const add = (g: any, m: any) => {
        if (!g || g.isLabel || g.isEmptyLabel) return;
        const vs = g.getVertices ? g.getVertices() : g.vertices;
        if (vs?.length) polys.push(vs.map((v: any) => m.applyToPoint({ x: v.x, y: v.y })));
      };
      if (target) {
        const g = ed.getShapeGeometry(target.id);
        const m = ed.getShapePageTransform(target.id);
        if (g.children) for (const c of g.children) add(c, m); else add(g, m);
        return polys;
      }
      const descendants = ed.getCurrentPageShapes().filter((s: any) => s.parentId === shape.id);
      const lines = descendants.filter((s: any) => s.type === "line");
      const chosen = lines.length ? lines
        : [descendants.find((s: any) => s.type === "geo") ?? descendants.find((s: any) => s.type === "draw") ?? descendants[0]].filter(Boolean);
      for (const child of chosen) {
        const g = ed.getShapeGeometry(child.id);
        const m = ed.getShapePageTransform(child.id);
        if (g.children) for (const c of g.children) add(c, m); else add(g, m);
      }
      return polys;
    };
    const textOf = (s: any) => {
      const rich = s.props.richText;
      if (!rich) return "";
      return (rich.content ?? []).flatMap((b: any) => (b.content ?? []).map((c: any) => c.text ?? "")).join("");
    };
    const targets = new Map<string, any>();
    for (const stable of new Set([...pathToStable.values()])) {
      const s = shapeByStable(stable);
      if (!s) { targets.set(stable, null); continue; }
      const b = ed.getShapePageBounds(s.id);
      let start, end;
      if (s.type === "arrow") {
        const m = ed.getShapePageTransform(s.id);
        start = m.applyToPoint(s.props.start);
        end = m.applyToPoint(s.props.end);
      }
      const descendantIds = new Set<string>();
      const collect = (id: string) => {
        descendantIds.add(id);
        for (const child of ed.getCurrentPageShapes().filter((x: any) => x.parentId === id)) collect(child.id);
      };
      collect(s.id);
      const strokeWidths: number[] = [];
      for (const id of descendantIds) {
        const dom = document.querySelector(`[data-shape-id="${id}"]`);
        if (!dom) continue;
        for (const el of dom.querySelectorAll("path,line,rect,ellipse,polygon,polyline")) {
          const cs = getComputedStyle(el);
          const w = parseFloat(cs.strokeWidth || "0");
          if (cs.stroke !== "none" && w > 0) strokeWidths.push(w);
        }
      }
      targets.set(stable, {
        stable, type: s.type, bounds: [b.x, b.y, b.w, b.h],
        outline: outlinePolys(s), strokeWidths,
        ...(start ? { start, end } : {}),
        arrowheadStart: s.props.arrowheadStart, arrowheadEnd: s.props.arrowheadEnd,
        scale: s.props.scale, text: textOf(s), color: s.props.color,
        bindings: ed.getBindingsFromShape(s.id, "arrow").length,
      });
    }
    return {
      pathToStable: Object.fromEntries(pathToStable),
      targets: Object.fromEntries([...targets.entries()]),
      leaves: ed.getCurrentPageShapes().filter((s: any) => s.meta?.solidrawStableId)
        .map((s: any) => {
          const b = ed.getShapePageBounds(s.id);
          return { stable: s.meta.solidrawStableId, type: s.type, bounds: [b.x, b.y, b.w, b.h], parentId: s.parentId };
        }),
      mapping: report.mapping,
    };
  }, { ids, children, report });
}

async function assessPaint(
  page: Page,
  name: string,
  items: SourceItem[],
  report: any,
  measured: any,
  beforePng: Buffer,
  afterPng: Buffer,
): Promise<{ maxFillDelta: number; maxStrokeDelta: number; maxTextDelta: number; maxStrokeRatio: number }> {
  const palette = await readPalette(page);
  const targetCache = measured.targets as Record<string, TargetItem | null>;
  const approxKinds = new Set<string>((report.approximations ?? []).map((a: any) => a.kind));
  const points = new Map<number, Point>();
  for (const m of report.mapping) {
    if (m.role === "omitted") continue;
    const item = items[m.sourceIndex]!;
    if (item.tag === "text") continue;
    if (item.fillVisible) {
      const p = sampleFillPoint(item, items);
      if (p) points.set(m.sourceIndex, p);
    }
  }
  const strokeSamples: Array<{ m: any; item: SourceItem; offset: number; count: number; points: Point[] }> = [];
  const strokeFlat: Point[] = [];
  for (const m of report.mapping) {
    if (m.role === "omitted") continue;
    const item = items[m.sourceIndex]!;
    if (item.tag === "text" || !item.strokeVisible) continue;
    const pts = sampleStrokePoints(item, items);
    if (!pts.length) continue;
    strokeSamples.push({ m, item, offset: strokeFlat.length, count: pts.length, points: pts });
    strokeFlat.push(...pts);
  }
  const screenOfFlat = (entries: Point[]) => page.evaluate((list) => {
    const ed = (window as any).__solidrawEditor;
    return list.map((p) => ed.pageToScreen(p));
  }, entries);
  const screenOf = (entries: Array<[number, Point]>) => page.evaluate((list) => {
    const ed = (window as any).__solidrawEditor;
    return Object.fromEntries(list.map(([i, p]) => [i, ed.pageToScreen(p)]));
  }, entries);
  const fillScreen = await screenOf([...points.entries()]);
  const strokeScreen = await screenOfFlat(strokeFlat);
  const beforeFills = await samplePng(page, beforePng, report.mapping.filter((m: any) => points.has(m.sourceIndex)).map((m: any) => fillScreen[m.sourceIndex]));
  const afterFills = await samplePng(page, afterPng, report.mapping.filter((m: any) => points.has(m.sourceIndex)).map((m: any) => fillScreen[m.sourceIndex]));
  const beforeStrokePatches = await samplePatchPixels(page, beforePng, strokeScreen);
  const afterStrokePatches = await samplePatchPixels(page, afterPng, strokeScreen);

  let maxFillDelta = 0, maxStrokeDelta = 0, maxTextDelta = 0, maxStrokeRatio = 1;
  let fi = 0;
  const widthGroups = new Map<string, number[]>();
  for (const m of report.mapping) {
    if (m.role === "omitted") continue;
    const item = items[m.sourceIndex]!;
    const targetStables = m.targetPaths.map((p: string) => measured.pathToStable[p]).filter(Boolean) as string[];
    const targets = targetStables.map((s) => targetCache[s]).filter(Boolean) as TargetItem[];
    if (item.tag === "text") {
      const textTargets = targets.filter((t) => t.type === "text");
      if (!textTargets.length) throw new Error(`${name}: text #${m.sourceIndex} has no text target`);
      const groups = sourceTextGroups(item, palette);
      if (!groups.length) continue;
      const dominant = groups.reduce((best, group) =>
        group.chars > best.chars || (group.chars === best.chars && group.box[2] > best.box[2]) ? group : best,
      );
      const hasScopedColour = (runIndex: number) => (report.approximations ?? []).some((a: any) =>
        a.kind === "text-colour" && a.sourceIndex === m.sourceIndex && a.runIndex === runIndex);
      const hasTextOutline = () => (report.approximations ?? []).some((a: any) =>
        a.kind === "text-outline" && a.sourceIndex === m.sourceIndex);
      const splitMatches = groups.length > 1 && textTargets.length === groups.length;
      if (groups.length > 1 && textTargets.length > 1 && !splitMatches) {
        throw new Error(`${name}: text #${m.sourceIndex} emitted ${textTargets.length} shapes for ${groups.length} colour runs`);
      }
      const checkRun = async (group: SourceColorGroup, target: TargetItem, requireText: boolean) => {
        expect(target.color, `${name}: text #${m.sourceIndex} run "${group.text}" colour`).toBe(group.color);
        if (requireText) {
          expect(plainText(target).replace(/\s+/g, "")).toBe(group.text.replace(/\s+/g, ""));
          const srcRunCx = group.box[0] + group.box[2] / 2;
          const srcRunCy = group.box[1] + group.box[3] / 2;
          const dstRunCx = target.bounds[0] + target.bounds[2] / 2;
          const dstRunCy = target.bounds[1] + target.bounds[3] / 2;
          expect(Math.hypot(srcRunCx - dstRunCx, srcRunCy - dstRunCy), `${name}: text #${m.sourceIndex} run "${group.text}" position`).toBeLessThanOrEqual(TEXT_POS_TOL);
        }
        const srcRgb = rgbOf(group.runs[0]!.fill) ?? rgbOf(item.fill) ?? palette.background;
        const bestEntry = nearestRenderedEntry(srcRgb, palette.strokes);
        const best = bestEntry?.distance ?? 0;
        const expected = bestEntry?.entry.rgb ?? srcRgb;
        const beforeBox = await screenBox(page, group.box);
        const afterBox = await screenBox(page, target.bounds);
        const before = await glyphStats(page, beforePng, beforeBox, palette.background, srcRgb);
        const after = await glyphStats(page, afterPng, afterBox, palette.background, expected);
        const delta = colorDistance(before.nearest, after.nearest);
        maxTextDelta = Math.max(maxTextDelta, delta);
        const threshold = best + 4;
        if (delta > threshold) {
          throw new Error(`${name}: text #${m.sourceIndex} run "${group.text}" moved ${delta.toFixed(1)} ΔE (best ${best.toFixed(1)}, threshold ${threshold.toFixed(1)}); emitted ${target.color}`);
        }
        const weightRatio = before.nonBg > 0.001 ? after.nonBg / before.nonBg : 1;
        const ringDelta = after.ring - before.ring;
        if ((weightRatio > 1.25 || ringDelta > 0.02) && !hasTextOutline()) {
          throw new Error(`${name}: text #${m.sourceIndex} run "${group.text}" gained weight/outline (${before.nonBg.toFixed(3)} -> ${after.nonBg.toFixed(3)}, ring +${ringDelta.toFixed(3)}) without a text-outline report entry`);
        }
      };
      if (splitMatches) {
        for (let i = 0; i < groups.length; i++) await checkRun(groups[i]!, textTargets[i]!, true);
      } else {
        await checkRun(dominant, textTargets[0]!, false);
        for (const group of groups) {
          if (group === dominant || group.color === dominant.color) continue;
          if (!hasScopedColour(group.runIndex)) {
            throw new Error(`${name}: text #${m.sourceIndex} dropped run "${group.text}" (${group.color}) without a text-colour entry naming that run`);
          }
        }
      }
      continue;
    }
    if (item.fillVisible && points.has(m.sourceIndex)) {
      const srcRgb = rgbOf(item.fill);
      const beforeColor = beforeFills[fi]!, afterColor = afterFills[fi]!;
      fi++;
      const reference = srcRgb ?? beforeColor;
      const best = nearestRenderedColor(reference, palette.fills);
      const delta = colorDistance(beforeColor, afterColor);
      maxFillDelta = Math.max(maxFillDelta, delta);
      const threshold = best + (item.gradient ? 14 : 5) + (item.fillOpacity * item.opacity < 0.985 ? 2 : 0);
      const allowedFill = new Set<string>();
      if (item.gradient) allowedFill.add("gradient-fill");
      if (item.fillOpacity * item.opacity < 0.985) allowedFill.add("alpha");
      if (delta > threshold && ![...allowedFill].some((k) => approxKinds.has(k))) {
        throw new Error(`${name}: fill #${m.sourceIndex} ${item.className} moved ${delta.toFixed(1)} ΔE (best ${best.toFixed(1)}, threshold ${threshold.toFixed(1)}) without a report entry`);
      }
    }
    const strokeSample = strokeSamples.find((s) => s.m === m);
    if (strokeSample) {
      const beforePatches = beforeStrokePatches.slice(strokeSample.offset, strokeSample.offset + strokeSample.count);
      const afterPatches = afterStrokePatches.slice(strokeSample.offset, strokeSample.offset + strokeSample.count);
      const sourceRgb = rgbOf(item.stroke) ?? nearestPixel(beforePatches, { r: 0, g: 0, b: 0 });
      const bestEntry = nearestRenderedEntry(sourceRgb, palette.strokes);
      const bestColor = bestEntry?.entry.rgb ?? sourceRgb;
      const beforeColor = nearestPixel(beforePatches, sourceRgb);
      const afterColor = nearestPixel(afterPatches, bestColor);
      const best = bestEntry?.distance ?? 0;
      const delta = colorDistance(beforeColor, afterColor);
      maxStrokeDelta = Math.max(maxStrokeDelta, delta);
      const threshold = best + 6;
      // Translucent source strokes can shift with compositing; anything else
      // has no legitimate excuse for missing the nearest palette colour.
      if (delta > threshold && !(item.strokeOpacity * item.opacity < 0.985 && approxKinds.has("alpha"))) {
        throw new Error(`${name}: stroke #${m.sourceIndex} moved ${delta.toFixed(1)} ΔE (best ${best.toFixed(1)}, threshold ${threshold.toFixed(1)}) without a report entry`);
      }
      const measuredWidths = targets.flatMap((t) => t.strokeWidths).filter((w) => w > 0.05);
      const renderedWidth = measuredWidths.length ? Math.max(...measuredWidths) : 0;
      if (!renderedWidth) throw new Error(`${name}: stroke #${m.sourceIndex} has no rendered stroke width`);
      const ratio = Math.max(renderedWidth / item.strokeWidth, item.strokeWidth / renderedWidth);
      maxStrokeRatio = Math.max(maxStrokeRatio, ratio);
      if (ratio > 1.1 && !approxKinds.has("stroke-width")) {
        throw new Error(`${name}: stroke #${m.sourceIndex} rendered ${renderedWidth.toFixed(2)} px vs source ${item.strokeWidth.toFixed(2)} px without a stroke-width report entry`);
      }
      const key = item.strokeWidth.toFixed(2);
      const all = widthGroups.get(key) ?? [];
      all.push(...measuredWidths);
      widthGroups.set(key, all);
    }
  }
  for (const [sourceWidth, widths] of widthGroups) {
    if (widths.length < 2) continue;
    const ratio = Math.max(...widths) / Math.min(...widths);
    if (ratio > 1.1) {
      throw new Error(`${name}: equal source strokes (${sourceWidth} px) render at ${widths.map((w) => w.toFixed(2)).join(", ")} px across arrow/line outputs`);
    }
  }
  return { maxFillDelta, maxStrokeDelta, maxTextDelta, maxStrokeRatio };
}

type Row = {
  name: string; ok: boolean; reason?: string; painted: number; shapes: number;
  merged: number; approximations: number; omissions: number; sourceBytes: number;
  maxBoundsError: number; maxOutlineError: number; maxTextCenterError: number; maxTextSizeError: number;
  maxFillDelta: number; maxStrokeDelta: number; maxTextDelta: number; maxStrokeRatio: number;
  strokeSummary: string;
};

function assess(name: string, converted: ConversionResult, recorded: any, measured: any): Row {
  expect(converted.ok, JSON.stringify(converted)).toBe(true);
  const report = converted.report;
  const items: SourceItem[] = recorded.items;
  expect(report.mapping.length).toBe(items.length);
  expect(report.painted).toBe(report.converted + report.merged + report.omitted);
  expect(report.mapping.length).toBe(report.painted);
  expect(report.shapes).toBeGreaterThan(0);
  expect(report.shapes).toBeLessThanOrEqual(5000);
  expect(Array.isArray(report.strokes)).toBe(true);
  for (const stroke of report.strokes) expect(stroke.renderedWidth).toBeGreaterThan(0);

  // The converter's source ledger must point at the same painted DOM leaves.
  const seen = new Set<number>();
  for (const m of report.mapping) {
    expect(seen.has(m.sourceIndex)).toBe(false);
    seen.add(m.sourceIndex);
    const src = items[m.sourceIndex];
    expect(src, `source #${m.sourceIndex}`).toBeTruthy();
    expect(m.source.tag).toBe(src.tag);
    expect(m.source.dataId ?? null).toBe(src.dataId ?? null);
    expect(boxError(m.source.bbox as Bounds, src.localBbox)).toBeLessThanOrEqual(0.15);
    if (m.role === "converted") expect(m.targetPaths.length).toBeGreaterThan(0);
  }

  let maxBounds = 0, maxOutline = 0, maxTextCenter = 0, maxTextSize = 0;
  const targetCache: Record<string, TargetItem | null> = measured.targets;
  for (const m of report.mapping) {
    const src = items[m.sourceIndex]!;
    const targetStables = m.targetPaths.map((p: string) => measured.pathToStable[p]).filter(Boolean) as string[];
    const targets = targetStables.map((s) => targetCache[s]).filter(Boolean) as TargetItem[];
    if (m.role === "merged") {
      const arrow = targets.find((t) => t.type === "arrow");
      expect(arrow, "merged marker must target an arrow").toBeTruthy();
      expect(arrow!.arrowheadStart !== "none" || arrow!.arrowheadEnd !== "none").toBe(true);
      continue;
    }
    if (m.role === "omitted") continue;
    expect(targets.length, `converted ${m.source.tag} #${m.sourceIndex} has targets`).toBeGreaterThan(0);

    if (src.tag === "text") {
      const textTargets = targets.filter((t) => t.type === "text");
      expect(textTargets.length, "text targets").toBeGreaterThan(0);
      const dstBox = union(textTargets.map((t) => t.bounds));
      const srcCx = src.pageBbox[0] + src.pageBbox[2] / 2;
      const srcCy = src.pageBbox[1] + src.pageBbox[3] / 2;
      const dstCx = dstBox[0] + dstBox[2] / 2;
      const dstCy = dstBox[1] + dstBox[3] / 2;
      maxTextCenter = Math.max(maxTextCenter, Math.hypot(srcCx - dstCx, srcCy - dstCy));
      expect(Math.hypot(srcCx - dstCx, srcCy - dstCy)).toBeLessThanOrEqual(TEXT_POS_TOL);
      const srcFont = src.fontSize ?? 16;
      for (const text of textTargets) {
        const dstFont = 18 * (text.scale ?? 1);
        maxTextSize = Math.max(maxTextSize, Math.abs(dstFont - srcFont) / srcFont);
        expect(Math.abs(dstFont - srcFont) / srcFont).toBeLessThanOrEqual(TEXT_SIZE_TOL);
      }
      // Rotated text's axis-aligned shape box includes tldraw's line-height
      // around the rotated glyph box; position and font size still hold.
      if (Math.abs(src.rotation ?? 0) < 0.01) {
        // tldraw text has a 16 px minimum width at scale 1; a single narrow
        // glyph may therefore get a wider box while its glyph stays put.
        const minWidth = 16 * Math.max(...textTargets.map((t) => t.scale ?? 1));
        const allowance = Math.max(3, src.pageBbox[2] * TEXT_SIZE_TOL) + Math.max(0, minWidth - src.pageBbox[2]);
        expect(Math.abs(dstBox[2] - src.pageBbox[2]), `text width #${m.sourceIndex}`).toBeLessThanOrEqual(allowance);
        expect(Math.abs(dstBox[3] - src.pageBbox[3]), `text height #${m.sourceIndex}`).toBeLessThanOrEqual(Math.max(3, src.pageBbox[3] * TEXT_SIZE_TOL));
      }
      if (textTargets.length === 1) {
        expect(plainText(textTargets[0]!)).toBe(src.text!.replace(/\s+/g, " ").trim());
      } else {
        const joined = textTargets.map(plainText).join("").replace(/\s+/g, "");
        expect(joined).toBe(src.text!.replace(/\s+/g, ""));
      }
      continue;
    }

    const isArrow = targets.every((t) => t.type === "arrow");
    if (isArrow) {
      const arrow = targets[0]!;
      expect(arrow.bindings, "converted arrows must stay unbound").toBe(0);
      const mergedSources = report.mapping
        .filter((x: any) => x.role === "merged" && x.targetPaths.some((p: string) => measured.pathToStable[p] === arrow.stable))
        .map((x: any) => items[x.sourceIndex]!);
      const merged = mergedSources.map((x) => x.pageBbox);
      const candidates: Point[] = [
        src.points[0]![0]!, src.points[0]![src.points[0]!.length - 1]!,
        ...mergedSources.flatMap((x) => x.points.flat()),
        ...merged.flatMap((b) => [
          { x: b[0], y: b[1] }, { x: b[0] + b[2], y: b[1] },
          { x: b[0], y: b[1] + b[3] }, { x: b[0] + b[2], y: b[1] + b[3] },
        ]),
      ];
      const minTo = (p: Point) => Math.min(...candidates.map((q) => Math.hypot(p.x - q.x, p.y - q.y)));
      expect(minTo(arrow.start!), `arrow start for #${m.sourceIndex}`).toBeLessThanOrEqual(0.75);
      expect(minTo(arrow.end!), `arrow end for #${m.sourceIndex}`).toBeLessThanOrEqual(0.75);
      // Route fidelity: ignore the segment covered by a merged marker (the
      // native arrowhead replaces it) and compare the rest of the centreline.
      const targetPoints = arrow.outline.flat().filter((p) =>
        !merged.some((b) => p.x >= b[0] - BOUNDS_TOL && p.x <= b[0] + b[2] + BOUNDS_TOL && p.y >= b[1] - BOUNDS_TOL && p.y <= b[1] + b[3] + BOUNDS_TOL));
      const err = targetPoints.length >= 2
        ? hausdorff(src.points, [targetPoints])
        : oneWay(src.points.flat(), arrow.outline);
      maxOutline = Math.max(maxOutline, err);
      expect(err, `arrow route #${m.sourceIndex}`).toBeLessThanOrEqual(OUTLINE_TOL);
      expect(arrow.arrowheadStart !== "none" || arrow.arrowheadEnd !== "none" || merged.length === 0).toBe(true);
      continue;
    }

    const targetBox = union(targets.map((t) => t.bounds));
    const boundsErr = boxError(targetBox, src.pageBbox);
    maxBounds = Math.max(maxBounds, boundsErr);
    expect(boundsErr, `bounds #${m.sourceIndex} ${src.tag}`).toBeLessThanOrEqual(BOUNDS_TOL);
    const targetPolys = targets.flatMap((t) => t.outline);
    expect(targetPolys.length, `outline for #${m.sourceIndex}`).toBeGreaterThan(0);
    const err = hausdorff(src.points, targetPolys);
    maxOutline = Math.max(maxOutline, err);
    // Rounded corners are a reported approximation: a 4 px radius misses the
    // sharp rectangle corner by 4·(√2−1) ≈ 1.66 px. A fill-only draw uses
    // tldraw's smoothed freehand outline; its bounds still hold, and the report
    // names the smoothing limitation. Both are asserted as reported, not hidden.
    const drawFill = targets.some((t) => t.type === "draw") && report.approximations.some((a: any) => a.kind === "draw-fill");
    const outlineTol = src.rounded ? 1.75 : drawFill ? 12 : OUTLINE_TOL;
    if (err > OUTLINE_TOL) {
      expect(src.rounded || drawFill, `outline #${m.sourceIndex} ${src.tag} ${JSON.stringify(src.localBbox)} err=${err.toFixed(2)}`).toBe(true);
      if (src.rounded) expect(report.approximations.some((a: any) => a.kind === "rounded-corners")).toBe(true);
      if (drawFill) expect(report.approximations.some((a: any) => a.kind === "draw-fill")).toBe(true);
    }
    expect(err, `outline #${m.sourceIndex} ${src.tag} ${JSON.stringify(src.localBbox)} err=${err.toFixed(2)}`).toBeLessThanOrEqual(outlineTol);
  }

  // Group/content union: non-text content must match the source painted union;
  // text contributes its own taller line box (documented tldraw behaviour).
  const sourceAll = union(items.map((i) => i.pageBbox));
  const sourceNoText = union(items.filter((i) => i.tag !== "text").map((i) => i.pageBbox));
  const leafBounds = measured.leaves.map((l: any) => l.bounds as Bounds);
  const allTargets = union(leafBounds);
  const nonTextTargets = union(measured.leaves.filter((l: any) => l.type !== "text" && l.type !== "group").map((l: any) => l.bounds as Bounds));
  expect(boxError(nonTextTargets, sourceNoText), `non-text union src=${JSON.stringify(sourceNoText)} tgt=${JSON.stringify(nonTextTargets)} leaves=${JSON.stringify(measured.leaves)}`).toBeLessThanOrEqual(BOUNDS_TOL);
  expect(boxError(allTargets, sourceAll), `content union src=${JSON.stringify(sourceAll)} tgt=${JSON.stringify(allTargets)}`).toBeLessThanOrEqual(3);

  return {
    name,
    ok: true,
    painted: report.painted,
    shapes: report.shapes,
    merged: report.merged,
    approximations: report.approximations.length,
    omissions: report.omissions.length,
    sourceBytes: 0,
    maxBoundsError: maxBounds,
    maxOutlineError: maxOutline,
    maxTextCenterError: maxTextCenter,
    maxTextSizeError: maxTextSize,
    maxFillDelta: 0, maxStrokeDelta: 0, maxTextDelta: 0, maxStrokeRatio: 1, strokeSummary: "",
  };
}

async function convertAndVerify(page: Page, name: string, source: string): Promise<Row> {
  save(FILE, scene(templateSource(source)));
  await openEditor(page, { pageName: "Diagrams" });
  await expect.poll(() => page.evaluate(() => {
    const ed = (window as any).__solidrawEditor;
    const s = ed.getCurrentPageShapes().find((x: any) => x.type === "solidraw-mermaid");
    return Boolean(s && s.props.fontReady && s.props.w > 0);
  }), { timeout: 30_000 }).toBe(true);

  const recorded = await recordSource(page);
  await zoomToShape(page, recorded.shapeId);
  await page.evaluate(() => { (window as any).__solidrawEditor.selectNone(); });
  await page.mouse.move(2, 2);
  await page.waitForTimeout(120);
  const camera = await page.evaluate(() => (window as any).__solidrawEditor.getCamera());
  const beforePng = await page.screenshot({ path: path.join(ARTIFACTS, `mermaid-convert-${name}-before.png`) });

  const before = await page.evaluate((id) => {
    const ed = (window as any).__solidrawEditor;
    const s = ed.getShape(id);
    return { x: s.x, y: s.y };
  }, recorded.shapeId);

  const converted = await page.evaluate((id) => (window as any).__solidrawConvertDiagram(id), recorded.shapeId) as ConversionResult;
  expect(converted.ok, `${name}: ${converted.reason} ${converted.error}`).toBe(true);

  const locator = {
    file: recorded.meta.solidrawFile,
    line: recorded.meta.solidrawLine,
    column: recorded.meta.solidrawColumn,
    stableId: recorded.meta.solidrawStableId,
  };
  const checked = await call(page, "checkMermaidConvertible", locator);
  expect(checked.ok, `check: ${JSON.stringify(checked)}`).toBe(true);
  if (checked.source !== converted.source) {
    console.log("SOURCE_MISMATCH " + JSON.stringify({ name, checked: checked.source, hook: converted.source }));
  }
  expect(checked.source).toBe(converted.source);
  const result = await call(page, "convertMermaidToShapes", {
    ...locator,
    txId: randomUUID(),
    expectedSource: converted.source,
    children: converted.children,
  });
  expect(result.ok, `${name} API: ${JSON.stringify(result)}`).toBe(true);

  const written = expectParses(FILE);
  expect(written).toContain("<group");
  expect(written).not.toContain("<mermaid");
  expect(written).not.toMatch(/flowchart|sequenceDiagram|classDiagram|stateDiagram|erDiagram|gantt|pie showData|mindmap|gitGraph|sankey|xychart/);
  expect(written).toMatch(/<group x=\{40\} y=\{40\}/);

  const targetsExist = () => page.evaluate((ids) => {
    const ed = (window as any).__solidrawEditor;
    return ids.every((id: string) => ed.getCurrentPageShapes().some((s: any) => s.meta?.solidrawStableId === id));
  }, result.ids);
  try {
    await expect.poll(targetsExist, { timeout: 15_000 }).toBe(true);
  } catch {
    // Vite occasionally coalesces the atomic write with the initial save.
    // Refresh the scene from the source that is already on disk; this does not
    // change what is being verified, only how the test asks the editor to read it.
    console.log("SCENE_STALE " + JSON.stringify({ name, at: new Date().toISOString() }));
    await page.evaluate(() => (window as any).__solidrawRefreshScene?.());
    try {
      await expect.poll(targetsExist, { timeout: 15_000 }).toBe(true);
      console.log("SCENE_REFRESH_RECOVERED " + JSON.stringify({ name, at: new Date().toISOString() }));
    } catch {
      console.log("SCENE_RELOAD_REQUIRED " + JSON.stringify({ name, at: new Date().toISOString() }));
      await reloadEditor(page, { pageName: "Diagrams" });
      await expect.poll(targetsExist, { timeout: 30_000 }).toBe(true);
    }
  }
  await expect.poll(() => page.evaluate(() => {
    const ed = (window as any).__solidrawEditor;
    return ed.getCurrentPageShapes().filter((s: any) => s.type === "solidraw-mermaid").length;
  }), { timeout: 30_000 }).toBe(0);

  const group = await page.evaluate((stable) => {
    const ed = (window as any).__solidrawEditor;
    const s = ed.getCurrentPageShapes().find((x: any) => x.meta?.solidrawStableId === stable);
    return s ? { x: s.x, y: s.y, id: s.id } : null;
  }, result.ids[0]);
  expect(group, "outer group shape").toBeTruthy();
  expect([group!.x, group!.y]).toEqual([before.x, before.y]);

  const measured = await measureTargets(page, result.ids, converted.children, converted.report);
  await page.evaluate((cam) => {
    const ed = (window as any).__solidrawEditor;
    ed.selectNone();
    ed.setCamera(cam);
  }, camera);
  await page.mouse.move(2, 2);
  await page.waitForTimeout(120);
  const afterPng = await page.screenshot({ path: path.join(ARTIFACTS, `mermaid-convert-${name}-after.png`) });
  const paint = await assessPaint(page, name, recorded.items, converted.report, measured, beforePng, afterPng);
  const row = assess(name, converted, recorded, measured);
  row.sourceBytes = Buffer.byteLength(written);
  row.maxFillDelta = paint.maxFillDelta;
  row.maxStrokeDelta = paint.maxStrokeDelta;
  row.maxTextDelta = paint.maxTextDelta;
  row.maxStrokeRatio = paint.maxStrokeRatio;
  row.strokeSummary = (converted.report.strokes ?? []).map((s: any) => `${s.kind}:${s.sourceWidth}->${s.renderedWidth}(${s.count})`).join(",");
  expect(row.sourceBytes, `${name} source size`).toBeLessThan(1024 * 1024);

  // HMR/reconcile must not re-route an unbound arrow.
  const arrowBefore = await page.evaluate(() => {
    const ed = (window as any).__solidrawEditor;
    return ed.getCurrentPageShapes().filter((s: any) => s.type === "arrow")
      .map((s: any) => ({ id: s.id, x: s.x, y: s.y, rotation: s.rotation, start: s.props.start, end: s.props.end, bend: s.props.bend, bindings: ed.getBindingsFromShape(s.id, "arrow").length }));
  });
  save(FILE, read(FILE) + "\n// hmr touch after conversion\n");
  await expectEditorSyncIdle(page, { timeout: 60_000, ms: 600 });
  const arrowAfter = await page.evaluate(() => {
    const ed = (window as any).__solidrawEditor;
    return ed.getCurrentPageShapes().filter((s: any) => s.type === "arrow")
      .map((s: any) => ({ id: s.id, x: s.x, y: s.y, rotation: s.rotation, start: s.props.start, end: s.props.end, bend: s.props.bend, bindings: ed.getBindingsFromShape(s.id, "arrow").length }));
  });
  expect(arrowAfter).toEqual(arrowBefore);
  expect(arrowAfter.every((a: any) => a.bindings === 0)).toBe(true);

  console.log("CONVERT_ROW " + JSON.stringify(row));
  return row;
}

const REPRESENTATIVES: Array<{ name: string; source?: string; pick?: string }> = [
  { name: "flowchart-custom", source: CUSTOM_FLOWCHART },
  { name: "flowchart-example", pick: "flowchart LR" },
  { name: "sequence", pick: "sequenceDiagram" },
  { name: "class", pick: "classDiagram" },
  { name: "state", pick: "stateDiagram-v2" },
  { name: "er", pick: "erDiagram" },
  { name: "gantt", pick: "gantt" },
  { name: "pie", pick: "pie showData" },
  { name: "mindmap", pick: "mindmap" },
  { name: "gitgraph", pick: "gitGraph" },
  { name: "sankey", pick: "sankey" },
  { name: "xychart", pick: "xychart" },
];

for (const rep of REPRESENTATIVES) {
  test(`converts ${rep.name} with geometry fidelity`, async ({ page }) => {
    test.setTimeout(180_000);
    const source = rep.source ?? pickSource(rep.pick!);
    await convertAndVerify(page, rep.name, source);
  });
}

test("the converter accounts for every diagram in the example page", async ({ page }) => {
  test.setTimeout(180_000);
  await openEditor(page, { pageName: "Diagrams" });
  await expect.poll(() => page.evaluate(() => {
    const ed = (window as any).__solidrawEditor;
    return ed.getCurrentPageShapes().filter((s: any) => s.type === "solidraw-mermaid" && s.props.fontReady).length;
  }), { timeout: 45_000 }).toBeGreaterThan(0);

  const rows = await page.evaluate(() => {
    const ed = (window as any).__solidrawEditor;
    const shapes = ed.getCurrentPageShapes().filter((s: any) => s.type === "solidraw-mermaid");
    return shapes.map((s: any) => {
      const r = (window as any).__solidrawConvertDiagram(s.id);
      if (!r.ok) return {
        firstLine: String(s.props.source).split("\n")[0], ok: false, reason: r.reason, error: r.error,
        painted: 0, shapes: 0, merged: 0, approximations: 0, omissions: 0, maxBoundsError: 0,
      };
      const rep = r.report;
      const accounting = rep.painted === rep.converted + rep.merged + rep.omitted && rep.mapping.length === rep.painted;
      const paths = rep.mapping.flatMap((m: any) => m.targetPaths);
      return {
        firstLine: String(s.props.source).split("\n")[0],
        ok: accounting,
        reason: accounting ? undefined : "accounting",
        painted: rep.painted, shapes: rep.shapes, merged: rep.merged,
        approximations: rep.approximations.length, omissions: rep.omissions.length,
        maxBoundsError: rep.maxBoundsError, mapping: rep.mapping.length, targetPaths: paths.length,
        groups: rep.groups, textRuns: rep.textRuns,
      };
    });
  });
  console.log("EVERY_DIAGRAM_ROWS " + JSON.stringify(rows));
  save(path.join(ARTIFACTS, "mermaid-convert-every-diagram.json"), JSON.stringify(rows, null, 2));
  expect(rows.length).toBeGreaterThanOrEqual(30);
  for (const row of rows) {
    expect(row.ok, `${row.firstLine}: ${row.reason} ${row.error ?? ""}`).toBe(true);
    expect(row.painted).toBeGreaterThan(0);
    expect(row.shapes).toBeGreaterThan(0);
  }
});
