/**
 * Canvas → code. Listens to *user* changes in the tldraw store (anything done
 * through tldraw's default UI: select/drag/resize/rotate, style panel, text
 * editing, toolbar tools, delete, z-order actions) and turns them into source
 * edits. Code-driven reconciles are remote changes and never reach here.
 */
import type { Editor, TLShape, TLShapeId } from "tldraw";
import {
  beginSuppressIncrementalSync,
  endSuppressIncrementalSync,
  onReconcile,
  reconcile,
} from "vite-plugin-solidraw/renderer";
import {
  deleteJsxElement,
  ensureRefOnShape,
  insertJsxChild,
  moveJsxToParent,
  patchArrowTerminal,
  patchJsx,
  reorderJsxChildren,
  resolveSceneRoot,
  unwrapJsxGroup,
  wrapJsxChildrenInGroup,
  type PatchProps,
  type SolidrawSource,
} from "./design-bridge.ts";
import { shapeToPatchProps, tagForNewShape } from "./shape-patch.ts";

export function metaFromShape(meta: Record<string, unknown> | undefined): (SolidrawSource & { key: string }) | undefined {
  if (meta?.solidrawMermaidPart === true) return undefined;
  const key = meta?.solidrawKey;
  if (typeof key !== "string" || !key) return undefined;
  const fromKey = key.includes("#") ? key.slice(key.indexOf("#") + 1) : "";
  const stableId = String(meta!.solidrawStableId ?? fromKey);
  return {
    key,
    file: String(meta!.solidrawFile ?? ""),
    line: Number(meta!.solidrawLine ?? 0),
    column: Number(meta!.solidrawColumn ?? 0),
    stableId,
  };
}

export { shapeToPatchProps };

const byIndex = (a: TLShape, b: TLShape) => (a.index < b.index ? -1 : a.index > b.index ? 1 : 0);

const GEO_JSX_PROPS = new Set([
  "x",
  "y",
  "w",
  "h",
  "rotation",
  "opacity",
  "color",
  "fill",
  "dash",
  "size",
  "font",
  "align",
  "verticalAlign",
  "labelColor",
  "url",
  "growY",
  "scale",
  "text",
  "geo",
  "isLocked",
  "richText",
]);

function isMermaidPart(meta: TLShape["meta"] | undefined) {
  return meta?.solidrawMermaidPart === true;
}

function isMermaidGroup(shape: TLShape | undefined) {
  return shape?.meta?.solidrawTag === "mermaid";
}

function filterPatchProps(shape: TLShape, changed: PatchProps): PatchProps {
  if (isMermaidPart(shape.meta)) return {};
  if (isMermaidGroup(shape)) {
    const out: PatchProps = {};
    for (const key of ["x", "y", "rotation", "opacity"] as const) {
      if (changed[key] !== undefined) out[key] = changed[key];
    }
    return out;
  }
  if (shape.type === "geo" || shape.type === "solidraw-rect") {
    const out: PatchProps = {};
    for (const [k, v] of Object.entries(changed)) if (GEO_JSX_PROPS.has(k)) out[k] = v;
    return out;
  }
  if (shape.type === "arrow") {
    const out = { ...changed };
    delete out.start;
    delete out.end;
    delete out.x;
    delete out.y;
    delete out.rotation;
    return out;
  }
  return changed;
}

function filterInsertProps(shape: TLShape, props: PatchProps): PatchProps {
  if (shape.type !== "geo" && shape.type !== "solidraw-rect") return props;
  const out: PatchProps = {};
  for (const [k, v] of Object.entries(props)) if (GEO_JSX_PROPS.has(k)) out[k] = v;
  return out;
}

function siblingKeys(editor: Editor, parentId: string, file: string): string[] {
  return editor
    .getCurrentPageShapes()
    .filter((s) => String(s.parentId) === parentId && s.meta?.solidrawKey && s.meta?.solidrawFile === file)
    .sort(byIndex)
    .map((s) => String(s.meta!.solidrawStableId));
}

function isPageParent(editor: Editor, parentId: string) {
  return String(parentId) === String(editor.getCurrentPageId());
}

