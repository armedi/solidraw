/**
 * Solid universal renderer → tldraw. The `solid` compiler points the user's
 * JSX helper imports here (`moduleName: "vite-plugin-solidraw/renderer"`).
 *
 * With the Solid 2 refresh transform, the Solid root stays alive across saves.
 * Renderer ops batch per microtask: setProperty → updateShape, insert/remove →
 * create/delete with id reuse from the same batch. Full `reconcile()` is a
 * counted fallback when HMR invalidates a module.
 */
import { dynamicComponent, Errored, omit } from "solid-js";
import { createRenderer } from "@solidjs/universal";
import { getIndicesBetween, type Editor, type IndexKey, type TLShape, type TLShapeId } from "tldraw";
import { initializeMermaidFonts } from "../mermaid/diagram.ts";
import { syncArrowBindings } from "./arrow-bindings.ts";
import { ensureMediaAssetId } from "./media-asset.ts";
import { shapeRecord as buildShapeRecord, signature } from "./shape-props.ts";
import {
  atomicAncestor,
  buildPlan,
  contentSignature,
  isShapeNode,
  layoutParentKey,
  matchBatchEntries,
  ownerNode,
  planEntryForNode,
  shapeTypeForElement,
  textOf,
  type PlanEntry,
  type ReconcileStats,
  type SolidrawNode,
} from "./reconcile.ts";
import { isEventHandlerProp } from "../shared/event-props.ts";
import { isAtomicTag, tagToTldrawType } from "../shared/shapes.ts";
import { attachShapePointerEvents, resetShapePointerEvents } from "./shape-events.ts";
import { hasFlowLayout, resetLayoutState, runLayoutPass, setLayoutOverrideProvider, type LayoutPassResult } from "./layout-pass.ts";
import type { SourceLocator } from "../shared/source-batch.ts";

export type { ReconcileStats, SolidrawNode };
export { buildPlan, shapeTypeForElement };
export {
  allShapeLayouts,
  hasFlowLayout,
  resetLayoutState,
  setLayoutOverrideProvider,
  shapeLayout,
  type LayoutOverride,
  type LayoutOverrideProvider,
  type ShapeLayoutInfo,
} from "./layout-pass.ts";
export {
  parseAlign,
  parseDirection,
  parseFlowSpec,
  parseGap,
  parseJustify,
  parsePadding,
  parseSizeDecl,
  parseSizeValue,
  type FlowAlign,
  type FlowDirection,
  type FlowJustify,
  type FlowPadding,
  type FlowSpec,
  type SizeDecl,
  type SizeValue,
} from "../layout/index.ts";
export {
  getDisplayedMermaidDiagram, getMermaidRenderState, getMermaidThemeContext,
  MERMAID_DEFAULT_SIZE, MERMAID_FONT_FACES, MERMAID_FONT_FAMILY, MERMAID_FONT_SIZE, MERMAID_PICTURE_CSS,
  prepareMermaidShape, publishDisplayedMermaidDiagram, scopeMermaidCss,
  type DisplayedMermaidDiagram, type MermaidRenderState, type MermaidShape, type MermaidThemeContext,
} from "../mermaid/diagram.ts";
export { convertDisplayedDiagram, ConversionError } from "../mermaid/convert/index.ts";
export type {
  ConversionMapping, ConversionReport, ConvertFailure, ConvertFailureReason,
  ConvertResult, ConvertSuccess, ConvertedNode, ReportEntry, ReportSource,
} from "../mermaid/convert/index.ts";

let editorRef: Editor | null = null;
let detachShapeEvents: (() => void) | null = null;
let detachMermaidFonts: (() => void) | null = null;
let detachLayoutListener: (() => void) | null = null;
let layoutScheduled = false;
let applyingLayout = 0;
let container: SolidrawNode | null = null;
let disposeRoot: (() => void) | null = null;
let building = false;
/** While Vite applies the native refresh between beforeUpdate and afterUpdate, skip incremental batch sync. */
let suppressIncremental = 0;
let batchScheduled = false;
/**
 * The source locator of every rendered shape, with the revision of the file it
 * was read from. Positional ids are only valid in that revision, so a canvas
 * write sends both. This lives outside the tldraw store on purpose: writing a
 * revision into shape meta changed every shape of a file on every write, which
 * made tldraw dissolve single-child groups (GroupShapeUtil.onChildrenChange
 * runs as a "user" change), and Undo would restore stale locators with records.
 * Set only where the renderer applies a node to its shape (or where canvas-sync
 * adopts a server-returned locator for a shape it created), so the revision is
 * never newer than the locator it accompanies.
 */
export type ShapeSource = SourceLocator & {
  key: string; file: string; revision: string;
  /** Instance key of the nearest layout ancestor; null when the element renders at page level. */
  parentKey?: string | null;
};
const shapeSources = new Map<TLShapeId, ShapeSource>();
/** Source revision of each file as last applied to the canvas. */
const appliedRevisions = new Map<string, string>();

function noteApplied(entry: PlanEntry, id: TLShapeId | undefined) {
  const revision = entry.node.props["data-solidraw-revision"];
  if (typeof revision !== "string" || !revision) return;
  appliedRevisions.set(entry.file, revision);
  if (!id) return;
  const [line, column] = String(entry.node.props["data-solidraw-loc"] ?? "0:0").split(":").map(Number);
  shapeSources.set(id, {
    key: entry.key, file: entry.file, stableId: entry.sourceId, line: line || 0, column: column || 0,
    tag: entry.node.type.toLowerCase(), revision, parentKey: entry.parentKey,
  });
}

export function shapeSource(id: string): ShapeSource | undefined {
  return editorRef?.getShape(id as TLShapeId) ? shapeSources.get(id as TLShapeId) : undefined;
}

/** For a shape the canvas created: the locator a committed batch returned for it. */
export function adoptShapeSource(id: string, source: ShapeSource) {
  shapeSources.set(id as TLShapeId, source);
}

