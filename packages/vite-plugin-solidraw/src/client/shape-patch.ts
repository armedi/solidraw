import {
  b64Vecs,
  sortByIndex,
  toRichText,
  type IndexKey,
  type Editor,
  type TLArrowBinding,
  type TLAssetId,
  type TLDrawShapeSegment,
  type TLShape,
} from "tldraw";
import { GEO_KINDS, tagFromTldrawShape } from "../shared/shapes.ts";
import { type PatchProps } from "./design-bridge.ts";
import { REMOVE_PROP } from "../shared/source-batch.ts";

/** Serialize a shape's rich text for the server's plain-vs-formatted writer. */
function richTextProp(richText: unknown): string {
  return JSON.stringify(richText && typeof richText === "object" ? richText : toRichText(""));
}

const DEFAULT_BINDING = { normalizedAnchor: { x: 0.5, y: 0.5 }, isExact: false, isPrecise: false, snap: "none" };

/**
 * Encode a bound terminal. Only non-default binding props are carried (the
 * renderer fills the rest from tldraw's defaults), and the anchor is rounded
 * like every other written coordinate, so a pointer-derived 0.49999999 anchor
 * does not make the source unreadable.
 */
function arrowBindingValue(ref: string, binding: TLArrowBinding["props"]): string {
  const anchor = { x: round2(binding.normalizedAnchor.x), y: round2(binding.normalizedAnchor.y) };
  const props: Record<string, unknown> = {};
  if (anchor.x !== DEFAULT_BINDING.normalizedAnchor.x || anchor.y !== DEFAULT_BINDING.normalizedAnchor.y) {
    props.normalizedAnchor = anchor;
  }
  if (binding.isExact !== DEFAULT_BINDING.isExact) props.isExact = binding.isExact;
  if (binding.isPrecise !== DEFAULT_BINDING.isPrecise) props.isPrecise = binding.isPrecise;
  if (binding.snap !== DEFAULT_BINDING.snap) props.snap = binding.snap;
  if (!Object.keys(props).length) return `@ref:${ref}`;
  return `@bind:${JSON.stringify({ to: ref, ...props })}`;
}

const round2 = (n: number) => Math.round(n * 100) / 100;

/**
 * Draw/highlight store segments as base64 paths; source uses point lists.
 * The raw decoded points are written (not `getPointsFromDrawSegment`): for a
 * `straight` segment tldraw stores two endpoints, but that helper interpolates
 * a full polyline, which reads back as a collapsed 1px segment.
 */
function drawSegmentsToProp(segments: unknown) {
  if (!Array.isArray(segments)) return [];
  return (segments as TLDrawShapeSegment[]).map((segment) => ({
    type: segment.type,
    points: b64Vecs.decodePoints(segment.path, segment.dim ?? 3).map((pt) => ({ x: round2(pt.x), y: round2(pt.y), z: round2(pt.z ?? 0.5) })),
  }));
}

/** Full precision for rotation (degrees). */
export function rotationDeg(rad: number) {
  return (rad * 180) / Math.PI;
}

/**
 * Plain text of a cell's rich text, as the source of a bare `<td>` expects.
 * Spans inside one paragraph are one line; only paragraphs are newline-joined
 * (`plainTextFromRichText` joins every span, which would split bold runs).
 */
function plainCellText(richText: unknown): string {
  const doc = richText as { content?: Array<{ content?: Array<{ text?: string }> }> } | null;
  if (!doc || typeof doc !== "object") return "";
  return (doc.content ?? []).map((block) => (block.content ?? []).map((span) => span.text ?? "").join("")).join("\n");
}

/**
 * Table cells are written back as one scalar prop per cell, `cell:<path>`.
 * Values are canonical rich-text JSON (a string), so the existing per-key
 * intent diff, acknowledgement and refusal machinery works unchanged.
 */
function tableCellProps(rows: unknown): PatchProps {
  const props: PatchProps = {};
  if (!Array.isArray(rows)) return props;
  let index = 0;
  for (const row of rows) {
    if (!Array.isArray(row)) continue;
    for (const cell of row) {
      const path = typeof cell?.path === "string" ? cell.path : undefined;
      const value = JSON.stringify(cell?.richText ?? null);
      props[`cell:${path ?? `~${index}`}`] = value;
      index++;
    }
  }
  return props;
}

