/**
 * Turn a Mermaid SVG (already laid out) into a tree of native SoliDraw shape
 * descriptions. Geometry comes from attributes, transforms, and path data so
 * the same SVG yields the same parts in the browser and in unit tests.
 * Colors prefer getComputedStyle when the SVG is live, and fall back to the
 * SVG stylesheet plus presentation attributes.
 */

export type Pt = { x: number; y: number };

export type MermaidPart = {
  id: string;
  tag: string;
  x: number;
  y: number;
  w?: number;
  h?: number;
  text?: string;
  props: Record<string, unknown>;
  children: MermaidPart[];
  /** Part id of the shape this arrow starts on. */
  startBind?: string;
  /** Part id of the shape this arrow ends on. */
  endBind?: string;
  /** Parent-local arrow terminals when unbound, or before binding overrides them. */
  start?: Pt;
  end?: Pt;
};

type Box = { x: number; y: number; w: number; h: number };

type Mat = { a: number; b: number; c: number; d: number; e: number; f: number };

type Paint = {
  fill: string;
  stroke: string;
  strokeWidth: number;
  dash: "solid" | "dashed" | "dotted";
  fontSize: number;
  markerEnd: string;
  markerStart: string;
  opacity: number;
};

type Draft = {
  id: string;
  tag: string;
  box: Box;
  /** Expanded hit box used only to attach arrows. */
  bindBox: Box;
  text?: string;
  props: Record<string, unknown>;
  children: Draft[];
  startBind?: string;
  endBind?: string;
  start?: Pt;
  end?: Pt;
  worldPoints?: Pt[];
  kind: "frame" | "node" | "arrow" | "line" | "draw" | "text" | "note";
  /** Decorative overlaps (venn, pie) are allowed. Diagram nodes are not. */
  allowOverlap?: boolean;
  /** Sequence messages already name both actors; keep Mermaid's endpoints. */
  keepRoute?: boolean;
  /** Compartment rules, as offsets from the box center. */
  dividerOffsets?: number[];
};

const IDM: Mat = { a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 };

const PALETTE: Array<[string, number, number, number]> = [
  ["black", 29, 29, 29],
  ["grey", 144, 144, 144],
  ["light-violet", 214, 188, 255],
  ["violet", 146, 84, 222],
  ["blue", 66, 99, 235],
  ["light-blue", 77, 171, 247],
  ["yellow", 250, 176, 5],
  ["orange", 247, 103, 7],
  ["green", 64, 192, 87],
  ["light-green", 140, 233, 154],
  ["light-red", 255, 135, 135],
  ["red", 224, 49, 49],
  ["white", 255, 255, 255],
];

const SKIP = new Set([
  "style",
  "defs",
  "marker",
  "script",
  "title",
  "desc",
  "clippath",
  "lineargradient",
  "radialgradient",
  "pattern",
  "mask",
  "symbol",
  "metadata",
]);

const r2 = (n: number) => Math.round(n * 100) / 100;

function num(v: string | null | undefined, fallback = 0) {
  const n = Number(v);
  return v == null || v === "" || Number.isNaN(n) ? fallback : n;
}

function tagName(el: Element) {
  return el.tagName.toLowerCase();
}

function classes(el: Element): string[] {
  return (el.getAttribute("class") || "").split(/\s+/).filter(Boolean);
}

function hasClass(el: Element, name: string) {
  return classes(el).includes(name);
}

function classHas(el: Element, re: RegExp) {
  return classes(el).some((c) => re.test(c));
}

function mul(m: Mat, n: Mat): Mat {
  return {
    a: m.a * n.a + m.c * n.b,
    b: m.b * n.a + m.d * n.b,
    c: m.a * n.c + m.c * n.d,
    d: m.b * n.c + m.d * n.d,
    e: m.a * n.e + m.c * n.f + m.e,
    f: m.b * n.e + m.d * n.f + m.f,
  };
}

function apply(m: Mat, x: number, y: number): Pt {
  return { x: m.a * x + m.c * y + m.e, y: m.b * x + m.d * y + m.f };
}

function parseTransform(raw: string | null): Mat {
  if (!raw) return IDM;
  let m = IDM;
  const re = /(matrix|translate|scale|rotate|skewX|skewY)\s*\(([^)]*)\)/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(raw))) {
    const kind = match[1];
    const args = match[2]!.split(/[\s,]+/).map(Number).filter((n) => !Number.isNaN(n));
    let next = IDM;
    if (kind === "matrix" && args.length >= 6) {
      next = { a: args[0]!, b: args[1]!, c: args[2]!, d: args[3]!, e: args[4]!, f: args[5]! };
    } else if (kind === "translate") {
      next = { a: 1, b: 0, c: 0, d: 1, e: args[0] ?? 0, f: args[1] ?? 0 };
    } else if (kind === "scale") {
      const sx = args[0] ?? 1;
      const sy = args[1] ?? sx;
      next = { a: sx, b: 0, c: 0, d: sy, e: 0, f: 0 };
    } else if (kind === "rotate") {
      const ang = ((args[0] ?? 0) * Math.PI) / 180;
      const cos = Math.cos(ang);
      const sin = Math.sin(ang);
      next = { a: cos, b: sin, c: -sin, d: cos, e: 0, f: 0 };
      if (args.length >= 3) {
        const tx = args[1]!;
        const ty = args[2]!;
        next = mul(mul({ a: 1, b: 0, c: 0, d: 1, e: tx, f: ty }, next), { a: 1, b: 0, c: 0, d: 1, e: -tx, f: -ty });
      }
    } else if (kind === "skewX") {
      next = { a: 1, b: 0, c: Math.tan(((args[0] ?? 0) * Math.PI) / 180), d: 1, e: 0, f: 0 };
    } else if (kind === "skewY") {
      next = { a: 1, b: Math.tan(((args[0] ?? 0) * Math.PI) / 180), c: 0, d: 1, e: 0, f: 0 };
    }
    m = mul(m, next);
  }
  return m;
}

function worldMatrix(el: Element): Mat {
  const chain: Element[] = [];
  let n: Element | null = el;
  while (n && n.tagName) {
    chain.push(n);
    n = n.parentElement;
  }
  let m = IDM;
  for (let i = chain.length - 1; i >= 0; i--) m = mul(m, parseTransform(chain[i]!.getAttribute("transform")));
  return m;
}

function boxFromPoints(pts: Pt[]): Box {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const p of pts) {
    minX = Math.min(minX, p.x);
    minY = Math.min(minY, p.y);
    maxX = Math.max(maxX, p.x);
    maxY = Math.max(maxY, p.y);
  }
  if (!Number.isFinite(minX)) return { x: 0, y: 0, w: 0, h: 0 };
  return { x: minX, y: minY, w: Math.max(0, maxX - minX), h: Math.max(0, maxY - minY) };
}

function transformBox(box: Box, m: Mat): Box {
  const pts = [
    apply(m, box.x, box.y),
    apply(m, box.x + box.w, box.y),
    apply(m, box.x, box.y + box.h),
    apply(m, box.x + box.w, box.y + box.h),
  ];
  return boxFromPoints(pts);
}

type CssRule = { selectors: string[]; decls: Record<string, string> };

function parseStylesheet(svg: Element): CssRule[] {
  const rules: CssRule[] = [];
  for (const styleEl of svg.querySelectorAll("style")) {
    const css = styleEl.textContent || "";
    const re = /([^{}]+)\{([^{}]*)\}/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(css))) {
      const decls: Record<string, string> = {};
      for (const part of m[2]!.split(";")) {
        const i = part.indexOf(":");
        if (i < 0) continue;
        const k = part.slice(0, i).trim().toLowerCase();
        const v = part.slice(i + 1).trim();
        if (k && v && !v.includes("!important") ? true : k) decls[k] = v.replace(/!important/g, "").trim();
      }
      const selectors = m[1]!.split(",").map((s) => s.trim()).filter(Boolean);
      if (selectors.length && Object.keys(decls).length) rules.push({ selectors, decls });
    }
  }
  return rules;
}