export function appliedSourceRevision(file: string): string | undefined {
  return appliedRevisions.get(file);
}

const sourceReceipts = new Map<TLShapeId, { file: string; before: string; after: string; locator: SourceLocator | null }>();

/** Exact source identities returned by a committed batch. This is not a match
 * by content: it tells reconcile which old canvas instance became which new
 * source element, even when all siblings are identical or both id and props
 * changed. Kept until the new scene is actually applied.
 */
export function acceptSourceBatch(file: string, before: string, after: string, locators: Record<string, SourceLocator | null>) {
  for (const [id, locator] of Object.entries(locators)) {
    if (!id.startsWith("shape:")) continue;
    if (shapeSources.get(id as TLShapeId)?.revision !== before) continue;
    sourceReceipts.set(id as TLShapeId, { file, before, after, locator });
  }
}

/**
 * tldraw clears the store's remote flag before it runs side effects, so changes
 * that tldraw itself makes in response to a scene update (dissolving a group
 * whose child changed, re-indexing an arrow above its targets) reach store
 * listeners as "user" changes. They all run synchronously inside the merge, so
 * this marks the whole span: nothing in it is a user's canvas edit.
 */
let applyingScene = 0;
export function isApplyingScene() {
  return applyingScene > 0;
}
function applyScene(editor: Editor, fn: () => void) {
  applyingScene++;
  try {
    editor.store.mergeRemoteChanges(fn);
  } finally {
    applyingScene--;
  }
}

export function beginSuppressIncrementalSync() {
  suppressIncremental++;
}

export function endSuppressIncrementalSync() {
  suppressIncremental = Math.max(0, suppressIncremental - 1);
}

function incrementalSyncPaused() {
  return building || suppressIncremental > 0;
}
let lastStats: ReconcileStats | null = null;
let lastFlushReason = "manual";
const listeners = new Set<(stats: ReconcileStats, reason: string) => void>();

const pending = {
  removed: [] as SolidrawNode[],
  inserted: [] as SolidrawNode[],
  props: new Set<SolidrawNode>(),
  parents: new Set<SolidrawNode>(),
};

/** Shapes removed by the native refresh before the replacement insert lands (matched by key on insert). */
const removalHold = new Map<string, { shapeId: TLShapeId; meta: Record<string, unknown>; type: string }>();

export function setEditor(editor: Editor) {
  detachShapeEvents?.();
  detachMermaidFonts?.();
  detachLayoutListener?.();
  editorRef = editor;
  resetLayoutState();
  setLayoutOverrideProvider(null);
  layoutScheduled = false;
  detachShapeEvents = attachShapePointerEvents(editor, () => container);
  detachMermaidFonts = initializeMermaidFonts(editor);
  const requestLayout = () => {
    if (isApplyingScene() || applyingLayout > 0) return;
    if (!hasFlowLayout()) return;
    scheduleLayoutPass();
  };
  const unlisten = editor.store.listen(requestLayout, { scope: "document", source: "all" });
  const onFonts = () => {
    if (hasFlowLayout() && !isApplyingScene() && applyingLayout === 0) scheduleLayoutPass();
  };
  const canListenFonts = typeof document !== "undefined" && document.fonts && "addEventListener" in document.fonts;
  if (canListenFonts) document.fonts.addEventListener("loadingdone", onFonts);
  detachLayoutListener = () => {
    unlisten();
    if (canListenFonts) document.fonts.removeEventListener("loadingdone", onFonts);
  };
}
export function getEditor() {
  return editorRef;
}
export function getLastReconcileStats() {
  return lastStats;
}
export function onReconcile(fn: (stats: ReconcileStats, reason: string) => void) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

function emitStats(stats: ReconcileStats, reason: string) {
  lastStats = stats;
  lastFlushReason = reason;
  for (const fn of listeners) fn(stats, reason);
}

function scheduleLayoutPass() {
  if (layoutScheduled) return;
  layoutScheduled = true;
  queueMicrotask(() => {
    layoutScheduled = false;
    const editor = editorRef;
    const root = container;
    if (!editor || !root) return;
    if (isApplyingScene()) {
      scheduleLayoutPass();
      return;
    }
    let result: LayoutPassResult | null = null;
    applyScene(editor, () => {
      editor.run(() => {
        applyingLayout++;
        try {
          result = runLayoutPass(editor, root);
        } finally {
          applyingLayout--;
        }
      }, { history: "ignore", ignoreShapeLock: true });
    });
    if (result && (result as LayoutPassResult).changed) {
      const r = result as LayoutPassResult;
      emitStats({ created: 0, updated: r.updated, deleted: 0, reordered: 0 }, "layout");
    }
  });
}

/** Test/export seam: run Auto Layout immediately in the current scene. */
export function runFlowLayout(editor: Editor = editorRef as Editor): LayoutPassResult | null {
  const root = container;
  if (!editor || !root) return null;
  let result: LayoutPassResult | null = null;
  applyScene(editor, () => {
    editor.run(() => {
      applyingLayout++;
      try {
        result = runLayoutPass(editor, root);
      } finally {
        applyingLayout--;
      }
    }, { history: "ignore", ignoreShapeLock: true });
  });
  if (result && (result as LayoutPassResult).changed) {
    const r = result as LayoutPassResult;
    emitStats({ created: 0, updated: r.updated, deleted: 0, reordered: 0 }, "layout");
  }
  return result;
}

export function hasPendingFlowLayout(): boolean {
  return layoutScheduled;
}

export type ReconcileOptions = {
  preserveInstanceKeys?: boolean;
  /** Shape id → tldraw prop keys whose canvas value must not survive this reconcile. */
  fromSource?: ReadonlyMap<string, ReadonlySet<string>>;
};