export function shapeToPatchProps(shape: TLShape, editor?: Editor): PatchProps {
  const p = shape.props as Record<string, unknown>;
  const props: PatchProps = {
    x: round2(shape.x),
    y: round2(shape.y),
    rotation: rotationDeg(shape.rotation),
    opacity: round2(shape.opacity),
  };
  props.isLocked = shape.isLocked;

  const type = shape.type === "solidraw-rect" ? "geo" : shape.type;
  if (type === "solidraw-mermaid") {
    props.code = String(p.source ?? "");
    if (typeof p.css === "string" && p.css) props.css = p.css;
  } else if (type === "solidraw-table") {
    for (const k of ["color", "labelColor", "fill", "dash", "font", "size"]) {
      if (typeof p[k] === "string") props[k] = p[k] as string;
    }
    // An auto-sized table has no `w` in source; only a declared width is written.
    if (Number(p.w) > 0) props.w = round2(Number(p.w));
    Object.assign(props, tableCellProps(p.rows));
  } else if (type === "geo") {
    props.w = round2(Number(p.w));
    props.h = round2(Number(p.h));
    if (typeof p.geo === "string") {
      const tag = tagFromTldrawShape("geo", p);
      if (tag === "geo") props.geo = p.geo;
    }
    for (const k of ["color", "fill", "dash", "size", "font", "align", "verticalAlign", "labelColor", "url"]) {
      if (typeof p[k] === "string") props[k] = p[k] as string;
    }
    props.growY = Number(p.growY ?? 0);
    props.scale = Number(p.scale ?? 1);
    props.flipX = Boolean(p.flipX);
    props.flipY = Boolean(p.flipY);
    props.richText = richTextProp(p.richText);
  } else if (type === "frame") {
    props.w = round2(Number(p.w));
    props.h = round2(Number(p.h));
    if (typeof p.name === "string") props.name = p.name;
    if (typeof p.color === "string") props.color = p.color;
  } else if (type === "solidraw-stack") {
    props.w = round2(Number(p.w));
    props.h = round2(Number(p.h));
    if (typeof p.fill === "string") props.fill = p.fill;
    // Any border attribute in source turns the outline on, so a chromeless
    // stack removes all of them (an insert simply omits them).
    for (const k of ["color", "dash", "size"]) {
      if (!p.outline) props[k] = REMOVE_PROP;
      else if (typeof p[k] === "string") props[k] = p[k] as string;
    }
  } else if (type === "group") {
    // position only
  } else if (type === "text") {
    props.richText = richTextProp(p.richText);
    if (typeof p.color === "string") props.color = p.color;
    if (typeof p.size === "string") props.size = p.size;
    if (typeof p.font === "string") props.font = p.font;
    if (typeof p.textAlign === "string") props.textAlign = p.textAlign;
    props.scale = Number(p.scale ?? 1);
    props.w = round2(Number(p.w));
    if (p.autoSize === false) props.autoSize = false;
  } else if (type === "note") {
    props.richText = richTextProp(p.richText);
    for (const k of ["color", "labelColor", "size", "font", "align", "verticalAlign", "url"]) {
      if (typeof p[k] === "string") props[k] = p[k] as string;
    }
    props.growY = Number(p.growY ?? 0);
    props.scale = Number(p.scale ?? 1);
    if (p.fontSizeAdjustment != null) props.fontSizeAdjustment = Number(p.fontSizeAdjustment);
    if (typeof p.textLastEditedBy === "string") props.textLastEditedBy = p.textLastEditedBy;
  } else if (type === "arrow") {
    for (const k of ["color", "fill", "dash", "size", "font", "labelColor", "kind"]) {
      if (typeof p[k] === "string") props[k] = p[k] as string;
    }
    props.bend = Number(p.bend ?? 0);
    props.richText = richTextProp(p.richText);
    props.labelPosition = Number(p.labelPosition ?? 0.5);
    if (typeof p.elbowMidPoint === "number") props.elbowMidPoint = p.elbowMidPoint;
    if (typeof p.arrowheadStart === "string") props.arrowheadStart = p.arrowheadStart;
    if (typeof p.arrowheadEnd === "string") props.arrowheadEnd = p.arrowheadEnd;
    props.scale = Number(p.scale ?? 1);
    if (editor) {
      patchArrowTerminals(shape, editor, props);
    } else {
      const start = p.start as { x: number; y: number };
      const end = p.end as { x: number; y: number };
      props.start = JSON.stringify({ x: round2(start.x), y: round2(start.y) });
      props.end = JSON.stringify({ x: round2(end.x), y: round2(end.y) });
    }
  } else if (type === "line") {
    for (const k of ["color", "dash", "size", "spline"]) if (typeof p[k] === "string") props[k] = p[k] as string;
    props.scale = Number(p.scale ?? 1);
    const pts = Object.values((p.points as Record<string, { index: IndexKey; x: number; y: number }>) ?? {}).sort(sortByIndex);
    props.points = JSON.stringify(pts.map((pt) => ({ x: round2(pt.x), y: round2(pt.y) })));
  } else if (type === "draw" || type === "highlight") {
    if (typeof p.color === "string") props.color = p.color;
    if (typeof p.size === "string") props.size = p.size;
    props.scale = Number(p.scale ?? 1);
    // Points are written in the shape's own (unscaled) space, with the live
    // lazy-resize factors alongside them. Baking the factors into the points
    // would re-apply a source `scaleX` on every reconcile.
    props.segments = JSON.stringify(drawSegmentsToProp(p.segments));
    // Always written so returning to 1 (undoing a resize) is a change too.
    props.scaleX = Number(p.scaleX ?? 1);
    props.scaleY = Number(p.scaleY ?? 1);
    props.isComplete = Boolean(p.isComplete);
    props.isPen = Boolean(p.isPen);
    if (type === "draw") {
      if (typeof p.fill === "string") props.fill = p.fill;
      if (typeof p.dash === "string") props.dash = p.dash;
      props.isClosed = Boolean(p.isClosed);
    }
  } else if (type === "image" || type === "video") {
    props.w = round2(Number(p.w));
    props.h = round2(Number(p.h));
    const assetId = p.assetId as TLAssetId | null | undefined;
    if (editor && assetId) {
      const asset = editor.getAsset(assetId);
      const assetSrc = asset?.props && "src" in asset.props ? String((asset.props as { src?: string }).src ?? "") : "";
      if (assetSrc) props.src = assetSrc;
    }
    if (!props.src && typeof p.url === "string" && p.url) props.src = p.url;
    if (type === "image") {
      props.playing = Boolean(p.playing);
      props.flipX = Boolean(p.flipX);
      props.flipY = Boolean(p.flipY);
      // `null` means "uncropped"; the sentinel removes an existing attribute
      // (an insert skips it).
      props.crop = p.crop == null ? REMOVE_PROP : JSON.stringify(p.crop);
    } else {
      props.playing = Boolean(p.playing);
      props.autoplay = Boolean(p.autoplay);
      props.time = Number(p.time ?? 0);
    }
    if (typeof p.altText === "string" && p.altText) props.altText = p.altText;
  } else if (type === "bookmark" || type === "embed") {
    props.w = round2(Number(p.w));
    props.h = round2(Number(p.h));
    if (typeof p.url === "string") props.url = p.url;
  }
  return props;
}

