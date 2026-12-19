/** Map Solid layout nodes ↔ tldraw shape records (props + meta). */
import { b64Vecs, getIndices, toRichText, type TLRichText, type TLShape } from "tldraw";
import { MERMAID_DEFAULT_SIZE } from "../mermaid/diagram.ts";
import { mermaidSourceOf } from "../mermaid/source.ts";
import { plainTextFromRichText, richTextFromProp } from "../shared/rich-text.ts";
import type { PlanEntry, SolidrawNode } from "./reconcile.ts";
import { textOf } from "./reconcile.ts";
import { parseFlowSpec } from "../layout/parse.ts";
import { tableCells, tableSignature } from "../table/model.ts";
import { isEventHandlerProp } from "../shared/event-props.ts";
import {
  ARROW_HEADS,
  ARROW_KINDS,
  GEO_KINDS,
  LINE_SPLINES,
  geoKindForTag,
  pickStyle,
  STYLE_ALIGNS,
  STYLE_COLORS,
  STYLE_DASHES,
  STYLE_FILLS,
  STYLE_FONTS,
  STYLE_SIZES,
  STYLE_TEXT_ALIGNS,
  STYLE_VERTICAL_ALIGNS,
  tagToTldrawType,
} from "../shared/shapes.ts";

export function num(v: unknown, fallback: number) {
  const n = Number(v);
  return v == null || Number.isNaN(n) ? fallback : n;
}

export function isSolidrawNode(v: unknown): v is SolidrawNode {
  return !!v && typeof v === "object" && "type" in v && "props" in v && Array.isArray((v as SolidrawNode).children);
}

/**
 * The label a shape already had. A render can transiently report no children
 * (Solid inserts them after the element is created), so a canvas label that is
 * still current must not be cleared and re-measured — for geo/note that would
 * resize the shape on every save.
 */
function previousLabel(prev: Record<string, unknown>): string {
  // Keep the canvas label when the source currently has no label text. This is
  // what makes a canvas edit stable: the canvas shape's rich text was already
  // cleared before the write, so prev is empty then; a stale render of an older
  // source revision, by contrast, must not clear a label the user just typed.
  return plainTextFromRichText(prev.richText);
}

export function isPoint(v: unknown): v is { x: number; y: number } {
  return !!v && typeof v === "object" && "x" in v && "y" in v && !("type" in v);
}

function jsonMeta(raw: unknown): Record<string, string | number | boolean> {
  const out: Record<string, string | number | boolean> = {};
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return out;
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof v === "string" || typeof v === "number" || typeof v === "boolean") out[k] = v;
  }
  return out;
}

export function metaFor(entry: PlanEntry, sig: string, prevMeta?: Record<string, unknown>) {
  const n = entry.node;
  const [line, column] = String(n.props["data-solidraw-loc"] ?? "0:0").split(":").map(Number);
  const refName = n.props["data-solidraw-ref"];
  const meta: Record<string, string | number | boolean | null> = {
    solidrawKey: entry.key,
    solidrawStableId: entry.sourceId,
    solidrawFile: entry.file,
    solidrawLine: line || 0,
    solidrawColumn: column || 0,
    solidrawTag: n.type.toLowerCase(),
    solidrawName: String(n.props.name ?? textOf(n) ?? ""),
    solidrawSig: sig,
    ...jsonMeta(n.props.meta),
  };
  if (typeof refName === "string" && refName) meta.solidrawRef = refName;
  // The public id is the runtime value of `id`, so component-forwarded ids work.
  // It is SoliDraw's own key: a user `meta` entry cannot set it. tldraw merges
  // meta on update, so a shape that had one must be cleared explicitly.
  if (typeof n.props.id === "string" && n.props.id !== "") meta.solidrawElementId = n.props.id;
  else if (prevMeta && "solidrawElementId" in prevMeta) meta.solidrawElementId = null;
  else delete meta.solidrawElementId;
  return meta;
}

