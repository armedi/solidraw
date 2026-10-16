/**
 * Canvas → code. Listens to *user* changes in the tldraw store (anything done
 * through tldraw's default UI: select/drag/resize/rotate, style panel, text
 * editing, toolbar tools, delete, z-order actions) and turns them into source
 * edits. Code-driven reconciles are remote changes and never reach here.
 */
import type { Editor, TLShape, TLShapeId } from "tldraw";
import { onReconcile, reconcile } from "vite-plugin-solidraw/renderer";
import {
  deleteJsxElement,
  ensureRefOnShape,
  insertJsxChild,
  moveJsxToParent,
  patchArrowTerminal,
  patchJsx,
  reorderJsxChildren,
  type PatchProps,
  type SolidrawSource,
} from "./design-bridge.ts";
import { shapeToPatchProps, tagForNewShape } from "./shape-patch.ts";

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

export { shapeToPatchProps };

const byIndex = (a: TLShape, b: TLShape) => (a.index < b.index ? -1 : a.index > b.index ? 1 : 0);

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
  const root = editor.getCurrentPageShapes().find((s) => s.meta?.solidrawTag === "frame" && s.parentId === editor.getCurrentPageId());
  return metaFromShape(root?.meta);
}

function stripDuplicateMeta(editor: Editor, shape: TLShape) {
  const key = shape.meta?.solidrawKey;
  if (typeof key !== "string" || !key) return false;
  const clash = editor.getCurrentPageShapes().some((s) => s.id !== shape.id && s.meta?.solidrawKey === key);
  if (!clash) return false;
  editor.updateShape({ id: shape.id, type: shape.type, meta: {} });
  return true;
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
  const bindingDirty = new Set<TLShapeId>();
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
    if (src && !patches.has(next.id)) patches.set(next.id, { source: src, original: shapeToPatchProps(prev, editor) });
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
    if (source !== "user") return;
    if (stripDuplicateMeta(editor, shape)) {
      creates.add(shape.id);
      schedule();
      return;
    }
    if (metaFromShape(shape.meta) || !tagForNewShape(shape)) return;
    creates.add(shape.id);
    schedule();
  });

  editor.sideEffects.registerBeforeDeleteHandler("shape", (shape, source) => {
    if (source !== "user") return;
    if (creates.delete(shape.id)) return;
    const src = metaFromShape(shape.meta);
    if (src) {
      deletes.set(shape.id, src);
      patches.delete(shape.id);
      schedule(0);
    }
  });

  editor.sideEffects.registerAfterCreateHandler("binding", (binding, source) => {
    if (source !== "user" || binding.type !== "arrow") return;
    bindingDirty.add(binding.fromId);
    schedule();
  });
  editor.sideEffects.registerBeforeDeleteHandler("binding", (binding, source) => {
    if (source !== "user" || binding.type !== "arrow") return;
    bindingDirty.add(binding.fromId);
    schedule();
  });
  editor.sideEffects.registerBeforeChangeHandler("binding", (_prev, next, source) => {
    if (source !== "user" || next.type !== "arrow") return next;
    bindingDirty.add(next.fromId);
    schedule();
    return next;
  });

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
      const ps = [...patches.entries()];
      patches.clear();
      for (const [id, { source, original }] of ps) {
        const shape = editor.getShape(id);
        if (!shape) continue;
        const now = shapeToPatchProps(shape, editor);
        const changed: PatchProps = {};
        for (const [k, v] of Object.entries(now)) if (original[k] !== v) changed[k] = v;
        if (Object.keys(changed).length) check(await patchJsx(source, changed));
      }

      const bd = [...bindingDirty];
      bindingDirty.clear();
      for (const arrowId of bd) {
        const shape = editor.getShape(arrowId);
        const src = metaFromShape(shape?.meta);
        if (!shape || !src || shape.type !== "arrow") continue;
        const now = shapeToPatchProps(shape, editor);
        for (const term of ["start", "end"] as const) {
          const v = now[term];
          if (v == null) continue;
          if (typeof v === "string" && v.startsWith("@needref:")) {
            const targetKey = v.slice(9);
            const target = editor.getCurrentPageShapes().find((s) => s.meta?.solidrawKey === targetKey);
            const tsrc = metaFromShape(target?.meta);
            if (tsrc) {
              const refRes = await ensureRefOnShape(tsrc);
              check(refRes);
              if (refRes.ok && refRes.refName) {
                check(await patchArrowTerminal(src, term, `@ref:${refRes.refName}`));
              }
            }
          } else {
            check(await patchArrowTerminal(src, term, String(v)));
          }
        }
      }

      const ds = [...deletes.values()];
      deletes.clear();
      for (const src of ds) check(await deleteJsxElement(src));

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

      const ms = [...reparents.entries()];
      reparents.clear();
      for (const [id, { source, originalParent }] of ms) {
        const shape = editor.getShape(id);
        if (!shape || String(shape.parentId) === originalParent) continue;
        const parentSrc = metaFromShape(editor.getShape(shape.parentId)?.meta);
        if (parentSrc) check(await moveJsxToParent(source, parentSrc));
        else refused = true;
      }

      const cs = [...creates];
      creates.clear();
      for (const id of cs) {
        const shape = editor.getShape(id);
        if (!shape) continue;
        const tag = tagForNewShape(shape)!;
        const props = shapeToPatchProps(shape, editor);
        if (!props.rotation) delete props.rotation;
        if (props.opacity === 1) delete props.opacity;
        if (tag === "text" && !String(props.text ?? "").trim()) continue;
        const parent = nearestManagedParent(editor, shape);
        if (!parent) continue;
        const res = await insertJsxChild(parent, tag, props);
        check(res);
        if (res.ok) {
          if (res.stableId) selectAfterReconcile = `${parent.file}#${res.stableId}`;
          editor.run(() => editor.deleteShapes([id]), { history: "ignore" });
        }
      }
    } finally {
      flushing = false;
    }
    if (refused) reconcile("restore");
  }
}