function shapeRecord(entry: PlanEntry, parentId: TLShapeId, existing?: TLShape, opts?: ReconcileOptions) {
  // A prop the JSX omits keeps its canvas value. For a refused edit that value
  // is the user's unwritten change, so only those props fall back to defaults.
  const discard = existing && opts?.fromSource?.get(existing.id);
  const prev = existing && discard?.size
    ? ({ ...existing, props: Object.fromEntries(Object.entries(existing.props as Record<string, unknown>).filter(([k]) => !discard.has(k))) } as TLShape)
    : existing;
  const raw = buildShapeRecord(entry, parentId, prev);
  const { _sig: _s, _arrowTerminals: _a, ...rec } = raw as typeof raw & { _sig?: string; _arrowTerminals?: unknown };
  if (opts?.preserveInstanceKeys && existing?.meta?.solidrawKey) {
    rec.meta = { ...rec.meta, solidrawKey: existing.meta.solidrawKey as string };
  }
  return rec;
}

function typeOk(entry: PlanEntry, s: TLShape | undefined) {
  if (!s) return false;
  const want = tagToTldrawType(entry.node.type) ?? shapeTypeForElement(entry.node.type);
  if (s.type === want) return true;
  if (want === "geo" && s.type === "solidraw-rect") return true;
  return false;
}

function reconcileTypesCompatible(prevType: string, nextType: string) {
  if (prevType === nextType) return true;
  if (nextType === "geo" && prevType === "solidraw-rect") return false;
  return false;
}

function propsForShapeUpdate(_prev: TLShape, recProps: Record<string, unknown>) {
  return recProps;
}

type ShapeRec = {
  type: string;
  x: number;
  y: number;
  rotation: number;
  opacity: number;
  isLocked?: boolean;
  props: Record<string, unknown>;
  meta: Record<string, unknown>;
};

function attachMediaAssets(editor: Editor, rec: ShapeRec) {
  if (rec.type !== "image" && rec.type !== "video") return;
  const p = rec.props;
  const jsxSrc = typeof p._jsxSrc === "string" ? p._jsxSrc : "";
  delete p._jsxSrc;
  if (jsxSrc) {
    p.assetId = ensureMediaAssetId(editor, jsxSrc, Number(p.w), Number(p.h), rec.type);
  }
  p.url = typeof p.url === "string" ? p.url : "";
  delete p.src;
}

/** Replace shape when tldraw would merge incompatible props across types (e.g. line.spline → geo). */
function updateOrRecreateShape(editor: Editor, prev: TLShape, rec: ShapeRec): TLShapeId {
  attachMediaAssets(editor, rec);
  if (!reconcileTypesCompatible(prev.type, rec.type)) {
    editor.deleteShapes([prev.id]);
    const id = `shape:solidraw-${crypto.randomUUID()}` as TLShapeId;
    editor.createShape({ id, ...rec } as never);
    return id;
  }
  editor.updateShape({
    id: prev.id,
    type: rec.type,
    x: rec.x,
    y: rec.y,
    rotation: rec.rotation,
    opacity: rec.opacity,
    isLocked: rec.isLocked,
    props: propsForShapeUpdate(prev, rec.props),
    meta: rec.meta,
  } as never);
  return prev.id;
}

function sameJson(a: unknown, b: unknown) {
  return JSON.stringify(a) === JSON.stringify(b);
}

function layoutParentNode(node: SolidrawNode): SolidrawNode | null {
  let p = node.parent;
  while (p && p !== container) {
    if (isShapeNode(p)) return p;
    p = p.parent;
  }
  return null;
}

function parentShapeId(node: SolidrawNode, pageId: TLShapeId, keyToShapeId: Map<string, TLShapeId>): TLShapeId {
  const layoutParent = layoutParentNode(node);
  if (!layoutParent || !container) return pageId;
  const entry = planEntryForNode(layoutParent, container);
  if (entry && keyToShapeId.has(entry.key)) return keyToShapeId.get(entry.key)!;
  return layoutParent.shapeId ?? pageId;
}

function topLevelLayoutShapeIds(root: SolidrawNode): TLShapeId[] {
  return buildPlan(root)
    .filter((e) => !e.parentKey && e.node.shapeId)
    .map((e) => e.node.shapeId!);
}

function reorderShapeList(editor: Editor, ids: TLShapeId[], stats: ReconcileStats) {
  if (ids.length < 2) return;
  const shapes = ids.map((id) => editor.getShape(id)!).filter(Boolean);
  const sorted = [...shapes].sort((a, b) => (a.index < b.index ? -1 : a.index > b.index ? 1 : 0));
  if (sorted.every((s, i) => s.id === shapes[i].id)) return;
  const indices = getIndicesBetween(undefined, undefined, shapes.length) as IndexKey[];
  editor.updateShapes(shapes.map((s, i) => ({ id: s.id, type: s.type, index: indices[i] })) as never);
  stats.reordered++;
}

function trackStructural(parent: SolidrawNode, node: SolidrawNode, kind: "insert" | "remove") {
  if (incrementalSyncPaused()) return;
  if (kind === "insert") {
    // Shape status is decided at flush time: a node inserted into a detached
    // subtree has no ancestors yet (Solid inserts children before attaching
    // them), and an atomic shape's content is not a shape even when its tag is
    // one (`<text>` inside a `<td>`).
    pending.inserted.push(node);
  } else {
    // A removed node is already detached (`node.parent` is null), so whether it
    // was content of an atomic shape must be read from the parent Solid
    // reports. Content removed from a table dirties the table; it never
    // deletes a shape of its own.
    const atomic = isAtomicTag(parent.type) ? parent : atomicAncestor(parent);
    if (atomic) pending.props.add(atomic);
    else pending.removed.push(node);
  }
  pending.parents.add(parent);
  scheduleBatch("hmr");
}

