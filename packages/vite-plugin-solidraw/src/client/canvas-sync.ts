import type { Editor, TLShape } from "tldraw";
import { reconcile } from "vite-plugin-solidraw/renderer";
import {
  deleteJsxElement,
  insertJsxChild,
  moveJsxToParent,
  postPatch,
  reorderJsxChildren,
  richTextToPlain,
  type PatchProps,
} from "./design-bridge";

export type SolidrawMeta = {
  file: string;
  line: number;
  column: number;
  stableId: string;
  /** Legacy alias for stableId (layers lock map). */
  id: string;
};

export function metaFromShape(meta: Record<string, unknown> | undefined): SolidrawMeta | undefined {
  if (!meta) return undefined;
  const stableId = String(meta.solidrawStableId ?? "");
  const file = String(meta.solidrawFile ?? "");
  const line = Number(meta.solidrawLine ?? 0);
  const column = Number(meta.solidrawColumn ?? 0);
  const sourceTag = String(meta.solidrawSource ?? "");

  if (stableId && file) {
    return { file, line, column, stableId, id: stableId };
  }
  if (stableId) {
    return { file, line, column, stableId, id: stableId };
  }

  if (!sourceTag) return undefined;
  const parts = sourceTag.split(":");
  if (parts.length < 3) return undefined;
  const col = Number(parts.pop());
  const ln = Number(parts.pop());
  const f = parts.join(":");
  const legacyId = sourceTag;
  return { file: f, line: ln, column: col, stableId: legacyId, id: legacyId };
}

function geoSize(shape: TLShape): { w: number; h: number } {
  const p = shape.props as { w?: number; h?: number };
  return { w: p.w ?? 120, h: p.h ?? 80 };
}

function shapeToPatchProps(shape: TLShape): PatchProps {
  const { w, h } = geoSize(shape);
  const props: PatchProps = {
    x: Math.round(shape.x * 100) / 100,
    y: Math.round(shape.y * 100) / 100,
  };
  const tag = String(shape.meta?.solidrawTag ?? shape.type);
  if (shape.type === "solidraw-rect" || shape.type === "geo" || shape.type === "frame") {
    props.w = Math.round(w * 100) / 100;
    props.h = Math.round(h * 100) / 100;
  }
  if (shape.rotation) {
    props.rotation = Math.round((shape.rotation * 180) / Math.PI);
  }
  if (shape.type === "solidraw-rect" || shape.type === "geo") {
    const p = shape.props as { color?: string; fill?: string; dash?: string; r?: number };
    if (p.color) props.color = p.color;
    if (p.fill) props.fill = p.fill;
    if (p.dash) props.dash = p.dash;
    if (p.r != null) props.r = p.r;
    else if (shape.meta?.solidrawRadius != null) props.r = Number(shape.meta.solidrawRadius);
  }
  if (shape.type === "text") {
    const p = shape.props as { richText?: unknown; size?: string };
    props.text = richTextToPlain(p.richText);
    if (p.size) props.fontSize = p.size;
  }
  if (shape.type === "frame") {
    const p = shape.props as { name?: string };
    if (p.name) props.name = p.name;
  }
  if (tag === "rect" && shape.meta?.solidrawRadius != null && props.r == null) {
    props.r = Number(shape.meta.solidrawRadius);
  }
  return props;
}

function jsxParentSource(editor: Editor, shape: TLShape): SolidrawMeta | undefined {
  let pid = shape.parentId;
  while (pid) {
    const p = editor.getShape(pid);
    if (!p) break;
    const src = metaFromShape(p.meta);
    if (src) return src;
    pid = p.parentId;
  }
  const rootFrame = editor
    .getCurrentPageShapes()
    .find((s) => s.meta?.solidrawTag === "frame" && (s.meta?.solidrawStableId || s.meta?.solidrawSource));
  return metaFromShape(rootFrame?.meta);
}

function solidTagForNewShape(shape: TLShape): string | null {
  const fromMeta = shape.meta?.solidrawTag;
  if (fromMeta) return String(fromMeta);
  if (shape.type === "geo" || shape.type === "solidraw-rect") return "rect";
  if (shape.type === "frame") return "frame";
  if (shape.type === "text") return "text";
  return null;
}

function siblingKeys(editor: Editor, parentId: string): string[] {
  return editor
    .getCurrentPageShapes()
    .filter((s) => String(s.parentId) === parentId && (s.meta?.solidrawStableId || s.meta?.solidrawSource))
    .sort((a, b) => (a.index < b.index ? -1 : a.index > b.index ? 1 : 0))
    .map((s) => String(s.meta?.solidrawStableId ?? s.meta?.solidrawSource ?? ""));
}