/** JSX parent for a tldraw parent id (page → scene root, else nearest managed frame/group ancestor). */
function managedParentSource(
  editor: Editor,
  parentId: string,
  sceneRoot: SolidrawSource | null,
): SolidrawSource | undefined {
  if (isPageParent(editor, parentId)) return sceneRoot ?? undefined;
  const parent = editor.getShape(parentId as TLShapeId);
  return metaFromShape(parent?.meta);
}

/** Follow tldraw `parentId` to the managed JSX parent (respect page-level shapes). */
function nearestManagedParent(editor: Editor, shape: TLShape, sceneRoot: SolidrawSource | null) {
  if (isPageParent(editor, String(shape.parentId))) return sceneRoot ?? undefined;
  let pid = shape.parentId;
  while (pid && !isPageParent(editor, String(pid))) {
    const p = editor.getShape(pid);
    if (!p) break;
    const src = metaFromShape(p.meta);
    if (src) return src;
    pid = p.parentId;
  }
  return undefined;
}

/** Internal canvas edits (provisional tagging, duplicate-meta strip) must not enqueue write-back. */
let bypassCanvasSync = false;
function withoutCanvasSync(fn: () => void) {
  bypassCanvasSync = true;
  try {
    fn();
  } finally {
    bypassCanvasSync = false;
  }
}

function remoteEditorRun(editor: Editor, fn: () => void) {
  editor.store.mergeRemoteChanges(() => {
    editor.run(fn, { history: "ignore" });
  });
}

function stripDuplicateMeta(editor: Editor, shape: TLShape) {
  const key = shape.meta?.solidrawKey;
  if (typeof key !== "string" || !key) return false;
  const clash = editor.getCurrentPageShapes().some((s) => s.id !== shape.id && s.meta?.solidrawKey === key);
  if (!clash) return false;
  withoutCanvasSync(() => {
    editor.run(() => {
      editor.updateShape({ id: shape.id, type: shape.type, meta: {} });
    }, { history: "ignore" });
  });
  return true;
}

let clearOrderSnapshotHook: (() => void) | null = null;

/** Drop stale z-order snapshots when the scene source file changes (HMR). */
export function clearCanvasOrderSnapshot() {
  clearOrderSnapshotHook?.();
}

let activeEntryFile: string | null = null;

