/**
 * Renderer-side Auto Layout pass: gather JSX layout declarations and live
 * measurements from tldraw, run the pure solver, and write resolved numeric
 * geometry back to shapes inside the caller's mergeRemoteChanges/history-ignore
 * transaction. Nothing here decides user intent: pending canvas-sync edits
 * arrive through the override provider so drag/resize/undo reflow immediately.
 */
import {
  getDisplayValues,
  renderHtmlFromRichTextForMeasurement,
  type Editor,
  type TLShape,
  type TLShapeId,
  type TLRichText,
} from "tldraw";
import {
  parseFlowSpec,
  parseSizeDecl,
  slotIfAttached,
  solveLayout,
  type FlowSpec,
  type LayoutMeasurer,
  type LayoutNode,
  type SizeDecl,
} from "../layout/index.ts";
import { isAtomicTag, type TableShape } from "../shared/shapes.ts";
import { tableLayoutForShape } from "../table/measure.ts";
import { isShapeNode, type SolidrawNode } from "./reconcile.ts";

const EPS = 0.005;
const MAX_PASSES = 4;

export type LayoutOverride = {
  /** Force flow attachment (restore/undo) or detachment (drag). */
  detached?: boolean;
  w?: SizeDecl;
  h?: SizeDecl;
};

export type LayoutOverrideProvider = (shapeId: string) => LayoutOverride | undefined;

export type ShapeLayoutInfo = {
  id: string;
  tag: string;
  /** Set when this shape lays out its own children in flow. */
  container?: FlowSpec;
  /** Set when the nearest layout parent is a flow container. */
  parentFlow?: { parentId: string; spec: FlowSpec };
  inFlow: boolean;
  overlay: boolean;
  jsxDetached: boolean;
  decl: { w: SizeDecl; h: SizeDecl };
  /** Where this shape sits (or would sit) when attached in its flow parent. */
  slot?: { x: number; y: number };
  /** The layout props as the JSX declares them, for copies of this element. */
  jsx: Partial<Record<JsxLayoutProp, unknown>>;
};

export const JSX_LAYOUT_PROPS = ["direction", "gap", "padding", "align", "justify", "w", "h"] as const;
export type JsxLayoutProp = (typeof JSX_LAYOUT_PROPS)[number];

function jsxLayoutProps(props: Record<string, unknown>): Partial<Record<JsxLayoutProp, unknown>> {
  const out: Partial<Record<JsxLayoutProp, unknown>> = {};
  for (const key of JSX_LAYOUT_PROPS) if (props[key] != null) out[key] = props[key];
  return out;
}

export type LayoutPassResult = { changed: boolean; updated: number };

let overrideProvider: LayoutOverrideProvider | null = null;
let layoutInfo = new Map<string, ShapeLayoutInfo>();
let hasFlow = false;

export function setLayoutOverrideProvider(provider: LayoutOverrideProvider | null): void {
  overrideProvider = provider;
}

export function shapeLayout(id: string): ShapeLayoutInfo | undefined {
  return layoutInfo.get(id);
}

export function allShapeLayouts(): ShapeLayoutInfo[] {
  return [...layoutInfo.values()];
}

export function hasFlowLayout(): boolean {
  return hasFlow;
}

export function resetLayoutState(): void {
  layoutInfo = new Map();
  hasFlow = false;
}

type ShapeInfo = {
  node: SolidrawNode;
  shapeId: TLShapeId;
  shape: TLShape;
  tag: string;
  flowSpec: FlowSpec | null;
  declW: SizeDecl;
  declH: SizeDecl;
  canSet: { w: boolean; h: boolean };
  jsxDetached: boolean;
  overlay: boolean;
  detached: boolean;
  inFlow: boolean;
  parent: ShapeInfo | null;
  children: ShapeInfo[];
  x: number;
  y: number;
};