function patchArrowTerminals(shape: TLShape, editor: Editor, props: PatchProps) {
  const bindings = editor.getBindingsFromShape(shape.id, "arrow") as TLArrowBinding[];
  const byTerm = new Map(bindings.map((b) => [b.props.terminal, b]));
  for (const term of ["start", "end"] as const) {
    const pt = (shape.props as Record<string, unknown>)[term] as { x: number; y: number };
    const b = byTerm.get(term);
    if (b) {
      // Bound terminals are computed by tldraw, not the literal props.start/end
      // points. In particular a reconcile may seed those props with 0/100.
      // Only a real binding deletion means that the user detached a terminal.
      const target = editor.getShape(b.toId);
      const ref = target?.meta?.solidrawRef;
      if (typeof ref === "string" && ref) {
        props[term] = arrowBindingValue(ref, b.props);
        continue;
      }
      if (target?.meta?.solidrawKey) {
        props[term] = `@needref:${target.meta.solidrawKey}`;
        continue;
      }
    }
    props[term] = JSON.stringify({ x: round2(pt.x), y: round2(pt.y) });
  }
}

export function tagForNewShape(shape: TLShape): string | null {
  if (shape.type === "solidraw-rect") return "rect";
  const tag = tagFromTldrawShape(shape.type, shape.props as Record<string, unknown>);
  if (tag) return tag;
  if (shape.type === "geo") {
    const geo = String(shape.props.geo ?? "rectangle");
    if ((GEO_KINDS as readonly string[]).includes(geo)) return tagFromTldrawShape("geo", { geo }) ?? "geo";
  }
  return null;
}

/**
 * A duplicated table becomes literal JSX children. Byte-for-byte JSX text is
 * only safe for plain words; anything else is written as a `{"…"}` expression,
 * so a `<`, `&`, quote or newline in a cell can never become markup. Cells that
 * came from code have no path and are dropped: a copy contains literal content
 * only.
 */
export function tableChildrenSource(rows: unknown): string | undefined {
  if (!Array.isArray(rows)) return undefined;
  const body: string[] = [];
  for (const row of rows) {
    if (!Array.isArray(row)) continue;
    const cells: string[] = [];
    for (const cell of row) {
      if (!cell || typeof cell.path !== "string") continue;
      const span = Number(cell.span);
      const attrs = Number.isFinite(span) && span > 1 ? ` colSpan={${Math.floor(span)}}` : "";
      const tag = cell.header ? "th" : "td";
      const text = plainCellText(cell.richText);
      const value = /^[\p{L}\p{N} .,;:!?'()\-_/]+$/u.test(text) ? text : `{${JSON.stringify(text)}}`;
      cells.push(`<${tag}${attrs}>${value}</${tag}>`);
    }
    // A row whose every cell is dynamic has nothing literal to copy.
    if (cells.length) body.push(`<tr>${cells.join("")}</tr>`);
  }
  return body.length ? body.join("") : undefined;
}
