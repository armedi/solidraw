/**
 * The Solid → tldraw runtime. The `solid` Vite plugin points the compiled
 * scene's helper imports here (`moduleName: "@solidraw/renderer"`), and the
 * React chrome imports the same package.
 */
import { createRenderer } from "solid-js/universal";
import { toRichText, type Editor, type TLShape, type TLShapeId } from "tldraw";
import {
  collectManagedStableIds,
  indexManagedShapes,
  nodeStableId,
  reconcileSolidTree,
  shapeTypeForElement,
  type ReconcileStats,
  type SolidrawNode,
} from "./reconcile.ts";

export type { ReconcileStats, SolidrawNode };

export type SolidrawSourceMeta = {
  file: string;
  line: number;
  column: number;
  stableId: string;
  sourceTag: string;
};

let editorRef: Editor | null = null;
let lastReconcileStats: ReconcileStats | null = null;

export function setEditor(editor: Editor) {
  editorRef = editor;
}

export function getEditor() {
  return editorRef;
}

export function getLastReconcileStats() {
  return lastReconcileStats;
}

function parseSource(raw: unknown): SolidrawSourceMeta | undefined {
  if (typeof raw !== "string") return undefined;
  const parts = raw.split(":");
  if (parts.length < 3) return undefined;
  const column = Number(parts.pop());
  const line = Number(parts.pop());
  const file = parts.join(":");
  if (!file || Number.isNaN(line) || Number.isNaN(column)) return undefined;
  return { file, line, column, stableId: "", sourceTag: raw };
}

function sourceMetaFromNode(node: SolidrawNode): SolidrawSourceMeta | undefined {
  const stableId = nodeStableId(node);
  const parsed = parseSource(node.props["data-solidraw-source"]);
  if (parsed) parsed.stableId = stableId;
  else if (stableId) {
    return { file: "", line: 0, column: 0, stableId, sourceTag: "" };
  }
  return parsed;
}

function runBatch(fn: () => void) {
  if (!editorRef) return;
  editorRef.run(fn);
}

function metaForNode(node: SolidrawNode) {
  const src = sourceMetaFromNode(node);
  return {
    solidrawStableId: src?.stableId ?? "",
    solidrawSource: src?.sourceTag ?? String(node.props["data-solidraw-source"] ?? ""),
    solidrawFile: src?.file ?? "",
    solidrawLine: src?.line ?? 0,
    solidrawColumn: src?.column ?? 0,
    solidrawTag: node.type.toLowerCase(),
    solidrawName: String(node.props.name ?? node.props.text ?? ""),
  };
}

function createShapeForNode(node: SolidrawNode, parentId: TLShapeId) {
  if (!editorRef) return;
  const tldType = shapeTypeForElement(node.type);
  if (!tldType) return;

  const x = Number(node.props.x ?? 0);
  const y = Number(node.props.y ?? 0);
  const w = Number(node.props.w ?? node.props.width ?? 120);
  const h = Number(node.props.h ?? node.props.height ?? 80);

  const id = (node.shapeId ?? (`shape:solidraw-${crypto.randomUUID()}`)) as TLShapeId;
  const base = {
    id,
    type: tldType as TLShape["type"],
    parentId,
    x,
    y,
    meta: metaForNode(node),
  };

  const rotation = Number(node.props.rotation ?? 0) * (Math.PI / 180);

  if (tldType === "solidraw-rect") {
    const color = String(node.props.color ?? "blue");
    const fill = String(node.props.fill ?? "semi");
    const r = Number(node.props.r ?? 0);
    editorRef.createShape({
      ...base,
      rotation,
      meta: { ...base.meta, solidrawRadius: r },
      props: { w, h, r, dash: String(node.props.dash ?? node.props.stroke ?? "draw"), color, fill },
    });
  } else if (tldType === "text") {
    const label = String(node.props.text ?? node.textChild?.props?.text ?? "Text");
    const size = String(node.props.fontSize ?? node.props.size ?? "m");
    editorRef.createShape({
      ...base,
      rotation,
      props: {
        richText: toRichText(label),
        color: String(node.props.color ?? "blue"),
        size,
        font: "draw",
        textAlign: "start",
        w: 200,
        autoSize: true,
        scale: 1,
      },
    });
  } else if (tldType === "frame") {
    editorRef.createShape({
      ...base,
      rotation,
      props: { w: w || 400, h: h || 300, name: String(node.props.name ?? "Frame"), color: "black" },
    });
  }
  node.shapeId = id;
}

