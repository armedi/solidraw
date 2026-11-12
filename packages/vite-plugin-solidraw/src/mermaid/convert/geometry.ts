/** Pure 2D maths used by the Pele-SVG converter. No DOM access. */

export type Point = { x: number; y: number };
export type Bounds = { x: number; y: number; w: number; h: number };

export function round2(n: number): number {
  const r = Math.round(n * 100) / 100;
  return Object.is(r, -0) ? 0 : r;
}

export function clamp(n: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, n));
}

export const EPSILON = 1e-6;

export function dist(a: Point, b: Point): number {
  return Math.hypot(a.x - b.x, a.y - b.y);
}

export function sub(a: Point, b: Point): Point {
  return { x: a.x - b.x, y: a.y - b.y };
}

export function add(a: Point, b: Point): Point {
  return { x: a.x + b.x, y: a.y + b.y };
}

export function mul(a: Point, k: number): Point {
  return { x: a.x * k, y: a.y * k };
}

export function mid(a: Point, b: Point): Point {
  return { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
}

export function dot(a: Point, b: Point): number {
  return a.x * b.x + a.y * b.y;
}

export function cross(a: Point, b: Point): number {
  return a.x * b.y - a.y * b.x;
}

export function len(a: Point): number {
  return Math.hypot(a.x, a.y);
}

export function normalize(a: Point): Point {
  const l = len(a);
  return l < EPSILON ? { x: 0, y: 0 } : { x: a.x / l, y: a.y / l };
}

/** Rotate by `rad` around the origin (screen coords: positive is clockwise). */
export function rotate(p: Point, rad: number): Point {
  const c = Math.cos(rad), s = Math.sin(rad);
  return { x: p.x * c - p.y * s, y: p.x * s + p.y * c };
}

export function boundsOfPoints(points: readonly Point[]): Bounds {
  if (!points.length) return { x: 0, y: 0, w: 0, h: 0 };
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const p of points) {
    minX = Math.min(minX, p.x); minY = Math.min(minY, p.y);
    maxX = Math.max(maxX, p.x); maxY = Math.max(maxY, p.y);
  }
  return { x: minX, y: minY, w: maxX - minX, h: maxY - minY };
}

export function unionBounds(list: readonly Bounds[]): Bounds | null {
  let out: Bounds | null = null;
  for (const b of list) {
    if (!out) out = { ...b };
    else {
      const x = Math.min(out.x, b.x), y = Math.min(out.y, b.y);
      const r = Math.max(out.x + out.w, b.x + b.w), bo = Math.max(out.y + out.h, b.y + b.h);
      out = { x, y, w: r - x, h: bo - y };
    }
  }
  return out;
}

export function boundsError(a: Bounds, b: Bounds): number {
  return Math.max(
    Math.abs(a.x - b.x), Math.abs(a.y - b.y),
    Math.abs(a.x + a.w - (b.x + b.w)), Math.abs(a.y + a.h - (b.y + b.h)),
  );
}

export function boundsCenter(b: Bounds): Point {
  return { x: b.x + b.w / 2, y: b.y + b.h / 2 };
}

export function distanceToSegment(p: Point, a: Point, b: Point): number {
  const ab = sub(b, a);
  const l2 = dot(ab, ab);
  if (l2 < EPSILON) return dist(p, a);
  const t = clamp(dot(sub(p, a), ab) / l2, 0, 1);
  return dist(p, { x: a.x + ab.x * t, y: a.y + ab.y * t });
}

/** Maximum distance from any point in `points` to the polyline `line`. */
export function maxDistanceToPolyline(points: readonly Point[], line: readonly Point[], closed = false): number {
  if (!line.length) return Infinity;
  let max = 0;
  const segments = closed ? line.length : line.length - 1;
  for (const p of points) {
    let best = Infinity;
    for (let i = 0; i < segments; i++) {
      const a = line[i]!, b = line[(i + 1) % line.length]!;
      best = Math.min(best, distanceToSegment(p, a, b));
    }
    if (segments <= 0) best = Math.min(best, dist(p, line[0]!));
    max = Math.max(max, best);
  }
  return max;
}

/** Symmetric max distance between two polylines (sampled, not curve-exact). */
export function polylineHausdorff(a: readonly Point[], b: readonly Point[], aClosed = false, bClosed = false): number {
  return Math.max(maxDistanceToPolyline(a, b, bClosed), maxDistanceToPolyline(b, a, aClosed));
}

/** Ramer–Douglas–Peucker simplification; keeps the first and last point. */
export function simplifyPolyline(points: readonly Point[], tolerance: number): Point[] {
  if (points.length <= 2) return points.map((p) => ({ ...p }));
  const tol = Math.max(0, tolerance);
  const keep = new Uint8Array(points.length);
  keep[0] = keep[points.length - 1] = 1;
  const stack: Array<[number, number]> = [[0, points.length - 1]];
  while (stack.length) {
    const [first, last] = stack.pop()!;
    if (last <= first + 1) continue;
    let maxD = -1, maxI = -1;
    for (let i = first + 1; i < last; i++) {
      const d = distanceToSegment(points[i]!, points[first]!, points[last]!);
      if (d > maxD) { maxD = d; maxI = i; }
    }
    if (maxD > tol) {
      keep[maxI] = 1;
      stack.push([first, maxI], [maxI, last]);
    }
  }
  const out: Point[] = [];
  for (let i = 0; i < points.length; i++) if (keep[i]) out.push({ ...points[i]! });
  return out;
}