function matchCompound(part: string, el: Element): boolean {
  const cls = new Set(classes(el));
  const id = el.getAttribute("id");
  const tag = tagName(el);
  const tokens = part.match(/([.#][A-Za-z0-9_-]+|[A-Za-z*][A-Za-z0-9_-]*)/g);
  if (!tokens?.length) return false;
  for (const tok of tokens) {
    if (tok.startsWith(".")) {
      if (!cls.has(tok.slice(1))) return false;
    } else if (tok.startsWith("#")) {
      if (id !== tok.slice(1)) return false;
    } else if (tok !== "*" && tag !== tok.toLowerCase()) return false;
  }
  return true;
}

function matchesSelector(selector: string, el: Element): boolean {
  const cleaned = selector.replace(/:[a-z-]+(\([^)]*\))?/gi, "").trim();
  const parts = cleaned.split(/\s+/).filter(Boolean);
  if (!parts.length) return false;
  if (!matchCompound(parts[parts.length - 1]!, el)) return false;
  let cur: Element | null = el;
  for (let i = parts.length - 2; i >= 0; i--) {
    const want = parts[i]!;
    let a: Element | null = cur?.parentElement ?? null;
    let found = false;
    while (a) {
      if (matchCompound(want, a)) {
        found = true;
        cur = a;
        break;
      }
      a = a.parentElement;
    }
    if (!found) return false;
  }
  return true;
}

function cssDecls(el: Element, rules: CssRule[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const rule of rules) {
    if (rule.selectors.some((s) => matchesSelector(s, el))) Object.assign(out, rule.decls);
  }
  return out;
}

function parseColor(raw: string | null | undefined): { r: number; g: number; b: number; a: number } | null {
  if (!raw) return null;
  const s = raw.trim().toLowerCase();
  if (!s || s === "none" || s === "transparent" || s === "currentcolor") return null;
  const hex = s.match(/^#([0-9a-f]{3,8})$/i);
  if (hex) {
    let h = hex[1]!;
    if (h.length === 3) h = h.split("").map((c) => c + c).join("");
    const n = parseInt(h.slice(0, 6), 16);
    const a = h.length >= 8 ? parseInt(h.slice(6, 8), 16) / 255 : 1;
    return { r: (n >> 16) & 255, g: (n >> 8) & 255, b: n & 255, a };
  }
  const rgb = s.match(/^rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)(?:[,\s/]+([\d.]+))?\s*\)$/);
  if (rgb) return { r: +rgb[1]!, g: +rgb[2]!, b: +rgb[3]!, a: rgb[4] != null ? +rgb[4]! : 1 };
  return null;
}

function nearestColor(raw: string | null | undefined, fallback: string): string {
  const c = parseColor(raw);
  if (!c) return fallback;
  let best = fallback;
  let bestD = Infinity;
  for (const [name, r, g, b] of PALETTE) {
    const d = (c.r - r) ** 2 + (c.g - g) ** 2 + (c.b - b) ** 2;
    if (d < bestD) {
      bestD = d;
      best = name;
    }
  }
  return best;
}

function dashOf(raw: string | null | undefined, cls: string[]): Paint["dash"] {
  if (cls.includes("edge-pattern-dotted")) return "dotted";
  if (cls.includes("edge-pattern-dashed")) return "dashed";
  if (!raw || raw === "none" || raw === "0") return "solid";
  const nums = raw.split(/[\s,]+/).map(Number).filter((n) => !Number.isNaN(n) && n > 0);
  if (!nums.length) return "solid";
  const avg = nums.reduce((a, b) => a + b, 0) / nums.length;
  return avg <= 2.5 ? "dotted" : "dashed";
}

function paintOf(el: Element, rules: CssRule[]): Paint {
  const attr = (name: string) => el.getAttribute(name);
  const style: Record<string, string> = {};
  for (const part of (attr("style") || "").split(";")) {
    const i = part.indexOf(":");
    if (i < 0) continue;
    style[part.slice(0, i).trim().toLowerCase()] = part.slice(i + 1).trim();
  }
  const css = cssDecls(el, rules);
  const pick = (name: string) => css[name] || style[name] || attr(name) || "";
  let fill = pick("fill");
  let stroke = pick("stroke");
  let sw = pick("stroke-width");
  let dash = pick("stroke-dasharray");
  let fontSize = pick("font-size");
  let markerEnd = pick("marker-end");
  let markerStart = pick("marker-start");
  let opacity = pick("opacity") || pick("fill-opacity") || "1";
  if (typeof getComputedStyle === "function") {
    try {
      const cs = getComputedStyle(el);
      if (cs && (cs.fill || cs.stroke || cs.strokeWidth)) {
        if (cs.fill) fill = cs.fill;
        if (cs.stroke) stroke = cs.stroke;
        if (cs.strokeWidth) sw = cs.strokeWidth;
        if (cs.strokeDasharray) dash = cs.strokeDasharray;
        if (cs.fontSize) fontSize = cs.fontSize;
        if (cs.opacity) opacity = cs.opacity;
      }
    } catch {
      /* linkedom and detached nodes */
    }
  }
  const cls = classes(el);
  return {
    fill,
    stroke,
    strokeWidth: num(sw.replace("px", ""), 1),
    dash: dashOf(dash, cls),
    fontSize: num(fontSize.replace("px", ""), 16) || 16,
    markerEnd: markerEnd || attr("marker-end") || "",
    markerStart: markerStart || attr("marker-start") || "",
    opacity: num(opacity, 1),
  };
}

function headFromMarker(url: string): string {
  if (!url || url === "none") return "none";
  const id = url.toLowerCase();
  if (id.includes("onlyone") || id.includes("exactlyone")) return "bar";
  if (id.includes("zeroorone")) return "dot";
  if (id.includes("ormore") || id.includes("many")) return "arrow";
  if (id.includes("extension") || id.includes("inheritance")) return "triangle";
  if (id.includes("composition") || id.includes("aggregation") || id.includes("diamond")) return "diamond";
  if (id.includes("cross")) return "bar";
  if (id.includes("circle") || id.includes("dot") || id.includes("bullet")) return "dot";
  return "arrow";
}

function sizeFrom(paint: Paint, cls: string[]): "s" | "m" | "l" | "xl" {
  if (cls.includes("edge-thickness-thick") || paint.strokeWidth >= 3.2) return "l";
  if (paint.fontSize >= 22) return "xl";
  if (paint.fontSize >= 18 || paint.strokeWidth >= 2.2) return "l";
  if (paint.fontSize <= 12) return "s";
  return "m";
}

/** ER and requirement diagrams paint the fill and the outline as two equal paths. */
function mergeSiblingPaint(node: Element, shape: Element, paint: Paint, rules: CssRule[]): Paint {
  const box = worldBox(shape);
  if (!box) return paint;
  const strokeOk = !!parseColor(paint.stroke) && paint.strokeWidth > 0;
  const fillOk = !!parseColor(paint.fill) && (parseColor(paint.fill)?.a ?? 0) > 0.04;
  if (strokeOk && fillOk) return paint;
  let stroke = paint.stroke;
  let strokeWidth = paint.strokeWidth;
  let dash = paint.dash;
  let fill = paint.fill;
  for (const sib of node.querySelectorAll("path, rect, polygon, ellipse, circle")) {
    if (sib === shape) continue;
    const sb = worldBox(sib);
    if (!sb || sb.w < 4 || sb.h < 4) continue;
    if (Math.abs(sb.w - box.w) > 6 || Math.abs(sb.h - box.h) > 6) continue;
    if (Math.abs(sb.x + sb.w / 2 - (box.x + box.w / 2)) > 6) continue;
    if (Math.abs(sb.y + sb.h / 2 - (box.y + box.h / 2)) > 6) continue;
    const sp = paintOf(sib, rules);
    if (!strokeOk && parseColor(sp.stroke) && sp.strokeWidth > 0) {
      stroke = sp.stroke;
      strokeWidth = sp.strokeWidth;
      dash = sp.dash;
    }
    if (!fillOk && parseColor(sp.fill) && (parseColor(sp.fill)?.a ?? 0) > 0.04) fill = sp.fill;
    if (parseColor(stroke) && strokeWidth > 0 && parseColor(fill)) break;
  }
  return { ...paint, stroke, strokeWidth, dash, fill };
}

/** Horizontal rules Mermaid draws between a title and its attributes or members. */
function compartmentDividerOffsets(node: Element, box: Box, rules: CssRule[]): number[] {
  const cy = box.y + box.h / 2;
  const seen = new Set<number>();
  const offsets: number[] = [];
  for (const el of node.querySelectorAll("path, line, rect")) {
    const b = worldBox(el);
    if (!b || b.w < box.w * 0.55 || b.h > 3) continue;
    const paint = paintOf(el, rules);
    if (!parseColor(paint.stroke) || paint.strokeWidth <= 0) continue;
    const y = b.y + b.h / 2;
    if (y <= box.y + 2 || y >= box.y + box.h - 2) continue;
    const key = Math.round(y);
    if (seen.has(key)) continue;
    seen.add(key);
    offsets.push(y - cy);
  }
  return offsets;
}

function styleProps(paint: Paint, cls: string[], filled: boolean): Record<string, unknown> {
  const fillColor = parseColor(paint.fill);
  const strokeColor = parseColor(paint.stroke);
  const light = !!fillColor && (fillColor.r + fillColor.g + fillColor.b) / 3 > 210;
  const colorSource = strokeColor ? paint.stroke : paint.fill;
  return {
    color: nearestColor(colorSource, "black"),
    fill: filled && fillColor && fillColor.a > 0.05 ? (light ? "semi" : "solid") : "none",
    dash: paint.dash,
    size: sizeFrom(paint, cls),
    font: "sans",
    labelColor: "black",
  };
}

function blockText(root: Element): string {
  const lines: string[] = [];
  const walk = (node: Node) => {
    if (node.nodeType === 3) {
      const t = (node.textContent || "").replace(/\s+/g, " ");
      if (!t.trim()) return;
      if (!lines.length) lines.push("");
      lines[lines.length - 1] += t;
      return;
    }
    if (node.nodeType !== 1) return;
    const el = node as Element;
    const tag = tagName(el);
    if (tag === "style" || tag === "script" || tag === "title" || tag === "desc") return;
    const block = tag === "br" || tag === "p" || tag === "div" || tag === "tspan" || tag === "li";
    if (block && lines.length && lines[lines.length - 1] !== "") lines.push("");
    for (const c of el.childNodes) walk(c);
    if ((tag === "p" || tag === "div") && lines.length && lines[lines.length - 1] !== "") lines.push("");
  };
  walk(root);
  return lines.map((l) => l.trim()).filter(Boolean).join("\n");
}

/** Class members and ER attributes live in sibling `.nodeLabel`s, not the title. */
function compartmentText(root: Element): string | null {
  const groups = [...root.querySelectorAll("g.label")];
  if (groups.length < 2) return null;
  const lines: string[] = [];
  let pendingType = "";
  for (const g of groups) {
    const cls = classes(g).join(" ");
    if (cls.includes("attribute-keys") || cls.includes("attribute-comment")) continue;
    const text = blockText(g.querySelector(".nodeLabel") ?? g);
    if (!text) continue;
    if (cls.includes("attribute-type")) {
      pendingType = text;
      continue;
    }
    if (cls.includes("attribute-name")) {
      lines.push(pendingType ? `${pendingType} ${text}` : text);
      pendingType = "";
      continue;
    }
    if (pendingType) {
      lines.push(pendingType);
      pendingType = "";
    }
    lines.push(text);
  }
  if (pendingType) lines.push(pendingType);
  return lines.length ? lines.join("\n") : null;
}

function labelText(root: Element): string {
  const compartments = compartmentText(root);
  if (compartments) return compartments;
  const label = root.querySelector(".nodeLabel, .edgeLabel, .sectionTitle, .messageText, .loopText, .noteText");
  return blockText(label ?? root);
}

function localBox(el: Element): Box | null {
  const tag = tagName(el);
  if (tag === "rect") {
    return { x: num(el.getAttribute("x")), y: num(el.getAttribute("y")), w: num(el.getAttribute("width")), h: num(el.getAttribute("height")) };
  }
  if (tag === "circle") {
    const r = num(el.getAttribute("r"));
    const cx = num(el.getAttribute("cx"));
    const cy = num(el.getAttribute("cy"));
    return { x: cx - r, y: cy - r, w: r * 2, h: r * 2 };
  }
  if (tag === "ellipse") {
    const rx = num(el.getAttribute("rx"));
    const ry = num(el.getAttribute("ry"));
    const cx = num(el.getAttribute("cx"));
    const cy = num(el.getAttribute("cy"));
    return { x: cx - rx, y: cy - ry, w: rx * 2, h: ry * 2 };
  }
  if (tag === "line") {
    const x1 = num(el.getAttribute("x1"));
    const y1 = num(el.getAttribute("y1"));
    const x2 = num(el.getAttribute("x2"));
    const y2 = num(el.getAttribute("y2"));
    return boxFromPoints([{ x: x1, y: y1 }, { x: x2, y: y2 }]);
  }
  if (tag === "polygon" || tag === "polyline") {
    const pts = parsePoints(el.getAttribute("points") || "");
    return pts.length ? boxFromPoints(pts) : null;
  }
  if (tag === "path") {
    const pts = pathPoints(el.getAttribute("d") || "");
    return pts.length ? boxFromPoints(pts) : null;
  }
  if (tag === "foreignobject") {
    return { x: num(el.getAttribute("x")), y: num(el.getAttribute("y")), w: num(el.getAttribute("width")), h: num(el.getAttribute("height")) };
  }
  if (tag === "text") {
    let x = num(el.getAttribute("x"));
    const y = num(el.getAttribute("y"));
    const size = 16;
    const text = (el.textContent || "").replace(/\s+/g, " ").trim();
    const w = Math.max(8, text.length * size * 0.55);
    const style = el.getAttribute("style") || "";
    const anchor = el.getAttribute("text-anchor") || /text-anchor:\s*([\w-]+)/.exec(style)?.[1] || "";
    if (anchor === "middle") x -= w / 2;
    else if (anchor === "end") x -= w;
    return { x, y: y - size, w, h: size * 1.2 };
  }
  return null;
}

function unionBounds(el: Element): Box | null {
  const boxes: Box[] = [];
  const consider = tagName(el) === "g" || tagName(el) === "svg" ? [...el.querySelectorAll("rect, circle, ellipse, polygon, path, line, text")] : [el];
  for (const child of consider) {
    const b = worldBox(child);
    if (b && b.w + b.h > 0) boxes.push(b);
  }
  if (!boxes.length) return null;
  return boxFromPoints(boxes.flatMap((b) => [{ x: b.x, y: b.y }, { x: b.x + b.w, y: b.y + b.h }]));
}

function worldBox(el: Element): Box | null {
  const local = localBox(el);
  if (!local || (local.w === 0 && local.h === 0 && tagName(el) !== "line")) return null;
  return transformBox(local, worldMatrix(el));
}

function parsePoints(raw: string): Pt[] {
  const nums = raw.match(/[-+]?(?:\d*\.\d+|\d+)(?:e[-+]?\d+)?/gi)?.map(Number) ?? [];
  const pts: Pt[] = [];
  for (let i = 0; i + 1 < nums.length; i += 2) pts.push({ x: nums[i]!, y: nums[i + 1]! });
  return pts;
}

function pathPoints(d: string): Pt[] {
  const tokens = d.match(/[a-zA-Z]|[-+]?(?:\d*\.\d+|\d+)(?:e[-+]?\d+)?/gi);
  if (!tokens) return [];
  let i = 0;
  let cmd = "";
  let cx = 0;
  let cy = 0;
  let sx = 0;
  let sy = 0;
  let prevCtrl: Pt | null = null;
  const out: Pt[] = [];
  const push = (x: number, y: number) => {
    cx = x;
    cy = y;
    out.push({ x, y });
  };
  const read = () => (i < tokens.length && !/^[a-zA-Z]$/.test(tokens[i]!) ? Number(tokens[i++]) : null);
  while (i < tokens.length) {
    if (/^[a-zA-Z]$/.test(tokens[i]!)) cmd = tokens[i++]!;
    const rel = cmd === cmd.toLowerCase();
    const c = cmd.toLowerCase();
    if (c === "z") {
      push(sx, sy);
      prevCtrl = null;
      continue;
    }
    if (c === "m") {
      const x = read();
      const y = read();
      if (x == null || y == null) break;
      cx = rel ? cx + x : x;
      cy = rel ? cy + y : y;
      sx = cx;
      sy = cy;
      push(cx, cy);
      cmd = rel ? "l" : "L";
      prevCtrl = null;
      continue;
    }
    if (c === "l") {
      const x = read();
      const y = read();
      if (x == null || y == null) break;
      push(rel ? cx + x : x, rel ? cy + y : y);
      prevCtrl = null;
      continue;
    }
    if (c === "h") {
      const x = read();
      if (x == null) break;
      push(rel ? cx + x : x, cy);
      prevCtrl = null;
      continue;
    }
    if (c === "v") {
      const y = read();
      if (y == null) break;
      push(cx, rel ? cy + y : y);
      prevCtrl = null;
      continue;
    }
    if (c === "c") {
      const x1 = read(), y1 = read(), x2 = read(), y2 = read(), x = read(), y = read();
      if (x1 == null || y1 == null || x2 == null || y2 == null || x == null || y == null) break;
      const p1 = { x: rel ? cx + x1 : x1, y: rel ? cy + y1 : y1 };
      const p2 = { x: rel ? cx + x2 : x2, y: rel ? cy + y2 : y2 };
      const p = { x: rel ? cx + x : x, y: rel ? cy + y : y };
      sampleCubic({ x: cx, y: cy }, p1, p2, p, out);
      prevCtrl = p2;
      cx = p.x;
      cy = p.y;
      continue;
    }
    if (c === "s") {
      const x2 = read(), y2 = read(), x = read(), y = read();
      if (x2 == null || y2 == null || x == null || y == null) break;
      const p1 = prevCtrl ? { x: 2 * cx - prevCtrl.x, y: 2 * cy - prevCtrl.y } : { x: cx, y: cy };
      const p2 = { x: rel ? cx + x2 : x2, y: rel ? cy + y2 : y2 };
      const p = { x: rel ? cx + x : x, y: rel ? cy + y : y };
      sampleCubic({ x: cx, y: cy }, p1, p2, p, out);
      prevCtrl = p2;
      cx = p.x;
      cy = p.y;
      continue;
    }
    if (c === "q") {
      const x1 = read(), y1 = read(), x = read(), y = read();
      if (x1 == null || y1 == null || x == null || y == null) break;
      const p1 = { x: rel ? cx + x1 : x1, y: rel ? cy + y1 : y1 };
      const p = { x: rel ? cx + x : x, y: rel ? cy + y : y };
      sampleQuad({ x: cx, y: cy }, p1, p, out);
      prevCtrl = p1;
      cx = p.x;
      cy = p.y;
      continue;
    }
    if (c === "t") {
      const x = read(), y = read();
      if (x == null || y == null) break;
      const p1: Pt = prevCtrl ? { x: 2 * cx - prevCtrl.x, y: 2 * cy - prevCtrl.y } : { x: cx, y: cy };
      const p = { x: rel ? cx + x : x, y: rel ? cy + y : y };
      sampleQuad({ x: cx, y: cy }, p1, p, out);
      prevCtrl = p1;
      cx = p.x;
      cy = p.y;
      continue;
    }
    if (c === "a") {
      const rx = read(), ry = read(), ang = read(), fa = read(), fs = read(), x = read(), y = read();
      if (rx == null || ry == null || ang == null || fa == null || fs == null || x == null || y == null) break;
      const p = { x: rel ? cx + x : x, y: rel ? cy + y : y };
      sampleArc({ x: cx, y: cy }, p, rx, ry, ang, fa, fs, out);
      prevCtrl = null;
      cx = p.x;
      cy = p.y;
      continue;
    }
    break;
  }
  return out;
}

function sampleCubic(p0: Pt, p1: Pt, p2: Pt, p3: Pt, out: Pt[]) {
  for (let s = 1; s <= 8; s++) {
    const t = s / 8;
    const u = 1 - t;
    out.push({
      x: u ** 3 * p0.x + 3 * u ** 2 * t * p1.x + 3 * u * t ** 2 * p2.x + t ** 3 * p3.x,
      y: u ** 3 * p0.y + 3 * u ** 2 * t * p1.y + 3 * u * t ** 2 * p2.y + t ** 3 * p3.y,
    });
  }
}

function sampleQuad(p0: Pt, p1: Pt, p2: Pt, out: Pt[]) {
  for (let s = 1; s <= 6; s++) {
    const t = s / 6;
    const u = 1 - t;
    out.push({
      x: u ** 2 * p0.x + 2 * u * t * p1.x + t ** 2 * p2.x,
      y: u ** 2 * p0.y + 2 * u * t * p1.y + t ** 2 * p2.y,
    });
  }
}

function sampleArc(p0: Pt, p1: Pt, rx: number, ry: number, angle: number, large: number, sweep: number, out: Pt[]) {
  const phi = (angle * Math.PI) / 180;
  const cos = Math.cos(phi);
  const sin = Math.sin(phi);
  let rxAbs = Math.abs(rx);
  let ryAbs = Math.abs(ry);
  if (rxAbs < 1e-6 || ryAbs < 1e-6) {
    out.push(p1);
    return;
  }
  const dx = (p0.x - p1.x) / 2;
  const dy = (p0.y - p1.y) / 2;
  const x1 = cos * dx + sin * dy;
  const y1 = -sin * dx + cos * dy;
  const lam = (x1 * x1) / (rxAbs * rxAbs) + (y1 * y1) / (ryAbs * ryAbs);
  if (lam > 1) {
    const s = Math.sqrt(lam);
    rxAbs *= s;
    ryAbs *= s;
  }
  const sign = large === sweep ? -1 : 1;
  const sq = Math.max(0, (rxAbs * rxAbs * ryAbs * ryAbs - rxAbs * rxAbs * y1 * y1 - ryAbs * ryAbs * x1 * x1) / (rxAbs * rxAbs * y1 * y1 + ryAbs * ryAbs * x1 * x1 || 1));
  const coef = sign * Math.sqrt(sq);
  const cxp = coef * ((rxAbs * y1) / ryAbs);
  const cyp = coef * (-(ryAbs * x1) / rxAbs);
  const cx = cos * cxp - sin * cyp + (p0.x + p1.x) / 2;
  const cy = sin * cxp + cos * cyp + (p0.y + p1.y) / 2;
  const ang = (u: number, v: number) => Math.atan2(v, u);
  const start = ang((x1 - cxp) / rxAbs, (y1 - cyp) / ryAbs);
  let delta = ang((-x1 - cxp) / rxAbs, (-y1 - cyp) / ryAbs) - start;
  if (sweep === 0 && delta > 0) delta -= 2 * Math.PI;
  if (sweep === 1 && delta < 0) delta += 2 * Math.PI;
  const steps = Math.max(6, Math.ceil(Math.abs(delta) / (Math.PI / 8)));
  for (let s = 1; s <= steps; s++) {
    const t = start + (delta * s) / steps;
    const x = cx + rxAbs * Math.cos(t) * cos - ryAbs * Math.sin(t) * sin;
    const y = cy + rxAbs * Math.cos(t) * sin + ryAbs * Math.sin(t) * cos;
    out.push({ x, y });
  }
}

function isDiamond(pts: Pt[]): boolean {
  if (pts.length !== 4) return false;
  const b = boxFromPoints(pts);
  let corners = 0;
  for (const p of pts) {
    const onX = Math.abs(p.x - b.x) < 1.5 || Math.abs(p.x - (b.x + b.w)) < 1.5;
    const onY = Math.abs(p.y - b.y) < 1.5 || Math.abs(p.y - (b.y + b.h)) < 1.5;
    if (onX && onY) corners++;
  }
  return corners === 0;
}

function shapeTag(el: Element, box: Box): string {
  const tag = tagName(el);
  if (tag === "circle" || tag === "ellipse") return "ellipse";
  if (tag === "rect") {
    const rx = num(el.getAttribute("rx"));
    if (rx >= box.h * 0.35 && box.w > box.h * 1.15) return "oval";
    return "rect";
  }
  if (tag === "polygon") {
    const pts = parsePoints(el.getAttribute("points") || "");
    if (pts.length === 3) return "triangle";
    if (pts.length === 4) return isDiamond(pts) ? "diamond" : "rhombus";
    if (pts.length === 5) return "pentagon";
    if (pts.length === 6) return "hexagon";
    if (pts.length === 8) return "octagon";
    return "rect";
  }
  if (tag === "path") {
    const d = el.getAttribute("d") || "";
    const closed = /z/i.test(d);
    if (!closed) return "line";
    if (Math.abs(box.w - box.h) / Math.max(box.w, box.h, 1) < 0.2) return "ellipse";
    if (box.w > box.h * 1.3 && /[cqas]/i.test(d)) return "oval";
    return "rect";
  }
  return "rect";
}

function pathClosed(d: string) {
  return /z\s*$/i.test(d.trim()) || /z/i.test(d);
}

function bendOf(pts: Pt[]): number {
  if (pts.length < 3) return 0;
  const a = pts[0]!;
  const b = pts[pts.length - 1]!;
  let far = pts[Math.floor(pts.length / 2)]!;
  let farD = -1;
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const len = Math.hypot(dx, dy) || 1;
  for (const p of pts) {
    const cross = Math.abs(dx * (p.y - a.y) - dy * (p.x - a.x)) / len;
    if (cross > farD) {
      farD = cross;
      far = p;
    }
  }
  const cross = (dx * (far.y - a.y) - dy * (far.x - a.x)) / len;
  return r2(cross);
}

/** tldraw geo labels use size "s": 18px sans, 16px padding each side, line-height 1.35. */
const LABEL_FONT = 18;
const LABEL_PAD = 16;
const LINE_H = LABEL_FONT * 1.35;

let measureCanvas: HTMLCanvasElement | null = null;

function textWidth(text: string): number {
  if (typeof document !== "undefined") {
    try {
      measureCanvas ??= document.createElement("canvas");
      const ctx = measureCanvas.getContext("2d");
      if (ctx) {
        ctx.font = `${LABEL_FONT}px tldraw_sans, sans-serif`;
        const w = ctx.measureText(text).width;
        if (w > 0) return w * 1.06;
      }
    } catch {
      /* unit tests have no canvas */
    }
  }
  return text.length * LABEL_FONT * 0.62;
}

function requiredLabelBox(text: string, tag: string): { w: number; h: number } {
  const lines = text.split("\n").map((l) => l.trim()).filter(Boolean);
  const use = lines.length ? lines : [text];
  let maxW = 8;
  for (const line of use) {
    maxW = Math.max(maxW, textWidth(line));
    for (const word of line.split(/\s+/)) if (word) maxW = Math.max(maxW, textWidth(word));
  }
  const extra = tag === "diamond" ? maxW * 0.2 : tag === "ellipse" || tag === "oval" ? maxW * 0.28 : tag === "hexagon" ? maxW * 0.16 : 4;
  return {
    w: Math.ceil(maxW + LABEL_PAD * 2 + extra),
    h: Math.ceil(use.length * LINE_H + LABEL_PAD * 2 + (tag === "diamond" || tag === "ellipse" ? LINE_H * 0.45 : 8)),
  };
}

function inflateBox(b: Box, p: number): Box {
  return { x: b.x - p, y: b.y - p, w: b.w + p * 2, h: b.h + p * 2 };
}

function intersection(a: Box, b: Box): { ox: number; oy: number } | null {
  const ox = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x);
  const oy = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y);
  if (ox <= 0 || oy <= 0) return null;
  return { ox, oy };
}

