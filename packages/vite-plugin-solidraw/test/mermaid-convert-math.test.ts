import { describe, expect, test } from "vitest";
import {
  boundsError, boundsOfPoints, circleFrom3, densifyRing, dist, fitCircularArc,
  fitDiamond, fitRectangle, fitTriangle, maxCircleDeviation,
  polylineHausdorff, round2, simplifyPolyline, unionBounds,
} from "../src/mermaid/convert/geometry.ts";
import {
  colorDistance, mapDash, mapFill, mapStroke, mapStrokeColor, nearestPalette, parseCssColor, renderedStrokeWidth,
  type PaletteEntry, type StrokeEntry,
} from "../src/mermaid/convert/color.ts";

// Rendered tones, not style names: fill="solid" paints .semi,
// fill="semi" paints theme.solid, fill="fill" paints .fill.
const palette: PaletteEntry[] = [
  { name: "black", fill: "solid", rgb: { r: 232, g: 232, b: 232 } },
  { name: "grey", fill: "solid", rgb: { r: 236, g: 238, b: 240 } },
  { name: "grey", fill: "fill", rgb: { r: 159, g: 168, b: 178 } },
  { name: "blue", fill: "solid", rgb: { r: 220, g: 225, b: 248 } },
  { name: "blue", fill: "fill", rgb: { r: 68, g: 101, b: 233 } },
  { name: "black", fill: "fill", rgb: { r: 29, g: 29, b: 29 } },
  { name: "black", fill: "semi", rgb: { r: 252, g: 255, b: 254 } },
  { name: "grey", fill: "semi", rgb: { r: 252, g: 255, b: 254 } },
];
const strokes: StrokeEntry[] = [
  { name: "black", rgb: { r: 29, g: 29, b: 29 } },
  { name: "grey", rgb: { r: 159, g: 168, b: 178 } },
  { name: "blue", rgb: { r: 68, g: 101, b: 233 } },
];

describe("geometry maths", () => {
  test("rounds to two decimals, including negative zero", () => {
    expect(round2(1.23456)).toBe(1.23);
    expect(round2(-1.005)).toBe(-1);
    expect(round2(-0.001)).toBe(0);
  });

  test("simplifies collinear samples but keeps shape corners", () => {
    const line = Array.from({ length: 51 }, (_, i) => ({ x: i, y: 0 }));
    expect(simplifyPolyline(line, 0.1)).toEqual([{ x: 0, y: 0 }, { x: 50, y: 0 }]);
    const corner = [{ x: 0, y: 0 }, { x: 10, y: 0 }, { x: 10, y: 10 }];
    expect(simplifyPolyline(corner, 0.1)).toHaveLength(3);
  });

  test("densifies a closed ring without duplicating its closing point", () => {
    const ring = [{ x: 0, y: 0 }, { x: 10, y: 0 }, { x: 10, y: 10 }, { x: 0, y: 0 }];
    const dense = densifyRing(ring, 1);
    expect(dense.length).toBeGreaterThan(20);
    expect(dist(dense[0]!, dense[dense.length - 1]!)).toBeGreaterThan(0.5);
    expect(polylineHausdorff(ring, [...dense, dense[0]!], true, true)).toBeLessThan(0.01);
  });

  test("fits a circle and a signed tldraw arc bend", () => {
    const pts = Array.from({ length: 21 }, (_, i) => {
      const a = (i / 20) * Math.PI;
      return { x: Math.cos(a) * 50, y: Math.sin(a) * 50 };
    });
    const circle = circleFrom3(pts[0]!, pts[10]!, pts[20]!)!;
    expect(circle.r).toBeCloseTo(50, 6);
    expect(maxCircleDeviation(pts, circle)).toBeLessThan(1e-6);
    const fit = fitCircularArc(pts)!;
    expect(fit.deviation).toBeLessThan(1e-6);
    expect(Math.abs(fit.bend)).toBeGreaterThan(0);
    // tldraw bends through chordMid + perp * -bend.
    const mid = pts[10]!;
    const chordMid = { x: (pts[0]!.x + pts[20]!.x) / 2, y: (pts[0]!.y + pts[20]!.y) / 2 };
    const u = { x: pts[20]!.x - pts[0]!.x, y: pts[20]!.y - pts[0]!.y };
    const l = Math.hypot(u.x, u.y);
    const perp = { x: -u.y / l, y: u.x / l };
    const c = { x: chordMid.x - perp.x * fit.bend, y: chordMid.y - perp.y * fit.bend };
    expect(dist(c, mid)).toBeLessThan(1e-6);
  });

  test("rejects a non-circular S route", () => {
    const pts = Array.from({ length: 41 }, (_, i) => {
      const t = i / 40;
      return { x: t * 100, y: Math.sin(t * Math.PI * 2) * 30 };
    });
    const fit = fitCircularArc(pts);
    expect(fit === null || fit.deviation > 1).toBe(true);
  });

  test("fits axis-aligned and rotated rectangles", () => {
    const axis = [{ x: 10, y: 20 }, { x: 110, y: 20 }, { x: 110, y: 70 }, { x: 10, y: 70 }];
    expect(fitRectangle(axis)).toMatchObject({ x: 10, y: 20, w: 100, h: 50, rotation: 0 });
    const a = (Math.PI / 6);
    const rot = axis.map((p) => ({ x: p.x * Math.cos(a) - p.y * Math.sin(a), y: p.x * Math.sin(a) + p.y * Math.cos(a) }));
    const fit = fitRectangle(rot)!;
    const degrees = ((fit.rotation * 180) / Math.PI + 360) % 360;
    if (Math.abs(fit.w - 100) < 1e-5) {
      expect(fit.h).toBeCloseTo(50, 5);
      expect(degrees).toBeCloseTo(30, 5);
    } else {
      // Swapping w/h and adding 90° describes the same rectangle corners.
      expect(fit.w).toBeCloseTo(50, 5);
      expect(fit.h).toBeCloseTo(100, 5);
      expect(degrees).toBeCloseTo(120, 5);
    }
  });

  test("fits a diamond and an isosceles triangle", () => {
    const diamond = [{ x: 50, y: 0 }, { x: 100, y: 40 }, { x: 50, y: 80 }, { x: 0, y: 40 }];
    expect(fitDiamond(diamond)).toMatchObject({ x: 0, y: 0, w: 100, h: 80 });
    const tri = [{ x: 50, y: 0 }, { x: 100, y: 80 }, { x: 0, y: 80 }];
    const fit = fitTriangle(tri)!;
    expect(fit.w).toBeCloseTo(100, 6);
    expect(fit.h).toBeCloseTo(80, 6);
    expect(fit.rotation).toBeCloseTo(0, 6);
    expect(fitTriangle([{ x: 0, y: 0 }, { x: 100, y: 80 }, { x: 0, y: 80 }])).toBeNull();
  });

  test("unions bounds and reports edge error", () => {
    expect(unionBounds([{ x: 0, y: 0, w: 10, h: 10 }, { x: 20, y: 5, w: 5, h: 20 }]))
      .toEqual({ x: 0, y: 0, w: 25, h: 25 });
    expect(boundsError({ x: 0, y: 0, w: 10, h: 10 }, { x: 1, y: -1, w: 10, h: 10 })).toBe(1);
    expect(boundsOfPoints([{ x: 2, y: 3 }, { x: -1, y: 9 }])).toEqual({ x: -1, y: 3, w: 3, h: 6 });
  });
});

