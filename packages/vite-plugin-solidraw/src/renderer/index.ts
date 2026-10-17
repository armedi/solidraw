/**
 * Solid universal renderer → tldraw. The `solid` compiler points the user's
 * JSX helper imports here (`moduleName: "vite-plugin-solidraw/renderer"`).
 *
 * With solid-refresh, the Solid root stays alive across saves. Renderer ops
 * batch per microtask: setProperty → updateShape, insert/remove → create/delete
 * with id reuse from the same batch. Full `reconcile()` is a counted fallback
 * when HMR invalidates a module.
 */
import { createRenderer } from "solid-js/universal";
import { getIndicesBetween, toRichText, type Editor, type IndexKey, type TLShape, type TLShapeId } from "tldraw";
import {
  buildPlan,
  contentSignature,
  layoutParentKey,
  matchBatchEntries,
  planEntryForNode,
  shapeTypeForElement,
  textOf,
  type PlanEntry,
  type ReconcileStats,
  type SolidrawNode,
} from "./reconcile.ts";

export type { ReconcileStats, SolidrawNode };
export { buildPlan, shapeTypeForElement };

let editorRef: Editor | null = null;
let container: SolidrawNode | null = null;
let disposeRoot: (() => void) | null = null;
let building = false;
/** While Vite applies solid-refresh between beforeUpdate and afterUpdate, skip incremental batch sync. */
let suppressIncremental = 0;
let batchScheduled = false;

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

/** Shapes removed by solid-refresh before the replacement insert lands (matched by key on insert). */
const removalHold = new Map<string, { shapeId: TLShapeId; meta: Record<string, unknown>; type: string }>();