function roleOf(d: Draft): string {
  const meta = d.props.meta;
  if (!meta || typeof meta !== "object") return "";
  return String((meta as { solidrawMermaidRole?: string }).solidrawMermaidRole ?? "");
}

function translateDraft(d: Draft, dx: number, dy: number, arrows: Draft[]) {
  const prev = { ...d.box };
  d.box = { ...d.box, x: d.box.x + dx, y: d.box.y + dy };
  d.bindBox = { ...d.box };
  d.props.w = r2(d.box.w);
  d.props.h = r2(d.box.h);
  for (const arrow of arrows) {
    if (arrow.start && distToRect(arrow.start, prev) <= 28) {
      arrow.start = { x: arrow.start.x + dx, y: arrow.start.y + dy };
    }
    if (arrow.end && distToRect(arrow.end, prev) <= 28) {
      arrow.end = { x: arrow.end.x + dx, y: arrow.end.y + dy };
    }
  }
}

function growToFit(d: Draft) {
  if (!d.text || (d.kind !== "node" && d.kind !== "note")) return;
  if (d.allowOverlap) return;
  d.props.size = "s";
  const need = requiredLabelBox(d.text, d.tag);
  let nw = Math.max(d.box.w, need.w);
  let nh = Math.max(d.box.h, need.h);
  const nearlySquare = Math.abs(d.box.w - d.box.h) <= Math.max(d.box.w, d.box.h) * 0.2;
  if ((d.tag === "ellipse" || d.tag === "diamond") && nearlySquare) {
    const side = Math.max(nw, nh);
    nw = side;
    nh = side;
  }
  const cx = d.box.x + d.box.w / 2;
  const cy = d.box.y + d.box.h / 2;
  d.box = { x: cx - nw / 2, y: cy - nh / 2, w: nw, h: nh };
  d.bindBox = { ...d.box };
  d.props.w = r2(nw);
  d.props.h = r2(nh);
}