function capabilitiesFor(shape: TLShape): { w: boolean; h: boolean } {
  switch (shape.type) {
    case "text":
    case "solidraw-table":
      return { w: true, h: false };
    case "geo":
    case "solidraw-rect":
    case "frame":
    case "solidraw-stack":
    case "image":
    case "video":
    case "bookmark":
    case "embed":
      return { w: true, h: true };
    default:
      return { w: false, h: false };
  }
}

function numProp(v: unknown): number | undefined {
  if (typeof v === "number" && Number.isFinite(v)) return v;
  if (typeof v === "string" && v.trim() !== "" && Number.isFinite(Number(v))) return Number(v);
  return undefined;
}

function collectInfos(editor: Editor, root: SolidrawNode): { infos: ShapeInfo[]; roots: ShapeInfo[] } {
  const allInfos: ShapeInfo[] = [];
  const roots: ShapeInfo[] = [];
  const make = (nodes: SolidrawNode[], parent: ShapeInfo | null): ShapeInfo[] => {
    const found: ShapeInfo[] = [];
    for (const node of nodes) {
      if (node.type === "#text") continue;
      if (!isShapeNode(node)) {
        found.push(...make(node.children, parent));
        continue;
      }
      const shapeId = node.shapeId;
      if (!shapeId) continue;
      const shape = editor.getShape(shapeId);
      if (!shape) continue;
      const tag = node.type.toLowerCase();
      const flowSpec = parseFlowSpec(tag, node.props);
      const canSet = capabilitiesFor(shape);
      let declW = parseSizeDecl(node.props.w);
      const declH = parseSizeDecl(node.props.h);
      if (tag === "text" && node.props.autoSize === true && declW.kind === "fixed") {
        declW = { kind: "hug", explicit: false };
      }
      const jsxDetached = node.props.x != null || node.props.y != null;
      const overlay = tag === "arrow";
      const x = numProp(node.props.x) ?? shape.x;
      const y = numProp(node.props.y) ?? shape.y;
      // Placeholder info; parent is linked immediately so children can append.
      const info: ShapeInfo = {
        node,
        shapeId,
        shape,
        tag,
        flowSpec,
        declW,
        declH,
        canSet,
        jsxDetached,
        overlay,
        detached: jsxDetached,
        inFlow: false,
        parent,
        children: [],
        x,
        y,
      };
      allInfos.push(info);
      if (!isAtomicTag(tag)) {
        const kids = make(node.children, info);
        info.children.push(...kids);
      }
      found.push(info);
    }
    return found;
  };
  make(root.children, null);
  for (const info of allInfos) {
    // Roots are flow containers whose nearest layout parent is not a flow
    // container (or is the page/freeform container).
    if (info.flowSpec && (!info.parent || !info.parent.flowSpec)) roots.push(info);
  }
  return { infos: allInfos, roots };
}

function applyOverrides(infos: ShapeInfo[]): void {
  for (const info of infos) {
    const ov = overrideProvider?.(info.shapeId) ?? undefined;
    const declW = ov?.w ?? info.declW;
    const declH = ov?.h ?? info.declH;
    info.declW = declW;
    info.declH = declH;
    const detached = info.overlay ? true : (ov?.detached ?? info.jsxDetached);
    info.detached = detached;
    info.inFlow = !!info.parent?.flowSpec && !info.overlay && !detached;
  }
}

function naturalSize(editor: Editor, shape: TLShape): { width: number; height: number } {
  const props = shape.props as Record<string, unknown>;
  const pw = numProp(props.w);
  const ph = numProp(props.h);
  let width = pw ?? 0;
  let height = ph ?? 0;
  try {
    const bounds = editor.getShapeGeometry(shape.id).bounds;
    if (bounds.width > 0) width = bounds.width;
    if (bounds.height > 0) height = bounds.height;
  } catch {
    // geometry may be unavailable during teardown; props are the fallback
  }
  return { width: Math.max(0, width), height: Math.max(0, height) };
}

type TextMetrics = {
  naturalWidth: number;
  heightAt: (width: number) => number;
};