function scheduleBatch(reason: string) {
  if (incrementalSyncPaused()) return;
  lastFlushReason = reason;
  if (batchScheduled) return;
  batchScheduled = true;
  queueMicrotask(() => {
    batchScheduled = false;
    flushBatch(lastFlushReason);
  });
}

/**
 * True while a renderer batch is scheduled or its changes are still queued.
 * Settle logic flushes microtasks until this is false before counting a turn.
 */
export function hasPendingRendererBatch(): boolean {
  return (
    batchScheduled ||
    pending.removed.length > 0 ||
    pending.inserted.length > 0 ||
    pending.props.size > 0 ||
    pending.parents.size > 0
  );
}

/** After Vite's refresh finishes a hot update, drop shapes that were removed without a replacement insert. */
function shapeIdsInTree(): Set<TLShapeId> {
  const ids = new Set<TLShapeId>();
  const walk = (nodes: SolidrawNode[]) => {
    for (const n of nodes) {
      if (n.shapeId) ids.add(n.shapeId);
      walk(n.children);
    }
  };
  if (container) walk(container.children);
  return ids;
}

export function commitStructuralRemovals(): ReconcileStats | null {
  if (batchScheduled || pending.removed.length || pending.inserted.length || pending.props.size) {
    scheduleBatch("hmr");
    queueMicrotask(() => commitStructuralRemovals());
    return null;
  }
  flushBatch("hmr");
  if (batchScheduled || pending.removed.length || pending.inserted.length || pending.props.size) {
    scheduleBatch("hmr");
    queueMicrotask(() => commitStructuralRemovals());
    return null;
  }
  const editor = editorRef;
  const root = container;
  if (!editor || !root || removalHold.size === 0) return null;
  const liveIds = shapeIdsInTree();
  if (liveIds.size === 0 && removalHold.size > 0) {
    queueMicrotask(() => commitStructuralRemovals());
    return null;
  }
  const stats: ReconcileStats = { created: 0, updated: 0, deleted: 0, reordered: 0 };
  const deleteIds: TLShapeId[] = [];
  for (const [key, held] of removalHold) {
    if (liveIds.has(held.shapeId)) {
      removalHold.delete(key);
      continue;
    }
    const onCanvas = editor
      .getCurrentPageShapes()
      .find((s) => s.meta?.solidrawKey === key);
    if (onCanvas) {
      if (onCanvas.id !== held.shapeId) deleteIds.push(held.shapeId);
      removalHold.delete(key);
      continue;
    }
    deleteIds.push(held.shapeId);
    removalHold.delete(key);
  }
  if (!deleteIds.length) return null;
  applyScene(editor, () => {
    editor.run(() => {
      editor.deleteShapes(deleteIds);
      for (const id of deleteIds) shapeSources.delete(id);
      stats.deleted = deleteIds.length;
      if (root) {
        const flow = runLayoutPass(editor, root);
        stats.updated += flow.updated;
      }
    }, { history: "ignore", ignoreShapeLock: true });
  });
  emitStats(stats, "hmr");
  return stats;
}