function arrowLength(a: Draft): number {
  if (!a.start || !a.end) return 0;
  return Math.hypot(a.end.x - a.start.x, a.end.y - a.start.y);
}

function nearestNode(point: Pt, nodes: Draft[], maxDist: number): Draft | null {
  let best: Draft | null = null;
  let bestD = maxDist;
  for (const n of nodes) {
    const d = distToRect(point, n.box);
    if (d < bestD) {
      bestD = d;
      best = n;
    }
  }
  return best;
}

/** One arrow per connected node pair. Split ER/class segments share that pair. */
function mergeRelationArrows(drafts: Draft[]) {
  const nodes = drafts.filter((d) => d.kind === "node" || d.kind === "note");
  const arrows = drafts.filter((d) => d.kind === "arrow" && d.start && d.end);
  const groups = new Map<string, Draft[]>();
  for (const arrow of arrows) {
    const s = nearestNode(arrow.start!, nodes, 80);
    const e = nearestNode(arrow.end!, nodes, 80);
    if (!s || !e || s === e) continue;
    const key = [s.id, e.id].sort().join("|");
    const list = groups.get(key) ?? [];
    list.push(arrow);
    groups.set(key, list);
  }
  const drop = new Set<Draft>();
  for (const list of groups.values()) {
    if (list.length < 2) continue;
    const labels = new Set(list.map((a) => (a.text || "").trim()).filter(Boolean));
    // Two labeled transitions between the same states (start / done) are not one edge.
    if (labels.size > 1) continue;
    list.sort((a, b) => arrowLength(b) - arrowLength(a));
    const keep = list[0]!;
    for (const extra of list.slice(1)) {
      if (extra.text && !keep.text) keep.text = extra.text;
      for (const side of ["arrowheadStart", "arrowheadEnd"] as const) {
        const cur = String(keep.props[side] ?? "none");
        const nxt = String(extra.props[side] ?? "none");
        if ((cur === "none" || cur === "") && nxt && nxt !== "none") keep.props[side] = nxt;
      }
      if (String(extra.props.dash) === "dashed" || String(extra.props.dash) === "dotted") keep.props.dash = extra.props.dash;
      drop.add(extra);
    }
  }
  if (!drop.size) return;
  for (let i = drafts.length - 1; i >= 0; i--) if (drop.has(drafts[i]!)) drafts.splice(i, 1);
}

function dropDuplicateLabels(drafts: Draft[]) {
  const hosts = drafts.filter((d) => d.text && (d.kind === "node" || d.kind === "note" || d.kind === "arrow"));
  const drop = new Set<Draft>();
  for (const text of drafts) {
    if (text.kind !== "text" || !text.text) continue;
    const label = text.text.trim();
    const c = { x: text.box.x + text.box.w / 2, y: text.box.y + text.box.h / 2 };
    const covered = hosts.some((host) => {
      const lines = (host.text ?? "").split("\n").map((l) => l.trim());
      if (!lines.includes(label) && host.text?.trim() !== label) return false;
      return inside(c, host.box, 10) || distToRect(c, host.box) < 16;
    });
    if (covered) drop.add(text);
  }
  for (let i = drafts.length - 1; i >= 0; i--) if (drop.has(drafts[i]!)) drafts.splice(i, 1);
}

function layoutFixes(drafts: Draft[]) {
  mergeRelationArrows(drafts);
  for (const d of drafts) growToFit(d);
  dropDuplicateLabels(drafts);

  const nodes = drafts.filter((d) => roleOf(d) === "node" && !d.allowOverlap);
  const frames = drafts.filter((d) => d.kind === "frame");
  const arrows = drafts.filter((d) => d.kind === "arrow");
  const home = new Map<Draft, Draft | null>();
  for (const n of nodes) {
    const c = { x: n.box.x + n.box.w / 2, y: n.box.y + n.box.h / 2 };
    let best: Draft | null = null;
    let area = Infinity;
    for (const f of frames) {
      if (!inside(c, f.box, 1)) continue;
      const a = f.box.w * f.box.h;
      if (a < area) {
        area = a;
        best = f;
      }
    }
    home.set(n, best);
  }

  const pushApart = (a: Draft, b: Draft, hit: { ox: number; oy: number }) => {
    const ac = { x: a.box.x + a.box.w / 2, y: a.box.y + a.box.h / 2 };
    const bc = { x: b.box.x + b.box.w / 2, y: b.box.y + b.box.h / 2 };
    const dx = bc.x - ac.x;
    const dy = bc.y - ac.y;
    if (hit.ox <= hit.oy) {
      const push = hit.ox / 2 + 1;
      const sign = dx >= 0 ? 1 : -1;
      translateDraft(a, -sign * push, 0, arrows);
      translateDraft(b, sign * push, 0, arrows);
    } else {
      const push = hit.oy / 2 + 1;
      const sign = dy >= 0 ? 1 : -1;
      translateDraft(a, 0, -sign * push, arrows);
      translateDraft(b, 0, sign * push, arrows);
    }
  };

  for (let iter = 0; iter < 50; iter++) {
    let moved = false;
    for (let i = 0; i < nodes.length; i++) {
      for (let j = i + 1; j < nodes.length; j++) {
        const a = nodes[i]!;
        const b = nodes[j]!;
        if (home.get(a) !== home.get(b)) continue;
        const hit = intersection(inflateBox(a.box, 6), inflateBox(b.box, 6));
        if (!hit) continue;
        pushApart(a, b, hit);
        moved = true;
      }
    }
    for (const n of nodes) {
      if (home.get(n)) continue;
      for (const f of frames) {
        const hit = intersection(inflateBox(n.box, 4), f.box);
        if (!hit) continue;
        const nc = { x: n.box.x + n.box.w / 2, y: n.box.y + n.box.h / 2 };
        const fc = { x: f.box.x + f.box.w / 2, y: f.box.y + f.box.h / 2 };
        const dx = nc.x - fc.x;
        const dy = nc.y - fc.y;
        if (hit.ox <= hit.oy) translateDraft(n, (dx >= 0 ? 1 : -1) * (hit.ox + 2), 0, arrows);
        else translateDraft(n, 0, (dy >= 0 ? 1 : -1) * (hit.oy + 2), arrows);
        moved = true;
      }
    }
    if (!moved) break;
  }

  for (const f of frames) {
    const kids = nodes.filter((n) => home.get(n) === f);
    if (!kids.length) continue;
    let minX = f.box.x;
    let minY = f.box.y;
    let maxX = f.box.x + f.box.w;
    let maxY = f.box.y + f.box.h;
    for (const k of kids) {
      minX = Math.min(minX, k.box.x - 16);
      minY = Math.min(minY, k.box.y - 28);
      maxX = Math.max(maxX, k.box.x + k.box.w + 16);
      maxY = Math.max(maxY, k.box.y + k.box.h + 16);
    }
    f.box = { x: minX, y: minY, w: Math.max(8, maxX - minX), h: Math.max(8, maxY - minY) };
    f.bindBox = { ...f.box };
    f.props.w = r2(f.box.w);
    f.props.h = r2(f.box.h);
  }
  addCompartmentDividers(drafts);
}