function textMetrics(editor: Editor, shape: TLShape): TextMetrics {
  const util = editor.getShapeUtil(shape) as {
    options?: unknown;
    getMinDimensions?: (s: TLShape) => { width: number; height: number };
  };
  const props = shape.props as Record<string, unknown>;
  const scale = numProp(props.scale) ?? 1;
  let dv: {
    fontFamily?: string;
    fontSize?: number;
    lineHeight?: number;
    fontWeight?: string;
    fontStyle?: string;
  } = {};
  try {
    dv = getDisplayValues(util as never, shape as never) as never;
  } catch {
    // fall back to tldraw measures without theme display values
  }
  if (!dv.fontFamily || !dv.fontSize || !dv.lineHeight) {
    const fallbackW = (numProp(props.w) ?? 16) * scale;
    const fallbackH = (numProp(props.h) ?? 16) * scale;
    return { naturalWidth: fallbackW, heightAt: (_width: number) => fallbackH };
  }
  const richText = (props.richText ?? { type: "doc", content: [] }) as TLRichText;
  let html = "";
  try {
    html = renderHtmlFromRichTextForMeasurement(editor, richText);
  } catch {
    html = "";
  }
  const measure = (maxWidth: number | null) =>
    editor.textMeasure.measureHtml(html, {
      lineHeight: dv.lineHeight!,
      fontWeight: dv.fontWeight ?? "normal",
      fontStyle: dv.fontStyle ?? "normal",
      padding: "0px",
      fontFamily: dv.fontFamily!,
      fontSize: dv.fontSize!,
      maxWidth,
    });
  const natural = measure(null);
  const minWidth = 16;
  return {
    naturalWidth: Math.max(minWidth, natural.w + 1) * scale,
    heightAt: (width: number) => {
      const fixed = Math.max(minWidth, Math.floor(width / (scale || 1)));
      const result = measure(fixed);
      return Math.max(dv.fontSize!, result.h) * scale;
    },
  };
}

function createMeasurer(editor: Editor, infos: Map<string, ShapeInfo>): LayoutMeasurer {
  const naturalCache = new Map<string, number>();
  const heightCache = new Map<string, number>();
  const textCache = new Map<string, TextMetrics>();
  const infoOf = (id: string) => infos.get(id);
  const textOf = (shape: TLShape) => {
    const cached = textCache.get(shape.id);
    if (cached) return cached;
    const next = textMetrics(editor, shape);
    textCache.set(shape.id, next);
    return next;
  };
  return {
    naturalWidth(id: string): number {
      const cached = naturalCache.get(id);
      if (cached !== undefined) return cached;
      const shape = infoOf(id)?.shape;
      let value = 0;
      if (shape) {
        if (shape.type === "text") value = textOf(shape).naturalWidth;
        else if (shape.type === "solidraw-table") {
          value = tableLayoutForShape(editor, shape as TableShape, undefined, { width: 0 }).width;
        } else value = naturalSize(editor, shape).width;
      }
      naturalCache.set(id, value);
      return value;
    },
    heightAt(id: string, width: number): number {
      const key = `${id}\u0000${width}`;
      const cached = heightCache.get(key);
      if (cached !== undefined) return cached;
      const shape = infoOf(id)?.shape;
      let value = 0;
      if (shape) {
        if (shape.type === "text") value = textOf(shape).heightAt(width);
        else if (shape.type === "solidraw-table") {
          value = tableLayoutForShape(editor, shape as TableShape, undefined, { width }).height;
        } else value = naturalSize(editor, shape).height;
      }
      heightCache.set(key, value);
      return value;
    },
  };
}

/**
 * tldraw grows a geo shape past its `h` by `growY` when its label does not
 * fit. Layout places and hugs around that rendered height; `h` itself keeps
 * the declared value (see the geo write below).
 */
function geoGrowY(shape: TLShape): number {
  if (shape.type !== "geo" && shape.type !== "solidraw-rect") return 0;
  return Math.max(0, numProp((shape.props as Record<string, unknown>).growY) ?? 0);
}