export function signature(entry: PlanEntry): string {
  const props: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(entry.node.props)) {
    if (k.startsWith("data-solidraw")) continue;
    if (k === "ref") continue;
    // Handlers are live callbacks. They must not change shape identity or be snapshotted.
    if (isEventHandlerProp(k) || typeof v === "function") continue;
    props[k] = sigValue(v);
  }
  // A bare identifier terminal is recorded by the transform, not in `start`.
  if (entry.node.props["data-solidraw-start-ref"] != null) props["data-solidraw-start-ref"] = entry.node.props["data-solidraw-start-ref"];
  if (entry.node.props["data-solidraw-end-ref"] != null) props["data-solidraw-end-ref"] = entry.node.props["data-solidraw-end-ref"];
  // A table's text lives in its cells, not in props/text children: two tables
  // with equal attributes but different grids must not share an identity.
  const extra = entry.node.type.toLowerCase() === "table" ? tableSignature(tableCells(entry.node)) : "";
  return JSON.stringify([entry.node.type, entry.file, props, textOf(entry.node), extra]);
}

/** JSON-safe prop value: a nested rendered node becomes a ref key, never a cycle. */
function sigValue(v: unknown): unknown {
  if (isSolidrawNode(v)) return `@ref:${nodeSourceKey(v)}`;
  if (Array.isArray(v)) return v.map(sigValue);
  if (v && typeof v === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, value] of Object.entries(v as Record<string, unknown>)) out[k] = sigValue(value);
    return out;
  }
  return v;
}

function nodeSourceKey(n: SolidrawNode): string {
  const id = n.props["data-solidraw-id"];
  const file = n.props["data-solidraw-file"];
  return typeof id === "string" && typeof file === "string" ? `${file}#${id}` : n.type;
}

function styleProps(p: Record<string, unknown>, prev: Record<string, unknown>, keys: string[]) {
  const out: Record<string, unknown> = {};
  for (const k of keys) {
    if (p[k] != null) out[k] = pickStyle(p[k], STYLE_COLORS, String(prev[k] ?? "blue"));
  }
  return out;
}

function commonStyle(p: Record<string, unknown>, prev: Record<string, unknown>) {
  return {
    color: pickStyle(p.color, STYLE_COLORS, String(prev.color ?? "blue")),
    fill: pickStyle(p.fill, STYLE_FILLS, String(prev.fill ?? "none")),
    dash: pickStyle(p.dash, STYLE_DASHES, String(prev.dash ?? "draw")),
    size: pickStyle(p.size, STYLE_SIZES, String(prev.size ?? "m")),
  };
}

function geoProps(n: SolidrawNode, prev: Record<string, unknown>) {
  const p = n.props;
  const tag = n.type.toLowerCase();
  const geo =
    geoKindForTag(tag) ??
    pickStyle(p.geo, GEO_KINDS as unknown as string[], String(prev.geo ?? "rectangle"));
  const rich = richTextFromProp(p.richText, n.children as never, textOf(n) || previousLabel(prev), prev.richText);
  return {
    geo,
    w: num(p.w, Number(prev.w ?? 120)),
    h: num(p.h, Number(prev.h ?? 80)),
    growY: num(p.growY, Number(prev.growY ?? 0)),
    scale: num(p.scale, Number(prev.scale ?? 1)),
    flipX: Boolean(p.flipX ?? prev.flipX ?? false),
    flipY: Boolean(p.flipY ?? prev.flipY ?? false),
    url: String(p.url ?? prev.url ?? ""),
    labelColor: pickStyle(p.labelColor, STYLE_COLORS, String(prev.labelColor ?? "black")),
    font: pickStyle(p.font, STYLE_FONTS, String(prev.font ?? "draw")),
    align: pickStyle(p.align, STYLE_ALIGNS, String(prev.align ?? "middle")),
    verticalAlign: pickStyle(p.verticalAlign, STYLE_VERTICAL_ALIGNS, String(prev.verticalAlign ?? "middle")),
    richText: rich,
    ...commonStyle(p, prev),
  };
}

function linePointsFromProp(p: Record<string, unknown>, prev: Record<string, unknown>) {
  // tldraw stores points as an index-keyed record; JSX may also use the
  // compact point list, which is normalized to that record here. Either form is
  // validated so a malformed point cannot reach the store.
  if (p.points && typeof p.points === "object" && !Array.isArray(p.points)) {
    const out: Record<string, { id: string; index: string; x: number; y: number }> = {};
    for (const [id, value] of Object.entries(p.points as Record<string, unknown>)) {
      if (!isPoint(value)) continue;
      const raw = value as { x: number; y: number; index?: unknown };
      const index = typeof raw.index === "string" ? raw.index : id;
      out[id] = { id, index, x: num(raw.x, 0), y: num(raw.y, 0) };
    }
    if (Object.keys(out).length >= 2) return out;
  }
  if (Array.isArray(p.points)) {
    const pts: Record<string, { id: string; index: string; x: number; y: number }> = {};
    const points = p.points.filter(isPoint);
    const indices = getIndices(points.length);
    points.forEach((pt, i) => {
      const id = indices[i]!;
      pts[id] = { id, index: id, x: num(pt.x, 0), y: num(pt.y, 0) };
    });
    if (points.length >= 2) return pts;
  }
  return (prev.points as Record<string, unknown>) ?? {};
}