function addCompartmentDividers(drafts: Draft[]) {
  const extra: Draft[] = [];
  for (const d of drafts) {
    if (!d.dividerOffsets?.length || !d.text?.includes("\n")) continue;
    const lines = d.text.split("\n").map((l) => l.trim()).filter(Boolean);
    if (lines.length < 2) continue;
    const textH = lines.length * LINE_H;
    const top = d.box.y + (d.box.h - textH) / 2;
    const gaps: number[] = [];
    for (let i = 1; i < lines.length; i++) gaps.push(top + i * LINE_H);
    const cy = d.box.y + d.box.h / 2;
    const used = new Set<number>();
    let n = 0;
    for (const offset of d.dividerOffsets) {
      const y = cy + offset;
      let best = gaps[0]!;
      let bestD = Infinity;
      for (const g of gaps) {
        const dist = Math.abs(g - y);
        if (dist < bestD) {
          bestD = dist;
          best = g;
        }
      }
      const key = Math.round(best);
      if (used.has(key)) continue;
      used.add(key);
      n += 1;
      const yLine = r2(best);
      extra.push({
        id: `${d.id}_rule_${n}`,
        tag: "line",
        box: { x: d.box.x, y: yLine, w: d.box.w, h: 0 },
        bindBox: { x: d.box.x, y: yLine, w: d.box.w, h: 0 },
        props: { color: d.props.color ?? "black", dash: "solid", size: "s", spline: "line" },
        children: [],
        kind: "line",
        worldPoints: [
          { x: d.box.x, y: yLine },
          { x: d.box.x + d.box.w, y: yLine },
        ],
      });
    }
  }
  drafts.push(...extra);
}

function distToRect(p: Pt, b: Box): number {
  const dx = Math.max(b.x - p.x, 0, p.x - (b.x + b.w));
  const dy = Math.max(b.y - p.y, 0, p.y - (b.y + b.h));
  return Math.hypot(dx, dy);
}

function inside(p: Pt, b: Box, pad = 0) {
  return p.x >= b.x - pad && p.x <= b.x + b.w + pad && p.y >= b.y - pad && p.y <= b.y + b.h + pad;
}

export function svgToParts(svg: Element): MermaidPart[] {
  const rules = parseStylesheet(svg);
  const renderId = svg.getAttribute("id") || "";
  const used = new Set<string>();
  const uniq = (base: string) => {
    const clean = (base || "part").replace(/[^A-Za-z0-9_-]+/g, "_").replace(/^_+|_+$/g, "") || "part";
    if (!used.has(clean)) {
      used.add(clean);
      return clean;
    }
    let n = 2;
    while (used.has(`${clean}_${n}`)) n++;
    const id = `${clean}_${n}`;
    used.add(id);
    return id;
  };
  const stable = (el: Element, fallback: string) => {
    let raw = el.getAttribute("id") || el.getAttribute("data-id") || "";
    if (renderId && raw.startsWith(renderId)) raw = raw.slice(renderId.length).replace(/^[-_]/, "");
    return uniq(raw || fallback);
  };

  const consumed = new Set<Element>();
  const drafts: Draft[] = [];
  let seq = 0;

  const markTree = (el: Element) => {
    consumed.add(el);
    for (const c of el.children) markTree(c);
  };

  const primaryShape = (node: Element): Element | null => {
    const shapes = [...node.querySelectorAll("rect, circle, ellipse, polygon, path")].filter((el) => {
      if (classes(el).includes("edge-thickness-invisible")) return false;
      const host = el.parentElement;
      if (host && hasClass(host, "label")) return false;
      return true;
    });
    const area = (el: Element) => {
      const b = worldBox(el);
      if (!b) return 0;
      const bias = tagName(el) === "path" ? 0.2 : 1;
      return b.w * b.h * bias;
    };
    shapes.sort((a, b) => area(b) - area(a));
    return shapes[0] ?? null;
  };

  const boundsOf = (el: Element): Box | null => {
    const boxes: Box[] = [];
    const consider = tagName(el) === "g" ? [...el.querySelectorAll("rect, circle, ellipse, polygon, path, line, text")] : [el];
    for (const child of consider) {
      const b = worldBox(child);
      if (b && b.w + b.h > 0) boxes.push(b);
    }
    if (!boxes.length) return null;
    return boxFromPoints(boxes.flatMap((b) => [{ x: b.x, y: b.y }, { x: b.x + b.w, y: b.y + b.h }]));
  };

  const addNode = (el: Element, idHint: string) => {
    const shape = primaryShape(el) ?? el;
    let box = worldBox(shape);
    if (!box || box.w < 4 || box.h < 4) box = boundsOf(el);
    if (!box || box.w < 1 || box.h < 1) return null;
    const paint = mergeSiblingPaint(el, shape, paintOf(shape, rules), rules);
    const text = labelText(el);
    const dividerOffsets = compartmentDividerOffsets(el, box, rules);
    let tag = shapeTag(shape, box);
    if (tagName(shape) === "path") {
      const local = pathPoints(shape.getAttribute("d") || "");
      const m = worldMatrix(shape);
      const pts = local.map((p) => apply(m, p.x, p.y));
      if (pts.length) {
        const left = pts.reduce((a, p) => (p.x < a.x ? p : a));
        const right = pts.reduce((a, p) => (p.x > a.x ? p : a));
        const midY = box.y + box.h / 2;
        const caps = Math.abs(left.y - midY) < box.h * 0.2 && Math.abs(right.y - midY) < box.h * 0.2;
        const aspect = box.w / Math.max(box.h, 1);
        tag = caps && aspect > 1.35 && box.h <= 52 ? "oval" : "rect";
      } else tag = "rect";
    }
    const draft: Draft = {
      id: stable(el, idHint),
      tag,
      box,
      bindBox: { ...box },
      text: text || undefined,
      props: {
        ...styleProps(paint, classes(shape), tag !== "line"),
        w: r2(box.w),
        h: r2(box.h),
        size: "s",
        meta: {
          solidrawMermaidRole: "node",
          ...(text.includes("\n") ? { solidrawMermaidCompartment: true } : {}),
          ...(dividerOffsets.length ? { solidrawMermaidDividers: dividerOffsets.length } : {}),
        },
      },
      children: [],
      kind: "node",
      dividerOffsets: dividerOffsets.length ? dividerOffsets : undefined,
    };
    drafts.push(draft);
    markTree(el);
    return draft;
  };

  const addFrame = (el: Element, box: Box, name: string) => {
    const paint = paintOf(el, rules);
    const draft: Draft = {
      id: stable(el, `frame_${seq++}`),
      tag: "frame",
      box,
      bindBox: { ...box },
      text: name,
      props: {
        w: r2(Math.max(box.w, 8)),
        h: r2(Math.max(box.h, 8)),
        name: name || "Group",
        color: nearestColor(paint.stroke || paint.fill, "black"),
      },
      children: [],
      kind: "frame",
    };
    drafts.push(draft);
    return draft;
  };

  // Graph-style nodes (flowchart, class, state, ER, requirement, mindmap, kanban, block, C4).
  for (const node of svg.querySelectorAll("g.node, g.architecture-service")) {
    if (consumed.has(node)) continue;
    addNode(node, `node_${seq++}`);
  }

  for (const cluster of svg.querySelectorAll("g.cluster, g.statediagram-cluster")) {
    const rect = [...cluster.children].find((c) => tagName(c) === "rect") ?? cluster.querySelector("rect");
    const box = (rect && worldBox(rect)) || worldBox(cluster);
    if (!box) continue;
    const name = labelText(cluster.querySelector(".cluster-label") ?? cluster);
    addFrame(cluster, box, name);
    // Inner/outer compartment rects are the frame body. Nested state nodes stay.
    for (const r of cluster.querySelectorAll("rect, polygon")) {
      if (insideNodeGroup(r)) continue;
      markTree(r);
    }
    const label = cluster.querySelector(".cluster-label");
    if (label) markTree(label);
  }

  for (const groupRect of svg.querySelectorAll("g.architecture-groups rect")) {
    const box = worldBox(groupRect);
    if (!box) continue;
    addFrame(groupRect, box, "");
    markTree(groupRect);
  }

  const edgePaths = [
    ...svg.querySelectorAll("g.edgePaths path, g.edgePaths line, path.flowchart-link, path.edge, path.transition, line.messageLine0, line.messageLine1"),
  ];
  const arrows: Draft[] = [];
  for (const edge of edgePaths) {
    if (consumed.has(edge) || classes(edge).includes("edge-thickness-invisible")) continue;
    const draft = makeConnector(edge, rules, stable(edge, `edge_${seq++}`), true);
    if (!draft) continue;
    drafts.push(draft);
    arrows.push(draft);
    consumed.add(edge);
  }

  const edgeLabelById = new Map<string, string>();
  for (const label of svg.querySelectorAll("g.edgeLabel, text.messageText")) {
    const text = labelText(label);
    const id = label.querySelector("[data-id]")?.getAttribute("data-id") || label.getAttribute("data-id") || "";
    if (id && text) edgeLabelById.set(id, text);
    if (text && tagName(label) === "text") {
      const box = worldBox(label);
      if (box) {
        let best: Draft | null = null;
        let bestD = 64;
        const cy = box.y + box.h / 2;
        for (const arrow of arrows) {
          if (!arrow.start || !arrow.end || arrow.text) continue;
          const d = Math.abs((arrow.start.y + arrow.end.y) / 2 - cy);
          if (d < bestD) {
            bestD = d;
            best = arrow;
          }
        }
        if (best) {
          best.text = text;
          markTree(label);
        }
      }
      continue;
    }
    markTree(label);
  }
  for (const arrow of arrows) {
    const raw = arrow.id;
    for (const [id, text] of edgeLabelById) {
      if (raw === id || raw.endsWith(id) || raw.includes(id)) {
        arrow.text = text;
        break;
      }
    }
  }

  extractSequence(svg, rules, consumed, drafts, stable, addNode, markTree);
  extractGeneric(svg, rules, consumed, drafts, () => `g_${seq++}`, stable);

  cullOutside(drafts, svg);
  // Gantt geometry is sized for ~11px labels. tldraw text starts at 18px, so scale the chart up.
  if (svg.querySelector("rect.task")) scaleDrafts(drafts, 2);
  liftTextOffNodes(drafts);
  layoutFixes(drafts);
  bindArrows(drafts);
  const vb = (svg.getAttribute("viewBox") || "").split(/[\s,]+/).map(Number);
  const ox = Number.isFinite(vb[0]) ? vb[0]! : 0;
  const oy = Number.isFinite(vb[1]) ? vb[1]! : 0;
  for (const d of drafts) shiftDraft(d, -ox, -oy);
  const nested = nest(drafts);
  const holder: Draft = {
    id: "root",
    tag: "frame",
    box: { x: 0, y: 0, w: 0, h: 0 },
    bindBox: { x: 0, y: 0, w: 0, h: 0 },
    props: {},
    children: nested,
    kind: "frame",
  };
  absorbText(holder);
  return holder.children.map((d) => finalize(d, 0, 0));
}