function updateShapeForNode(node: SolidrawNode) {
  if (!editorRef || !node.shapeId) return;
  const shape = editorRef.getShape(node.shapeId);
  if (!shape) return;

  const x = Number(node.props.x ?? shape.x);
  const y = Number(node.props.y ?? shape.y);
  const w = Number(node.props.w ?? node.props.width ?? (shape.props as { w?: number }).w ?? 120);
  const h = Number(node.props.h ?? node.props.height ?? (shape.props as { h?: number }).h ?? 80);
  const rotation = Number(node.props.rotation ?? 0) * (Math.PI / 180);
  const meta = metaForNode(node);

  if (shape.type === "solidraw-rect") {
    const r = Number(node.props.r ?? shape.meta?.solidrawRadius ?? (shape.props as { r?: number }).r ?? 0);
    editorRef.updateShape({
      id: node.shapeId,
      type: "solidraw-rect",
      x,
      y,
      rotation,
      meta: { ...shape.meta, ...meta, solidrawRadius: r },
      props: {
        ...(shape.props as object),
        w,
        h,
        r,
        color: String(node.props.color ?? (shape.props as { color?: string }).color ?? "blue"),
        fill: String(node.props.fill ?? (shape.props as { fill?: string }).fill ?? "semi"),
        dash: String(node.props.dash ?? node.props.stroke ?? (shape.props as { dash?: string }).dash ?? "draw"),
      },
    });
  } else if (shape.type === "frame") {
    editorRef.updateShape({
      id: node.shapeId,
      type: "frame",
      x,
      y,
      rotation,
      meta: { ...shape.meta, ...meta },
      props: {
        ...(shape.props as object),
        w,
        h,
        name: String(node.props.name ?? (shape.props as { name?: string }).name ?? "Frame"),
      },
    });
  } else if (shape.type === "text") {
    const label = String(node.props.text ?? node.textChild?.props?.text ?? "");
    editorRef.updateShape({
      id: node.shapeId,
      type: "text",
      x,
      y,
      rotation,
      meta: { ...shape.meta, ...meta },
      props: {
        ...(shape.props as object),
        richText: toRichText(label),
        size: String(node.props.fontSize ?? node.props.size ?? (shape.props as { size?: string }).size ?? "m"),
      },
    });
  }
}

function removeShapeForNode(node: SolidrawNode) {
  if (!editorRef || !node.shapeId) return;
  editorRef.deleteShapes([node.shapeId]);
  node.shapeId = undefined;
}

const stableToShapeDuringReconcile = new Map<string, TLShapeId>();

function reconcileContainer(container: SolidrawNode) {
  if (!editorRef) return;
  stableToShapeDuringReconcile.clear();
  const pageId = editorRef.getCurrentPageId() as unknown as TLShapeId;

  lastReconcileStats = reconcileSolidTree(editorRef, container, {
    createShapeForNode: (node, parentId) => {
      createShapeForNode(node, parentId);
      const sid = nodeStableId(node);
      if (sid && node.shapeId) stableToShapeDuringReconcile.set(sid, node.shapeId);
    },
    updateShapeForNode: (node) => {
      updateShapeForNode(node);
      const sid = nodeStableId(node);
      if (sid && node.shapeId) stableToShapeDuringReconcile.set(sid, node.shapeId);
    },
    deleteShapeId: (id) => editorRef!.deleteShapes([id]),
    resolveParentShapeId: (parentStableId, fallbackPageId) => {
      if (!parentStableId) return fallbackPageId;
      return stableToShapeDuringReconcile.get(parentStableId) ?? fallbackPageId;
    },
    reorderShape: (shapeId, parentId, siblingIndex) => {
      const shape = editorRef!.getShape(shapeId);
      if (!shape) return;
      const siblings = editorRef!
        .getCurrentPageShapes()
        .filter((s) => String(s.parentId) === String(parentId) && s.meta?.solidrawStableId)
        .sort((a, b) => (a.index < b.index ? -1 : a.index > b.index ? 1 : 0));
      const target = siblings[siblingIndex];
      if (String(shape.parentId) !== String(parentId)) {
        editorRef!.reparentShapes([shapeId], parentId, target?.index);
        return;
      }
      if (!target || target.id === shapeId) return;
      const currentIdx = siblings.findIndex((s) => s.id === shapeId);
      if (currentIdx === siblingIndex) return;
      editorRef!.reparentShapes([shapeId], parentId, target.index);
    },
  });
}