function flushBatch(reason: string) {
  const editor = editorRef;
  const root = container;
  if (!editor || !root) return;

  const removedRaw = pending.removed.splice(0);
  const insertedRaw = pending.inserted.splice(0);
  const propNodes = [...pending.props];
  pending.props.clear();
  const touchedParents = [...pending.parents];
  pending.parents.clear();

  // Decide shape status now, when the tree is attached. A node inside an atomic
  // shape (`<table>` cell content) is never a shape; its atomic owner is
  // updated instead, so adding a row or editing a cell through a signal reaches
  // the canvas and creating a cell never leaves a stray shape behind.
  const inserted: SolidrawNode[] = [];
  const dirtyOwners = new Set<SolidrawNode>();
  for (const node of insertedRaw) {
    if (isShapeNode(node)) { inserted.push(node); continue; }
    const owner = ownerNode(node);
    if (owner && isShapeNode(owner)) dirtyOwners.add(owner);
  }
  const removed: SolidrawNode[] = [];
  for (const node of removedRaw) {
    if (isShapeNode(node)) { removed.push(node); continue; }
    // trackStructural already redirected content removals to the atomic owner.
    const owner = ownerNode(node);
    if (owner && isShapeNode(owner)) dirtyOwners.add(owner);
  }
  propNodes.push(...dirtyOwners);

  if (!removed.length && !inserted.length && !propNodes.length) return;

  const stats: ReconcileStats = { created: 0, updated: 0, deleted: 0, reordered: 0 };
  const pageId = editor.getCurrentPageId() as unknown as TLShapeId;

  for (const node of removed) {
    if (!node.shapeId || !shapeTypeForElement(node.type)) continue;
    const entry = planEntryForNode(node, root);
    if (!entry) continue;
    const shape = editor.getShape(node.shapeId);
    if (shape) {
      removalHold.set(entry.key, {
        shapeId: node.shapeId,
        meta: (shape.meta ?? {}) as Record<string, unknown>,
        type: shape.type,
      });
    }
    node.shapeId = undefined;
  }

  const removedPool = new Map(removalHold);

  const insertedEntries: PlanEntry[] = [];
  for (const node of inserted) {
    if (!shapeTypeForElement(node.type)) continue;
    const entry = planEntryForNode(node, root);
    if (entry) insertedEntries.push(entry);
  }

  const matched = matchBatchEntries(insertedEntries, removedPool);
  // A shape can back one node only. Reuse by key or content signature below
  // may pick only a shape no live node owns: converted content has many
  // identical <group>s, and reusing a group that already backs another node
  // (for example the parent just created in this batch) reparents a shape to
  // itself, which throws and leaves the canvas behind the source.
  const owned = shapeIdsInTree();
  const keyToShapeId = new Map<string, TLShapeId>();
  for (const s of editor.getCurrentPageShapes()) {
    const key = s.meta?.solidrawKey;
    if (typeof key === "string" && key) keyToShapeId.set(key, s.id);
  }

  // Reuse candidates come from maps built before this batch changed the store.
  // Replacing a shape by another type (frame → group) deletes it with its
  // descendants, so every candidate is checked live at the moment of use and
  // the maps forget whatever such a replacement deleted.
  const usable = (id: TLShapeId | undefined) => id && !owned.has(id) && editor.getShape(id) ? id : undefined;
  const replace = (prev: TLShape, rec: ShapeRec) => {
    const id = updateOrRecreateShape(editor, prev, rec);
    if (id !== prev.id) {
      for (const [key, shapeId] of keyToShapeId) if (!editor.getShape(shapeId)) keyToShapeId.delete(key);
      for (const [key, held] of removalHold) if (!editor.getShape(held.shapeId)) removalHold.delete(key);
    }
    return id;
  };

  applyScene(editor, () => {
    editor.run(() => {
      for (const node of propNodes) {
        if (!node.shapeId || !isShapeNode(node)) continue;
        const entry = planEntryForNode(node, root);
        if (!entry) continue;
        const parentId = parentShapeId(node, pageId, keyToShapeId);
        const prev = editor.getShape(node.shapeId);
        if (!prev) continue;
        const rec = shapeRecord(entry, parentId, prev);
        if (prev.parentId !== parentId) editor.reparentShapes([prev.id], parentId);
        const cur = editor.getShape(prev.id)!;
        if (
          cur.x !== rec.x || cur.y !== rec.y || cur.rotation !== rec.rotation || cur.opacity !== rec.opacity || cur.isLocked !== rec.isLocked ||
          !sameJson(cur.props, rec.props) || !sameJson(cur.meta, rec.meta) ||
          !reconcileTypesCompatible(prev.type, rec.type)
        ) {
          const nextId = replace(prev, rec as ShapeRec);
          node.shapeId = nextId;
          if (reconcileTypesCompatible(prev.type, rec.type)) stats.updated++;
          else stats.created++;
        }
        keyToShapeId.set(entry.key, node.shapeId!);
        noteApplied(entry, node.shapeId);
      }

      // Parents before children. Solid inserts static children into their
      // parent before the parent is attached, so in insertion order a child's
      // parentKey still resolves to whatever shape held that key before the
      // update. When a <mermaid> is replaced by a <group> at the same key, that
      // is the diagram shape: the children were created under it, and replacing
      // it with the group deleted them with it, leaving an empty group.
      const depth = (node: SolidrawNode) => { let d = 0; for (let p = layoutParentNode(node); p; p = layoutParentNode(p)) d++; return d; };
      const byDepth = insertedEntries.map((entry) => ({ entry, depth: depth(entry.node) })).sort((a, b) => a.depth - b.depth);
      for (const { entry } of byDepth) {
        if (entry.node.shapeId) continue;
        const parentId = entry.parentKey ? keyToShapeId.get(entry.parentKey) ?? pageId : pageId;
        let reused = usable(matched.get(entry)) ?? usable(keyToShapeId.get(entry.key));
        if (!reused) {
          const sig = contentSignature(entry);
          const type = shapeTypeForElement(entry.node.type);
          for (const s of editor.getCurrentPageShapes()) {
            if (owned.has(s.id) || s.type !== type || String(s.meta?.solidrawSig ?? "") !== sig) continue;
            reused = s.id;
            const holdKey = String(s.meta?.solidrawKey ?? "");
            if (holdKey) removalHold.delete(holdKey);
            break;
          }
        }
        if (reused) {
          removalHold.delete(entry.key);
          const prev = editor.getShape(reused)!;
          const rec = shapeRecord(entry, parentId, prev);
          if (prev.parentId !== parentId) editor.reparentShapes([prev.id], parentId);
          entry.node.shapeId = replace(prev, rec as ShapeRec);
          stats.updated++;
        } else {
          const id = `shape:solidraw-${crypto.randomUUID()}` as TLShapeId;
          const rec = shapeRecord(entry, parentId) as ShapeRec;
          attachMediaAssets(editor, rec);
          editor.createShape({ id, ...rec } as never);
          entry.node.shapeId = id;
          stats.created++;
        }
        keyToShapeId.set(entry.key, entry.node.shapeId!);
        noteApplied(entry, entry.node.shapeId);
        owned.add(entry.node.shapeId!);
      }

      let reorderPageLevel = false;
      const orderParents = new Set<SolidrawNode>();
      for (const p of touchedParents) {
        if (p === root) {
          reorderPageLevel = true;
          continue;
        }
        if (isShapeNode(p)) orderParents.add(p);
        else {
          const lp = layoutParentNode(p);
          if (lp) orderParents.add(lp);
        }
      }
      for (const parent of orderParents) {
        const entry = planEntryForNode(parent, root);
        if (!entry) continue;
        const parentId = entry.node.shapeId ?? keyToShapeId.get(entry.key);
        if (!parentId) continue;
        const ids: TLShapeId[] = [];
        const walk = (nodes: SolidrawNode[]) => {
          for (const n of nodes) {
            if (n.type === "#text") continue;
            if (!isShapeNode(n)) {
              walk(n.children);
              continue;
            }
            if (n.shapeId) ids.push(n.shapeId);
            // An atomic shape's content is not part of the z-order.
            if (!isAtomicTag(n.type)) walk(n.children);
          }
        };
        walk(parent.children);
        if (ids.length < 2) continue;
        const shapes = ids.map((id) => editor.getShape(id)!).filter(Boolean);
        const sorted = [...shapes].sort((a, b) => (a.index < b.index ? -1 : a.index > b.index ? 1 : 0));
        if (sorted.every((s, i) => s.id === shapes[i].id)) continue;
        const indices = getIndicesBetween(undefined, undefined, shapes.length) as IndexKey[];
        editor.updateShapes(shapes.map((s, i) => ({ id: s.id, type: s.type, index: indices[i] })) as never);
        stats.reordered++;
      }
      if (reorderPageLevel) reorderShapeList(editor, topLevelLayoutShapeIds(root), stats);
      if (insertedEntries.some((e) => tagToTldrawType(e.node.type) === "arrow")) {
        syncArrowBindings(editor, insertedEntries, keyToShapeId, root);
      }
      const flow = runLayoutPass(editor, root);
      stats.updated += flow.updated;
    }, { history: "ignore", ignoreShapeLock: true });
  });

  emitStats(stats, reason);
}

