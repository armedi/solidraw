/** Map Solid layout nodes ↔ tldraw shape records (props + meta). */
import { b64Vecs, getIndices, toRichText, type TLRichText, type TLShape } from "tldraw";
import { MERMAID_DEFAULT_SIZE } from "../mermaid/diagram.ts";
import { mermaidSourceOf } from "../mermaid/source.ts";
import { plainTextFromRichText, richTextFromProp } from "../shared/rich-text.ts";
import type { PlanEntry, SolidrawNode } from "./reconcile.ts";
import { textOf } from "./reconcile.ts";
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
    props[k] = isSolidrawNode(v) ? `@ref:${nodeSourceKey(v)}` : v;
  }
  // A table's text lives in its cells, not in props/text children: two tables
  // with equal attributes but different grids must not share an identity.
  const extra = entry.node.type.toLowerCase() === "table" ? tableSignature(tableCells(entry.node)) : "";
  return JSON.stringify([entry.node.type, entry.file, props, textOf(entry.node), extra]);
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
    dash: pickStyle(p.dash ?? p.stroke, STYLE_DASHES, String(prev.dash ?? "draw")),
    size: pickStyle(p.size, STYLE_SIZES, String(prev.size ?? "m")),
  };
}

function geoProps(n: SolidrawNode, prev: Record<string, unknown>) {
  const p = n.props;
  const tag = n.type.toLowerCase();
  const geo =
    geoKindForTag(tag) ??
    pickStyle(p.geo, GEO_KINDS as unknown as string[], String(prev.geo ?? "rectangle"));
  const rich = richTextFromProp(p.richText, n.children as never, textOf(n) || plainTextFromRichText(prev.richText));
  return {
    geo,
    w: num(p.w ?? p.width, Number(prev.w ?? 120)),
    h: num(p.h ?? p.height, Number(prev.h ?? 80)),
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

export function shapeRecord(entry: PlanEntry, parentId: string, existing?: TLShape) {
  const n = entry.node;
  const p = n.props;
  const type = tagToTldrawType(n.type)!;
  const prev = (existing?.props ?? {}) as Record<string, unknown>;
  const sig = signature(entry);
  const base = {
    type,
    parentId,
    x: num(p.x, 0),
    y: num(p.y, 0),
    rotation: num(p.rotation, 0) * (Math.PI / 180),
    opacity: Math.max(0, Math.min(1, num(p.opacity, 1))),
    isLocked: Boolean(p.isLocked ?? false),
    meta: metaFor(entry, sig, existing?.meta as Record<string, unknown> | undefined),
  };

  let props: Record<string, unknown>;
  switch (type) {
    case "solidraw-mermaid":
      props = { source: mermaidSourceOf(n), w: Number(prev.w ?? MERMAID_DEFAULT_SIZE.w), h: Number(prev.h ?? MERMAID_DEFAULT_SIZE.h), fontReady: Boolean(prev.fontReady) };
      break;
    case "solidraw-table":
      props = {
        // A declared width is the source's `w`; `0` means content-sized and is
        // never read from the previous record (the JSX owns that decision).
        w: num(p.w ?? p.width, 0),
        color: pickStyle(p.color, STYLE_COLORS, String(prev.color ?? "black")),
        labelColor: pickStyle(p.labelColor, STYLE_COLORS, String(prev.labelColor ?? "black")),
        fill: pickStyle(p.fill, STYLE_FILLS, String(prev.fill ?? "none")),
        dash: pickStyle(p.dash ?? p.stroke, STYLE_DASHES, String(prev.dash ?? "solid")),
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
        richText: richTextFromProp(p.richText, n.children as never, textOf(n) || (existing ? "" : "Text")),
        color: pickStyle(p.color, STYLE_COLORS, String(prev.color ?? "blue")),
        size: pickStyle(p.fontSize ?? p.size, STYLE_SIZES, String(prev.size ?? "m")),
        font: pickStyle(p.font, STYLE_FONTS, String(prev.font ?? "draw")),
        textAlign: pickStyle(p.textAlign, STYLE_TEXT_ALIGNS, String(prev.textAlign ?? "start")),
        scale: num(p.scale, Number(prev.scale ?? 1)),
        w: num(p.w ?? p.width, Number(prev.w ?? 200)),
        autoSize: p.autoSize != null ? Boolean(p.autoSize) : prev.autoSize ?? true,
      };
      break;
    case "note":
      props = {
        richText: richTextFromProp(p.richText, n.children as never, textOf(n) || String(p.text ?? "")),
        color: pickStyle(p.color, STYLE_COLORS, String(prev.color ?? "yellow")),
        labelColor: pickStyle(p.labelColor, STYLE_COLORS, String(prev.labelColor ?? "black")),
        size: pickStyle(p.size, STYLE_SIZES, String(prev.size ?? "m")),
        font: pickStyle(p.font, STYLE_FONTS, String(prev.font ?? "draw")),
        align: pickStyle(p.align, STYLE_ALIGNS, String(prev.align ?? "middle")),
        verticalAlign: pickStyle(p.verticalAlign, STYLE_VERTICAL_ALIGNS, String(prev.verticalAlign ?? "middle")),
        growY: num(p.growY, Number(prev.growY ?? 0)),
        url: String(p.url ?? prev.url ?? ""),
        scale: num(p.scale, Number(prev.scale ?? 1)),
        fontSizeAdjustment: num(p.fontSizeAdjustment, Number(prev.fontSizeAdjustment ?? 0)),
      };
      break;
    case "arrow": {
      const start = isSolidrawNode(p.start) ? { x: 0, y: 0 } : isPoint(p.start) ? p.start : (prev.start as { x: number; y: number }) ?? { x: 0, y: 0 };
      const end = isSolidrawNode(p.end) ? { x: 100, y: 0 } : isPoint(p.end) ? p.end : (prev.end as { x: number; y: number }) ?? { x: 100, y: 0 };
      props = {
        kind: pickStyle(p.kind, ARROW_KINDS as unknown as string[], String(prev.kind ?? "arc")),
        start: { x: num(start.x, 0), y: num(start.y, 0) },
        end: { x: num(end.x, 100), y: num(end.y, 0) },
        bend: num(p.bend, Number(prev.bend ?? 0)),
        richText: richTextFromProp(p.richText, n.children as never, textOf(n) || String(p.label ?? "") || plainTextFromRichText(prev.richText)),
        labelPosition: num(p.labelPosition, Number(prev.labelPosition ?? 0.5)),
        elbowMidPoint: num(p.elbowMidPoint, Number(prev.elbowMidPoint ?? 0.5)),
        arrowheadStart: pickStyle(p.arrowheadStart ?? p.startHead, ARROW_HEADS as unknown as string[], String(prev.arrowheadStart ?? "none")),
        arrowheadEnd: pickStyle(p.arrowheadEnd ?? p.endHead, ARROW_HEADS as unknown as string[], String(prev.arrowheadEnd ?? "arrow")),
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
        w: num(p.w ?? p.width, Number(prev.w ?? 400)),
        h: num(p.h ?? p.height, Number(prev.h ?? 300)),
        name: String(p.name ?? prev.name ?? "Frame"),
        color: pickStyle(p.color, STYLE_COLORS, String(prev.color ?? "black")),
      };
      break;
    case "group":
      props = {};
      break;
    case "image": {
      const jsxSrc = String(p.src ?? p.url ?? "");
      props = {
        w: num(p.w ?? p.width, Number(prev.w ?? 200)),
        h: num(p.h ?? p.height, Number(prev.h ?? 200)),
        url: "",
        assetId: p.assetId ?? prev.assetId ?? null,
        playing: Boolean(p.playing ?? prev.playing ?? true),
        flipX: Boolean(p.flipX ?? prev.flipX ?? false),
        flipY: Boolean(p.flipY ?? prev.flipY ?? false),
        crop: (prev.crop as object | null | undefined) ?? null,
        altText: String(p.altText ?? prev.altText ?? ""),
      };
      if (jsxSrc) props._jsxSrc = jsxSrc;
      break;
    }
    case "video": {
      const jsxSrc = String(p.src ?? p.url ?? "");
      props = {
        w: num(p.w ?? p.width, Number(prev.w ?? 320)),
        h: num(p.h ?? p.height, Number(prev.h ?? 180)),
        url: "",
        assetId: p.assetId ?? prev.assetId ?? null,
        playing: Boolean(p.playing ?? prev.playing ?? false),
        autoplay: Boolean(p.autoplay ?? prev.autoplay ?? false),
        time: num(p.time, Number(prev.time ?? 0)),
        altText: String(p.altText ?? prev.altText ?? ""),
      };
      if (jsxSrc) props._jsxSrc = jsxSrc;
      break;
    }
    case "bookmark":
      props = {
        w: num(p.w ?? p.width, Number(prev.w ?? 300)),
        h: num(p.h ?? p.height, Number(prev.h ?? 320)),
        url: String(p.url ?? prev.url ?? ""),
        assetId: p.assetId ?? prev.assetId ?? null,
      };
      break;
    case "embed":
      props = {
        w: num(p.w ?? p.width, Number(prev.w ?? 560)),
        h: num(p.h ?? p.height, Number(prev.h ?? 315)),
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
    // against the rendered tree.
    _arrowTerminals:
      type === "arrow"
        ? { start: p.start ?? p["data-solidraw-start-ref"], end: p.end ?? p["data-solidraw-end-ref"] }
        : undefined,
  };
}