function overlapsBox(a: Box, b: Box) {
  const ax2 = a.x + Math.max(a.w, 0.5);
  const ay2 = a.y + Math.max(a.h, 0.5);
  return ax2 >= b.x && a.x <= b.x + b.w && ay2 >= b.y && a.y <= b.y + b.h;
}

/** Drop geometry Mermaid parked far outside the diagram (gantt "today" on another year). */
/** Move a caption that hangs into a shape fully outside that shape. Labels centered on a shape stay. */
function scaleDrafts(drafts: Draft[], s: number) {
  const sc = (p: Pt) => ({ x: p.x * s, y: p.y * s });
  const sb = (b: Box): Box => ({ x: b.x * s, y: b.y * s, w: b.w * s, h: b.h * s });
  for (const d of drafts) {
    d.box = sb(d.box);
    d.bindBox = sb(d.bindBox);
    if (typeof d.props.w === "number") d.props.w = r2(d.box.w);
    if (typeof d.props.h === "number") d.props.h = r2(d.box.h);
    if (d.start) d.start = sc(d.start);
    if (d.end) d.end = sc(d.end);
    if (d.worldPoints) d.worldPoints = d.worldPoints.map(sc);
  }
}

function liftTextOffNodes(drafts: Draft[]) {
  const nodes = drafts.filter((d) => d.kind === "node" || d.kind === "frame");
  for (const text of drafts) {
    if (text.kind !== "text") continue;
    for (let i = 0; i < 6; i++) {
      const center = { x: text.box.x + text.box.w / 2, y: text.box.y + text.box.h / 2 };
      const hit = nodes.find((n) => intersection(text.box, n.box) && !inside(center, n.box, 0));
      if (!hit) break;
      const overlap = intersection(text.box, hit.box);
      if (!overlap) break;
      const above = center.y < hit.box.y + hit.box.h / 2;
      text.box = { ...text.box, y: text.box.y + (above ? -(overlap.oy + 4) : overlap.oy + 4) };
    }
  }
}

function cullOutside(drafts: Draft[], svg: Element) {
  const vb = (svg.getAttribute("viewBox") || "").trim().split(/[\s,]+/).map(Number);
  if (vb.length < 4 || !Number.isFinite(vb[2]) || !Number.isFinite(vb[3]) || vb[2]! <= 0 || vb[3]! <= 0) return;
  const pad = Math.max(vb[2]!, vb[3]!, 80);
  const bounds = { x: vb[0]! - pad, y: vb[1]! - pad, w: vb[2]! + pad * 2, h: vb[3]! + pad * 2 };
  for (let i = drafts.length - 1; i >= 0; i--) {
    const d = drafts[i]!;
    const box = d.worldPoints?.length ? boxFromPoints(d.worldPoints) : d.box;
    if (!overlapsBox(box, bounds)) drafts.splice(i, 1);
  }
}

function underClass(el: Element, name: string) {
  let n: Element | null = el;
  while (n) {
    if (classes(n).includes(name)) return true;
    n = n.parentElement;
  }
  return false;
}

function insideNodeGroup(el: Element) {
  let n: Element | null = el.parentElement;
  while (n) {
    if (classes(n).includes("node")) return true;
    n = n.parentElement;
  }
  return false;
}

function shiftDraft(d: Draft, dx: number, dy: number) {
  d.box = { ...d.box, x: d.box.x + dx, y: d.box.y + dy };
  d.bindBox = { ...d.bindBox, x: d.bindBox.x + dx, y: d.bindBox.y + dy };
  if (d.start) d.start = { x: d.start.x + dx, y: d.start.y + dy };
  if (d.end) d.end = { x: d.end.x + dx, y: d.end.y + dy };
  if (d.worldPoints) d.worldPoints = d.worldPoints.map((p) => ({ x: p.x + dx, y: p.y + dy }));
}

function makeConnector(el: Element, rules: CssRule[], id: string, preferArrow: boolean): Draft | null {
  const tag = tagName(el);
  let pts: Pt[] = [];
  if (tag === "line") {
    const m = worldMatrix(el);
    pts = [
      apply(m, num(el.getAttribute("x1")), num(el.getAttribute("y1"))),
      apply(m, num(el.getAttribute("x2")), num(el.getAttribute("y2"))),
    ];
  } else if (tag === "path" || tag === "polyline") {
    const local = tag === "path" ? pathPoints(el.getAttribute("d") || "") : parsePoints(el.getAttribute("points") || "");
    const m = worldMatrix(el);
    pts = local.map((p) => apply(m, p.x, p.y));
  }
  if (pts.length < 2) return null;
  const a = pts[0]!;
  const b = pts[pts.length - 1]!;
  if (Math.hypot(b.x - a.x, b.y - a.y) < 1 && pts.length < 4) return null;
  const paint = paintOf(el, rules);
  const cls = classes(el);
  const from = el.getAttribute("data-from") || "";
  const to = el.getAttribute("data-to") || "";
  const filled = !!parseColor(paint.fill) && !preferArrow && paint.opacity > 0.05 && pathClosed(el.getAttribute("d") || "");
  if (filled && !paint.markerEnd && !cls.some((c) => /edge|link|transition|message/i.test(c))) {
    return makeDraw(el, id, pts, paint, cls, true);
  }
  const arrowish = preferArrow || !!paint.markerEnd || !!paint.markerStart || cls.some((c) => /edge|link|transition|message|arrow/i.test(c));
  if (!arrowish) return makeLine(id, pts, paint, cls);
  return {
    id,
    tag: "arrow",
    box: boxFromPoints(pts),
    bindBox: boxFromPoints(pts),
    props: {
      ...styleProps(paint, cls, false),
      kind: "arc",
      bend: bendOf(pts),
      arrowheadStart: paint.markerStart ? headFromMarker(paint.markerStart) : "none",
      arrowheadEnd: paint.markerEnd
        ? headFromMarker(paint.markerEnd)
        : paint.markerStart
          ? "none"
          : preferArrow
            ? "arrow"
            : "none",
      labelPosition: 0.5,
    },
    children: [],
    kind: "arrow",
    start: a,
    end: b,
    startBind: from ? `actor_${from}` : undefined,
    endBind: to ? `actor_${to}` : undefined,
    worldPoints: pts,
    keepRoute: Boolean(from && to),
  };
}

function makeLine(id: string, pts: Pt[], paint: Paint, cls: string[]): Draft {
  return {
    id,
    tag: "line",
    box: boxFromPoints(pts),
    bindBox: boxFromPoints(pts),
    props: {
      color: nearestColor(paint.stroke || paint.fill, "black"),
      dash: paint.dash === "solid" && cls.includes("actor-line") ? "dotted" : paint.dash,
      size: sizeFrom(paint, cls),
      spline: "line",
    },
    children: [],
    kind: "line",
    worldPoints: pts,
  };
}

function makeDraw(el: Element, id: string, pts: Pt[], paint: Paint, cls: string[], closed: boolean): Draft {
  const box = boxFromPoints(pts);
  return {
    id,
    tag: "draw",
    box,
    bindBox: box,
    props: {
      ...styleProps(paint, cls, closed),
      isClosed: closed,
      isComplete: true,
      isPen: false,
    },
    children: [],
    kind: "draw",
    worldPoints: pts,
  };
}