/** Full-tree reconcile — fallback when the refresh transform invalidates a module. */
export function reconcile(reason = "manual", opts?: ReconcileOptions): ReconcileStats | null {
  const editor = editorRef;
  if (!editor || !container) return null;
  const stats: ReconcileStats = { created: 0, updated: 0, deleted: 0, reordered: 0 };
  const plan = buildPlan(container);
  const pageId = editor.getCurrentPageId() as unknown as TLShapeId;

  const existing = new Map<string, TLShape>();
  const existingKeys = new Map<TLShapeId, string>();
  const provenIdentities = new Set<TLShapeId>();
  for (const s of editor.getCurrentPageShapes()) {
    let key = s.meta?.solidrawKey;
    const receipt = sourceReceipts.get(s.id);
    if (receipt && shapeSources.get(s.id)?.revision === receipt.before && plan.some((e) => e.file === receipt.file && e.node.props["data-solidraw-revision"] === receipt.after)) {
      const suffix = typeof key === "string" ? key.match(/~\d+$/)?.[0] ?? "" : "";
      key = receipt.locator ? `${receipt.file}#${receipt.locator.stableId}${suffix}` : `removed:${s.id}`;
      provenIdentities.add(s.id);
    }
    if (typeof key === "string" && key) {
      // Never hide a real shape behind Map's last-wins behavior. Every orphan
      // must remain represented so full-tree reconciliation can remove it.
      if (existing.has(key)) key = `duplicate:${s.id}`;
      existing.set(key, s); existingKeys.set(s.id, key);
    }
  }

  const matched = new Map<PlanEntry, TLShape>();
  const take = (entry: PlanEntry, shape: TLShape) => {
    matched.set(entry, shape);
    existing.delete(existingKeys.get(shape.id)!);
  };
  for (const entry of plan) {
    const prev = existing.get(entry.key);
    if (typeOk(entry, prev) && prev!.meta?.solidrawSig === contentSignature(entry)) take(entry, prev!);
  }
  const bySig = new Map<string, TLShape[]>();
  for (const s of existing.values()) {
    if (provenIdentities.has(s.id)) continue;
    const sig = String(s.meta?.solidrawSig ?? "");
    if (sig) bySig.set(sig, [...(bySig.get(sig) ?? []), s]);
  }
  for (const entry of plan) {
    if (matched.has(entry)) continue;
    const list = bySig.get(contentSignature(entry));
    while (list?.length) {
      const s = list.shift()!;
      if (existing.has(existingKeys.get(s.id)!) && typeOk(entry, s)) {
        take(entry, s);
        break;
      }
    }
  }
  for (const entry of plan) {
    if (matched.has(entry)) continue;
    const prev = existing.get(entry.key);
    if (typeOk(entry, prev)) take(entry, prev!);
  }

  const keyToShapeId = new Map<string, TLShapeId>();
  const childrenOf = new Map<TLShapeId, TLShapeId[]>();

  applyScene(editor, () => {
    editor.run(() => {
      for (const entry of plan) {
        const parentId = entry.parentKey ? keyToShapeId.get(entry.parentKey) ?? pageId : pageId;
        const prev = matched.get(entry);
        const rec = shapeRecord(entry, parentId, prev, opts);
        if (prev) {
          if (prev.parentId !== parentId) editor.reparentShapes([prev.id], parentId);
          const cur = editor.getShape(prev.id)!;
          if (
            cur.x !== rec.x || cur.y !== rec.y || cur.rotation !== rec.rotation || cur.opacity !== rec.opacity ||
            cur.isLocked !== rec.isLocked ||
            !sameJson(cur.props, rec.props) || !sameJson(cur.meta, rec.meta) ||
            !reconcileTypesCompatible(prev.type, rec.type)
          ) {
            const compatible = reconcileTypesCompatible(prev.type, rec.type);
            entry.node.shapeId = updateOrRecreateShape(editor, prev, rec as ShapeRec);
            if (compatible) stats.updated++;
            else stats.created++;
          } else {
            entry.node.shapeId = prev.id;
          }
        } else {
          const id = `shape:solidraw-${crypto.randomUUID()}` as TLShapeId;
          const rec = shapeRecord(entry, parentId, undefined, opts) as ShapeRec;
          attachMediaAssets(editor, rec);
          editor.createShape({ id, ...rec } as never);
          entry.node.shapeId = id;
          stats.created++;
        }
        keyToShapeId.set(entry.key, entry.node.shapeId!);
        noteApplied(entry, entry.node.shapeId);
        const list = childrenOf.get(parentId) ?? [];
        list.push(entry.node.shapeId!);
        childrenOf.set(parentId, list);
      }

      const orphans = [...existing.values()].map((s) => s.id);
      if (orphans.length) {
        editor.deleteShapes(orphans);
        for (const id of orphans) shapeSources.delete(id);
        stats.deleted += orphans.length;
      }

      for (const [parentId, ids] of childrenOf) {
        if (String(parentId) === String(pageId)) {
          reorderShapeList(editor, topLevelLayoutShapeIds(container!), stats);
          continue;
        }
        reorderShapeList(editor, ids, stats);
      }
      syncArrowBindings(editor, plan, keyToShapeId, container);
      const flow = runLayoutPass(editor, container!);
      stats.updated += flow.updated;
    }, { history: "ignore", ignoreShapeLock: true });
  });

  emitStats(stats, reason);
  for (const [id, receipt] of sourceReceipts) {
    const shape = editor.getShape(id);
    // Used, or overtaken by another revision (revisions are content hashes, so
    // a stale receipt must not wait for its `before` content to come back).
    const revision = shapeSources.get(id)?.revision;
    if (!shape || revision !== receipt.before) sourceReceipts.delete(id);
  }
  return stats;
}

