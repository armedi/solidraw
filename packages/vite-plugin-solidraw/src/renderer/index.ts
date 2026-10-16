/**
 * Solid universal renderer → tldraw. The `solid` compiler points the user's
 * JSX helper imports here (`moduleName: "vite-plugin-solidraw/renderer"`).
 *
 * Rendering builds a plain node tree; a single `reconcile()` then maps it onto
 * tldraw shapes by instance key, reusing shape ids (update in place), creating
 * only new nodes and deleting only removed ones. Reconciles run as *remote*
 * store changes with history ignored, so they never look like user edits
 * (no canvas → code write-back loop) and never enter the undo stack.
 */
import { createRenderer } from "solid-js/universal";
import { getIndicesBetween, type Editor, type IndexKey, type TLShape, type TLShapeId } from "tldraw";
import { syncArrowBindings } from "./arrow-bindings.ts";
import { shapeRecord, signature } from "./shape-props.ts";
import { buildPlan, shapeTypeForElement, textOf, type PlanEntry, type ReconcileStats, type SolidrawNode } from "./reconcile.ts";
import { tagToTldrawType } from "../shared/shapes.ts";

export type { ReconcileStats, SolidrawNode };
export { buildPlan, shapeTypeForElement };

let editorRef: Editor | null = null;
let container: SolidrawNode | null = null;
let disposeRoot: (() => void) | null = null;
let building = false;
let scheduled = false;
let lastStats: ReconcileStats | null = null;
const listeners = new Set<(stats: ReconcileStats, reason: string) => void>();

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

function scheduleReconcile() {
  if (building || scheduled || !container) return;
  scheduled = true;
  queueMicrotask(() => {
    scheduled = false;
    reconcile("signal");
  });
}

function sameJson(a: unknown, b: unknown) {
  return JSON.stringify(a) === JSON.stringify(b);
}