function extractSequence(
  svg: Element,
  rules: CssRule[],
  consumed: Set<Element>,
  drafts: Draft[],
  stable: (el: Element, fallback: string) => string,
  addNode: (el: Element, hint: string) => Draft | null,
  markTree: (el: Element) => void,
) {
  const messages = svg.querySelectorAll("line.messageLine0, line.messageLine1");
  if (!messages.length && !svg.querySelector(".actor, .actor-line")) return;

  const lifelines = [...svg.querySelectorAll("line.actor-line")];
  for (const line of lifelines) {
    const id = line.getAttribute("data-id") || line.getAttribute("name") || "actor";
    const x = num(line.getAttribute("x1"));
    const y1 = num(line.getAttribute("y1"));
    const y2 = num(line.getAttribute("y2"));
    const actors = [...svg.querySelectorAll("rect.actor, g.actor-man")].filter((el) => !consumed.has(el));
    const matches = actors.filter((el) => {
      const b = worldBox(el) ?? unionBounds(el);
      return b && Math.abs(b.x + b.w / 2 - x) < 40;
    });
    const tops = matches.filter((el) => classHas(el, /top/) || hasClass(el, "actor-top") || classes(el).some((c) => c.includes("top")));
    const chosen = (tops.length ? tops : matches).slice(0, 2);
    if (!chosen.length) {
      const box = { x: x - 40, y: Math.max(0, y1 - 50), w: 80, h: 40 };
      drafts.push({
        id: stable(line, `actor_${id}`),
        tag: "rect",
        box,
        bindBox: { x: x - 36, y: Math.min(y1, y2), w: 72, h: Math.abs(y2 - y1) + 40 },
        text: id,
        props: { ...styleProps(paintOf(line, rules), classes(line), true), w: 80, h: 40 },
        children: [],
        kind: "node",
      });
    }
    chosen.forEach((el, index) => {
      const forced = index === 0 ? `actor_${id}` : `actor_${id}_${index}`;
      const node = addNode(el, forced);
      if (!node) return;
      node.id = forced;
      const textEl = el.querySelector("text") ?? el.parentElement?.querySelector("text");
      const tb = textEl ? worldBox(textEl) : null;
      if (tb && (classes(el).some((c) => c.includes("actor-man")) || node.box.h > node.box.w * 1.8)) {
        node.tag = "rect";
        node.box = {
          x: tb.x - 16,
          y: tb.y - 10,
          w: Math.max(88, tb.w + 32),
          h: Math.max(40, tb.h + 20),
        };
        node.props.w = r2(node.box.w);
        node.props.h = r2(node.box.h);
      }
      node.bindBox = {
        x: Math.min(node.box.x, x - 20) - 8,
        y: Math.min(y1, y2, node.box.y) - 8,
        w: Math.max(node.box.w, 40) + 16,
        h: Math.max(node.box.h, Math.abs(y2 - y1)) + 24,
      };
      if (!node.text) node.text = line.getAttribute("name") || id;
      const wrap = el.parentElement;
      if (wrap && tagName(wrap) === "g") markTree(wrap);
      markTree(el);
    });
    for (const el of matches) {
      if (chosen.includes(el)) continue;
      const wrap = el.parentElement;
      const kids = wrap ? [...wrap.children] : [];
      const onlyActor =
        wrap &&
        tagName(wrap) === "g" &&
        kids.every((c) => c === el || tagName(c) === "text" || classes(c).some((k) => k.includes("actor")));
      if (onlyActor && wrap) markTree(wrap);
      else markTree(el);
    }
    const m = worldMatrix(line);
    const wp = [
      apply(m, num(line.getAttribute("x1")), num(line.getAttribute("y1"))),
      apply(m, num(line.getAttribute("x2")), num(line.getAttribute("y2"))),
    ];
    drafts.push(makeLine(stable(line, `life_${id}`), wp, paintOf(line, rules), [...classes(line), "actor-line"]));
    consumed.add(line);
  }

  for (const note of svg.querySelectorAll("rect.note")) {
    const box = worldBox(note);
    if (!box) continue;
    const text = labelText(note.parentElement ?? note);
    drafts.push({
      id: stable(note, "note"),
      tag: "note",
      box,
      bindBox: box,
      text,
      props: { ...styleProps(paintOf(note, rules), classes(note), true), color: "yellow", w: r2(box.w), h: r2(box.h) },
      children: [],
      kind: "note",
    });
    if (note.parentElement && note.parentElement.querySelector("text.noteText")) markConsumed(note.parentElement, consumed);
    else consumed.add(note);
  }

  const loopGroups = new Set<Element>();
  for (const line of svg.querySelectorAll("line.loopLine")) {
    if (line.parentElement) loopGroups.add(line.parentElement);
  }
  for (const group of loopGroups) {
    const lines = [...group.querySelectorAll("line.loopLine")];
    const pts: Pt[] = [];
    for (const line of lines) {
      const m = worldMatrix(line);
      pts.push(apply(m, num(line.getAttribute("x1")), num(line.getAttribute("y1"))));
      pts.push(apply(m, num(line.getAttribute("x2")), num(line.getAttribute("y2"))));
      consumed.add(line);
    }
    const box = boxFromPoints(pts);
    if (box.w < 4 || box.h < 4) continue;
    const name = labelText(group.querySelector(".loopText, .sectionTitle") ?? group);
    drafts.push({
      id: stable(group, "fragment"),
      tag: "frame",
      box,
      bindBox: box,
      text: name,
      props: { w: r2(box.w), h: r2(box.h), name: name || "Fragment", color: "grey" },
      children: [],
      kind: "frame",
    });
    for (const t of group.querySelectorAll("text.loopText, text.sectionTitle, polygon.labelBox")) consumed.add(t);
  }
}

function markConsumed(el: Element, consumed: Set<Element>) {
  consumed.add(el);
  for (const c of el.children) markConsumed(c, consumed);
}

function ancestorConsumed(el: Element, consumed: Set<Element>) {
  let n: Element | null = el;
  while (n) {
    if (consumed.has(n)) return true;
    n = n.parentElement;
  }
  return false;
}

function extractGeneric(
  svg: Element,
  rules: CssRule[],
  consumed: Set<Element>,
  drafts: Draft[],
  nextId: () => string,
  stable: (el: Element, fallback: string) => string,
) {
  const walk = (el: Element) => {
    if (consumed.has(el) || ancestorConsumed(el, consumed)) return;
    const tag = tagName(el);
    if (SKIP.has(tag)) return;
    if (tag === "g" || tag === "svg" || tag === "a" || tag === "switch") {
      if (tag === "switch") {
        const fo = [...el.children].find((c) => tagName(c) === "foreignobject");
        if (fo) walk(fo);
        else if (el.children[0]) walk(el.children[0]);
        return;
      }
      for (const c of el.children) walk(c);
      return;
    }
    if (classHas(el, /face|mouth/) || classes(el).some((c) => c === "face" || c.includes("mouth"))) {
      consumed.add(el);
      return;
    }
    const paint = paintOf(el, rules);
    const cls = classes(el);
    if (cls.includes("edge-thickness-invisible")) return;
    if (tag === "rect" || tag === "circle" || tag === "ellipse" || tag === "polygon") {
      const box = worldBox(el);
      if (!box || box.w < 2 || box.h < 2) return;
      const vb = svg.getAttribute("viewBox") || "";
      const [, , vw, vh] = vb.split(/[\s,]+/).map(Number);
      if (tag === "rect" && vw && vh && box.w > vw * 0.98 && box.h > vh * 0.98 && !labelText(el)) return;
      if (cls.includes("commit-label-bkg")) {
        consumed.add(el);
        return;
      }
      const text = labelText(el);
      if ((tag === "circle" || tag === "ellipse") && box.w < 5 && box.h < 5 && !text) {
        consumed.add(el);
        return;
      }
      const shape = shapeTag(el, box);
      const decorative = cls.some((c) => /venn|pie|radar|graticule|background|actor-\d|face/i.test(c));
      const diagramNode = !decorative && cls.some((c) => c === "task" || c === "node" || c.includes("actor"));
      drafts.push({
        id: stable(el, nextId()),
        tag: shape,
        box,
        bindBox: box,
        text: text || undefined,
        allowOverlap: decorative,
        props: {
          ...styleProps(paint, cls, true),
          w: r2(box.w),
          h: r2(box.h),
          ...(text ? { size: "s" } : {}),
          ...(diagramNode ? { meta: { solidrawMermaidRole: "node" } } : {}),
        },
        children: [],
        kind: "node",
      });
      consumed.add(el);
      return;
    }
    if (tag === "line" || tag === "polyline" || tag === "path") {
      // d3 axis ticks and the domain stroke become heavy bars once mapped to tldraw strokes.
      if (cls.includes("domain") || classes(el.parentElement ?? el).includes("tick")) {
        consumed.add(el);
        return;
      }
      const d = el.getAttribute("d") || "";
      const localPts = tag === "line"
        ? [{ x: num(el.getAttribute("x1")), y: num(el.getAttribute("y1")) }, { x: num(el.getAttribute("x2")), y: num(el.getAttribute("y2")) }]
        : tag === "path"
          ? pathPoints(d)
          : parsePoints(el.getAttribute("points") || "");
      const m = worldMatrix(el);
      const pts = localPts.map((p) => apply(m, p.x, p.y));
      if (pts.length < 2) return;
      const closed = tag === "path" && pathClosed(d);
      const filled = !!parseColor(paint.fill) && paint.opacity > 0.04;
      const marked = !!(paint.markerEnd || paint.markerStart);
      const band = cls.includes("link") || classes(el.parentElement ?? el).includes("link");
      // Git branch curves are classed as arrows but have no head. Follow the path.
      const curvedRoute = !marked && /[aqcs]/i.test(d) && pts.length > 4;
      if (band) {
        drafts.push(makeDraw(el, stable(el, nextId()), pts, paint, cls, closed));
        consumed.add(el);
        return;
      }
      if (closed && filled && !marked) {
        const box = boxFromPoints(pts);
        if (box.w < 2 && box.h < 2) return;
        const cx = box.x + box.w / 2;
        const cy = box.y + box.h / 2;
        const radius = Math.max(box.w, box.h) / 2;
        let minRim = Infinity;
        for (const p of pts) minRim = Math.min(minRim, Math.hypot(p.x - cx, p.y - cy));
        if (Math.abs(box.w - box.h) / Math.max(box.w, box.h, 1) < 0.18 && minRim > radius * 0.7) {
          drafts.push({
            id: stable(el, nextId()),
            tag: "ellipse",
            box,
            bindBox: box,
            props: { ...styleProps(paint, cls, true), w: r2(box.w), h: r2(box.h) },
            children: [],
            kind: "node",
          });
        } else {
          drafts.push(makeDraw(el, stable(el, nextId()), pts, paint, cls, true));
        }
      } else if (!curvedRoute && (marked || cls.some((c) => /arrow|edge|message/i.test(c)))) {
        const conn = makeConnector(el, rules, stable(el, nextId()), true);
        if (conn) drafts.push(conn);
      } else {
        drafts.push(makeLine(stable(el, nextId()), pts, paint, cls));
      }
      consumed.add(el);
      return;
    }
    if (tag === "text" || tag === "foreignobject") {
      const text = labelText(el);
      if (!text) return;
      if (underClass(el, "tick")) {
        consumed.add(el);
        return;
      }
      const local = localBox(el);
      const m = worldMatrix(el);
      let box = local ? transformBox(local, m) : worldBox(el);
      if (!box) return;
      const measured = textWidth(text);
      if (measured > box.w) {
        const cx = box.x + box.w / 2;
        box = { ...box, x: cx - measured / 2, w: measured };
      }
      const angle = Math.atan2(m.b, m.a);
      const deg = (angle * 180) / Math.PI;
      const props: Record<string, unknown> = {
        color: nearestColor(paint.fill || paint.stroke, "black"),
        font: "sans",
        size: sizeFrom(paint, cls),
        textAlign: "start",
        autoSize: true,
        w: r2(Math.max(box.w, measured)),
      };
      if (local && Math.abs(deg) > 2 && Math.abs(Math.abs(deg) - 180) > 2) {
        let cx = apply(m, local.x + local.w / 2, local.y + local.h / 2).x;
        let cy = apply(m, local.x + local.w / 2, local.y + local.h / 2).y;
        for (const node of drafts) {
          if (node.kind !== "node" || node.tag !== "ellipse") continue;
          const nx = node.box.x + node.box.w / 2;
          const ny = node.box.y + node.box.h / 2;
          const dist = Math.hypot(cx - nx, cy - ny) || 0.01;
          if (dist > 48) continue;
          const need = node.box.w / 2 + Math.max(local.w, local.h) * 0.55 + 6;
          if (dist >= need) continue;
          cx = nx + ((cx - nx) / dist) * need;
          cy = ny + ((cy - ny) / dist) * need;
        }
        box = { x: cx - local.w / 2, y: cy - local.h / 2, w: local.w, h: local.h };
        props.rotation = r2(deg);
        props.w = r2(local.w);
      }
      const chip = drafts.find((n) => {
        if (n.kind !== "node" || n.text) return false;
        if (n.box.h > 36 || n.box.w > measured * 2.4) return false;
        return inside({ x: box.x + box.w / 2, y: box.y + box.h / 2 }, n.box, 10);
      });
      if (chip) {
        chip.text = text;
        chip.props.size = "s";
        consumed.add(el);
        return;
      }
      const crowded = drafts.some((n) => {
        if (n.kind !== "text" || !n.text) return false;
        const hit = intersection(inflateBox(n.box, 1), inflateBox(box, 1));
        return !!hit && hit.ox > 2 && hit.oy > 2;
      });
      if (crowded) {
        consumed.add(el);
        return;
      }
      drafts.push({
        id: stable(el, nextId()),
        tag: "text",
        box,
        bindBox: box,
        text,
        props,
        children: [],
        kind: "text",
      });
      consumed.add(el);
    }
  };
  walk(svg);
}