function drawSegmentsFromProp(p: Record<string, unknown>, prev: Record<string, unknown>) {
  if (Array.isArray(p.segments)) {
    return (p.segments as Array<Record<string, unknown>>).map((segment) => {
      const type = segment.type === "straight" ? "straight" : "free";
      if (typeof segment.path === "string") {
        const dim = segment.dim === 2 || segment.dim === 3 ? { dim: segment.dim } : {};
        return { type, path: segment.path, ...dim };
      }
      const points = Array.isArray(segment.points) ? segment.points.filter(isPoint) : [];
      return {
        type,
        path: b64Vecs.encodePoints(points.map((pt) => ({
          x: num(pt.x, 0),
          y: num(pt.y, 0),
          z: num((pt as { z?: unknown }).z, 0.5),
        }))),
      };
    });
  }
  return prev.segments ?? [];
}

/** A JSX `crop` value, or undefined when absent (so a previous crop is kept). */
function cropFromProp(value: unknown): Record<string, unknown> | null | undefined {
  if (value === null) return null;
  let v = value;
  if (typeof v === "string") {
    try {
      v = JSON.parse(v);
    } catch {
      return undefined;
    }
  }
  if (!v || typeof v !== "object" || Array.isArray(v)) return undefined;
  const crop = v as Record<string, unknown>;
  const point = (p: unknown) =>
    !!p && typeof p === "object" && typeof (p as { x?: unknown }).x === "number" && typeof (p as { y?: unknown }).y === "number";
  if (!point(crop.topLeft) || !point(crop.bottomRight)) return undefined;
  return {
    topLeft: { x: Number((crop.topLeft as { x: number }).x), y: Number((crop.topLeft as { y: number }).y) },
    bottomRight: { x: Number((crop.bottomRight as { x: number }).x), y: Number((crop.bottomRight as { y: number }).y) },
    ...(crop.isCircle != null ? { isCircle: Boolean(crop.isCircle) } : {}),
  };
}

/** One arrow terminal: an unbound point, a ref target, and optional binding props. */
export type ArrowTerminalSpec = {
  point?: { x: number; y: number };
  target?: unknown;
  binding?: {
    normalizedAnchor?: { x: number; y: number };
    isExact?: boolean;
    isPrecise?: boolean;
    snap?: string;
  };
};

const SNAPS = ["center", "edge-point", "edge", "none"] as const;

function bindingFromProp(raw: Record<string, unknown>) {
  const anchor = raw.normalizedAnchor;
  const normalizedAnchor =
    anchor && typeof anchor === "object" && typeof (anchor as { x?: unknown }).x === "number" && typeof (anchor as { y?: unknown }).y === "number"
      ? { x: Number((anchor as { x: number }).x), y: Number((anchor as { y: number }).y) }
      : undefined;
  return {
    ...(normalizedAnchor ? { normalizedAnchor } : {}),
    ...(typeof raw.isExact === "boolean" ? { isExact: raw.isExact } : {}),
    ...(typeof raw.isPrecise === "boolean" ? { isPrecise: raw.isPrecise } : {}),
    ...(typeof raw.snap === "string" && (SNAPS as readonly string[]).includes(raw.snap) ? { snap: raw.snap } : {}),
  };
}

/**
 * Under Solid 2 a bare identifier terminal (`start={boxA}`) is undefined when
 * the element is created; the Vite transform records its name in
 * `data-solidraw-start-ref`. The same attribute is recorded for the `to`
 * identifier of an object terminal (`start={{ to: boxA, … }}`).
 */