export function setEditor(editor: Editor) {
  editorRef = editor;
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

function num(v: unknown, fallback: number) {
  const n = Number(v);
  return v == null || Number.isNaN(n) ? fallback : n;
}

export type ReconcileOptions = { preserveInstanceKeys?: boolean };

function metaFor(entry: PlanEntry, existing?: TLShape, opts?: ReconcileOptions) {
  const n = entry.node;
  const [line, column] = String(n.props["data-solidraw-loc"] ?? "0:0").split(":").map(Number);
  const prevKey = existing?.meta?.solidrawKey;
  const keepKey = opts?.preserveInstanceKeys && typeof prevKey === "string" && prevKey;
  return {
    // On sibling reorders only: keep solidrawKey so selection/hit tests stay on the same shape.
    solidrawKey: keepKey ? prevKey : entry.key,
    solidrawStableId: entry.sourceId,
    solidrawFile: entry.file,
    solidrawLine: line || 0,
    solidrawColumn: column || 0,
    solidrawTag: n.type.toLowerCase(),
    solidrawName: String(n.props.name ?? textOf(n) ?? ""),
    solidrawRadius: num(n.props.r, 0),
    solidrawSig: contentSignature(entry),
  };
}

function shapeRecord(entry: PlanEntry, parentId: TLShapeId, existing?: TLShape, opts?: ReconcileOptions) {
  const n = entry.node;
  const p = n.props;
  const type = shapeTypeForElement(n.type)!;
  const prev =
    existing && existing.type === type
      ? (existing.props as Record<string, unknown>)
      : ({} as Record<string, unknown>);
  const base = {
    type,
    parentId,
    x: num(p.x, 0),
    y: num(p.y, 0),
    rotation: num(p.rotation, 0) * (Math.PI / 180),
    opacity: Math.max(0, Math.min(1, num(p.opacity, 1))),
    meta: metaFor(entry, existing, opts),
  };
  let props: Record<string, unknown>;
  if (type === "solidraw-rect") {
    props = {
      w: num(p.w ?? p.width, num(prev.w, 120)),
      h: num(p.h ?? p.height, num(prev.h, 80)),
      r: num(p.r, num(prev.r, 0)),
      color: pick(p.color, COLORS, String(prev.color ?? "blue")),
      fill: pick(p.fill, FILLS, String(prev.fill ?? "semi")),
      dash: pick(p.dash ?? p.stroke, DASHES, String(prev.dash ?? "draw")),
      size: pick(p.size, SIZES, String(prev.size ?? "m")),
    };
  } else if (type === "text") {
    props = {
      w: num(prev.w, 200),
      autoSize: prev.autoSize !== false,
      scale: num(prev.scale, 1),
      richText: toRichText(textOf(n) || (existing ? "" : "Text")),
      color: pick(p.color, COLORS, String(prev.color ?? "blue")),
      size: pick(p.fontSize ?? p.size, SIZES, String(prev.size ?? "m")),
      font: pick(p.font, FONTS, String(prev.font ?? "draw")),
      textAlign: pick(p.textAlign, ALIGNS, String(prev.textAlign ?? "start")),
    };
  } else {
    props = {
      w: num(p.w ?? p.width, num(prev.w, 400)),
      h: num(p.h ?? p.height, num(prev.h, 300)),
      name: String(p.name ?? prev.name ?? "Frame"),
      color: pick(p.color, COLORS, String(prev.color ?? "black")),
    };
  }
  return { ...base, props };
}

const COLORS = ["black", "grey", "light-violet", "violet", "blue", "light-blue", "yellow", "orange", "green", "light-green", "light-red", "red", "white"];
const FILLS = ["none", "semi", "solid", "pattern", "fill"];
const DASHES = ["draw", "solid", "dashed", "dotted"];
const SIZES = ["s", "m", "l", "xl"];
const FONTS = ["draw", "sans", "serif", "mono"];
const ALIGNS = ["start", "middle", "end"];

function pick(v: unknown, allowed: string[], fallback: string) {
  const s = String(v ?? "");
  return allowed.includes(s) ? s : fallback;
}

function sameJson(a: unknown, b: unknown) {
  return JSON.stringify(a) === JSON.stringify(b);
}

function layoutParentNode(node: SolidrawNode): SolidrawNode | null {
  let p = node.parent;
  while (p && p !== container) {
    if (shapeTypeForElement(p.type)) return p;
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
  if (shapeTypeForElement(node.type)) {
    if (kind === "insert") pending.inserted.push(node);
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

/** After Vite/solid-refresh finishes a hot update, drop shapes that were removed without a replacement insert. */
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
  editor.store.mergeRemoteChanges(() => {
    editor.run(() => {
      editor.deleteShapes(deleteIds);
      stats.deleted = deleteIds.length;
    }, { history: "ignore" });
  });
  emitStats(stats, "hmr");
  return stats;
}

function flushBatch(reason: string) {
  const editor = editorRef;
  const root = container;
  if (!editor || !root) return;

  const removed = pending.removed.splice(0);
  const inserted = pending.inserted.splice(0);
  const propNodes = [...pending.props];
  pending.props.clear();
  const touchedParents = [...pending.parents];
  pending.parents.clear();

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
  const keyToShapeId = new Map<string, TLShapeId>();
  for (const s of editor.getCurrentPageShapes()) {
    const key = s.meta?.solidrawKey;
    if (typeof key === "string" && key) keyToShapeId.set(key, s.id);
  }

  editor.store.mergeRemoteChanges(() => {
    editor.run(() => {
      for (const node of propNodes) {
        if (!shapeTypeForElement(node.type) || !node.shapeId) continue;
        const entry = planEntryForNode(node, root);
        if (!entry) continue;
        const parentId = parentShapeId(node, pageId, keyToShapeId);
        const prev = editor.getShape(node.shapeId);
        if (!prev) continue;
        const rec = shapeRecord(entry, parentId, prev);
        if (prev.parentId !== parentId) editor.reparentShapes([prev.id], parentId);
        const cur = editor.getShape(prev.id)!;
        if (
          cur.x !== rec.x || cur.y !== rec.y || cur.rotation !== rec.rotation || cur.opacity !== rec.opacity ||
          !sameJson(cur.props, rec.props) || !sameJson(cur.meta, rec.meta)
        ) {
          editor.updateShape({
            id: prev.id,
            type: rec.type,
            x: rec.x,
            y: rec.y,
            rotation: rec.rotation,
            opacity: rec.opacity,
            props: rec.props,
            meta: rec.meta,
          } as never);
          stats.updated++;
        }
        keyToShapeId.set(entry.key, prev.id);
      }

      for (const entry of insertedEntries) {
        if (entry.node.shapeId) continue;
        const parentId = entry.parentKey ? keyToShapeId.get(entry.parentKey) ?? pageId : pageId;
        let reused = matched.get(entry);
        if (!reused) {
          const onCanvas = keyToShapeId.get(entry.key);
          if (onCanvas) reused = onCanvas;
        }
        if (!reused) {
          const sig = contentSignature(entry);
          const type = shapeTypeForElement(entry.node.type);
          for (const s of editor.getCurrentPageShapes()) {
            if (s.type !== type || String(s.meta?.solidrawSig ?? "") !== sig) continue;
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
          editor.updateShape({
            id: reused,
            type: rec.type,
            x: rec.x,
            y: rec.y,
            rotation: rec.rotation,
            opacity: rec.opacity,
            props: rec.props,
            meta: rec.meta,
          } as never);
          entry.node.shapeId = reused;
          stats.updated++;
        } else {
          const id = `shape:solidraw-${crypto.randomUUID()}` as TLShapeId;
          editor.createShape({ id, ...shapeRecord(entry, parentId) } as never);
          entry.node.shapeId = id;
          stats.created++;
        }
        keyToShapeId.set(entry.key, entry.node.shapeId!);
      }

      let reorderPageLevel = false;
      const orderParents = new Set<SolidrawNode>();
      for (const p of touchedParents) {
        if (p === root) {
          reorderPageLevel = true;
          continue;
        }
        if (shapeTypeForElement(p.type)) orderParents.add(p);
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
            if (!shapeTypeForElement(n.type)) {
              walk(n.children);
              continue;
            }
            if (n.shapeId) ids.push(n.shapeId);
            walk(n.children);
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
    }, { history: "ignore" });
  });

  emitStats(stats, reason);
}

/** Full-tree reconcile — fallback when solid-refresh invalidates a module. */
export function reconcile(reason = "manual", opts?: ReconcileOptions): ReconcileStats | null {
  const editor = editorRef;
  if (!editor || !container) return null;
  const stats: ReconcileStats = { created: 0, updated: 0, deleted: 0, reordered: 0 };
  const plan = buildPlan(container);
  const pageId = editor.getCurrentPageId() as unknown as TLShapeId;

  const existing = new Map<string, TLShape>();
  for (const s of editor.getCurrentPageShapes()) {
    const key = s.meta?.solidrawKey;
    if (typeof key === "string" && key) existing.set(key, s);
  }

  const matched = new Map<PlanEntry, TLShape>();
  const take = (entry: PlanEntry, shape: TLShape) => {
    matched.set(entry, shape);
    existing.delete(String(shape.meta?.solidrawKey));
  };
  const typeOk = (entry: PlanEntry, s: TLShape | undefined) => !!s && s.type === shapeTypeForElement(entry.node.type);

  for (const entry of plan) {
    const prev = existing.get(entry.key);
    if (typeOk(entry, prev) && prev!.meta?.solidrawSig === contentSignature(entry)) take(entry, prev!);
  }
  const bySig = new Map<string, TLShape[]>();
  for (const s of existing.values()) {
    const sig = String(s.meta?.solidrawSig ?? "");
    if (sig) bySig.set(sig, [...(bySig.get(sig) ?? []), s]);
  }
  for (const entry of plan) {
    if (matched.has(entry)) continue;
    const list = bySig.get(contentSignature(entry));
    while (list?.length) {
      const s = list.shift()!;
      if (existing.has(String(s.meta?.solidrawKey)) && typeOk(entry, s)) {
        take(entry, s);
        break;
      }
    }
  }
  for (const entry of plan) {
    if (matched.has(entry)) continue;
    const prev = existing.get(entry.key);
    if (typeOk(entry, prev) && prev!.meta?.solidrawSig === contentSignature(entry)) take(entry, prev!);
  }

  const keyToShapeId = new Map<string, TLShapeId>();
  const childrenOf = new Map<TLShapeId, TLShapeId[]>();

  editor.store.mergeRemoteChanges(() => {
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
            !sameJson(cur.props, rec.props) || !sameJson(cur.meta, rec.meta)
          ) {
            editor.updateShape({
              id: prev.id,
              type: rec.type,
              x: rec.x,
              y: rec.y,
              rotation: rec.rotation,
              opacity: rec.opacity,
              props: rec.props,
              meta: rec.meta,
            } as never);
            stats.updated++;
          }
          entry.node.shapeId = prev.id;
        } else {
          const id = `shape:solidraw-${crypto.randomUUID()}` as TLShapeId;
          editor.createShape({ id, ...shapeRecord(entry, parentId, undefined, opts) } as never);
          entry.node.shapeId = id;
          stats.created++;
        }
        keyToShapeId.set(entry.key, entry.node.shapeId!);
        const list = childrenOf.get(parentId) ?? [];
        list.push(entry.node.shapeId!);
        childrenOf.set(parentId, list);
      }

      const orphans = [...existing.values()].map((s) => s.id);
      if (orphans.length) {
        editor.deleteShapes(orphans);
        stats.deleted += orphans.length;
      }

      for (const [parentId, ids] of childrenOf) {
        if (String(parentId) === String(pageId)) {
          reorderShapeList(editor, topLevelLayoutShapeIds(container!), stats);
          continue;
        }
        reorderShapeList(editor, ids, stats);
      }
    }, { history: "ignore" });
  });

  emitStats(stats, reason);
  return stats;
}