function bindArrows(drafts: Draft[]) {
  const nodes = drafts.filter((d) => d.kind === "node" || d.kind === "note" || d.kind === "frame");
  const byId = new Map(drafts.map((d) => [d.id, d]));
  const BIND_REACH = 28;
  for (const arrow of drafts) {
    if (arrow.kind !== "arrow" || !arrow.start || !arrow.end) continue;
    const resolve = (bind: string | undefined, point: Pt): Draft | null => {
      if (bind) {
        const exact = byId.get(bind);
        if (exact) return exact;
        const pref = drafts.filter((d) => d.id === bind || d.id.startsWith(`${bind}_`));
        if (pref.length) {
          pref.sort((a, b) => distToRect(point, a.bindBox) - distToRect(point, b.bindBox));
          return pref[0]!;
        }
      }
      const pick = (pool: Draft[]) => {
        let best: Draft | null = null;
        let bestD = BIND_REACH;
        let bestArea = Infinity;
        for (const n of pool) {
          const d = distToRect(point, n.box);
          const area = n.box.w * n.box.h;
          const better = d < bestD - 0.5 || (Math.abs(d - bestD) <= 0.5 && area < bestArea);
          if (better) {
            bestD = d;
            bestArea = area;
            best = n;
          }
        }
        return best;
      };
      // A node on the route wins over the cluster frame that contains the route.
      return pick(nodes.filter((n) => n.kind !== "frame")) ?? pick(nodes.filter((n) => n.kind === "frame"));
    };
    const startNode = resolve(arrow.startBind, arrow.start);
    const endNode = resolve(arrow.endBind, arrow.end);
    arrow.startBind = startNode?.id;
    arrow.endBind = endNode?.id;
    if (!startNode || !endNode || startNode === endNode) continue;
    if (arrow.keepRoute) {
      const meta =
        arrow.props.meta && typeof arrow.props.meta === "object"
          ? { ...(arrow.props.meta as Record<string, number>) }
          : {};
      const put = (node: Draft, point: Pt, prefix: string) => {
        meta[`solidrawAnchor${prefix}X`] = Math.round(((point.x - node.box.x) / Math.max(node.box.w, 1)) * 1000) / 1000;
        meta[`solidrawAnchor${prefix}Y`] = Math.round(((point.y - node.box.y) / Math.max(node.box.h, 1)) * 1000) / 1000;
      };
      put(startNode, arrow.start, "Start");
      put(endNode, arrow.end, "End");
      arrow.props.meta = meta;
      continue;
    }
    const sc = { x: startNode.box.x + startNode.box.w / 2, y: startNode.box.y + startNode.box.h / 2 };
    const ec = { x: endNode.box.x + endNode.box.w / 2, y: endNode.box.y + endNode.box.h / 2 };
    arrow.start = borderPoint(startNode.box, ec);
    arrow.end = borderPoint(endNode.box, sc);
  }
  const paired = new Map<string, Draft[]>();
  for (const arrow of drafts) {
    if (arrow.kind !== "arrow" || !arrow.text || !arrow.startBind || !arrow.endBind) continue;
    const key = [arrow.startBind, arrow.endBind].sort().join("|");
    const list = paired.get(key) ?? [];
    list.push(arrow);
    paired.set(key, list);
  }
  for (const list of paired.values()) {
    if (list.length < 2) continue;
    list.forEach((arrow, i) => {
      arrow.props.labelPosition = list.length === 2 ? (i === 0 ? 0.35 : 0.65) : (i + 1) / (list.length + 1);
    });
  }
}

function borderPoint(box: Box, toward: Pt): Pt {
  const cx = box.x + box.w / 2;
  const cy = box.y + box.h / 2;
  const dx = toward.x - cx;
  const dy = toward.y - cy;
  if (Math.abs(dx) < 0.01 && Math.abs(dy) < 0.01) return { x: r2(cx), y: r2(cy) };
  const sx = dx !== 0 ? (box.w / 2) / Math.abs(dx) : Infinity;
  const sy = dy !== 0 ? (box.h / 2) / Math.abs(dy) : Infinity;
  const s = Math.min(sx, sy);
  return { x: r2(cx + dx * s), y: r2(cy + dy * s) };
}

function nest(drafts: Draft[]): Draft[] {
  const frames = drafts.filter((d) => d.kind === "frame").sort((a, b) => b.box.w * b.box.h - a.box.w * a.box.h);
  const placed = new Set<Draft>();
  for (const frame of frames) {
    let container: Draft | null = null;
    let area = Infinity;
    for (const other of frames) {
      if (other === frame || placed.has(other)) continue;
      if (!inside({ x: frame.box.x + frame.box.w / 2, y: frame.box.y + frame.box.h / 2 }, other.box, 2)) continue;
      if (other.box.w * other.box.h <= frame.box.w * frame.box.h) continue;
      const a = other.box.w * other.box.h;
      if (a < area) {
        area = a;
        container = other;
      }
    }
    if (container) {
      container.children.push(frame);
      placed.add(frame);
    }
  }
  for (const part of drafts) {
    if (part.kind === "frame" || placed.has(part)) continue;
    const anchor = part.kind === "arrow" && part.start && part.end
      ? { x: (part.start.x + part.end.x) / 2, y: (part.start.y + part.end.y) / 2 }
      : { x: part.box.x + part.box.w / 2, y: part.box.y + part.box.h / 2 };
    let container: Draft | null = null;
    let area = Infinity;
    for (const frame of frames) {
      if (!inside(anchor, frame.box, 1)) continue;
      const a = frame.box.w * frame.box.h;
      if (a < area) {
        area = a;
        container = frame;
      }
    }
    if (container && container !== part) {
      if (part.kind === "arrow" && part.start && part.end) {
        const sIn = inside(part.start, container.box, 4);
        const eIn = inside(part.end, container.box, 4);
        if (sIn !== eIn) continue;
      }
      container.children.push(part);
      placed.add(part);
    }
  }
  const roots = drafts.filter((d) => !placed.has(d));
  const order = { frame: 0, node: 1, note: 1, draw: 2, line: 3, arrow: 4, text: 5 };
  const sortKids = (list: Draft[]) => {
    list.sort((a, b) => (order[a.kind] ?? 9) - (order[b.kind] ?? 9));
    for (const c of list) sortKids(c.children);
  };
  sortKids(roots);
  return roots;
}

function absorbText(part: Draft) {
  const texts = part.children.filter((c) => c.kind === "text");
  const nodes = part.children.filter((c) => c.kind === "node" || c.kind === "note");
  const used = new Set<Draft>();
  for (const text of texts) {
    const c = { x: text.box.x + text.box.w / 2, y: text.box.y + text.box.h / 2 };
    const host = nodes.find((n) => {
      if (n.text || !text.text) return false;
      if (!inside(c, n.box, 2)) return false;
      if (n.box.w * n.box.h > Math.max(1, text.box.w * text.box.h) * 12) return false;
      // Wide bars (gantt tasks) are not label chips; leave tick labels as their own text.
      if (text.text && n.box.w > textWidth(text.text) * 3) return false;
      const inner = n.box.w - LABEL_PAD * 2;
      const words = text.text.split(/\s+/);
      if (words.some((word) => word && textWidth(word) > inner + 1)) return false;
      return true;
    });
    if (!host || !text.text) continue;
    host.text = text.text;
    used.add(text);
  }
  if (used.size) part.children = part.children.filter((c) => !used.has(c));
  for (const c of part.children) absorbText(c);
}

function finalize(draft: Draft, parentX: number, parentY: number): MermaidPart {
  const x = r2(draft.box.x - parentX);
  const y = r2(draft.box.y - parentY);
  const part: MermaidPart = {
    id: draft.id,
    tag: draft.tag,
    x: draft.kind === "arrow" ? 0 : x,
    y: draft.kind === "arrow" ? 0 : y,
    w: draft.props.w as number | undefined,
    h: draft.props.h as number | undefined,
    text: draft.text,
    props: { ...draft.props },
    children: [],
    startBind: draft.startBind,
    endBind: draft.endBind,
  };
  if (draft.kind === "arrow" && draft.start && draft.end) {
    part.start = { x: r2(draft.start.x - parentX), y: r2(draft.start.y - parentY) };
    part.end = { x: r2(draft.end.x - parentX), y: r2(draft.end.y - parentY) };
    part.x = 0;
    part.y = 0;
  }
  if (draft.kind === "line" && draft.worldPoints?.length) {
    const origin = { x: draft.worldPoints[0]!.x - parentX, y: draft.worldPoints[0]!.y - parentY };
    part.x = r2(origin.x);
    part.y = r2(origin.y);
    part.props.points = draft.worldPoints.map((p) => ({
      x: r2(p.x - parentX - origin.x),
      y: r2(p.y - parentY - origin.y),
    }));
  }
  if (draft.kind === "draw" && draft.worldPoints?.length) {
    const boxX = draft.box.x - parentX;
    const boxY = draft.box.y - parentY;
    part.x = r2(boxX);
    part.y = r2(boxY);
    const pts = draft.worldPoints.map((p) => ({ x: r2(p.x - parentX - boxX), y: r2(p.y - parentY - boxY), z: 0.5 }));
    const step = Math.max(1, Math.ceil(pts.length / 64));
    const sampled = pts.filter((_, i) => i % step === 0 || i === pts.length - 1);
    part.props.segments = [{ type: "free", points: sampled }];
  }
  if (draft.kind === "text") {
    part.props.autoSize = true;
    part.props.textAlign = "start";
  }
  if (draft.kind === "frame") {
    part.props.name = draft.text || part.props.name || "Group";
    part.text = undefined;
  }
  const originX = draft.kind === "arrow" ? parentX : draft.box.x;
  const originY = draft.kind === "arrow" ? parentY : draft.box.y;
  part.children = draft.children.map((c) => finalize(c, originX, originY));
  return part;
}