export function wireCanvasToCode(editor: Editor) {
  const pending = new Map<string, { source: SolidrawMeta; props: PatchProps; original: PatchProps }>();
  const orderSnapshot = new Map<string, string>();
  const inserting = new Set<string>();
  let suppressStructure = false;

  /** Remember the shape as it was before the gesture; flush sends only what changed. */
  const queue = (shape: TLShape, prev?: TLShape) => {
    const source = metaFromShape(shape.meta);
    if (!source) return;
    const existing = pending.get(shape.id);
    const original = existing?.original ?? shapeToPatchProps(prev ?? shape);
    pending.set(shape.id, { source, props: shapeToPatchProps(shape), original });
  };

  const refreshOrderSnapshot = (parentId: string) => {
    orderSnapshot.set(parentId, siblingKeys(editor, parentId).join("|"));
  };

  for (const s of editor.getCurrentPageShapes()) {
    if (s.meta?.solidrawStableId || s.meta?.solidrawSource) refreshOrderSnapshot(String(s.parentId));
  }

  editor.sideEffects.registerBeforeChangeHandler("shape", (prev, next, changeSource) => {
    if (changeSource !== "user") return next;
    queue(next, prev);
    return next;
  });

  editor.sideEffects.registerAfterChangeHandler("shape", (prev, next, changeSource) => {
    if (changeSource !== "user" || suppressStructure) return;
    const source = metaFromShape(next.meta);
    if (!source) return;

    if (prev.parentId !== next.parentId) {
      const newParent = editor.getShape(next.parentId);
      const parentSrc = metaFromShape(newParent?.meta);
      if (parentSrc) {
        void moveJsxToParent(source, parentSrc);
      }
      refreshOrderSnapshot(String(prev.parentId));
      refreshOrderSnapshot(String(next.parentId));
      return;
    }

    if (prev.index === next.index) return;
    const parentId = String(next.parentId);
    const keys = siblingKeys(editor, parentId);
    const joined = keys.join("|");
    const before = orderSnapshot.get(parentId);
    if (before === joined) return;
    orderSnapshot.set(parentId, joined);

    const parentShape = editor.getShape(next.parentId);
    const parentSrc = metaFromShape(parentShape?.meta);
    if (!parentSrc || keys.length < 2) return;
    void reorderJsxChildren(parentSrc.file, parentSrc.line, parentSrc.column, keys, parentSrc.stableId);
  });

  editor.sideEffects.registerAfterCreateHandler("shape", (shape, changeSource) => {
    if (changeSource !== "user") return;
    if (shape.meta?.solidrawStableId || shape.meta?.solidrawSource) return;
    const tag = solidTagForNewShape(shape);
    if (!tag) return;
    if (inserting.has(shape.id)) return;

    const parentSrc = jsxParentSource(editor, shape);
    if (!parentSrc) return;

    inserting.add(shape.id);
    const props = shapeToPatchProps(shape);
    void insertJsxChild(
      parentSrc.file,
      parentSrc.line,
      parentSrc.column,
      tag,
      props,
      parentSrc.stableId,
    ).then((res) => {
      inserting.delete(shape.id);
      if (res.ok) {
        suppressStructure = true;
        editor.run(() => editor.deleteShapes([shape.id]));
        suppressStructure = false;
      }
    });
  });

  editor.sideEffects.registerBeforeDeleteHandler("shape", (shape, changeSource) => {
    if (changeSource !== "user" || suppressStructure) return;
    const source = metaFromShape(shape.meta);
    if (!source) return;
    void deleteJsxElement(source).then((res) => {
      // Source refused the delete (e.g. computed element): put the shape back.
      if (!res.ok) {
        console.warn("[solidraw] delete refused:", res.error);
        setTimeout(() => reconcile("restore"), 0);
      }
    });
  });

  editor.addListener("event", (info) => {
    if (info.name !== "pointer_up" || pending.size === 0) return;
    flushPending(pending);
  });

  if (import.meta.env.DEV) {
    (window as unknown as { __solidrawFlushCanvasPatches?: () => void }).__solidrawFlushCanvasPatches =
      () => {
        if (pending.size > 0) flushPending(pending);
      };
  }

  let textEditBefore: string | null = null;
  editor.addListener("change", () => {
    const editing = editor.getEditingShapeId();
    if (editing) {
      const sh = editor.getShape(editing);
      if (sh?.type === "text" && textEditBefore === null) {
        textEditBefore = richTextToPlain((sh.props as { richText?: unknown }).richText);
      }
      return;
    }
    if (textEditBefore !== null) {
      const selected = editor.getSelectedShapes().find((s) => s.type === "text");
      if (selected) {
        const after = richTextToPlain((selected.props as { richText?: unknown }).richText);
        const src = metaFromShape(selected.meta);
        if (after !== textEditBefore && src) postPatch(src, { text: after }, { immediate: true });
      }
      textEditBefore = null;
      flushPending(pending);
    }
  });
}

function flushPending(pending: Map<string, { source: SolidrawMeta; props: PatchProps; original: PatchProps }>) {
  for (const { source, props, original } of pending.values()) {
    const changed: PatchProps = {};
    for (const [k, v] of Object.entries(props)) if (original[k] !== v) changed[k] = v;
    if (Object.keys(changed).length) postPatch(source, changed, { immediate: true });
  }
  pending.clear();
}