export function polylineLength(points: readonly Point[]): number {
  let l = 0;
  for (let i = 1; i < points.length; i++) l += dist(points[i - 1]!, points[i]!);
  return l;
}

/** Resample a closed ring so native freehand fills follow its edges closely. */
export function densifyRing(points: readonly Point[], maxStep = 2, maxPoints = 1200): Point[] {
  const ring = points.length > 1 && dist(points[0]!, points[points.length - 1]!) < 0.01
    ? points.slice(0, -1)
    : points.slice();
  if (ring.length < 3) return ring.map((p) => ({ ...p }));
  const simplified = simplifyPolyline([...ring, ring[0]!], 0.08);
  const base = simplified.slice(0, -1);
  const perimeter = polylineLength([...base, base[0]!]);
  const step = Math.max(0.5, maxStep, perimeter / Math.max(16, maxPoints));
  const out: Point[] = [];
  for (let i = 0; i < base.length; i++) {
    const a = base[i]!, b = base[(i + 1) % base.length]!;
    const n = Math.max(1, Math.ceil(dist(a, b) / step));
    for (let j = 0; j < n; j++) {
      const t = j / n;
      out.push({ x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t });
      if (out.length >= maxPoints) return out;
    }
  }
  return out;
}

export function pointAtLength(points: readonly Point[], length: number): Point {
  if (!points.length) return { x: 0, y: 0 };
  if (length <= 0) return { ...points[0]! };
  let remaining = length;
  for (let i = 1; i < points.length; i++) {
    const a = points[i - 1]!, b = points[i]!;
    const d = dist(a, b);
    if (remaining <= d) return { x: a.x + ((b.x - a.x) * remaining) / d, y: a.y + ((b.y - a.y) * remaining) / d };
    remaining -= d;
  }
  return { ...points[points.length - 1]! };
}

export type Circle = { cx: number; cy: number; r: number };

/** Circle through three non-collinear points, or null. */
export function circleFrom3(a: Point, b: Point, c: Point): Circle | null {
  const d = 2 * (a.x * (b.y - c.y) + b.x * (c.y - a.y) + c.x * (a.y - b.y));
  if (Math.abs(d) < 1e-9) return null;
  const a2 = a.x * a.x + a.y * a.y, b2 = b.x * b.x + b.y * b.y, c2 = c.x * c.x + c.y * c.y;
  const cx = (a2 * (b.y - c.y) + b2 * (c.y - a.y) + c2 * (a.y - b.y)) / d;
  const cy = (a2 * (c.x - b.x) + b2 * (a.x - c.x) + c2 * (b.x - a.x)) / d;
  return { cx, cy, r: Math.hypot(a.x - cx, a.y - cy) };
}

export function maxCircleDeviation(points: readonly Point[], circle: Circle): number {
  let max = 0;
  for (const p of points) max = Math.max(max, Math.abs(Math.hypot(p.x - circle.cx, p.y - circle.cy) - circle.r));
  return max;
}

export type ArcFit = { circle: Circle; bend: number; deviation: number };

/**
 * Fit one circular arc to an ordered route. `bend` is the signed tldraw arrow
 * bend: tldraw bends through chordMid + perp(chord) * -bend.
 */
export function fitCircularArc(points: readonly Point[]): ArcFit | null {
  if (points.length < 3) return null;
  const length = polylineLength(points);
  if (length < 2) return null;
  const start = points[0]!, end = points[points.length - 1]!;
  const middle = pointAtLength(points, length / 2);
  const circle = circleFrom3(start, middle, end);
  if (!circle || circle.r < 0.01) return null;
  // A full/near-full circle cannot be represented by a tldraw arrow arc.
  const chord = dist(start, end);
  if (chord < circle.r * 0.05) return null;
  const deviation = maxCircleDeviation(points, circle);
  const chordMid = mid(start, end);
  const u = normalize(sub(end, start));
  const perp = { x: -u.y, y: u.x };
  const bend = -dot(sub(middle, chordMid), perp);
  return { circle, bend, deviation };
}

/** A route is straight when every sample is within `tol` of the start→end chord. */
export function isStraightRoute(points: readonly Point[], tol = 0.35): boolean {
  if (points.length <= 2) return true;
  const a = points[0]!, b = points[points.length - 1]!;
  for (const p of points) if (distanceToSegment(p, a, b) > tol) return false;
  return true;
}

export type RectFit = { x: number; y: number; w: number; h: number; rotation: number };
export type TriangleFit = { x: number; y: number; w: number; h: number; rotation: number; apex: Point; baseA: Point; baseB: Point };