export function arrowTerminalSpec(value: unknown, refName: unknown): ArrowTerminalSpec {
  if (isSolidrawNode(value)) return { target: value };
  if (isPoint(value) && !("to" in (value as object))) return { point: value };
  if (value && typeof value === "object" && "to" in (value as object)) {
    const raw = value as Record<string, unknown>;
    const target = isSolidrawNode(raw.to) ? raw.to : raw.to ?? (typeof refName === "string" ? refName : undefined);
    return { target, binding: bindingFromProp(raw) };
  }
  if (typeof value === "string") return { target: value };
  if (typeof refName === "string" && refName) return { target: refName };
  return {};
}


function isShapeTag(tag: string): boolean {
  const t = tag.toLowerCase();
  return t === "rect" || tagToTldrawType(t) !== null;
}

/** Nearest shape ancestor is a flow container and this node has no explicit x/y. */
function isAttachedFlowChild(n: SolidrawNode): boolean {
  if (n.type.toLowerCase() === "arrow") return false;
  if (n.props.x != null || n.props.y != null) return false;
  let p = n.parent;
  while (p) {
    if (isShapeTag(p.type)) return parseFlowSpec(p.type, p.props) !== null;
    p = p.parent;
  }
  return false;
}

export function shapeRecord(entry: PlanEntry, parentId: string, existing?: TLShape) {
  const n = entry.node;
  const p = n.props;
  const type = tagToTldrawType(n.type)!;
  const prev = (existing?.props ?? {}) as Record<string, unknown>;
  const sig = signature(entry);
  const keepXY = !!existing && isAttachedFlowChild(n);
  const base = {
    type,
    parentId,
    x: keepXY ? existing!.x : num(p.x, 0),
    y: keepXY ? existing!.y : num(p.y, 0),
    rotation: num(p.rotation, 0) * (Math.PI / 180),
    opacity: Math.max(0, Math.min(1, num(p.opacity, 1))),
    isLocked: Boolean(p.isLocked ?? false),
    meta: metaFor(entry, sig, existing?.meta as Record<string, unknown> | undefined),
  };

  let props: Record<string, unknown>;
  switch (type) {
    case "solidraw-mermaid":
      props = {
        source: mermaidSourceOf(n), w: Number(prev.w ?? MERMAID_DEFAULT_SIZE.w), h: Number(prev.h ?? MERMAID_DEFAULT_SIZE.h),
        fontReady: Boolean(prev.fontReady), css: typeof p.css === "string" ? p.css : "",
      };
      break;
    case "solidraw-table":
      props = {
        // A declared width is the source's `w`; `0` means content-sized and is
        // never read from the previous record (the JSX owns that decision).
        w: num(p.w, 0),
        color: pickStyle(p.color, STYLE_COLORS, String(prev.color ?? "black")),
        labelColor: pickStyle(p.labelColor, STYLE_COLORS, String(prev.labelColor ?? "black")),
        fill: pickStyle(p.fill, STYLE_FILLS, String(prev.fill ?? "none")),
        dash: pickStyle(p.dash, STYLE_DASHES, String(prev.dash ?? "solid")),
        font: pickStyle(p.font, STYLE_FONTS, String(prev.font ?? "sans")),
        size: pickStyle(p.size, STYLE_SIZES, String(prev.size ?? "s")),
        rows: tableCells(n),
        // Editing buffer only. A reconcile during an edit must not reset it.
        richText: (prev.richText as TLRichText | undefined) ?? toRichText(""),
      };
      break;
    case "geo":
      props = geoProps(n, prev);
      break;
    case "text":
      props = {
        richText: richTextFromProp(p.richText, n.children as never, textOf(n) || (existing ? "" : "Text"), prev.richText),
        color: pickStyle(p.color, STYLE_COLORS, String(prev.color ?? "blue")),
        size: pickStyle(p.size, STYLE_SIZES, String(prev.size ?? "m")),
        font: pickStyle(p.font, STYLE_FONTS, String(prev.font ?? "draw")),
        textAlign: pickStyle(p.textAlign, STYLE_TEXT_ALIGNS, String(prev.textAlign ?? "start")),
        scale: num(p.scale, Number(prev.scale ?? 1)),
        w: num(p.w, Number(prev.w ?? 200)),
        autoSize: p.autoSize != null ? Boolean(p.autoSize) : prev.autoSize ?? true,
      };
      break;
    case "note":
      props = {
        richText: richTextFromProp(p.richText, n.children as never, textOf(n) || previousLabel(prev), prev.richText),
        color: pickStyle(p.color, STYLE_COLORS, String(prev.color ?? "yellow")),
        labelColor: pickStyle(p.labelColor, STYLE_COLORS, String(prev.labelColor ?? "black")),
        size: pickStyle(p.size, STYLE_SIZES, String(prev.size ?? "m")),
        font: pickStyle(p.font, STYLE_FONTS, String(prev.font ?? "draw")),
        align: pickStyle(p.align, STYLE_ALIGNS, String(prev.align ?? "middle")),
        verticalAlign: pickStyle(p.verticalAlign, STYLE_VERTICAL_ALIGNS, String(prev.verticalAlign ?? "middle")),
        growY: num(p.growY, Number(prev.growY ?? 0)),
        url: String(p.url ?? prev.url ?? ""),
        scale: num(p.scale, Number(prev.scale ?? 1)),
        fontSizeAdjustment:
          "fontSizeAdjustment" in p
            ? p.fontSizeAdjustment == null
              ? null
              : num(p.fontSizeAdjustment, 0)
            : (prev.fontSizeAdjustment as number | null | undefined) ?? null,
        textLastEditedBy:
          typeof p.textLastEditedBy === "string"
            ? p.textLastEditedBy
            : p.textLastEditedBy === null
              ? null
              : (prev.textLastEditedBy as string | null | undefined) ?? null,
      };
      break;
    case "arrow": {
      const start = arrowTerminalSpec(p.start, p["data-solidraw-start-ref"]);
      const end = arrowTerminalSpec(p.end, p["data-solidraw-end-ref"]);
      const startPoint = start.point ?? (prev.start as { x: number; y: number }) ?? { x: 0, y: 0 };
      const endPoint = end.point ?? (prev.end as { x: number; y: number }) ?? { x: 100, y: 0 };
      props = {
        kind: pickStyle(p.kind, ARROW_KINDS as unknown as string[], String(prev.kind ?? "arc")),
        start: { x: num(startPoint.x, 0), y: num(startPoint.y, 0) },
        end: { x: num(endPoint.x, 100), y: num(endPoint.y, 0) },
        bend: num(p.bend, Number(prev.bend ?? 0)),
        richText: richTextFromProp(p.richText, n.children as never, textOf(n) || previousLabel(prev), prev.richText),
        labelPosition: num(p.labelPosition, Number(prev.labelPosition ?? 0.5)),
        elbowMidPoint: num(p.elbowMidPoint, Number(prev.elbowMidPoint ?? 0.5)),
        arrowheadStart: pickStyle(p.arrowheadStart, ARROW_HEADS as unknown as string[], String(prev.arrowheadStart ?? "none")),
        arrowheadEnd: pickStyle(p.arrowheadEnd, ARROW_HEADS as unknown as string[], String(prev.arrowheadEnd ?? "arrow")),
        font: pickStyle(p.font, STYLE_FONTS, String(prev.font ?? "draw")),
        labelColor: pickStyle(p.labelColor, STYLE_COLORS, String(prev.labelColor ?? "black")),
        scale: num(p.scale, Number(prev.scale ?? 1)),
        ...commonStyle(p, prev),
      };
      break;
    }
    case "line":
      props = {
        spline: pickStyle(p.spline, LINE_SPLINES as unknown as string[], String(prev.spline ?? "line")),
        points: linePointsFromProp(p, prev),
        scale: num(p.scale, Number(prev.scale ?? 1)),
        color: pickStyle(p.color, STYLE_COLORS, String(prev.color ?? "black")),
        dash: pickStyle(p.dash, STYLE_DASHES, String(prev.dash ?? "draw")),
        size: pickStyle(p.size, STYLE_SIZES, String(prev.size ?? "m")),
      };
      break;
    case "draw":
      props = {
        segments: drawSegmentsFromProp(p, prev),
        scale: num(p.scale, Number(prev.scale ?? 1)),
        scaleX: num(p.scaleX, 1),
        scaleY: num(p.scaleY, 1),
        isComplete: p.isComplete != null ? Boolean(p.isComplete) : prev.isComplete ?? true,
        isClosed: Boolean(p.isClosed ?? prev.isClosed ?? false),
        isPen: Boolean(p.isPen ?? prev.isPen ?? false),
        ...commonStyle(p, prev),
      };
      break;
    case "highlight":
      props = {
        segments: drawSegmentsFromProp(p, prev),
        scale: num(p.scale, Number(prev.scale ?? 1)),
        scaleX: num(p.scaleX, 1),
        scaleY: num(p.scaleY, 1),
        isComplete: p.isComplete != null ? Boolean(p.isComplete) : prev.isComplete ?? true,
        isPen: Boolean(p.isPen ?? prev.isPen ?? false),
        color: pickStyle(p.color, STYLE_COLORS, String(prev.color ?? "yellow")),
        size: pickStyle(p.size, STYLE_SIZES, String(prev.size ?? "m")),
      };
      break;
    case "frame":
      props = {
        w: num(p.w, Number(prev.w ?? 400)),
        h: num(p.h, Number(prev.h ?? 300)),
        name: String(p.name ?? prev.name ?? "Frame"),
        color: pickStyle(p.color, STYLE_COLORS, String(prev.color ?? "black")),
      };
      break;
    case "solidraw-stack":
      props = {
        w: num(p.w, Number(prev.w ?? 0)),
        h: num(p.h, Number(prev.h ?? 0)),
        color: pickStyle(p.color, STYLE_COLORS, String(prev.color ?? "blue")),
        fill: pickStyle(p.fill, STYLE_FILLS, String(prev.fill ?? "none")),
        dash: pickStyle(p.dash, STYLE_DASHES, String(prev.dash ?? "draw")),
        size: pickStyle(p.size, STYLE_SIZES, String(prev.size ?? "m")),
        outline: p.color != null || p.dash != null || p.size != null,
      };
      break;
    case "group":
      props = {};
      break;
    case "image": {
      const jsxSrc = String(p.src ?? p.url ?? "");
      props = {
        w: num(p.w, Number(prev.w ?? 200)),
        h: num(p.h, Number(prev.h ?? 200)),
        url: String(p.url ?? prev.url ?? ""),
        assetId: "assetId" in p ? (p.assetId as string | null) : (prev.assetId as string | null | undefined) ?? null,
        playing: Boolean(p.playing ?? prev.playing ?? true),
        flipX: Boolean(p.flipX ?? prev.flipX ?? false),
        flipY: Boolean(p.flipY ?? prev.flipY ?? false),
        crop: cropFromProp(p.crop) === undefined ? (prev.crop as object | null | undefined) ?? null : cropFromProp(p.crop)!,
        altText: String(p.altText ?? prev.altText ?? ""),
      };
      if (jsxSrc) props._jsxSrc = jsxSrc;
      break;
    }
    case "video": {
      const jsxSrc = String(p.src ?? p.url ?? "");
      props = {
        w: num(p.w, Number(prev.w ?? 320)),
        h: num(p.h, Number(prev.h ?? 180)),
        time: num(p.time, Number(prev.time ?? 0)),
        url: String(p.url ?? prev.url ?? ""),
        assetId: "assetId" in p ? (p.assetId as string | null) : (prev.assetId as string | null | undefined) ?? null,
        playing: Boolean(p.playing ?? prev.playing ?? false),
        autoplay: Boolean(p.autoplay ?? prev.autoplay ?? false),
        altText: String(p.altText ?? prev.altText ?? ""),
      };
      if (jsxSrc) props._jsxSrc = jsxSrc;
      break;
    }
    case "bookmark":
      props = {
        w: num(p.w, Number(prev.w ?? 300)),
        h: num(p.h, Number(prev.h ?? 320)),
        url: String(p.url ?? prev.url ?? ""),
        assetId: "assetId" in p ? (p.assetId as string | null) : (prev.assetId as string | null | undefined) ?? null,
      };
      break;
    case "embed":
      props = {
        w: num(p.w, Number(prev.w ?? 560)),
        h: num(p.h, Number(prev.h ?? 315)),
        url: String(p.url ?? prev.url ?? ""),
      };
      break;
    default:
      props = { ...prev };
  }
  return {
    ...base,
    props,
    _sig: sig,
    // A bare identifier terminal (`start={geo0}`) is undefined at creation
    // under Solid 2; the transform records its name so bindings can resolve it
    // against the rendered tree. An object terminal also carries the binding
    // props (normalizedAnchor/isExact/isPrecise/snap).
    _arrowTerminals:
      type === "arrow"
        ? {
            start: arrowTerminalSpec(p.start, p["data-solidraw-start-ref"]),
            end: arrowTerminalSpec(p.end, p["data-solidraw-end-ref"]),
          }
        : undefined,
  };
}