/** Match tldraw z-indices to layout sibling order in the live tree (entry reorders). */
export function syncLayoutOrderFromTree(reason = "hmr"): ReconcileStats | null {
  const editor = editorRef;
  const root = container;
  if (!editor || !root) return null;
  const stats: ReconcileStats = { created: 0, updated: 0, deleted: 0, reordered: 0 };
  applyScene(editor, () => {
    editor.run(() => {
      const orderParents = new Set<SolidrawNode>();
      const collect = (nodes: SolidrawNode[]) => {
        for (const n of nodes) {
          if (n.type === "#text") continue;
          if (isShapeNode(n)) orderParents.add(n);
          if (!isAtomicTag(n.type)) collect(n.children);
        }
      };
      collect(root.children);
      for (const parent of orderParents) {
        const ids: TLShapeId[] = [];
        const walk = (nodes: SolidrawNode[]) => {
          for (const n of nodes) {
            if (n.type === "#text") continue;
            if (!isShapeNode(n)) {
              walk(n.children);
              continue;
            }
            if (n.shapeId) ids.push(n.shapeId);
            // An atomic shape's content is not part of the z-order.
            if (!isAtomicTag(n.type)) walk(n.children);
          }
        };
        walk(parent.children);
        if (ids.length < 2) continue;
        const shapes = ids.map((id) => editor.getShape(id)!).filter(Boolean);
        const sorted = [...shapes].sort((a, b) => (a.index < b.index ? -1 : a.index > b.index ? 1 : 0));
        if (sorted.every((s, i) => s.id === shapes[i].id)) continue;
        const indices = getIndicesBetween(undefined, undefined, shapes.length) as IndexKey[];
        editor.updateShapes(shapes.map((s, i) => ({ id: s.id, type: s.type, index: indices[i] })) as never);
        stats.reordered++;
      }
      reorderShapeList(editor, topLevelLayoutShapeIds(root), stats);
      const flow = runLayoutPass(editor, root);
      stats.updated += flow.updated;
    }, { history: "ignore", ignoreShapeLock: true });
  });
  emitStats(stats, reason);
  return stats;
}

const runtime = createRenderer<SolidrawNode>({
  createElement(type: string, staticProps?: Record<string, unknown>) {
    return { type: String(type), props: staticProps ? { ...staticProps } : {}, children: [], parent: null };
  },
  createTextNode(value: string) {
    return { type: "#text", props: { text: value }, children: [], parent: null };
  },
  replaceText(node: SolidrawNode, value: string) {
    node.props.text = value;
    if (incrementalSyncPaused()) return;
    // A text node inside a table cell is content of the table, not a shape.
    const owner = ownerNode(node);
    if (owner && owner !== node && isShapeNode(owner)) {
      pending.props.add(owner);
      scheduleBatch("signal");
    }
  },
  setProperty(node: SolidrawNode, name: string, value: unknown) {
    if (name === "children" || name === "ref") return;
    // Handlers stay on the live node (HMR replaces them via setProperty) and never
    // schedule a shape update, so a rebind cannot rewrite geometry or identity.
    if (isEventHandlerProp(name)) {
      if (value == null) delete node.props[name];
      else node.props[name] = value;
      return;
    }
    node.props[name] = value;
    // A cell's `colSpan`, or a cell <text>'s color, changes the table it is in.
    const owner = ownerNode(node) ?? node;
    if (!incrementalSyncPaused() && isShapeNode(owner)) {
      pending.props.add(owner);
      scheduleBatch("signal");
    }
  },
  insertNode(parent: SolidrawNode, node: SolidrawNode, anchor?: SolidrawNode) {
    if (node.parent) {
      const i = node.parent.children.indexOf(node);
      if (i >= 0) node.parent.children.splice(i, 1);
    }
    node.parent = parent;
    const idx = anchor ? parent.children.indexOf(anchor) : -1;
    if (idx >= 0) parent.children.splice(idx, 0, node);
    else parent.children.push(node);
    trackStructural(parent, node, "insert");
  },
  isTextNode(node: SolidrawNode) {
    return node.type === "#text";
  },
  removeNode(parent: SolidrawNode, node: SolidrawNode) {
    const i = parent.children.indexOf(node);
    if (i >= 0) parent.children.splice(i, 1);
    node.parent = null;
    trackStructural(parent, node, "remove");
  },
  getParentNode(node: SolidrawNode) {
    return node.parent ?? undefined;
  },
  getFirstChild(node: SolidrawNode) {
    return node.children[0];
  },
  getNextSibling(node: SolidrawNode) {
    if (!node.parent) return undefined;
    const i = node.parent.children.indexOf(node);
    return node.parent.children[i + 1];
  },
});

export const {
  render,
  effect,
  memo,
  createComponent,
  createElement,
  createTextNode,
  insertNode,
  insert,
  spread,
  setProp,
  mergeProps,
  applyRef,
  ref,
} = runtime;

/**
 * Solid's control flow, forwarded to the compiler's `moduleName` so JSX tags
 * such as `<For>` / `<Show>` compile to the same runtime the scene already
 * uses.
 */
export { For, Repeat, Show, Switch, Match, Loading, Errored, Reveal } from "solid-js";

/**
 * `<Dynamic component={…}>`. Solid 2 keeps `Dynamic` in `@solidjs/web`; the
 * core primitive plus `omit` give the same behavior without pulling the DOM
 * runtime into this renderer.
 */
function Dynamic(props: Record<string, unknown>) {
  const Comp = dynamicComponent(() => props.component as never);
  return createComponent(Comp as never, omit(props, "component") as never) as unknown as SolidrawNode;
}
export { Dynamic };