function closeRing(points: readonly Point[]): Point[] {
  if (points.length > 1 && dist(points[0]!, points[points.length - 1]!) < 0.01) return points.slice(0, -1).map((p) => ({ ...p }));
  return points.map((p) => ({ ...p }));
}

/** Axis-aligned-or-rotated rectangle through four corners, or null. */
export function fitRectangle(points: readonly Point[], tol = 0.4): RectFit | null {
  const ring = closeRing(simplifyPolyline(points, Math.max(0.08, tol * 0.5)));
  if (ring.length !== 4) return null;
  let best: { fit: RectFit; err: number } | null = null;
  for (let i = 0; i < 4; i++) {
    const p0 = ring[i]!, p1 = ring[(i + 1) % 4]!, p2 = ring[(i + 2) % 4]!, p3 = ring[(i + 3) % 4]!;
    const u = sub(p1, p0), v = sub(p3, p0);
    const w = len(u), h = len(v);
    if (w < 0.01 || h < 0.01) continue;
    if (Math.abs(dot(u, v)) / (w * h) > 0.01) continue;
    const opposite = { x: p0.x + u.x + v.x, y: p0.y + u.y + v.y };
    const err = Math.max(Math.abs(dist(p0, p2) - Math.hypot(w, h)), dist(p2, opposite));
    if (err > tol) continue;
    const rotation = Math.atan2(u.y, u.x);
    if (!best || err < best.err) best = { fit: { x: p0.x, y: p0.y, w, h, rotation }, err };
  }
  return best && best.err <= tol ? best.fit : null;
}

/**
 * Isosceles triangle matching tldraw's geo triangle (apex at local (w/2,0),
 * base at local y=h). `points` must be a closed three-vertex ring.
 */
export function fitTriangle(points: readonly Point[], tol = 0.4): TriangleFit | null {
  const ring = closeRing(simplifyPolyline(points, Math.max(0.08, tol * 0.5)));
  if (ring.length !== 3) return null;
  let best: { fit: TriangleFit; err: number } | null = null;
  for (let i = 0; i < 3; i++) {
    const apex = ring[i]!, b = ring[(i + 1) % 3]!, c = ring[(i + 2) % 3]!;
    const baseMid = mid(b, c);
    const base = dist(b, c);
    const h = dist(apex, baseMid);
    if (base < 0.01 || h < 0.01) continue;
    if (Math.abs(dist(apex, b) - dist(apex, c)) > tol) continue;
    const v = sub(apex, baseMid);
    const rotation = Math.atan2(v.x, -v.y);
    const x = apex.x - (base / 2) * Math.cos(rotation);
    const y = apex.y - (base / 2) * Math.sin(rotation);
    const fit = { x, y, w: base, h, rotation, apex, baseA: b, baseB: c };
    const c2 = Math.cos(rotation), s2 = Math.sin(rotation);
    const p = (lx: number, ly: number): Point => ({ x: x + lx * c2 - ly * s2, y: y + lx * s2 + ly * c2 });
    const expected = [p(base / 2, 0), p(0, h), p(base, h)];
    const actual = [apex, b, c];
    // Match each expected vertex to the nearest actual vertex.
    const err = Math.max(...expected.map((e) => Math.min(...actual.map((a) => dist(a, e)))));
    if (!best || err < best.err) best = { fit, err };
  }
  return best && best.err <= tol ? best.fit : null;
}

/** Axis-aligned diamond through the four bbox side midpoints. */
export function fitDiamond(points: readonly Point[], tol = 0.5): RectFit | null {
  const ring = closeRing(simplifyPolyline(points, Math.max(0.08, tol * 0.5)));
  if (ring.length !== 4) return null;
  const b = boundsOfPoints(ring);
  if (b.w < 0.01 || b.h < 0.01) return null;
  const expected = [
    { x: b.x + b.w / 2, y: b.y },
    { x: b.x + b.w, y: b.y + b.h / 2 },
    { x: b.x + b.w / 2, y: b.y + b.h },
    { x: b.x, y: b.y + b.h / 2 },
  ];
  const err = Math.max(...expected.map((e) => Math.min(...ring.map((p) => dist(p, e)))));
  return err <= tol ? { x: b.x, y: b.y, w: b.w, h: b.h, rotation: 0 } : null;
}

/** Bounds of an ellipse of w×h rotated by `rotation` about its own center. */
export function rotatedEllipseBounds(w: number, h: number, rotation: number): { w: number; h: number } {
  const c = Math.cos(rotation), s = Math.sin(rotation);
  return { w: Math.hypot(w * c, h * s), h: Math.hypot(w * s, h * c) };
}

/** Bounds of a w×h box rotated by `rotation` about its origin. */
export function rotatedRectBounds(w: number, h: number, rotation: number): { x: number; y: number; w: number; h: number } {
  const c = Math.cos(rotation), s = Math.sin(rotation);
  const pts = [
    { x: 0, y: 0 }, { x: w * c, y: w * s },
    { x: w * c - h * s, y: w * s + h * c }, { x: -h * s, y: h * c },
  ];
  const b = boundsOfPoints(pts);
  return b;
}
