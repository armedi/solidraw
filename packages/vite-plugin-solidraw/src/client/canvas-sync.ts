/**
 * Canvas → code. Listens to *user* changes in the tldraw store (anything done
 * through tldraw's default UI: select/drag/resize/rotate, style panel, text
 * editing, toolbar tools, delete, z-order actions) and turns them into source
 * edits. Code-driven reconciles are remote changes and never reach here.
 */
import type { Editor, TLShape, TLShapeId } from "tldraw";
import {
  adoptShapeSource,
  isApplyingScene,
  onReconcile,
  reconcile,
} from "vite-plugin-solidraw/renderer";
import {
  resolveSceneRoot,
  type PatchProps,
  type SolidrawSource,
} from "./design-bridge.ts";
import { shapeToPatchProps, tagForNewShape } from "./shape-patch.ts";
import { CanvasBatch, CanvasBatchWriter, sourceOf } from "./canvas-batch.ts";

export { sourceOf };

/** sessionStorage hand-over of a refusal that had to reload the page. */
export const SOURCE_EDIT_REFUSED_KEY = "solidraw:source-edit-refused";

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

function filterPatchProps(shape: TLShape, changed: PatchProps, editor: Editor): PatchProps {
  if (shape.type === "solidraw-mermaid") {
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
    if (editor.getBindingsFromShape(shape.id, "arrow").length) {
      delete out.x;
      delete out.y;
      delete out.rotation;
    }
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
/**
 * The JSX parent that "the page" means for an element of `file`: the entry's
 * scene root for the entry file; for a child component, its own root, but only
 * when that component renders at page level (one of its elements has no layout
 * ancestor). A component rendered inside a frame has no page-level parent.
 */
function pageParentSource(editor: Editor, file: string, sceneRoot: SolidrawSource | null): SolidrawSource | undefined {
  if (sceneRoot && sceneRoot.file === file) return sceneRoot;
  for (const shape of editor.getCurrentPageShapes()) {
    const s = sourceOf(shape);
    if (s?.file === file && s.parentKey === null) {
      return { key: `${file}#__root__`, file, line: 0, column: 0, stableId: "__root__", tag: "__root__", revision: s.revision };
    }
  }
  return undefined;
}

function managedParentSource(
  editor: Editor,
  parentId: string,
  sceneRoot: SolidrawSource | null,
  file = sceneRoot?.file,
): SolidrawSource | undefined {
  if (isPageParent(editor, parentId)) return file ? pageParentSource(editor, file, sceneRoot) : undefined;
  const parent = editor.getShape(parentId as TLShapeId);
  return sourceOf(parent);
}

/** Follow tldraw `parentId` to the managed JSX parent (respect page-level shapes). */
function nearestManagedParent(editor: Editor, shape: TLShape, sceneRoot: SolidrawSource | null) {
  if (isPageParent(editor, String(shape.parentId))) return sceneRoot ?? undefined;
  let pid = shape.parentId;
  while (pid && !isPageParent(editor, String(pid))) {
    const p = editor.getShape(pid);
    if (!p) break;
    const src = sourceOf(p);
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

let clearOrderSnapshotHook: (() => void) | null = null;

/** Drop stale z-order snapshots when the scene source file changes (HMR). */
export function clearCanvasOrderSnapshot() {
  clearOrderSnapshotHook?.();
}

let activeEntryFile: string | null = null;
let flushIdle: (() => Promise<void>) | null = null;

/**
 * Awaitable seam for actions that need the file to match the canvas first.
 * Resolves when no canvas → source edit is queued and no flush is in flight;
 * flushes queued edits instead of waiting for the debounce timer. A flush that
 * meets a revision conflict is still in flight while it waits for the scene
 * and retries (bounded by CanvasBatchWriter), so this covers that too.
 * Rejects if write-back is not idle within 15 seconds.
 */
export function flushCanvasSyncAndIdle(): Promise<void> {
  return flushIdle?.() ?? Promise.resolve();
}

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
      sceneRoot = { file: rel, line: r.line, column: r.column, stableId: r.stableId ?? "__root__", tag: "__root__", revision: r.revision };
    }
  };
  void refreshSceneRoot();
  const patches = new Map<TLShapeId, { source: SolidrawSource; original: PatchProps }>();
  const creates = new Set<TLShapeId>();
  const deletes = new Map<TLShapeId, SolidrawSource>();
  const reparents = new Map<TLShapeId, { source: SolidrawSource; originalParent: string }>();
  const reorderParents = new Set<string>();
  const bindingDirty = new Map<TLShapeId, Set<"start" | "end">>();
  const bindingIntents = new Map<TLShapeId, { source?: SolidrawSource; values: PatchProps; targets: Map<string, { id: TLShapeId; source: SolidrawSource }> }>();
  const latestShapes = new Map<TLShapeId, TLShape>();
  const writer = new CanvasBatchWriter(editor);
  const groupWraps = new Set<TLShapeId>();
  const pendingUnwrap = new Map<TLShapeId, SolidrawSource>();
  let selectAfterReconcile: string | null = null;
  (globalThis as typeof globalThis & { __solidrawPendingProvisionals?: () => number }).__solidrawPendingProvisionals =
    () => creates.size;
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

  const promoteProvisionalToManagedMeta = (
    provId: TLShapeId,
    shape: TLShape,
    parent: SolidrawSource,
    tag: string,
    res: { stableId?: string; line?: number | null; column?: number | null; revision: string },
  ) => {
    if (!res.stableId) return;
    const expectKey = `${parent.file}#${res.stableId}`;
    withoutCanvasSync(() => {
      const canonical = editor.getCurrentPageShapes().find((s) => s.id !== provId && sourceOf(s)?.key === expectKey && sourceOf(s)?.revision === res.revision);
      if (canonical) {
        editor.store.mergeRemoteChanges(() => editor.run(() => editor.deleteShapes([provId]), { history: "ignore" }));
        selectAfterReconcile = expectKey;
        return;
      }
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
      adoptShapeSource(provId, { key: expectKey, file: parent.file, stableId: res.stableId!, line: res.line ?? 0, column: res.column ?? 0, tag, revision: res.revision });
    });
    selectAfterReconcile = expectKey;
  };

  const schedule = (ms = 60) => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(tryFlush, ms);
  };
  const gestureActive = () => editor.inputs.isPointing || editor.inputs.isDragging || !!editor.getEditingShapeId();
  let running: Promise<void> | null = null;
  const startFlush = () => {
    running = flush().finally(() => { running = null; });
    return running;
  };
  const tryFlush = () => {
    timer = null;
    if (gestureActive() || running) {
      schedule(100);
      return;
    }
    void startFlush();
  };
  const hasPendingWriteback = () =>
    running !== null || timer !== null || patches.size > 0 || creates.size > 0 || deletes.size > 0 ||
    reparents.size > 0 || reorderParents.size > 0 || bindingDirty.size > 0 || groupWraps.size > 0 || pendingUnwrap.size > 0;
  flushIdle = async () => {
    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline) {
      if (running) { await running; continue; }
      if (gestureActive()) { await new Promise((resolve) => setTimeout(resolve, 25)); continue; }
      if (!hasPendingWriteback()) return;
      if (timer) { clearTimeout(timer); timer = null; }
      await startFlush();
    }
    throw new Error("Canvas write-back did not finish within 15 seconds.");
  };

  const orderSnapshot = new Map<string, string>();
  clearOrderSnapshotHook = () => orderSnapshot.clear();
  const snapshotOrder = (parentId: string) => {
    const psrc = managedParentSource(editor, parentId, sceneRoot);
    const file = psrc?.file ?? String(editor.getShape(parentId as TLShapeId)?.meta?.solidrawFile ?? "");
    orderSnapshot.set(parentId, siblingKeys(editor, parentId, file).join("|"));
  };
  const isUserEdit = (source: string) => source !== "remote" && !isApplyingScene();

  onReconcile((_stats, reason) => {
    if (reason === "mount" || reason === "fallback") {
      orderSnapshot.clear();
      void refreshSceneRoot();
    }
    if (selectAfterReconcile) {
      const target = editor.getCurrentPageShapes().find((s) => s.meta?.solidrawKey === selectAfterReconcile);
      if (target) {
        editor.select(target.id);
        selectAfterReconcile = null;
      }
    }
  });

  editor.sideEffects.registerBeforeChangeHandler("shape", (prev, next, source) => {
    if (bypassCanvasSync || !isUserEdit(source)) return next;
    const src = sourceOf(next);
    latestShapes.set(next.id, next);
    if (src && !patches.has(next.id)) patches.set(next.id, { source: src, original: shapeToPatchProps(prev, editor) });
    if (src && prev.parentId !== next.parentId && !reparents.has(next.id)) {
      reparents.set(next.id, { source: src, originalParent: String(prev.parentId) });
      const newParent = editor.getShape(next.parentId);
      if (newParent?.type === "group" && !sourceOf(newParent)) {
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
    const src = sourceOf(next);
    if (src && prev.parentId !== next.parentId) {
      const newParent = editor.getShape(next.parentId);
      if (newParent?.type === "group" && !sourceOf(newParent)) {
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

  editor.sideEffects.registerBeforeCreateHandler("shape", (shape, source) => {
    if (bypassCanvasSync || !isUserEdit(source)) return shape;
    const key = shape.meta?.solidrawKey;
    if (typeof key !== "string" || !key) return shape;
    const clash = editor.getCurrentPageShapes().some((s) => s.id !== shape.id && s.meta?.solidrawKey === key);
    // updateShape merges meta, so clearing it after creation with {} retains the
    // copied key. Strip it before insertion: the ordinary create path must own
    // this new tag, and reconcile must never adopt a duplicate as the original.
    return clash ? { ...shape, meta: {} } : shape;
  });

  editor.sideEffects.registerAfterCreateHandler("shape", (shape, source) => {
    if (bypassCanvasSync || !isUserEdit(source)) return;
    if (shape.type === "group" && !sourceOf(shape)) {
      groupWraps.add(shape.id);
      schedule(150);
      return;
    }
    if (sourceOf(shape) || !tagForNewShape(shape)) return;
    creates.add(shape.id);
    schedule();
  });

  editor.sideEffects.registerBeforeDeleteHandler("shape", (shape, source) => {
    if (bypassCanvasSync || !isUserEdit(source)) return;
    if (creates.delete(shape.id)) return;
    const src = sourceOf(shape);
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
  const captureArrowIntent = (id: TLShapeId) => {
    const shape = editor.getShape(id);
    if (!shape || shape.type !== "arrow") return;
    const targets = new Map<string, { id: TLShapeId; source: SolidrawSource }>();
    for (const binding of editor.getBindingsFromShape(id, "arrow")) {
      const target = editor.getShape(binding.toId), source = sourceOf(target);
      if (target && source) targets.set((binding.props as { terminal: string }).terminal, { id: target.id, source });
    }
    bindingIntents.set(id, { source: bindingIntents.get(id)?.source ?? sourceOf(shape), values: shapeToPatchProps(shape, editor), targets });
  };
  const dirtyTerminal = (id: TLShapeId, terminal: "start" | "end") => {
    const terms = bindingDirty.get(id) ?? new Set();
    terms.add(terminal);
    bindingDirty.set(id, terms);
    captureArrowIntent(id);
    queueMicrotask(() => captureArrowIntent(id));
  };
  editor.sideEffects.registerAfterCreateHandler("binding", (binding, source) => {
    if (!isUserEdit(source) || binding.type !== "arrow") return;
    dirtyTerminal(binding.fromId, (binding.props as { terminal: "start" | "end" }).terminal);
    scheduleArrowBindingFlush();
  });
  editor.sideEffects.registerBeforeDeleteHandler("binding", (binding, source) => {
    if (!isUserEdit(source) || binding.type !== "arrow") return;
    dirtyTerminal(binding.fromId, (binding.props as { terminal: "start" | "end" }).terminal);
    scheduleArrowBindingFlush();
  });
  editor.sideEffects.registerBeforeChangeHandler("binding", (prev, next, source) => {
    if (!isUserEdit(source) || next.type !== "arrow") return next;
    dirtyTerminal(next.fromId, (next.props as { terminal: "start" | "end" }).terminal);
    scheduleArrowBindingFlush();
    return next;
  });

  editor.sideEffects.registerAfterChangeHandler("shape", (prev, next, source) => {
    if (!isUserEdit(source) || next.type !== "arrow") return;
    const src = sourceOf(next);
    if (!src) return;
    const p0 = prev.props as { start?: unknown; end?: unknown };
    const p1 = next.props as { start?: unknown; end?: unknown };
    for (const term of ["start", "end"] as const) if (JSON.stringify(p0[term]) !== JSON.stringify(p1[term])) {
      dirtyTerminal(next.id, term);
      scheduleArrowBindingFlush();
    }
  });

  editor.on("event", (info) => {
    if (info.name === "pointer_up" || info.name === "key_up") schedule(0);
  });

  async function flush() {
    flushing = true;
    await refreshSceneRoot();
    const batch = new CanvasBatch(editor, writer);
    const promotions = new Map<TLShapeId, { parent: SolidrawSource; tag: string; shape: TLShape }>();
    /** tldraw groups written as <group>: the scene, not this shape, represents them afterwards. */
    const wrapped = new Map<TLShapeId, string>();
    const written = new Map<string, string>();
    let anyRefused = false;
    const refused = (error: string, reload = false) => {
      anyRefused = true;
      console.warn("[solidraw] source edit refused:", error);
      window.dispatchEvent(new CustomEvent("solidraw:source-edit-refused", { detail: error }));
      const provisionalIds = new Set([...promotions.keys(), ...creates, ...groupWraps, ...wrapped.keys()]);
      patches.clear(); creates.clear(); deletes.clear(); reparents.clear(); reorderParents.clear();
      bindingDirty.clear(); bindingIntents.clear(); latestShapes.clear(); groupWraps.clear(); pendingUnwrap.clear();
      if (timer) { clearTimeout(timer); timer = null; }
      withoutCanvasSync(() => {
        editor.store.mergeRemoteChanges(() => {
          editor.run(() => editor.deleteShapes([...provisionalIds].filter((id) => !sourceOf(editor.getShape(id)))), { history: "ignore" });
        });
      });
      reconcile("restore");
      if (reload) {
        sessionStorage.setItem(SOURCE_EDIT_REFUSED_KEY, error);
        if (activeEntryFile) sessionStorage.setItem("solidraw:restore-page", activeEntryFile);
        window.location.reload();
      }
    };
    try {
      const uw = [...pendingUnwrap.entries()];
      pendingUnwrap.clear();
      for (const [id, src] of uw) {
        batch.operation(src.file, { method: "unwrapJsxGroup", target: batch.source(id, src) });
      }
      const ms = [...reparents.entries()];
      reparents.clear();
      const reparentedThisFlush = new Set<TLShapeId>();
      const unwritable = new Map<TLShapeId, string>();
      for (const [id, { source, originalParent }] of ms) {
        const shape = latestShapes.get(id) ?? editor.getShape(id);
        if (!shape || String(shape.parentId) === originalParent) continue;
        const parentShape = editor.getShape(shape.parentId);
        if (parentShape?.type === "group" && !sourceOf(parentShape)) continue;
        const parentSrc = managedParentSource(editor, String(shape.parentId), sceneRoot && { ...sceneRoot, revision: source.revision }, source.file);
        if (!parentSrc || parentSrc.file !== source.file) {
          // Not expressible in source (often tldraw evicting a child that lies
          // outside its frame). Refuse this shape only; the rest of the flush
          // is independent of it.
          unwritable.set(id, `${source.key} cannot move into ${parentSrc ? `a parent in ${parentSrc.file}` : "an unmanaged parent"}`);
          continue;
        }
        const target = batch.source(id, source);
        const parent = batch.source(String(shape.parentId), parentSrc);
        const props = shapeToPatchProps(shape, editor);
        batch.operation(source.file, { method: "moveJsxToParent", target, parent, props: { x: props.x!, y: props.y!, rotation: props.rotation! } });
        reparentedThisFlush.add(id);
      }
      const bd = new Map(bindingDirty);
      bindingDirty.clear();
      const flushArrowBindings = (id: TLShapeId, file: string, terms: Iterable<"start" | "end">, created = false) => {
        const shape = latestShapes.get(id) ?? editor.getShape(id);
        if (deletes.has(id) || unwritable.has(id)) return;
        if (!shape || shape.type !== "arrow") throw new Error("The edited arrow disappeared before its source could be updated");
        const intent = bindingIntents.get(id);
        if (!created) batch.source(id, intent?.source);
        const now = intent?.values ?? shapeToPatchProps(shape, editor);
        for (const term of terms) {
          const v = now[term];
          if (v == null) continue;
          let value: string | { ref: string } = String(v);
          const binding = editor.getBindingsFromShape(id, "arrow").find((b) => (b.props as { terminal: string }).terminal === term);
          if (value.startsWith("@")) {
            const target = intent?.targets.get(term);
            if (!target || target.source.file !== file) throw new Error("Arrow target has no source locator in this file");
            value = { ref: batch.source(target.id, target.source) };
          } else if (binding) {
            withoutCanvasSync(() => editor.deleteBindings([binding]));
          }
          batch.operation(file, { method: "patchArrowTerminal", target: id, prop: term, value });
        }
      };
      for (const [id, terms] of bd) {
        const src = bindingIntents.get(id)?.source ?? sourceOf(editor.getShape(id));
        if (src) flushArrowBindings(id, src.file, terms);
      }
      const ps = [...patches.entries()];
      patches.clear();
      for (const [id, { source, original }] of ps) {
        if (unwritable.has(id)) continue;
        const shape = latestShapes.get(id) ?? editor.getShape(id);
        if (!shape) throw new Error("An edited shape disappeared before its source could be updated");
        const now = shapeToPatchProps(shape, editor);
        const changed: PatchProps = {};
        for (const [k, v] of Object.entries(now)) if (original[k] !== v) changed[k] = v;
        const filtered = filterPatchProps(shape, changed, editor);
        if (reparentedThisFlush.has(id)) { delete filtered.x; delete filtered.y; delete filtered.rotation; }
        if (Object.keys(filtered).length) {
          batch.operation(source.file, { method: "patchJsxProps", target: batch.source(id, source), props: filtered });
        }
      }
      const ds = [...deletes.entries()];
      deletes.clear();
      for (const [id, src] of ds) {
        batch.operation(src.file, { method: "deleteJsxElement", target: batch.source(id, src) });
      }
      const rs = [...reorderParents];
      reorderParents.clear();
      for (const parentId of rs) {
        const psrc = managedParentSource(editor, parentId, sceneRoot);
        if (!psrc) continue;
        const siblings = editor.getCurrentPageShapes().filter((s) => String(s.parentId) === parentId && sourceOf(s)?.file === psrc.file).sort(byIndex);
        const keys = siblings.map((s) => String(s.meta.solidrawStableId));
        if (keys.join("|") === orderSnapshot.get(parentId) || keys.length < 2) continue;
        // The scene-root locator holds in every revision; pair it with the siblings'.
        const parent = batch.source(parentId, psrc.stableId === "__root__" ? { ...psrc, revision: sourceOf(siblings[0])?.revision ?? psrc.revision } : psrc);
        batch.operation(psrc.file, { method: "reorderJsxChildren", parent, children: siblings.map((s) => batch.source(s.id)) });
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
        if (!parent) throw new Error(`No managed parent for new ${tag}`);
        const sibling = editor.getCurrentPageShapes().map((s) => sourceOf(s)).find((s) => s?.file === parent.file);
        const p = { ...parent, revision: parent.stableId === "__root__" ? sibling?.revision ?? parent.revision : parent.revision };
        const parentHandle = batch.source(`parent:${p.file}#${p.stableId}`, p);
        promotions.set(id, { parent: p, tag, shape });
        batch.operation(p.file, { method: "insertJsxChild", parent: parentHandle, tag, props, as: id });
        if (tag === "arrow") flushArrowBindings(id, p.file, ["start", "end"], true);
      }
      const gw = new Set([...groupWraps]);
      groupWraps.clear();
      for (const s of editor.getCurrentPageShapes()) {
        if (s.type === "group" && !sourceOf(s)) gw.add(s.id);
      }
      if (gw.size) groupWrapInProgress = true;
      for (const gid of gw) {
        const group = editor.getShape(gid);
        if (!group || group.type !== "group") continue;
        const childShapes = editor
          .getCurrentPageShapes()
          .filter((s) => String(s.parentId) === String(group.id))
          .sort(byIndex);
        const children = childShapes.filter((s) => sourceOf(s) || promotions.has(s.id));
        if (children.length < 2) {
          groupWraps.add(gid);
          schedule(120);
          continue;
        }
        const managedChild = children.find((s) => sourceOf(s));
        const child = managedChild && sourceOf(managedChild);
        const parentSid = child?.stableId.includes(".") ? child.stableId.replace(/\.[^.]+$/, "") : "__root__";
        const parentShape = child && editor.getCurrentPageShapes().find((s) => s.meta?.solidrawFile === child.file && s.meta?.solidrawStableId === parentSid);
        const parentSrc = child ? sourceOf(parentShape) ?? { ...child, stableId: "__root__", tag: "__root__" } : promotions.get(children[0]!.id)!.parent;
        if (children.some((s) => (sourceOf(s)?.file ?? promotions.get(s.id)?.parent.file) !== parentSrc.file)) throw new Error("Cannot group elements from different source files");
        const gp = shapeToPatchProps(group, editor);
        const groupProps: PatchProps = { x: gp.x as number, y: gp.y as number };
        if (gp.rotation) groupProps.rotation = gp.rotation as number;
        if (gp.opacity != null && gp.opacity !== 1) groupProps.opacity = gp.opacity as number;
        const parent = batch.source(`parent:${parentSrc.file}#${parentSrc.stableId}`, parentSrc);
        batch.operation(parentSrc.file, { method: "wrapJsxChildrenInGroup", parent, children: children.map((s) => promotions.has(s.id) ? s.id : batch.source(s.id)), props: groupProps, as: gid });
        wrapped.set(gid, parentSrc.file);
      }
      latestShapes.clear();
      bindingIntents.clear();
      for (const fileBatch of batch.files.values()) {
        if (!fileBatch.operations.length) continue;
        const result = await writer.send(fileBatch, batch.rebased.has(fileBatch.file));
        if (!result.ok) { refused(result.error, !!result.conflict); continue; }
        written.set(fileBatch.file, result.revision);
        for (const [id, { parent, tag, shape }] of promotions) {
          if (parent.file !== fileBatch.file) continue;
          const loc = result.locators[id];
          if (!loc) continue;
          promoteProvisionalToManagedMeta(id, shape, parent, tag, { ...loc, revision: result.revision });
        }
        // As on the base commit, the written <group> arrives with the scene
        // update; dissolve tldraw's own group now, keeping its children (their
        // identities follow the batch receipts).
        for (const [gid, file] of wrapped) {
          const group = editor.getShape(gid);
          if (file !== fileBatch.file || !group) continue;
          withoutCanvasSync(() => editor.store.mergeRemoteChanges(() => editor.run(() => {
            editor.reparentShapes(editor.getSortedChildIdsForParent(gid), group.parentId);
            editor.deleteShapes([gid]);
          }, { history: "ignore" })));
        }
      }
      if (unwritable.size) {
        const message = `Source edit refused: ${[...unwritable.values()].join("; ")}. The canvas has been restored to source.`;
        console.warn("[solidraw] source edit refused:", message);
        window.dispatchEvent(new CustomEvent("solidraw:source-edit-refused", { detail: message }));
        anyRefused = true;
        // Restore once the scene shows this flush's writes, so shapes that were
        // written are not shown at their old state in between.
        for (const [file, revision] of written) await writer.waitForScene(file, revision, Date.now() + 6000);
        reconcile("restore");
      }
      if (!anyRefused && [...batch.files.values()].some((b) => b.operations.length)) window.dispatchEvent(new Event("solidraw:source-edit-accepted"));
    } catch (e) {
      // Thrown while building or sending: nothing of this file batch was
      // written, so restoring the canvas from the scene is enough.
      refused(e instanceof Error ? e.message : String(e));
    } finally {
      groupWrapInProgress = false;
      flushing = false;
    }
    if (groupWraps.size > 0) schedule(120);
  }
}