/**
 * Render a new Solid root and return its disposer.
 *
 * `render()` mounts through the effect queue and flushes, so `flush()` error
 * handling is not ours to catch: an uncaught throw in a scheduled effect halts
 * the reactive system (`REACTIVITY_HALTED`), which would freeze the scene that
 * is currently live. The scene therefore runs under an `<Errored>` boundary:
 * the error is captured there (cleanup still runs when the failed root is
 * disposed) and rethrown to the caller, while the previous root keeps updating.
 *
 * The boundary stays armed after the mount succeeds, so a later throw inside
 * the live scene (a click handler writes a signal, a component or effect then
 * throws) cannot be caught by `render()`'s call stack any more. Left to Solid's
 * default the fallback would render nothing, the next batch would delete every
 * shape on the canvas, and the error would vanish. Instead the fallback keeps
 * the last successfully produced subtree, so the canvas keeps what it had, and
 * reports the error with `console.error`.
 *
 * `retained` only ever holds a node this root produced, so disposing the root
 * (a refresh, a page switch) still removes it — a later refresh that fixes the
 * scene replaces it rather than duplicating shapes.
 */
function renderRoot(getScene: () => () => unknown, target: SolidrawNode): () => void {
  let capturedError: (() => unknown) | null = null;
  // Only set once the root is known to have mounted; before that a throw is the
  // caller's to report and the fallback returns nothing.
  let mounted = false;
  let retained: SolidrawNode | null = null;
  const dispose = render(
    () =>
      createComponent(Errored as never, {
        fallback: (error: () => unknown) => {
          if (!mounted) {
            capturedError = error;
            return null;
          }
          console.error(error());
          return retained;
        },
        get children() {
          return (retained = createComponent(getScene() as () => SolidrawNode, {}));
        },
      } as never) as unknown as SolidrawNode,
    target,
  );
  if (capturedError) {
    const error = (capturedError as () => unknown)();
    dispose();
    throw error;
  }
  mounted = true;
  return dispose;
}

/**
 * Drop queued incremental work without touching the live scene, its root, or
 * the shape/source maps. Used when a render fails after queueing batch state.
 */
function resetPendingBatch() {
  pending.removed = [];
  pending.inserted = [];
  pending.props.clear();
  pending.parents.clear();
  batchScheduled = false;
}

/** Mount the scene once; the Solid 2 refresh transform keeps this root alive across saves. */
export function mountScene(getScene: () => () => unknown, reason = "mount"): ReconcileStats | null {
  if (disposeRoot && reason !== "fallback") return null;
  const next: SolidrawNode = { type: "container", props: {}, children: [], parent: null };
  building = true;
  let dispose!: () => void;
  try {
    // Read the scene export on each root render so live ESM bindings + refresh apply.
    dispose = renderRoot(getScene, next);
    // The new root is fully built; only now drop the live one. Universal
    // `render` removes its mounted nodes on disposal, so keep `building` set
    // to keep those removals out of the incremental batch.
    disposeRoot?.();
  } catch (error) {
    // The failed root is already disposed by renderRoot. Keep whatever scene
    // was live before the attempt (the editor's fallback remount must not blank
    // the canvas); only drop batch state the failed render queued, so no later
    // flush can touch the previous scene.
    resetPendingBatch();
    throw error;
  } finally {
    building = false;
  }
  disposeRoot = dispose;
  container = next;
  return reconcile(reason);
}

/**
 * Re-run the scene export on the existing container (no full reconcile). Used when
 * the scene entry module accepts an HMR update so a new default export is applied.
 */
export function refreshRootScene(getScene: () => () => unknown): void {
  if (!disposeRoot || !container) return;
  const target = container;
  const previous = disposeRoot;
  disposeRoot = null;
  let dispose!: () => void;
  try {
    // Build the replacement first: a throw here leaves the live root alone.
    dispose = renderRoot(getScene, target);
  } catch (error) {
    disposeRoot = previous;
    resetPendingBatch();
    throw error;
  }
  // The replacement is fully built; only now drop the live root.
  previous();
  disposeRoot = dispose;
  scheduleBatch("hmr");
}

/** Entry-file refresh: new container + keyed reconcile (not used for child-module refresh). */
export function hotRefreshEntryScene(
  getScene: () => () => unknown,
  opts?: ReconcileOptions,
): ReconcileStats | null {
  if (!disposeRoot) return null;
  const previous = disposeRoot;
  const next: SolidrawNode = { type: "container", props: {}, children: [], parent: null };
  building = true;
  let dispose!: () => void;
  try {
    // Build the replacement root before dropping the live one: a throw here
    // disposes only the failed root, so the scene on the canvas keeps updating.
    dispose = renderRoot(getScene, next);
  } catch (error) {
    resetPendingBatch();
    throw error;
  } finally {
    building = false;
  }
  previous();
  disposeRoot = dispose;
  container = next;
  removalHold.clear();
  pending.removed = [];
  pending.inserted = [];
  pending.props.clear();
  pending.parents.clear();
  batchScheduled = false;
  return reconcile("hmr", opts);
}

/** Called when `import.meta.hot.accept` receives no module (full invalidation). */
export function fallbackRemount(getScene: () => () => unknown): ReconcileStats | null {
  console.warn("[solidraw] HMR fallback: full reconcile after module invalidation");
  return mountScene(getScene, "fallback");
}

/** Tear down the Solid scene root (e.g. before switching tldraw pages). */
export function unmountScene(): void {
  resetShapePointerEvents();
  disposeRoot?.();
  disposeRoot = null;
  container = null;
  removalHold.clear();
  resetPendingBatch();
  sourceReceipts.clear();
  appliedRevisions.clear();
  shapeSources.clear();
  resetLayoutState();
  layoutScheduled = false;
}
