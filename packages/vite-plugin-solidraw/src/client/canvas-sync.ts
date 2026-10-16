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
  unwrapJsxGroup,
  wrapJsxChildrenInGroup,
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
  const groupWraps = new Set<TLShapeId>();
  const skipReparent = new Set<TLShapeId>();
  const pendingUnwrap = new Map<TLShapeId, SolidrawSource>();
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
  const isUserEdit = (source: string) => source !== "remote";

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
    if (!isUserEdit(source)) return next;
    const src = metaFromShape(next.meta);
    if (src && !patches.has(next.id)) patches.set(next.id, { source: src, original: shapeToPatchProps(prev, editor) });
    if (src && prev.parentId !== next.parentId && !reparents.has(next.id)) {
      reparents.set(next.id, { source: src, originalParent: String(prev.parentId) });
      const newParent = editor.getShape(next.parentId);
      if (newParent?.type === "group" && !metaFromShape(newParent.meta)) {
        groupWraps.add(newParent.id);
      }
    }
    if (src && prev.index !== next.index) {
      if (!orderSnapshot.has(String(prev.parentId))) snapshotOrder(String(prev.parentId));
      reorderParents.add(String(next.parentId));
    }
    schedule();
    return next;
  });

  editor.sideEffects.registerAfterChangeHandler("shape", (prev, next, source) => {
    if (!isUserEdit(source)) return;
    const src = metaFromShape(next.meta);
    if (src && prev.index !== next.index) {
      if (!orderSnapshot.has(String(prev.parentId))) snapshotOrder(String(prev.parentId));
      reorderParents.add(String(next.parentId));
      schedule(0);
    }
  });

  editor.sideEffects.registerAfterCreateHandler("shape", (shape, source) => {
    if (!isUserEdit(source)) return;
    if (stripDuplicateMeta(editor, shape)) {
      creates.add(shape.id);
      schedule();
      return;
    }
    if (shape.type === "group" && !metaFromShape(shape.meta)) {
      groupWraps.add(shape.id);
      schedule();
      return;
    }
    if (metaFromShape(shape.meta) || !tagForNewShape(shape)) return;
    creates.add(shape.id);
    schedule();
  });

  editor.sideEffects.registerBeforeDeleteHandler("shape", (shape, source) => {
    if (!isUserEdit(source)) return;
    if (creates.delete(shape.id)) return;
    const src = metaFromShape(shape.meta);
    if (shape.type === "group" && src) {
      pendingUnwrap.set(shape.id, src);
      patches.delete(shape.id);
      schedule(0);
      return;
    }
    if (src) {
      deletes.set(shape.id, src);
      patches.delete(shape.id);
      schedule(0);
    }
  });

  editor.sideEffects.registerAfterCreateHandler("binding", (binding, source) => {
    if (!isUserEdit(source) || binding.type !== "arrow") return;
    bindingDirty.add(binding.fromId);
    schedule();
  });
  editor.sideEffects.registerBeforeDeleteHandler("binding", (binding, source) => {
    if (!isUserEdit(source) || binding.type !== "arrow") return;
    bindingDirty.add(binding.fromId);
    schedule();
  });
  editor.sideEffects.registerBeforeChangeHandler("binding", (_prev, next, source) => {
    if (!isUserEdit(source) || next.type !== "arrow") return next;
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
      const uw = [...pendingUnwrap.entries()];
      pendingUnwrap.clear();
      for (const [, src] of uw) check(await unwrapJsxGroup(src));

      const flushArrowBindings = async (entries: Iterable<TLShapeId | { id: TLShapeId; source: SolidrawSource }>) => {
        for (const entry of entries) {
          const arrowId = typeof entry === "string" ? entry : entry.id;
          const srcOverride = typeof entry === "string" ? undefined : entry.source;
          const shape = editor.getShape(arrowId);
          const src = srcOverride ?? metaFromShape(shape?.meta);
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
      };

      const ps = [...patches.entries()];
      patches.clear();
      for (const [id, { source, original }] of ps) {
        const shape = editor.getShape(id);
        if (!shape) continue;
        const now = shapeToPatchProps(shape, editor);
        const changed: PatchProps = {};
        for (const [k, v] of Object.entries(now)) if (original[k] !== v) changed[k] = v;
        if (shape.type === "arrow") {
          delete changed.start;
          delete changed.end;
        }
        if (Object.keys(changed).length) check(await patchJsx(source, changed));
      }

      const bd = [...bindingDirty];
      bindingDirty.clear();
      await flushArrowBindings(bd);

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
        if (skipReparent.has(id)) continue;
        const shape = editor.getShape(id);
        if (!shape || String(shape.parentId) === originalParent) continue;
        const parentShape = editor.getShape(shape.parentId);
        if (parentShape?.type === "group" && !metaFromShape(parentShape.meta)) continue;
        const parentSrc = metaFromShape(parentShape?.meta);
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
        if (tag === "arrow") {
          delete props.start;
          delete props.end;
          for (const k of Object.keys(props)) {
            if (["x", "y", "color", "kind", "arrowheadStart", "arrowheadEnd", "bend", "text", "scale"].includes(k)) continue;
            delete props[k];
          }
        }
        const parent = nearestManagedParent(editor, shape);
        if (!parent) continue;
        const res = await insertJsxChild(parent, tag, props);
        check(res);
        if (res.ok) {
          if (tag === "arrow" && res.line != null && res.column != null && res.stableId) {
            await flushArrowBindings([{ id, source: { file: parent.file, line: res.line, column: res.column, stableId: res.stableId } }]);
          }
          if (res.stableId) selectAfterReconcile = `${parent.file}#${res.stableId}`;
          editor.run(() => editor.deleteShapes([id]), { history: "ignore" });
        }
      }
      skipReparent.clear();

      const gw = new Set([...groupWraps]);
      groupWraps.clear();
      for (const s of editor.getCurrentPageShapes()) {
        if (s.type === "group" && !metaFromShape(s.meta)) gw.add(s.id);
      }
      for (const gid of gw) {
        const group = editor.getShape(gid);
        if (!group || group.type !== "group") continue;
        const childShapes = editor
          .getCurrentPageShapes()
          .filter((s) => String(s.parentId) === String(group.id))
          .sort(byIndex);
        const managed = childShapes.filter((s) => metaFromShape(s.meta));
        if (managed.length < 2) {
          groupWraps.add(gid);
          schedule(120);
          continue;
        }
        const parentSrc = nearestManagedParent(editor, managed[0]!);
        if (!parentSrc) {
          groupWraps.add(gid);
          schedule(120);
          continue;
        }
        const orderedKeys = managed.map((s) => String(s.meta!.solidrawStableId));
        const gp = shapeToPatchProps(group, editor);
        const groupProps: PatchProps = { x: gp.x as number, y: gp.y as number };
        if (gp.rotation) groupProps.rotation = gp.rotation as number;
        if (gp.opacity != null && gp.opacity !== 1) groupProps.opacity = gp.opacity as number;
        const wrapRes = await wrapJsxChildrenInGroup(parentSrc, orderedKeys, groupProps);
        if (!wrapRes.ok) {
          groupWraps.add(gid);
          schedule(120);
          console.warn("[solidraw] group wrap retry:", wrapRes.error);
          continue;
        }
        check(wrapRes);
        for (const c of managed) skipReparent.add(c.id);
        editor.run(() => editor.deleteShapes([gid]), { history: "ignore" });
      }
    } finally {
      flushing = false;
    }
    if (refused && groupWraps.size === 0) reconcile("restore");
    else if (groupWraps.size > 0) schedule(120);
  }
}