describe("colour and style maths", () => {
  test("parses the computed colour formats Chromium emits", () => {
    expect(parseCssColor("rgb(236, 238, 240)")).toEqual({ r: 236, g: 238, b: 240, a: 1 });
    expect(parseCssColor("rgba(10, 20, 30, 0.5)")).toEqual({ r: 10, g: 20, b: 30, a: 0.5 });
    expect(parseCssColor("#0f08")).toEqual({ r: 0, g: 255, b: 0, a: 136 / 255 });
    expect(parseCssColor("none")).toBeNull();
    expect(parseCssColor("url(#grad)")).toBeNull();
  });

  test("maps dashes by their pattern density", () => {
    expect(mapDash("3px, 4px")).toBe("dashed");
    expect(mapDash("1 3")).toBe("dotted");
    expect(mapDash("none")).toBe("solid");
    expect(mapDash("6 3")).toBe("dashed");
  });

  test("picks the rendered tone that matches each source fill", () => {
    expect(nearestPalette({ r: 236, g: 238, b: 240 }, palette)!.entry)
      .toEqual({ name: "grey", fill: "solid", rgb: { r: 236, g: 238, b: 240 } });
    const pastel = mapFill({ r: 236, g: 238, b: 240, a: 1 }, 1, palette, "grey");
    expect(pastel).toEqual({ color: "grey", fill: "solid", opacity: 1 });
    const saturated = mapFill({ r: 68, g: 101, b: 233, a: 1 }, 1, palette, "black");
    expect(saturated).toEqual({ color: "blue", fill: "fill", opacity: 1 });
    const nearBackground = mapFill({ r: 252, g: 255, b: 254, a: 1 }, 1, palette, "grey");
    expect(nearBackground).toEqual({ color: "grey", fill: "semi", opacity: 1 });
    const translucent = mapFill({ r: 159, g: 168, b: 178, a: 0.5 }, 0.5, palette, "grey");
    expect(translucent).toEqual({ color: "grey", fill: "fill", opacity: 0.5 });
    expect(mapFill(null, 0, palette).fill).toBe("none");
    expect(nearestPalette({ r: 29, g: 29, b: 29 }, palette)!.entry.name).toBe("black");
    expect(mapStrokeColor({ r: 68, g: 101, b: 233, a: 1 }, strokes)).toBe("blue");
  });

  test("rendered stroke width follows size s and the draw 3x rule", () => {
    expect(renderedStrokeWidth("geo", 0.5)).toBe(1);
    expect(renderedStrokeWidth("line", 0.5)).toBe(1);
    expect(renderedStrokeWidth("arrow", 0.5)).toBe(1);
    expect(renderedStrokeWidth("draw", 0.5)).toBe(1.5);
  });

  test("maps stroke widths to size s plus scale", () => {
    expect(mapStroke(1, "geo")).toEqual({ size: "s", scale: 0.5 });
    expect(mapStroke(3, "draw")).toEqual({ size: "s", scale: 1 });
    expect(mapStroke(0, "line").scale).toBeLessThan(0.05);
    expect(colorDistance({ r: 0, g: 0, b: 0 }, { r: 255, g: 255, b: 255 })).toBeGreaterThan(90);
  });
});
