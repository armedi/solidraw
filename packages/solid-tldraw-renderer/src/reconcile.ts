import type { Editor, TLShapeId } from "tldraw";

export type SolidrawNode = {
  type: string;
  props: Record<string, unknown>;
  children: SolidrawNode[];
  parent: SolidrawNode | null;
  shapeId?: TLShapeId;
  textChild?: SolidrawNode;
};

export type ReconcileStats = {
  created: number;
  updated: number;
  deleted: number;
  unchanged: number;
};

export type ReconcilePlanEntry = {
  stableId: string;
  node: SolidrawNode;
  parentStableId: string | null;
  siblingIndex: number;
  existingShapeId?: TLShapeId;
};

/** Pure plan: map stable ids in the new tree to existing shape ids. */
export function buildReconcilePlan(
  nodes: SolidrawNode[],
  existingByStableId: Map<string, TLShapeId>,
  parentStableId: string | null = null,
): ReconcilePlanEntry[] {
  const out: ReconcilePlanEntry[] = [];
  let siblingIndex = 0;
  for (const node of nodes) {
    const stableId = nodeStableId(node);
    if (stableId && shapeTypeForElement(node.type)) {
      out.push({
        stableId,
        node,
        parentStableId,
        siblingIndex,
        existingShapeId: existingByStableId.get(stableId),
      });
      siblingIndex++;
    }
    const childParent = stableId && shapeTypeForElement(node.type) ? stableId : parentStableId;
    out.push(...buildReconcilePlan(node.children, existingByStableId, childParent));
  }
  return out;
}

export function shapeTypeForElement(type: string): string | null {
  switch (type.toLowerCase()) {
    case "rect":
      return "solidraw-rect";
    case "text":
      return "text";
    case "frame":
      return "frame";
    default:
      return null;
  }
}

export function nodeStableId(node: SolidrawNode): string {
  const raw = node.props["data-solidraw-id"];
  if (typeof raw === "string" && raw.length > 0) return raw;
  const source = node.props["data-solidraw-source"];
  if (typeof source === "string" && source.length > 0) return source;
  return "";
}

export function indexManagedShapes(editor: Editor): Map<string, TLShapeId> {
  const map = new Map<string, TLShapeId>();
  for (const shape of editor.getCurrentPageShapes()) {
    const stable = String(shape.meta?.solidrawStableId ?? "");
    if (stable) {
      map.set(stable, shape.id);
      continue;
    }
    const legacySource = String(shape.meta?.solidrawSource ?? "");
    if (legacySource) map.set(legacySource, shape.id);
  }
  return map;
}

export function collectManagedStableIds(container: SolidrawNode): Set<string> {
  const ids = new Set<string>();
  const walk = (node: SolidrawNode) => {
    const id = nodeStableId(node);
    if (id && shapeTypeForElement(node.type)) ids.add(id);
    for (const c of node.children) walk(c);
  };
  for (const c of container.children) walk(c);
  return ids;
}

export type ShapeSyncCallbacks = {
  createShapeForNode: (node: SolidrawNode, parentId: TLShapeId) => void;
  updateShapeForNode: (node: SolidrawNode) => void;
  deleteShapeId: (id: TLShapeId) => void;
  resolveParentShapeId: (parentStableId: string | null, pageId: TLShapeId) => TLShapeId;
  reorderShape: (shapeId: TLShapeId, parentId: TLShapeId, index: number) => void;
};

export function reconcileSolidTree(
  editor: Editor,
  container: SolidrawNode,
  callbacks: ShapeSyncCallbacks,
): ReconcileStats {
  const stats: ReconcileStats = { created: 0, updated: 0, deleted: 0, unchanged: 0 };
  const pageId = editor.getCurrentPageId() as unknown as TLShapeId;
  const existingByStableId = indexManagedShapes(editor);
  const plan = buildReconcilePlan(container.children, existingByStableId, null);
  const seenStable = new Set<string>();

  const selectedStable = new Set<string>();
  for (const sh of editor.getSelectedShapes()) {
    const sid = String(sh.meta?.solidrawStableId ?? sh.meta?.solidrawSource ?? "");
    if (sid) selectedStable.add(sid);
  }
  const camera = editor.getCamera();

  editor.run(() => {
    for (const entry of plan) {
      seenStable.add(entry.stableId);
      const parentId = callbacks.resolveParentShapeId(entry.parentStableId, pageId);
      if (entry.existingShapeId) {
        entry.node.shapeId = entry.existingShapeId;
        callbacks.updateShapeForNode(entry.node);
        callbacks.reorderShape(entry.existingShapeId, parentId, entry.siblingIndex);
        stats.updated++;
      } else {
        callbacks.createShapeForNode(entry.node, parentId);
        stats.created++;
      }
    }

    for (const [stableId, shapeId] of existingByStableId) {
      if (!seenStable.has(stableId)) {
        callbacks.deleteShapeId(shapeId);
        stats.deleted++;
      }
    }

    const keptShapeIds = new Set(
      plan.map((e) => String(e.node.shapeId ?? e.existingShapeId ?? "")).filter(Boolean),
    );
    for (const stableId of seenStable) {
      const matches = editor.getCurrentPageShapes().filter(
        (s) => String(s.meta?.solidrawStableId ?? "") === stableId,
      );
      if (matches.length <= 1) continue;
      const keep = matches.find((m) => keptShapeIds.has(String(m.id))) ?? matches[matches.length - 1];
      for (const m of matches) {
        if (m.id !== keep.id) {
          callbacks.deleteShapeId(m.id);
          stats.deleted++;
        }
      }
    }

    const restoreIds: TLShapeId[] = [];
    for (const sh of editor.getCurrentPageShapes()) {
      const sid = String(sh.meta?.solidrawStableId ?? sh.meta?.solidrawSource ?? "");
      if (sid && selectedStable.has(sid)) restoreIds.push(sh.id);
    }
    if (restoreIds.length) editor.select(...restoreIds);
    editor.setCamera(camera);
  });

  stats.unchanged = Math.max(0, plan.length - stats.created);
  return stats;
}
