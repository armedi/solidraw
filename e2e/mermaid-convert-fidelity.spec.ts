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

registerExampleIsolation();

const FILE = path.resolve("examples/basic/pages/diagrams.tsx");
const file = "pages/diagrams.tsx";
const BOUNDS_TOL = 1.5;
const OUTLINE_TOL = 1.5;
const TEXT_POS_TOL = 3;
const TEXT_SIZE_TOL = 0.10;

type Point = { x: number; y: number };
type Bounds = [number, number, number, number];
type SourceItem = {
  tag: string; className: string; dataId: string | null; text?: string;
  localBbox: Bounds; pageBbox: Bounds; fontSize?: number;
  points: Point[][]; closed: boolean; rounded?: boolean; rotation?: number;
};
type TargetItem = {
  stable: string; type: string; bounds: Bounds; outline: Point[][];
  start?: Point; end?: Point; arrowheadStart?: string; arrowheadEnd?: string;
  scale?: number; text?: string; bindings: number;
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
      items.push({
        tag, className: el.getAttribute("class") ?? "", dataId: el.getAttribute("data-id"),
        text: el.textContent ?? "", localBbox: bboxOf(localCorners), pageBbox: bboxOf(pageCorners),
        fontSize: fontPx, points, closed, rounded, rotation,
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
      targets.set(stable, {
        stable, type: s.type, bounds: [b.x, b.y, b.w, b.h],
        outline: outlinePolys(s),
        ...(start ? { start, end } : {}),
        arrowheadStart: s.props.arrowheadStart, arrowheadEnd: s.props.arrowheadEnd,
        scale: s.props.scale, text: textOf(s),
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

type Row = {
  name: string; ok: boolean; reason?: string; painted: number; shapes: number;
  merged: number; approximations: number; omissions: number; sourceBytes: number;
  maxBoundsError: number; maxOutlineError: number; maxTextCenterError: number; maxTextSizeError: number;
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
      const text = targets.find((t) => t.type === "text");
      expect(text, "text target").toBeTruthy();
      const srcCx = src.pageBbox[0] + src.pageBbox[2] / 2;
      const srcCy = src.pageBbox[1] + src.pageBbox[3] / 2;
      const dstCx = text!.bounds[0] + text!.bounds[2] / 2;
      const dstCy = text!.bounds[1] + text!.bounds[3] / 2;
      maxTextCenter = Math.max(maxTextCenter, Math.hypot(srcCx - dstCx, srcCy - dstCy));
      expect(Math.hypot(srcCx - dstCx, srcCy - dstCy)).toBeLessThanOrEqual(TEXT_POS_TOL);
      const srcFont = src.fontSize ?? 16;
      const dstFont = 18 * (text!.scale ?? 1);
      maxTextSize = Math.max(maxTextSize, Math.abs(dstFont - srcFont) / srcFont);
      expect(Math.abs(dstFont - srcFont) / srcFont).toBeLessThanOrEqual(TEXT_SIZE_TOL);
      // Rotated text's axis-aligned shape box includes tldraw's line-height
      // around the rotated glyph box; position and font size still hold.
      if (Math.abs(src.rotation ?? 0) < 0.01) {
        // tldraw text has a 16 px minimum width at scale 1; a single narrow
        // glyph may therefore get a wider box while its glyph stays put.
        const minWidth = 16 * (text!.scale ?? 1);
        const allowance = Math.max(3, src.pageBbox[2] * TEXT_SIZE_TOL) + Math.max(0, minWidth - src.pageBbox[2]);
        expect(Math.abs(text!.bounds[2] - src.pageBbox[2]), `text width #${m.sourceIndex}`).toBeLessThanOrEqual(allowance);
        expect(Math.abs(text!.bounds[3] - src.pageBbox[3]), `text height #${m.sourceIndex}`).toBeLessThanOrEqual(Math.max(3, src.pageBbox[3] * TEXT_SIZE_TOL));
      }
      expect(plainText(text!)).toBe(src.text!.replace(/\s+/g, " ").trim());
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
  await page.screenshot({ path: path.join(ARTIFACTS, `mermaid-convert-${name}-before.png`) });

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
    await page.evaluate(() => (window as any).__solidrawRefreshScene?.());
    try {
      await expect.poll(targetsExist, { timeout: 15_000 }).toBe(true);
    } catch {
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
  const row = assess(name, converted, recorded, measured);
  row.sourceBytes = Buffer.byteLength(written);
  expect(row.sourceBytes, `${name} source size`).toBeLessThan(1024 * 1024);

  await zoomToShape(page, group!.id);
  await page.screenshot({ path: path.join(ARTIFACTS, `mermaid-convert-${name}-after.png`) });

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