/** Match tldraw z-indices to layout sibling order in the live tree (entry reorders). */
export function syncLayoutOrderFromTree(reason = "hmr"): ReconcileStats | null {
  const editor = editorRef;
  const root = container;
  if (!editor || !root) return null;
  const stats: ReconcileStats = { created: 0, updated: 0, deleted: 0, reordered: 0 };
  editor.store.mergeRemoteChanges(() => {
    editor.run(() => {
      const orderParents = new Set<SolidrawNode>();
      const collect = (nodes: SolidrawNode[]) => {
        for (const n of nodes) {
          if (n.type === "#text") continue;
          if (shapeTypeForElement(n.type)) orderParents.add(n);
          collect(n.children);
        }
      };
      collect(root.children);
      for (const parent of orderParents) {
        const ids: TLShapeId[] = [];
        const walk = (nodes: SolidrawNode[]) => {
          for (const n of nodes) {
            if (n.type === "#text") continue;
            if (!shapeTypeForElement(n.type)) {
              walk(n.children);
              continue;
            }
            if (n.shapeId) ids.push(n.shapeId);
            walk(n.children);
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
    }, { history: "ignore" });
  });
  emitStats(stats, reason);
  return stats;
}

const runtime = createRenderer<SolidrawNode>({
  createElement(type: string) {
    return { type: String(type), props: {}, children: [], parent: null };
  },
  createTextNode(value: string) {
    return { type: "#text", props: { text: value }, children: [], parent: null };
  },
  replaceText(node: SolidrawNode, value: string) {
    node.props.text = value;
    let p = node.parent;
    while (p && !shapeTypeForElement(p.type)) p = p.parent;
    if (p && shapeTypeForElement(p.type)) {
      pending.props.add(p);
      scheduleBatch("signal");
    }
  },
  setProperty(node: SolidrawNode, name: string, value: unknown) {
    if (name === "children" || name === "ref") return;
    node.props[name] = value;
    if (!incrementalSyncPaused() && shapeTypeForElement(node.type)) {
      pending.props.add(node);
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
  use,
} = runtime;

/** Mount the scene once; solid-refresh keeps this root alive across saves. */
export function mountScene(getScene: () => () => unknown, reason = "mount"): ReconcileStats | null {
  if (disposeRoot && reason !== "fallback") return null;
  const next: SolidrawNode = { type: "container", props: {}, children: [], parent: null };
  building = true;
  let dispose: () => void;
  try {
    // Read the scene export on each root render so live ESM bindings + solid-refresh apply.
    dispose = render(() => createComponent(getScene() as () => SolidrawNode, {}), next);
  } finally {
    building = false;
  }
  disposeRoot?.();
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
  disposeRoot();
  container.children = [];
  disposeRoot = render(() => createComponent(getScene() as () => SolidrawNode, {}), container);
  scheduleBatch("hmr");
}

/** Entry-file refresh: new container + keyed reconcile (not used for child-module solid-refresh). */
export function hotRefreshEntryScene(
  getScene: () => () => unknown,
  opts?: ReconcileOptions,
): ReconcileStats | null {
  if (!disposeRoot) return null;
  disposeRoot();
  const next: SolidrawNode = { type: "container", props: {}, children: [], parent: null };
  building = true;
  try {
    disposeRoot = render(() => createComponent(getScene() as () => SolidrawNode, {}), next);
  } finally {
    building = false;
  }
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