export function setCanvasSyncEntryFile(entryFile: string | null) {
  activeEntryFile = entryFile?.replace(/^\//, "") ?? null;
}

export function wireCanvasToCode(editor: Editor, entryFile: string | null) {
  setCanvasSyncEntryFile(entryFile);
  let sceneRoot: SolidrawSource | null = null;
  const refreshSceneRoot = async () => {
    const relFile = activeEntryFile;
    if (!relFile) {
      sceneRoot = null;
      return;
    }
    const rel = relFile.replace(/^\//, "");
    const r = await resolveSceneRoot(rel);
    if (r.ok && r.line != null && r.column != null) {
      sceneRoot = { file: rel, line: r.line, column: r.column, stableId: r.stableId ?? "__root__" };
    }
  };
  void refreshSceneRoot();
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
  /** Provisional tldraw shapes to remove once the JSX-driven shape exists (avoids flash/disappear on HMR lag). */
  const PROVISIONAL_MAX_MS = 8000;
  const pendingProvisionalDelete = new Map<TLShapeId, { expectKey: string; since: number }>();
  (globalThis as typeof globalThis & { __solidrawPendingProvisionals?: () => number }).__solidrawPendingProvisionals =
    () => pendingProvisionalDelete.size;
  let provisionalSweepTimer: ReturnType<typeof setInterval> | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let flushing = false;
  let groupWrapInProgress = false;

  const syncFlushing = () => flushing;
  const syncFlushScheduled = () => timer !== null;
  (globalThis as typeof globalThis & { __solidrawCanvasSyncFlushing?: () => boolean }).__solidrawCanvasSyncFlushing =
    syncFlushing;
  (globalThis as typeof globalThis & { __solidrawCanvasSyncFlushScheduled?: () => boolean }).__solidrawCanvasSyncFlushScheduled =
    syncFlushScheduled;
  (globalThis as typeof globalThis & { __solidrawGroupWrapBusy?: () => boolean }).__solidrawGroupWrapBusy =
    () => groupWrapInProgress || groupWraps.size > 0;

  const normFile = (f: string) => f.replace(/^\/+/, "");
  const markCanvasWrite = (file: string) => {
    (
      globalThis as typeof globalThis & { __solidrawLastCanvasWrite?: { file: string; ts: number } }
    ).__solidrawLastCanvasWrite = { file: normFile(file), ts: Date.now() };
  };
  (
    globalThis as typeof globalThis & { __solidrawShouldSkipChildStructuralRefresh?: (f: string) => boolean }
  ).__solidrawShouldSkipChildStructuralRefresh = (file) => {
    const w = (globalThis as typeof globalThis & { __solidrawLastCanvasWrite?: { file: string; ts: number } })
      .__solidrawLastCanvasWrite;
    if (!w) return false;
    return normFile(file) === w.file && Date.now() - w.ts < 2500;
  };

  const stopProvisionalSweepIfEmpty = () => {
    if (pendingProvisionalDelete.size === 0 && provisionalSweepTimer) {
      clearInterval(provisionalSweepTimer);
      provisionalSweepTimer = null;
    }
  };

  const flushPendingProvisionalDeletes = () => {
    if (!pendingProvisionalDelete.size) return;
    for (const [provId, { expectKey }] of [...pendingProvisionalDelete.entries()]) {
      const prov = editor.getShape(provId);
      if (prov?.meta?.solidrawKey === expectKey) {
        pendingProvisionalDelete.delete(provId);
        continue;
      }
      const managed = editor.getCurrentPageShapes().find((s) => s.meta?.solidrawKey === expectKey);
      if (!managed || managed.id === provId) continue;
      const pendingMatches = editor
        .getCurrentPageShapes()
        .filter(
          (s) =>
            s.id !== managed.id &&
            (s.id === provId || s.meta?.solidrawPendingKey === expectKey),
        )
        .map((s) => s.id);
      withoutCanvasSync(() => {
        editor.run(() => {
          editor.deleteShapes(pendingMatches.length ? pendingMatches : [provId]);
        }, { history: "ignore" });
      });
      pendingProvisionalDelete.delete(provId);
    }
    stopProvisionalSweepIfEmpty();
  };

  const ensureProvisionalSweep = () => {
    if (provisionalSweepTimer) return;
    provisionalSweepTimer = setInterval(() => {
      flushPendingProvisionalDeletes();
      const now = Date.now();
      for (const [provId, entry] of [...pendingProvisionalDelete.entries()]) {
        if (now - entry.since < PROVISIONAL_MAX_MS) continue;
        void refreshSceneRoot().then(() => {
          (globalThis as typeof globalThis & { __solidrawRefreshScene?: () => void }).__solidrawRefreshScene?.();
          flushPendingProvisionalDeletes();
          if (!pendingProvisionalDelete.has(provId)) return;
          const managed = editor.getCurrentPageShapes().find((s) => s.meta?.solidrawKey === entry.expectKey);
          withoutCanvasSync(() => {
            editor.run(() => editor.deleteShapes([provId]), { history: "ignore" });
          });
          pendingProvisionalDelete.delete(provId);
          stopProvisionalSweepIfEmpty();
        });
      }
    }, 400);
  };

  const promoteProvisionalToManagedMeta = (
    provId: TLShapeId,
    shape: TLShape,
    parent: SolidrawSource,
    tag: string,
    res: { stableId?: string; line?: number | null; column?: number | null },
  ) => {
    if (!res.stableId) return;
    const expectKey = `${parent.file}#${res.stableId}`;
    withoutCanvasSync(() => {
      editor.run(() => {
        editor.updateShape({
          id: provId,
          type: shape.type,
          meta: {
            ...(editor.getShape(provId)?.meta ?? {}),
            solidrawKey: expectKey,
            solidrawFile: parent.file,
            solidrawLine: res.line ?? 0,
            solidrawColumn: res.column ?? 0,
            solidrawStableId: res.stableId,
            solidrawTag: tag,
          },
        });
      }, { history: "ignore" });
    });
    pendingProvisionalDelete.delete(provId);
    selectAfterReconcile = expectKey;
  };

  const queueProvisionalDelete = (provId: TLShapeId, expectKey: string) => {
    pendingProvisionalDelete.set(provId, { expectKey, since: Date.now() });
    const prov = editor.getShape(provId);
    if (prov) {
      withoutCanvasSync(() => {
        editor.run(() => {
          editor.updateShape({
            id: provId,
            type: prov.type,
            meta: { ...prov.meta, solidrawPendingKey: expectKey },
          });
        }, { history: "ignore" });
      });
    }
    ensureProvisionalSweep();
    flushPendingProvisionalDeletes();
    if (pendingProvisionalDelete.has(provId)) schedule(120);
  };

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
    const psrc = managedParentSource(editor, parentId, sceneRoot);
    const file = psrc?.file ?? String(editor.getShape(parentId as TLShapeId)?.meta?.solidrawFile ?? "");
    orderSnapshot.set(parentId, siblingKeys(editor, parentId, file).join("|"));
  };
  const isUserEdit = (source: string) => source !== "remote";

  onReconcile((_stats, reason) => {
    if (reason === "mount" || reason === "fallback") {
      orderSnapshot.clear();
      void refreshSceneRoot();
    }
    flushPendingProvisionalDeletes();
    if (selectAfterReconcile) {
      const target = editor.getCurrentPageShapes().find((s) => s.meta?.solidrawKey === selectAfterReconcile);
      if (target) {
        editor.select(target.id);
        selectAfterReconcile = null;
      }
    }
  });

  const deletingMermaid = new Set<TLShapeId>();

  editor.sideEffects.registerBeforeChangeHandler("instance_page_state", (prev, next, source) => {
    if (bypassCanvasSync || !isUserEdit(source)) return next;
    const ids = next.selectedShapeIds;
    if (!ids?.length) return next;
    const kept: TLShapeId[] = [];
    const groups: TLShapeId[] = [];
    let changed = false;
    for (const id of ids) {
      const shape = editor.getShape(id);
      if (!shape || !isMermaidPart(shape.meta)) {
        kept.push(id);
        continue;
      }
      changed = true;
      let cursor = editor.getShape(shape.parentId);
      while (cursor && !isMermaidGroup(cursor)) {
        if (String(cursor.parentId) === String(editor.getCurrentPageId())) break;
        cursor = editor.getShape(cursor.parentId);
      }
      if (cursor && isMermaidGroup(cursor)) groups.push(cursor.id);
    }
    if (!changed) return next;
    const selectedShapeIds = [...kept, ...groups.filter((id, i) => groups.indexOf(id) === i && !kept.includes(id))];
    return { ...next, selectedShapeIds };
  });

  editor.sideEffects.registerBeforeChangeHandler("shape", (prev, next, source) => {
    if (bypassCanvasSync || !isUserEdit(source)) return next;
    if (isMermaidPart(next.meta)) return prev;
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
    if (bypassCanvasSync || !isUserEdit(source)) return;
    const src = metaFromShape(next.meta);
    if (src && prev.parentId !== next.parentId) {
      const newParent = editor.getShape(next.parentId);
      if (newParent?.type === "group" && !metaFromShape(newParent.meta)) {
        groupWraps.add(newParent.id);
      }
      schedule(0);
    }
    if (src && prev.index !== next.index) {
      if (!orderSnapshot.has(String(prev.parentId))) snapshotOrder(String(prev.parentId));
      reorderParents.add(String(next.parentId));
      schedule(0);
    }
  });

  editor.sideEffects.registerAfterCreateHandler("shape", (shape, source) => {
    if (bypassCanvasSync || !isUserEdit(source)) return;
    if (stripDuplicateMeta(editor, shape)) {
      creates.add(shape.id);
      schedule();
      return;
    }
    if (shape.type === "group" && !metaFromShape(shape.meta)) {
      groupWraps.add(shape.id);
      schedule(150);
      return;
    }
    if (metaFromShape(shape.meta) || !tagForNewShape(shape)) return;
    creates.add(shape.id);
    schedule();
  });

  editor.sideEffects.registerBeforeDeleteHandler("shape", (shape, source) => {
    if (bypassCanvasSync || !isUserEdit(source)) return;
    if (creates.delete(shape.id)) return;
    if (isMermaidPart(shape.meta)) {
      const parent = editor.getShape(shape.parentId);
      if (parent && (deletingMermaid.has(parent.id) || editor.getSelectedShapeIds().includes(parent.id))) return;
      let cursor = parent;
      while (cursor) {
        if (isMermaidGroup(cursor) && (deletingMermaid.has(cursor.id) || editor.getSelectedShapeIds().includes(cursor.id))) return;
        if (String(cursor.parentId) === String(editor.getCurrentPageId())) break;
        cursor = editor.getShape(cursor.parentId);
      }
      return false;
    }
    const src = metaFromShape(shape.meta);
    if (isMermaidGroup(shape) && src) {
      deletingMermaid.add(shape.id);
      queueMicrotask(() => deletingMermaid.delete(shape.id));
      if (src.stableId) {
        deletes.set(shape.id, src);
        patches.delete(shape.id);
        schedule(0);
      }
      return;
    }
    if (shape.type === "group" && src) {
      pendingUnwrap.set(shape.id, src);
      patches.delete(shape.id);
      schedule(0);
      return;
    }
    if (src?.stableId) {
      deletes.set(shape.id, src);
      patches.delete(shape.id);
      schedule(0);
    }
  });

  const scheduleArrowBindingFlush = () => schedule(150);
  const mermaidGroupSelected = (shapeId: TLShapeId) => {
    let cursor = editor.getShape(shapeId);
    while (cursor) {
      if (isMermaidGroup(cursor) && (deletingMermaid.has(cursor.id) || editor.getSelectedShapeIds().includes(cursor.id))) return true;
      if (String(cursor.parentId) === String(editor.getCurrentPageId())) break;
      cursor = editor.getShape(cursor.parentId);
    }
    return false;
  };
  editor.sideEffects.registerAfterCreateHandler("binding", (binding, source) => {
    if (!isUserEdit(source) || binding.type !== "arrow") return;
    const arrow = editor.getShape(binding.fromId);
    if (isMermaidPart(arrow?.meta)) return;
    bindingDirty.add(binding.fromId);
    scheduleArrowBindingFlush();
  });
  editor.sideEffects.registerBeforeDeleteHandler("binding", (binding, source) => {
    if (!isUserEdit(source) || binding.type !== "arrow") return;
    const arrow = editor.getShape(binding.fromId);
    if (arrow && isMermaidPart(arrow.meta)) {
      if (!mermaidGroupSelected(arrow.id)) return false;
      return;
    }
    bindingDirty.add(binding.fromId);
    scheduleArrowBindingFlush();
  });
  editor.sideEffects.registerBeforeChangeHandler("binding", (prev, next, source) => {
    if (!isUserEdit(source) || next.type !== "arrow") return next;
    const arrow = editor.getShape(next.fromId);
    if (isMermaidPart(arrow?.meta)) return prev;
    bindingDirty.add(next.fromId);
    scheduleArrowBindingFlush();
    return next;
  });

  editor.sideEffects.registerAfterChangeHandler("shape", (prev, next, source) => {
    if (!isUserEdit(source) || next.type !== "arrow") return;
    const src = metaFromShape(next.meta);
    if (!src) return;
    const p0 = prev.props as { start?: unknown; end?: unknown };
    const p1 = next.props as { start?: unknown; end?: unknown };
    if (p0.start !== p1.start || p0.end !== p1.end) {
      bindingDirty.add(next.id);
      scheduleArrowBindingFlush();
    }
  });

  editor.on("event", (info) => {
    if (info.name === "pointer_up" || info.name === "key_up") schedule(0);
  });

  async function flush() {
    flushing = true;
    let insertedProvisionalThisFlush = false;
    await refreshSceneRoot();
    let refused = false;
    let structuralApplied = false;
    const check = (r: { ok: boolean; error?: string }) => {
      if (r.ok) structuralApplied = true;
      else {
        refused = true;
        console.warn("[solidraw] source edit refused:", r.error);
      }
    };
    try {
      const uw = [...pendingUnwrap.entries()];
      pendingUnwrap.clear();
      for (const [, src] of uw) {
        const r = await unwrapJsxGroup(src);
        check(r);
        if (r.ok) markCanvasWrite(src.file);
      }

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
            if (typeof v === "string" && v.startsWith("{")) {
              const stale = editor
                .getBindingsFromShape(arrowId, "arrow")
                .filter((b) => (b.props as { terminal?: string }).terminal === term);
              if (stale.length) editor.deleteBindings(stale);
            }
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

      const ms = [...reparents.entries()];
      reparents.clear();
      const reparentedThisFlush = new Set<TLShapeId>();
      for (const [id, { source, originalParent }] of ms) {
        if (skipReparent.has(id)) continue;
        const shape = editor.getShape(id);
        if (!shape || String(shape.parentId) === originalParent) continue;
        const parentShape = editor.getShape(shape.parentId);
        if (parentShape?.type === "group" && !metaFromShape(parentShape.meta)) continue;
        const parentSrc = managedParentSource(editor, String(shape.parentId), sceneRoot);
        if (parentSrc) {
          const mr = await moveJsxToParent(source, parentSrc);
          check(mr);
          if (mr.ok) markCanvasWrite(source.file);
          reparentedThisFlush.add(id);
        } else refused = true;
      }

      const bd = [...bindingDirty];
      bindingDirty.clear();
      await flushArrowBindings(bd);

      const ps = [...patches.entries()];
      patches.clear();
      for (const [id, { source, original }] of ps) {
        const shape = editor.getShape(id);
        if (!shape) continue;
        const now = shapeToPatchProps(shape, editor);
        const changed: PatchProps = {};
        for (const [k, v] of Object.entries(now)) if (original[k] !== v) changed[k] = v;
        const filtered = filterPatchProps(shape, changed);
        if (Object.keys(filtered).length) {
          const r = await patchJsx(source, filtered);
          check(r);
          if (r.ok) markCanvasWrite(source.file);
        }
      }

      const ds = [...deletes.values()];
      deletes.clear();
      for (const src of ds) {
        const r = await deleteJsxElement(src);
        check(r);
        if (r.ok) markCanvasWrite(src.file);
      }

      const rs = [...reorderParents];
      reorderParents.clear();
      for (const parentId of rs) {
        const psrc = managedParentSource(editor, parentId, sceneRoot);
        if (!psrc) continue;
        const keys = siblingKeys(editor, parentId, psrc.file);
        if (keys.join("|") === orderSnapshot.get(parentId) || keys.length < 2) continue;
        const r = await reorderJsxChildren(psrc, keys);
        check(r);
        if (r.ok) markCanvasWrite(psrc.file);
      }
      orderSnapshot.clear();

      const cs = [...creates];
      creates.clear();
      for (const id of cs) {
        const shape = editor.getShape(id);
        if (!shape) continue;
        const tag = tagForNewShape(shape)!;
        let props = shapeToPatchProps(shape, editor);
        props = filterInsertProps(shape, props);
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
        const parent = nearestManagedParent(editor, shape, sceneRoot);
        if (!parent) {
          refused = true;
          console.warn("[solidraw] insert skipped: no managed parent for new", tag, shape.id);
          continue;
        }
        const res = await insertJsxChild(parent, tag, props);
        check(res);
        if (res.ok && res.written !== false) {
          markCanvasWrite(parent.file);
          if (tag === "arrow" && res.line != null && res.column != null && res.stableId) {
            await flushArrowBindings([{ id, source: { file: parent.file, line: res.line, column: res.column, stableId: res.stableId } }]);
          }
          if (res.stableId) {
            const expectKey = `${parent.file}#${res.stableId}`;
            queueProvisionalDelete(id, expectKey);
            promoteProvisionalToManagedMeta(id, shape, parent, tag, res);
            insertedProvisionalThisFlush = true;
          }
        } else {
          withoutCanvasSync(() => {
            editor.run(() => editor.deleteShapes([id]), { history: "ignore" });
          });
          pendingProvisionalDelete.delete(id);
        }
      }
      skipReparent.clear();

      const gw = new Set([...groupWraps]);
      groupWraps.clear();
      for (const s of editor.getCurrentPageShapes()) {
        if (s.type === "group" && !metaFromShape(s.meta)) gw.add(s.id);
      }
      if (gw.size) groupWrapInProgress = true;
      for (const gid of gw) {
        const group = editor.getShape(gid);
        if (!group || group.type !== "group") continue;
        let childShapes = editor
          .getCurrentPageShapes()
          .filter((s) => String(s.parentId) === String(group.id))
          .sort(byIndex);
        let managed = childShapes.filter((s) => metaFromShape(s.meta));
        for (let attempt = 0; attempt < 40 && managed.length < 2; attempt++) {
          await new Promise((r) => setTimeout(r, 50));
          childShapes = editor
            .getCurrentPageShapes()
            .filter((s) => String(s.parentId) === String(group.id))
            .sort(byIndex);
          managed = childShapes.filter((s) => metaFromShape(s.meta));
        }
        if (managed.length < 2) {
          groupWraps.add(gid);
          schedule(120);
          continue;
        }
        let parentSrc = nearestManagedParent(editor, managed[0]!, sceneRoot);
        const childFile = String(managed[0]?.meta?.solidrawFile ?? "").replace(/^\/+/, "");
        if (
          childFile &&
          (!parentSrc || parentSrc.file.replace(/^\/+/, "") !== childFile) &&
          managed.every((s) => String(s.meta?.solidrawFile ?? "").replace(/^\/+/, "") === childFile)
        ) {
          const r = await resolveSceneRoot(childFile);
          if (r.ok && r.line != null && r.column != null) {
            const childSid = String(managed[0]?.meta?.solidrawStableId ?? "");
            const parentSid = childSid.includes(".")
              ? childSid.replace(/\.[^.]+$/, "")
              : (r.stableId ?? "__root__");
            parentSrc = {
              key: `${childFile}#${parentSid}`,
              file: childFile,
              line: r.line,
              column: r.column,
              stableId: parentSid,
            };
          }
        }
        if (!parentSrc) {
          groupWraps.add(gid);
          schedule(120);
          continue;
        }
        const orderedKeys = managed
          .map((s) => String(s.meta!.solidrawStableId))
          .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
        const gp = shapeToPatchProps(group, editor);
        const groupProps: PatchProps = { x: gp.x as number, y: gp.y as number };
        if (gp.rotation) groupProps.rotation = gp.rotation as number;
        if (gp.opacity != null && gp.opacity !== 1) groupProps.opacity = gp.opacity as number;
        beginSuppressIncrementalSync();
        try {
          const wrapRes = await wrapJsxChildrenInGroup(parentSrc, orderedKeys, groupProps);
          if (wrapRes.ok) markCanvasWrite(parentSrc.file);
          if (!wrapRes.ok) {
            groupWraps.add(gid);
            schedule(120);
            console.warn("[solidraw] group wrap retry:", wrapRes.error);
            continue;
          }
          check(wrapRes);
          for (const c of managed) skipReparent.add(c.id);
          withoutCanvasSync(() => {
            editor.run(() => editor.deleteShapes([gid]), { history: "ignore" });
          });
          (globalThis as typeof globalThis & { __solidrawRefreshScene?: () => void }).__solidrawRefreshScene?.();
        } finally {
          endSuppressIncrementalSync();
        }
      }
      groupWrapInProgress = false;
    } finally {
      flushing = false;
    }
    const remountEntryForPendingProvisionals = () => {
      if (!pendingProvisionalDelete.size) return;
      beginSuppressIncrementalSync();
      try {
        (globalThis as typeof globalThis & { __solidrawRefreshScene?: () => void }).__solidrawRefreshScene?.();
      } finally {
        endSuppressIncrementalSync();
      }
      flushPendingProvisionalDeletes();
    };
    if (insertedProvisionalThisFlush && pendingProvisionalDelete.size > 0) {
      await new Promise((r) => setTimeout(r, 150));
      remountEntryForPendingProvisionals();
    }
    if (pendingProvisionalDelete.size > 0) schedule(150);
    if (refused && !structuralApplied && groupWraps.size === 0) reconcile("restore");
    else if (groupWraps.size > 0) schedule(120);
  }
}
