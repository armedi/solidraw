/**
 * Canvas → code. Listens to *user* changes in the tldraw store (anything done
 * through tldraw's default UI: select/drag/resize/rotate, style panel, text
 * editing, toolbar tools, delete, z-order actions) and turns them into source
 * edits. Code-driven reconciles are remote changes and never reach here.
 *
 * Changes are collected per gesture and flushed once the pointer is released
 * and no text is being edited, so one drag or one style click = one write.
 */
import type { Editor, TLShape, TLShapeId } from "tldraw";
import { onReconcile, reconcile } from "vite-plugin-solidraw/renderer";
import {
  deleteJsxElement,
  insertJsxChild,
  moveJsxToParent,
  patchJsx,
  reorderJsxChildren,
  richTextToPlain,
  type PatchProps,
  type SolidrawSource,
} from "./design-bridge.ts";

export function metaFromShape(meta: Record<string, unknown> | undefined): (SolidrawSource & { key: string }) | undefined {
  const key = meta?.solidrawKey;
  if (typeof key !== "string" || !key) return undefined;
  return {
    key,
    file: String(meta!.solidrawFile ?? ""),
    line: Number(meta!.solidrawLine ?? 0),
    column: Number(meta!.solidrawColumn ?? 0),
    stableId: String(meta!.solidrawStableId ?? ""),
  };
}

const round = (n: number) => Math.round(n * 100) / 100;

/** tldraw shape → the Solid props it corresponds to. */
export function shapeToPatchProps(shape: TLShape): PatchProps {
  const p = shape.props as Record<string, unknown>;
  const props: PatchProps = {
    x: round(shape.x),
    y: round(shape.y),
    rotation: Math.round((shape.rotation * 180) / Math.PI),
    opacity: round(shape.opacity),
  };
  if (shape.type === "solidraw-rect" || shape.type === "geo") {
    props.w = round(Number(p.w));
    props.h = round(Number(p.h));
    for (const k of ["color", "fill", "dash", "size"]) if (typeof p[k] === "string") props[k] = p[k] as string;
    if (shape.type === "solidraw-rect") props.r = Number(p.r ?? 0);
  } else if (shape.type === "frame") {
    props.w = round(Number(p.w));
    props.h = round(Number(p.h));
    if (typeof p.name === "string") props.name = p.name;
  } else if (shape.type === "text") {
    props.text = richTextToPlain(p.richText);
    if (typeof p.color === "string") props.color = p.color;
    if (typeof p.size === "string") props.fontSize = p.size;
    if (typeof p.font === "string") props.font = p.font;
    if (typeof p.textAlign === "string") props.textAlign = p.textAlign;
  }
  return props;
}

function tagForNewShape(shape: TLShape): string | null {
  if (shape.type === "geo" || shape.type === "solidraw-rect") return "rect";
  if (shape.type === "frame") return "frame";
  if (shape.type === "text") return "text";
  return null;
}

const byIndex = (a: TLShape, b: TLShape) => (a.index < b.index ? -1 : a.index > b.index ? 1 : 0);

/** Managed children of a parent that come from the parent's own file, in z-order. */
function siblingKeys(editor: Editor, parentId: string, file: string): string[] {
  return editor
    .getCurrentPageShapes()
    .filter((s) => String(s.parentId) === parentId && s.meta?.solidrawKey && s.meta?.solidrawFile === file)
    .sort(byIndex)
    .map((s) => String(s.meta!.solidrawStableId));
}

function nearestManagedParent(editor: Editor, shape: TLShape) {
  let pid = shape.parentId;
  while (pid) {
    const p = editor.getShape(pid);
    if (!p) break;
    const src = metaFromShape(p.meta);
    if (src) return src;
    pid = p.parentId;
  }
  // Drawn on the page outside any frame: insert into the first root frame.
  const root = editor.getCurrentPageShapes().find((s) => s.meta?.solidrawTag === "frame" && s.parentId === editor.getCurrentPageId());
  return metaFromShape(root?.meta);
}