/** Reconcile the current Solid tree onto the editor. Returns what changed. */
export function reconcile(reason = "manual"): ReconcileStats | null {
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

  // Match plan entries to existing shapes: by key first (same type), then —
  // for siblings renumbered by an insert/delete/reorder — by content signature.
  const matched = new Map<PlanEntry, TLShape>();
  const take = (entry: PlanEntry, shape: TLShape) => {
    matched.set(entry, shape);
    existing.delete(String(shape.meta?.solidrawKey));
  };
  const typeOk = (entry: PlanEntry, s: TLShape | undefined) => {
    if (!s) return false;
    const want = tagToTldrawType(entry.node.type);
    if (s.type === want) return true;
    // Legacy canvas shapes from older SoliDraw builds.
    if (want === "geo" && s.type === "solidraw-rect") return true;
    return false;
  };
  // 1. Same key and unchanged content.
  for (const entry of plan) {
    const prev = existing.get(entry.key);
    if (typeOk(entry, prev) && prev!.meta?.solidrawSig === signature(entry)) take(entry, prev!);
  }
  // 2. Unchanged content under a different key: a sibling renumbered by an
  //    insert / delete / reorder keeps its shape (and selection).
  const bySig = new Map<string, TLShape[]>();
  for (const s of existing.values()) {
    const sig = String(s.meta?.solidrawSig ?? "");
    if (sig) bySig.set(sig, [...(bySig.get(sig) ?? []), s]);
  }
  for (const entry of plan) {
    if (matched.has(entry)) continue;
    const list = bySig.get(signature(entry));
    while (list?.length) {
      const s = list.shift()!;
      if (existing.has(String(s.meta?.solidrawKey))) {
        take(entry, s);
        break;
      }
    }
  }
  // 3. Same key, edited content: update in place.
  for (const entry of plan) {
    if (matched.has(entry)) continue;
    const prev = existing.get(entry.key);
    if (typeOk(entry, prev)) take(entry, prev!);
  }

  const keyToShapeId = new Map<string, TLShapeId>();
  const childrenOf = new Map<TLShapeId, TLShapeId[]>();

  editor.store.mergeRemoteChanges(() => {
    editor.run(() => {
      for (const entry of plan) {
        const parentId = entry.parentKey ? keyToShapeId.get(entry.parentKey) ?? pageId : pageId;
        const prev = matched.get(entry);
        const raw = shapeRecord(entry, parentId, prev);
        const { _sig: _s, _arrowTerminals: _a, ...rec } = raw as typeof raw & { _sig?: string; _arrowTerminals?: unknown };
        if (prev && prev.type === "solidraw-rect" && rec.type === "geo") {
          editor.deleteShapes([prev.id]);
          const id = `shape:solidraw-${crypto.randomUUID()}` as TLShapeId;
          editor.createShape({ id, ...rec } as never);
          entry.node.shapeId = id;
          stats.created++;
        } else if (prev) {
          if (prev.parentId !== parentId) editor.reparentShapes([prev.id], parentId);
          const cur = editor.getShape(prev.id)!;
          if (
            cur.x !== rec.x || cur.y !== rec.y || cur.rotation !== rec.rotation || cur.opacity !== rec.opacity ||
            cur.isLocked !== rec.isLocked ||
            !sameJson(cur.props, rec.props) || !sameJson(cur.meta, rec.meta)
          ) {
            editor.updateShape({ id: prev.id, ...rec } as never);
            stats.updated++;
          }
          entry.node.shapeId = prev.id;
        } else {
          const id = `shape:solidraw-${crypto.randomUUID()}` as TLShapeId;
          editor.createShape({ id, ...rec } as never);
          entry.node.shapeId = id;
          stats.created++;
        }
        keyToShapeId.set(entry.key, entry.node.shapeId!);
        const list = childrenOf.get(parentId) ?? [];
        list.push(entry.node.shapeId!);
        childrenOf.set(parentId, list);
      }

      // Orphans: managed shapes whose node is gone.
      const orphans = [...existing.values()].map((s) => s.id);
      if (orphans.length) {
        editor.deleteShapes(orphans);
        stats.deleted += orphans.length;
      }

      // Order managed siblings exactly as in source.
      for (const [, ids] of childrenOf) {
        const shapes = ids.map((id) => editor.getShape(id)!).filter(Boolean);
        const sorted = [...shapes].sort((a, b) => (a.index < b.index ? -1 : a.index > b.index ? 1 : 0));
        if (sorted.every((s, i) => s.id === shapes[i].id)) continue;
        const indices = getIndicesBetween(undefined, undefined, shapes.length) as IndexKey[];
        editor.updateShapes(shapes.map((s, i) => ({ id: s.id, type: s.type, index: indices[i] })) as never);
        stats.reordered++;
      }
      syncArrowBindings(editor, plan, keyToShapeId);
    }, { history: "ignore" });
  });

  lastStats = stats;
  for (const fn of listeners) fn(stats, reason);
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
    scheduleReconcile();
  },
  setProperty(node: SolidrawNode, name: string, value: unknown) {
    if (name === "children" || name === "ref") return;
    node.props[name] = value;
    scheduleReconcile();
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
    scheduleReconcile();
  },
  isTextNode(node: SolidrawNode) {
    return node.type === "#text";
  },
  removeNode(parent: SolidrawNode, node: SolidrawNode) {
    const i = parent.children.indexOf(node);
    if (i >= 0) parent.children.splice(i, 1);
    node.parent = null;
    scheduleReconcile();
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

/**
 * (Re)mount a scene: dispose the previous Solid root, render the new
 * component into a fresh tree, then reconcile once against existing shapes.
 */
export function mountScene(component: () => unknown, reason = "mount"): ReconcileStats | null {
  const next: SolidrawNode = { type: "container", props: {}, children: [], parent: null };
  building = true;
  let dispose: () => void;
  try {
    dispose = render(component as () => SolidrawNode, next);
  } finally {
    building = false;
  }
  disposeRoot?.();
  disposeRoot = dispose;
  container = next;
  return reconcile(reason);
}