const runtime = createRenderer<SolidrawNode>({
  createElement(type: string, props?: Record<string, unknown>) {
    return {
      type: String(type),
      props: { ...props },
      children: [],
      parent: null,
    };
  },
  createTextNode(value: string) {
    return { type: "#text", props: { text: value }, children: [], parent: null };
  },
  replaceText(textNode: SolidrawNode, value: string) {
    textNode.props.text = value;
    if (textNode.parent) updateShapeForNode(textNode.parent);
  },
  setProperty(node: SolidrawNode, name: string, value: unknown) {
    if (name === "children" || name === "ref") return;
    node.props[name] = value;
    if (node.shapeId) updateShapeForNode(node);
  },
  insertNode(parent: SolidrawNode, node: SolidrawNode, anchor?: SolidrawNode) {
    node.parent = parent;
    if (node.type === "#text" && parent.type.toLowerCase() === "text") {
      parent.textChild = node;
      parent.props.text = node.props.text;
    }
    const idx = anchor ? parent.children.indexOf(anchor) : -1;
    if (idx >= 0) parent.children.splice(idx, 0, node);
    else parent.children.push(node);

    if (editorRef && shapeTypeForElement(node.type) && !node.shapeId) {
      const parentShapeId = (parent.shapeId ?? editorRef.getCurrentPageId()) as TLShapeId;
      runBatch(() => createShapeForNode(node, parentShapeId));
    }
  },
  isTextNode(node: SolidrawNode) {
    return node.type === "#text";
  },
  removeNode(_parent: SolidrawNode, node: SolidrawNode) {
    removeShapeForNode(node);
  },
  getParentNode(node: SolidrawNode): SolidrawNode | undefined {
    return node.parent ?? undefined;
  },
  getFirstChild(node: SolidrawNode): SolidrawNode | undefined {
    return node.children[0];
  },
  getNextSibling(node: SolidrawNode): SolidrawNode | undefined {
    if (!node.parent) return undefined;
    const i = node.parent.children.indexOf(node);
    return node.parent.children[i + 1];
  },
});

export const {
  render,
  createComponent,
  createElement,
  createTextNode,
  insertNode,
  setProp,
  insert,
  spread,
  mergeProps,
  effect,
  memo,
  use,
} = runtime;

export function renderSolidApp(component: () => unknown) {
  const container: SolidrawNode = {
    type: "container",
    props: {},
    children: [],
    parent: null,
  };
  render(component as () => SolidrawNode, container);
  reconcileContainer(container);
  return container;
}

/** Remove orphan managed shapes not present in the latest tree (e.g. after HMR). */
export function pruneOrphanShapes(container: SolidrawNode) {
  if (!editorRef) return;
  const live = collectManagedStableIds(container);
  const indexed = indexManagedShapes(editorRef);
  const toDelete: TLShapeId[] = [];
  for (const [stableId, shapeId] of indexed) {
    if (!live.has(stableId)) toDelete.push(shapeId);
  }
  if (toDelete.length) editorRef.run(() => editorRef!.deleteShapes(toDelete));
}