let clearOrderSnapshotHook: (() => void) | null = null;

/** Drop stale z-order snapshots when the scene source file changes (HMR). */
export function clearCanvasOrderSnapshot() {
  clearOrderSnapshotHook?.();
}

export function wireCanvasToCode(editor: Editor) {
  const patches = new Map<TLShapeId, { source: SolidrawSource; original: PatchProps }>();
  const creates = new Set<TLShapeId>();
  const deletes = new Map<TLShapeId, SolidrawSource>();
  const reparents = new Map<TLShapeId, { source: SolidrawSource; originalParent: string }>();
  const reorderParents = new Set<string>();
  let selectAfterReconcile: string | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let flushing = false;

  const schedule = (ms = 60) => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(tryFlush, ms);
  };
  const tryFlush = () => {
    timer = null;
    if (editor.inputs.isPointing || editor.inputs.isDragging || editor.getEditingShapeId() || flushing) {
      schedule(100);
      return;
    }
    void flush();
  };

  const orderSnapshot = new Map<string, string>();
  clearOrderSnapshotHook = () => orderSnapshot.clear();
  const snapshotOrder = (parentId: string) => {
    const parent = editor.getShape(parentId as TLShapeId);
    const file = String(parent?.meta?.solidrawFile ?? "");
    orderSnapshot.set(parentId, siblingKeys(editor, parentId, file).join("|"));
  };
  onReconcile((_stats, reason) => {
    if (reason === "mount" || reason === "fallback") orderSnapshot.clear();
    if (selectAfterReconcile) {
      const target = editor.getCurrentPageShapes().find((s) => s.meta?.solidrawKey === selectAfterReconcile);
      if (target) {
        editor.select(target.id);
        selectAfterReconcile = null;
      }
    }
  });

  editor.sideEffects.registerBeforeChangeHandler("shape", (prev, next, source) => {
    if (source !== "user") return next;
    const src = metaFromShape(next.meta);
    if (src && !patches.has(next.id)) patches.set(next.id, { source: src, original: shapeToPatchProps(prev) });
    if (src && prev.parentId !== next.parentId && !reparents.has(next.id)) {
      reparents.set(next.id, { source: src, originalParent: String(prev.parentId) });
    }
    if (src && prev.index !== next.index) {
      if (!orderSnapshot.has(String(prev.parentId))) snapshotOrder(String(prev.parentId));
      reorderParents.add(String(next.parentId));
    }
    if (source === "user") schedule();
    return next;
  });

  editor.sideEffects.registerAfterChangeHandler("shape", (prev, next, source) => {
    if (source === "remote") return;
    const src = metaFromShape(next.meta);
    if (src && prev.index !== next.index) {
      if (!orderSnapshot.has(String(prev.parentId))) snapshotOrder(String(prev.parentId));
      reorderParents.add(String(next.parentId));
      schedule(0);
    }
  });

  editor.sideEffects.registerAfterCreateHandler("shape", (shape, source) => {
    if (source !== "user" || metaFromShape(shape.meta) || !tagForNewShape(shape)) return;
    creates.add(shape.id);
    schedule();
  });

  editor.sideEffects.registerBeforeDeleteHandler("shape", (shape, source) => {
    if (source !== "user") return;
    if (creates.delete(shape.id)) return; // e.g. an empty text the user abandoned
    const src = metaFromShape(shape.meta);
    if (src) {
      deletes.set(shape.id, src);
      patches.delete(shape.id);
      schedule(0);
    }
  });

  // tldraw binds reorder shortcuts on body via hotkeys-js; some automation paths deliver `[`
  // without triggering that handler. If z-order did not change, apply send-to-back ourselves.
  const onSendToBackKey = (e: KeyboardEvent) => {
    if (e.key !== "[" || e.altKey || e.metaKey || e.ctrlKey) return;
    if (editor.menus.hasAnyOpenMenus() || editor.getEditingShapeId()) return;
    const ids = editor.getSelectedShapeIds();
    if (!ids.length || !editor.isIn("select")) return;
    const before = ids.map((id) => editor.getShape(id)?.index).join("|");
    queueMicrotask(() => {
      const after = ids.map((id) => editor.getShape(id)?.index).join("|");
      if (before === after) {
        editor.markHistoryStoppingPoint("send to back");
        editor.sendToBack(ids);
      }
    });
  };
  const keyRoot = editor.getContainer().ownerDocument.body;
  keyRoot.addEventListener("keydown", onSendToBackKey);

  editor.on("event", (info) => {
    if (info.name === "pointer_up" || info.name === "key_up") schedule(0);
  });

  async function flush() {
    flushing = true;
    let refused = false;
    const check = (r: { ok: boolean; error?: string }) => {
      if (!r.ok) {
        refused = true;
        console.warn("[solidraw] source edit refused:", r.error);
      }
    };
    try {
      // 1. Prop patches (only props that actually changed in this gesture).
      const ps = [...patches.entries()];
      patches.clear();
      for (const [id, { source, original }] of ps) {
        const shape = editor.getShape(id);
        if (!shape) continue;
        const now = shapeToPatchProps(shape);
        const changed: PatchProps = {};
        for (const [k, v] of Object.entries(now)) if (original[k] !== v) changed[k] = v;
        if (Object.keys(changed).length) check(await patchJsx(source, changed));
      }
      // 2. Deletes.
      const ds = [...deletes.values()];
      deletes.clear();
      for (const src of ds) check(await deleteJsxElement(src));
      // 3. Z-order (bring forward / send backward / to front / to back).
      const rs = [...reorderParents];
      reorderParents.clear();
      for (const parentId of rs) {
        const parent = editor.getShape(parentId as TLShapeId);
        const psrc = metaFromShape(parent?.meta);
        if (!psrc) continue;
        const keys = siblingKeys(editor, parentId, psrc.file);
        if (keys.join("|") === orderSnapshot.get(parentId) || keys.length < 2) continue;
        check(await reorderJsxChildren(psrc, keys));
      }
      orderSnapshot.clear();
      // 4. Reparent into another frame.
      const ms = [...reparents.entries()];
      reparents.clear();
      for (const [id, { source, originalParent }] of ms) {
        const shape = editor.getShape(id);
        if (!shape || String(shape.parentId) === originalParent) continue;
        const parentSrc = metaFromShape(editor.getShape(shape.parentId)?.meta);
        if (parentSrc) check(await moveJsxToParent(source, parentSrc));
        else refused = true;
      }
      // 5. New shapes from the default toolbar tools → JSX inserts.
      const cs = [...creates];
      creates.clear();
      for (const id of cs) {
        const shape = editor.getShape(id);
        if (!shape) continue;
        const tag = tagForNewShape(shape)!;
        const props = shapeToPatchProps(shape);
        if (!props.rotation) delete props.rotation;
        if (props.opacity === 1) delete props.opacity;
        if (tag === "text" && !String(props.text ?? "").trim()) continue;
        const parent = nearestManagedParent(editor, shape);
        if (!parent) continue;
        const res = await insertJsxChild(parent, tag, props);
        check(res);
        if (res.ok) {
          if (res.stableId) selectAfterReconcile = `${parent.file}#${res.stableId}`;
          // The JSX element (rendered by the next reconcile) replaces the provisional shape.
          editor.run(() => editor.deleteShapes([id]), { history: "ignore" });
        }
      }
    } finally {
      flushing = false;
    }
    // Something could not be expressed in source (computed prop, locked parent…):
    // snap the canvas back to what the source says.
    if (refused) reconcile("restore");
  }

  return () => {
    keyRoot.removeEventListener("keydown", onSendToBackKey);
  };
}