function toLayoutNode(info: ShapeInfo): LayoutNode {
  const children = info.flowSpec ? info.children.map(toLayoutNode) : [];
  const growY = info.declH.kind === "fixed" ? geoGrowY(info.shape) : 0;
  return {
    id: info.shapeId,
    w: info.declW,
    h: growY > 0 && info.declH.kind === "fixed" ? { kind: "fixed", value: info.declH.value + growY } : info.declH,
    canSet: info.canSet,
    flow: info.flowSpec,
    inFlow: info.inFlow,
    overlay: info.overlay,
    x: info.x,
    y: info.y,
    children,
  };
}

function collectNodeMap(root: LayoutNode, out: Map<string, LayoutNode>): Map<string, LayoutNode> {
  out.set(root.id, root);
  for (const child of root.children) collectNodeMap(child, out);
  return out;
}

type ShapeUpdate = { id: TLShapeId; type: string; x?: number; y?: number; props?: Record<string, unknown> };

function differs(a: unknown, b: unknown): boolean {
  if (typeof a === "number" && typeof b === "number") return Math.abs(a - b) > EPS;
  return a !== b;
}

function buildPass(editor: Editor, root: SolidrawNode): {
  updates: ShapeUpdate[];
  infoMap: Map<string, ShapeLayoutInfo>;
  rootsFound: boolean;
  infoById: Map<string, ShapeInfo>;
  rootEntries: { info: ShapeInfo; node: LayoutNode; measurer: LayoutMeasurer; nodeMap: Map<string, LayoutNode> }[];
} {
  const infoMap = new Map<string, ShapeLayoutInfo>();
  if (!root) return { updates: [], infoMap, rootsFound: false, infoById: new Map(), rootEntries: [] };
  const { infos, roots } = collectInfos(editor, root);
  applyOverrides(infos);
  const infoById: Map<string, ShapeInfo> = new Map(infos.map((i) => [String(i.shapeId), i] as [string, ShapeInfo]));
  const measurer = createMeasurer(editor, infoById);
  const updates: ShapeUpdate[] = [];
  const rootEntries: {
    info: ShapeInfo;
    node: LayoutNode;
    measurer: LayoutMeasurer;
    nodeMap: Map<string, LayoutNode>;
  }[] = [];

  if (roots.length === 0) return { updates, infoMap, rootsFound: false, infoById, rootEntries };

  for (const rootInfo of roots) {
    const rootNode = toLayoutNode(rootInfo);
    const nodeMap = collectNodeMap(rootNode, new Map<string, LayoutNode>());
    const solved = solveLayout(rootNode, measurer);
    rootEntries.push({ info: rootInfo, node: rootNode, measurer, nodeMap });

    // Gather layout metadata for every shape in this flow tree.
    const walk = (node: LayoutNode) => {
      const info = infoById.get(node.id);
      if (!info) return;
      const box = solved.get(node.id);
      const parent = info.parent;
      const parentFlow = parent?.flowSpec ? { parentId: parent.shapeId, spec: parent.flowSpec } : undefined;
      let slot: { x: number; y: number } | undefined;
      if (box && (info.inFlow || !parentFlow)) slot = { x: box.x, y: box.y };
      if (parentFlow && !info.inFlow && !info.overlay) {
        slot = slotIfAttached(rootNode, info.shapeId, measurer) ?? slot;
      }
      infoMap.set(info.shapeId, {
        id: info.shapeId,
        tag: info.tag,
        container: info.flowSpec ?? undefined,
        parentFlow,
        inFlow: info.inFlow,
        overlay: info.overlay,
        jsxDetached: info.jsxDetached,
        decl: { w: info.declW, h: info.declH },
        slot,
        jsx: jsxLayoutProps(info.node.props),
      });
      for (const child of node.children) walk(child);

      if (!box) return;
      if (info.overlay) return;
      const shape = info.shape;
      if (!shape) return;
      const currentProps = shape.props as Record<string, unknown>;
      const nextProps: Record<string, unknown> = {};
      const shapeHasFlowParent = !!parentFlow && info.inFlow;
      const applyX = shapeHasFlowParent ? box.x : undefined;
      const applyY = shapeHasFlowParent ? box.y : undefined;

      if (info.flowSpec) {
        // Flow containers (stack / flow frame) always write their resolved size.
        if (shape.type === "solidraw-stack" || shape.type === "frame") {
          if (differs(currentProps.w, box.w)) nextProps.w = box.w;
          if (differs(currentProps.h, box.h)) nextProps.h = box.h;
        }
      } else if (info.inFlow) {
        switch (shape.type) {
          case "text": {
            const auto = info.node.props.autoSize;
            if (info.declW.kind === "fill" || info.declW.kind === "fixed") {
              const scale = numProp(currentProps.scale) ?? 1;
              const nextW = box.w / (scale || 1);
              if (info.declW.kind === "fill" || auto !== true) {
                if (currentProps.autoSize !== false) nextProps.autoSize = false;
                if (differs(currentProps.w, nextW)) nextProps.w = nextW;
              }
            } else if (auto !== false && currentProps.autoSize !== true) {
              nextProps.autoSize = true;
            }
            break;
          }
          case "solidraw-table": {
            if (info.declW.kind === "fill" || info.declW.kind === "fixed") {
              if (differs(currentProps.w, box.w)) nextProps.w = box.w;
            } else if (numProp(currentProps.w) !== 0) {
              nextProps.w = 0;
            }
            break;
          }
          case "geo":
          case "solidraw-rect": {
            if (differs(currentProps.w, box.w)) nextProps.w = box.w;
            // A hug-height geo uses tldraw's own growY measurement; writing the
            // measured height back into `h` would ratchet it and prevent shrink.
            // A fixed height was laid out including growY; `h` stays the declared value.
            const nextH = info.declH.kind === "fixed" ? box.h - geoGrowY(shape) : box.h;
            if (info.declH.kind !== "hug" && differs(currentProps.h, nextH)) nextProps.h = nextH;
            break;
          }
          case "frame":
          case "image":
          case "video":
          case "bookmark":
          case "embed": {
            if (differs(currentProps.w, box.w)) nextProps.w = box.w;
            if (differs(currentProps.h, box.h)) nextProps.h = box.h;
            break;
          }
          default:
            break;
        }
      }

      const xChanged = applyX !== undefined && differs(shape.x, applyX);
      const yChanged = applyY !== undefined && differs(shape.y, applyY);
      if (xChanged || yChanged || Object.keys(nextProps).length > 0) {
        const update: ShapeUpdate = { id: shape.id, type: shape.type };
        if (xChanged) update.x = applyX;
        if (yChanged) update.y = applyY;
        if (Object.keys(nextProps).length > 0) update.props = nextProps;
        updates.push(update);
      }
    };
    walk(rootNode);
  }

  return { updates, infoMap, rootsFound: true, infoById, rootEntries };
}

/**
 * Run layout until stable (usually one pass; text/geo measurement may need a
 * verification pass). MUST be called inside mergeRemoteChanges + editor.run
 * with `history: "ignore"`; the caller owns the transaction.
 */
export function runLayoutPass(editor: Editor, root: SolidrawNode): LayoutPassResult {
  let updated = 0;
  let finalInfo = new Map<string, ShapeLayoutInfo>();
  let rootsFound = false;
  for (let pass = 0; pass < MAX_PASSES; pass++) {
    const result = buildPass(editor, root);
    finalInfo = result.infoMap;
    rootsFound = result.rootsFound;
    if (result.updates.length === 0) {
      layoutInfo = finalInfo;
      hasFlow = rootsFound;
      return { changed: updated > 0, updated };
    }
    editor.updateShapes(result.updates as never);
    updated += result.updates.length;
  }
  layoutInfo = finalInfo;
  hasFlow = rootsFound;
  if (rootsFound) {
    console.warn("[solidraw] Auto Layout did not settle within", MAX_PASSES, "passes");
  }
  return { changed: updated > 0, updated };
}
