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
  type SourceLocator,
} from "./design-bridge.ts";
import { shapeToPatchProps, tagForNewShape } from "./shape-patch.ts";
import { CanvasBatch, CanvasBatchWriter, sourceOf } from "./canvas-batch.ts";

export { sourceOf };

/** sessionStorage hand-over of a refusal that had to reload the page. */
export const SOURCE_EDIT_REFUSED_KEY = "solidraw:source-edit-refused";

/** Revision-scoped locator of an element the canvas inserted. */
type AdoptedSource = SolidrawSource & { key: string; tag: string; revision: string };

/**
 * A shape the canvas created, from the moment its insert batch is built until
 * the server returns its locator. There is no source locator in that window, so
 * an edit cannot be written yet; everything the user does is recorded here and
 * replayed as the next batch once the shape is adopted, or refused visibly when
 * the insert fails. The map holds only in-flight records; adoption
 * (settleProvisional) and failure (refused) are its only exits.
 */
type Provisional = {
  /** File the insert (and therefore every replayed edit) belongs to. */
  file: string;
  /** JSX parent named by the insert. */
  parent: SolidrawSource;
  /** tldraw parent id at insert time; a later change is replayed as a move. */
  parentId: string;
  tag: string;
  /** Insert-time shape (its type survives a deleted-then-reconciled canvas). */
  shape: TLShape;
  /** Props exactly as inserted: the base line of a replayed patch. */
  base: PatchProps;
  /** Latest user edit while the insert was in flight. */
  edited?: TLShape;
  /** Deleted while in flight: written as a delete once the locator is known. */
  deleted?: boolean;
};

/** Terminals whose binding target (or arrow) is still provisional, per arrow. */
type Terminal = "start" | "end";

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
  const bindingIntents = new Map<TLShapeId, { source?: SolidrawSource; values: PatchProps }>();
  const latestShapes = new Map<TLShapeId, TLShape>();
  const writer = new CanvasBatchWriter(editor);
  const groupWraps = new Set<TLShapeId>();
  const pendingUnwrap = new Map<TLShapeId, SolidrawSource>();
  /** Shapes whose insert batch is in flight. */
  const provisionals = new Map<TLShapeId, Provisional>();
  /** Terminals held until their provisional endpoint has a locator (see replayPendingTerminals). */
  const pendingTerminals = new Map<TLShapeId, Set<Terminal>>();
  /** Exact sibling order the user chose while one of the siblings was provisional. */
  const orderIntents = new Map<string, TLShapeId[]>();
  let selectAfterReconcile: string | null = null;
  (globalThis as typeof globalThis & { __solidrawPendingProvisionals?: () => number }).__solidrawPendingProvisionals =
    () => creates.size + provisionals.size;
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

  /**
   * Publish the locator returned for a provisional insert. The live shape may
   * be the provisional itself or the canonical shape reconcile created when the
   * scene arrived first; either way queued intent names the same source
   * element. Returns the canvas shape that represents it now.
   */
  const promoteProvisionalToManagedMeta = (
    provId: TLShapeId,
    shape: TLShape,
    parent: SolidrawSource,
    tag: string,
    res: { stableId: string; line?: number | null; column?: number | null; revision: string },
  ): { id: TLShapeId; live: boolean; source: AdoptedSource } => {
    const expectKey = `${parent.file}#${res.stableId}`;
    const source: AdoptedSource = {
      key: expectKey, file: parent.file, stableId: res.stableId,
      line: res.line ?? 0, column: res.column ?? 0, tag, revision: res.revision,
    };
    withoutCanvasSync(() => {
      const canonical = editor.getCurrentPageShapes().find((s) => s.id !== provId && sourceOf(s)?.key === expectKey && sourceOf(s)?.revision === res.revision);
      if (canonical) {
        editor.store.mergeRemoteChanges(() => editor.run(() => editor.deleteShapes([provId]), { history: "ignore" }));
        selectAfterReconcile = expectKey;
        return;
      }
      // A shape deleted while its insert was in flight has no canvas record to
      // publish; its locator is still what the queued delete must name.
      if (!editor.getShape(provId)) return;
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
      adoptShapeSource(provId, source);
    });
    selectAfterReconcile = expectKey;
    const canonical = editor.getCurrentPageShapes().find((s) => s.id !== provId && sourceOf(s)?.key === expectKey);
    if (canonical) return { id: canonical.id, live: true, source };
    return { id: provId, live: !!editor.getShape(provId), source };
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
    reparents.size > 0 || reorderParents.size > 0 || bindingDirty.size > 0 || groupWraps.size > 0 || pendingUnwrap.size > 0 ||
    provisionals.size > 0 || pendingTerminals.size > 0 || orderIntents.size > 0;
  flushIdle = async () => {
    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline) {
      if (running) { await running; continue; }
      if (gestureActive()) { await new Promise((resolve) => setTimeout(resolve, 25)); continue; }
      // No flush can replay intent against a locator that has not arrived, and
      // the insert response itself is what ends the wait. Do not resolve while
      // a provisional has queued work.
      if (provisionals.size > 0) { await new Promise((resolve) => setTimeout(resolve, 25)); continue; }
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
  /** Children that source can name now or after their insert is adopted. */
  const orderedChildren = (parentId: string) =>
    editor
      .getCurrentPageShapes()
      .filter((s) => String(s.parentId) === parentId && (sourceOf(s) || provisionals.has(s.id)))
      .sort(byIndex)
      .map((s) => s.id);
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
    const prov = provisionals.get(next.id);
    if (prov) prov.edited = next;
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
    if (!src && provisionals.has(next.id) && prev.index !== next.index) {
      // A z-order choice among provisional siblings is replayed from this
      // exact order once every shape in it can be named in source.
      orderIntents.set(String(next.parentId), orderedChildren(String(next.parentId)));
      schedule(0);
    }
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
    if (provisionals.has(shape.id)) return; // an undo restored a shape we already own
    creates.add(shape.id);
    schedule();
  });

  editor.sideEffects.registerBeforeDeleteHandler("shape", (shape, source) => {
    if (bypassCanvasSync || !isUserEdit(source)) return;
    if (creates.delete(shape.id)) return;
    const prov = provisionals.get(shape.id);
    if (prov) {
      // The insert is already on its way. Remember the delete and write it
      // against the locator as soon as the server returns one.
      prov.deleted = true;
      prov.edited = undefined;
      for (const [parentId, ids] of [...orderIntents]) if (ids.includes(shape.id)) orderIntents.delete(parentId);
      schedule(0);
      return;
    }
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
  /** A shape that has no source locator yet because its insert is still in flight. */
  const isPendingTarget = (id: TLShapeId) => creates.has(id) || provisionals.has(id);
  const captureArrowIntent = (id: TLShapeId) => {
    const shape = editor.getShape(id);
    if (!shape || shape.type !== "arrow") return;
    bindingIntents.set(id, { source: bindingIntents.get(id)?.source ?? sourceOf(shape), values: shapeToPatchProps(shape, editor) });
  };
  const dirtyTerminal = (id: TLShapeId, terminal: Terminal) => {
    // A fresh user intent supersedes whatever was waiting on a provisional.
    const waiting = pendingTerminals.get(id);
    if (waiting) { waiting.delete(terminal); if (!waiting.size) pendingTerminals.delete(id); }
    const terms = bindingDirty.get(id) ?? new Set<Terminal>();
    terms.add(terminal);
    bindingDirty.set(id, terms);
    captureArrowIntent(id);
    queueMicrotask(() => captureArrowIntent(id));
  };

  /**
   * A terminal whose arrow or target is provisional cannot be written yet: the
   * target has no locator, so the only values available are a literal point
   * (which loses the binding) or a ref to an element the server has not been
   * told about. Hold it until both ends are adopted; then it is written as a
   * ref and the canvas binding is kept.
   */
  function replayPendingTerminals() {
    let ready = false;
    for (const [arrowId, terms] of [...pendingTerminals]) {
      const arrow = editor.getShape(arrowId);
      if (!arrow) { pendingTerminals.delete(arrowId); continue; }
      if (!sourceOf(arrow)) {
        if (provisionals.has(arrowId)) continue; // waiting for its own locator
        pendingTerminals.delete(arrowId);
        continue;
      }
      for (const term of [...terms]) {
        const binding = editor.getBindingsFromShape(arrowId, "arrow").find((b) => (b.props as { terminal: string }).terminal === term);
        if (!binding) { terms.delete(term); continue; }
        if (isPendingTarget(binding.toId)) continue;
        captureArrowIntent(arrowId);
        const dirty = bindingDirty.get(arrowId) ?? new Set<Terminal>();
        dirty.add(term);
        bindingDirty.set(arrowId, dirty);
        terms.delete(term);
        ready = true;
      }
      if (!terms.size) pendingTerminals.delete(arrowId);
    }
    if (ready) schedule(0);
  }

  /** Provisional → adopted: replay everything recorded while the insert was in flight. */
  function settleProvisional(provId: TLShapeId, prov: Provisional, adopted: { id: TLShapeId; live: boolean; source: AdoptedSource }) {
    provisionals.delete(provId);
    latestShapes.delete(provId);
    if (!prov.deleted) {
      // Intent captured during the send saw a target with no locator. Now that
      // it has one, recompute the arrow snapshot so the terminal is written as
      // a ref instead of the literal point tldraw was showing.
      for (const arrowId of [...bindingIntents.keys()]) {
        const bound = editor.getBindingsFromShape(arrowId, "arrow").some((b) => b.toId === provId || b.toId === adopted.id);
        if (bound) captureArrowIntent(arrowId);
      }
    }
    if (adopted.id !== provId) {
      // The scene created its own shape for the element before the response
      // arrived; move every queued record onto the live instance.
      for (const [parentId, ids] of orderIntents) orderIntents.set(parentId, ids.map((id) => (id === provId ? adopted.id : id)));
      const terms = pendingTerminals.get(provId);
      if (terms) { pendingTerminals.delete(provId); pendingTerminals.set(adopted.id, terms); }
      const dirty = bindingDirty.get(provId);
      if (dirty) { bindingDirty.delete(provId); bindingDirty.set(adopted.id, dirty); }
      const intent = bindingIntents.get(provId);
      if (intent) { bindingIntents.delete(provId); bindingIntents.set(adopted.id, intent); }
    }
    if (prov.deleted) {
      // The user's delete is the last word; it is written now that the element
      // has a locator, so the accepted insert does not bring it back for good.
      deletes.set(adopted.id, adopted.source);
      if (selectAfterReconcile === adopted.source.key) selectAfterReconcile = null;
    } else if (adopted.live && prov.edited) {
      const edited = { ...prov.edited, id: adopted.id } as TLShape;
      latestShapes.set(adopted.id, edited);
      if (String(prov.edited.parentId) !== prov.parentId) {
        reparents.set(adopted.id, { source: adopted.source, originalParent: prov.parentId });
      }
      patches.set(adopted.id, { source: adopted.source, original: prov.base });
    }
    replayPendingTerminals();
    schedule(0);
  }

  /**
   * Adopt or fail every provisional whose insert was part of `file`: nothing
   * recorded against it may outlive the insert without being replayed or
   * refused. Called once per accepted file batch.
   */
  function settleFileProvisionals(file: string, locators: Record<string, SourceLocator | null>, revision: string) {
    for (const [id, prov] of [...provisionals]) {
      if (prov.file !== file) continue;
      const loc = locators[id];
      if (!loc) {
        // The server accepted the batch but did not say where the new element
        // is. Without a locator nothing can be replayed or deleted safely.
        return `The server returned no locator for a new element in ${file}`;
      }
      const adopted = promoteProvisionalToManagedMeta(id, prov.shape, prov.parent, prov.tag, { ...loc, revision });
      settleProvisional(id, prov, adopted);
    }
    return null;
  }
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
    /** tldraw groups written as <group>: the scene, not this shape, represents them afterwards. */
    const wrapped = new Map<TLShapeId, string>();
    const written = new Map<string, string>();
    let anyRefused = false;
    const refused = (error: string, reload = false) => {
      anyRefused = true;
      console.warn("[solidraw] source edit refused:", error);
      window.dispatchEvent(new CustomEvent("solidraw:source-edit-refused", { detail: error }));
      const provisionalIds = new Set([...provisionals.keys(), ...creates, ...groupWraps, ...wrapped.keys()]);
      patches.clear(); creates.clear(); deletes.clear(); reparents.clear(); reorderParents.clear();
      bindingDirty.clear(); bindingIntents.clear(); latestShapes.clear(); groupWraps.clear(); pendingUnwrap.clear();
      provisionals.clear(); pendingTerminals.clear(); orderIntents.clear();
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
      replayPendingTerminals();
      const bd = new Map(bindingDirty);
      bindingDirty.clear();
      const flushArrowBindings = (id: TLShapeId, file: string, terms: Iterable<Terminal>, created = false) => {
        const shape = latestShapes.get(id) ?? editor.getShape(id);
        if (deletes.has(id) || unwritable.has(id)) return;
        if (!shape || shape.type !== "arrow") throw new Error("The edited arrow disappeared before its source could be updated");
        const intent = bindingIntents.get(id);
        if (!created) batch.source(id, intent?.source);
        const now = intent?.values ?? shapeToPatchProps(shape, editor);
        for (const term of terms) {
          const v = now[term];
          if (v == null) continue;
          const binding = editor.getBindingsFromShape(id, "arrow").find((b) => (b.props as { terminal: string }).terminal === term);
          if (binding && isPendingTarget(binding.toId)) {
            // Keep the canvas binding: it is the only record of the user's
            // intent until the target has a locator to point at.
            const pending = pendingTerminals.get(id) ?? new Set<Terminal>();
            pending.add(term);
            pendingTerminals.set(id, pending);
            continue;
          }
          let value: string | { ref: string } = String(v);
          // The live binding is the source of truth. The captured value may
          // predate its target's adoption and still be the literal point
          // tldraw showed; the target's locator now exists, so write the ref.
          const target = binding ? editor.getShape(binding.toId) : undefined;
          const targetSource = sourceOf(target);
          if (binding && target && targetSource) {
            if (targetSource.file !== file) throw new Error("Arrow target has no source locator in this file");
            value = { ref: batch.source(target.id, targetSource) };
          } else if (value.startsWith("@")) {
            throw new Error("Arrow target has no source locator in this file");
          } else if (binding) {
            withoutCanvasSync(() => editor.deleteBindings([binding]));
          }
          batch.operation(file, { method: "patchArrowTerminal", target: id, prop: term, value });
        }
      };
      for (const [id, terms] of bd) {
        const src = bindingIntents.get(id)?.source ?? sourceOf(editor.getShape(id));
        if (src) flushArrowBindings(id, src.file, terms);
        else if (provisionals.has(id)) {
          const pending = pendingTerminals.get(id) ?? new Set<Terminal>();
          for (const term of terms) pending.add(term);
          pendingTerminals.set(id, pending);
        }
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
        const file = orderedChildren(parentId).map((id) => sourceOf(editor.getShape(id))?.file).find(Boolean);
        const psrc = managedParentSource(editor, parentId, sceneRoot, file);
        if (!psrc) continue;
        const siblings = editor
          .getCurrentPageShapes()
          .filter((s) => String(s.parentId) === parentId && (sourceOf(s)?.file === psrc.file || provisionals.has(s.id)))
          .sort(byIndex);
        if (siblings.some((s) => provisionals.has(s.id))) {
          // A provisional sibling has no stable id to order by yet; keep the
          // exact order the user chose and write it after adoption.
          orderIntents.set(parentId, siblings.map((s) => s.id));
          continue;
        }
        const keys = siblings.map((s) => String(s.meta.solidrawStableId));
        if (keys.join("|") === orderSnapshot.get(parentId) || keys.length < 2) continue;
        // The scene-root locator holds in every revision; pair it with the siblings'.
        const parent = batch.source(parentId, psrc.stableId === "__root__" ? { ...psrc, revision: sourceOf(siblings[0])?.revision ?? psrc.revision } : psrc);
        batch.operation(psrc.file, { method: "reorderJsxChildren", parent, children: siblings.map((s) => batch.source(s.id)) });
      }
      for (const [parentId, ids] of [...orderIntents]) {
        const live = ids.map((id) => editor.getShape(id));
        // One of the members was deleted; the rest is not the order the user chose.
        if (live.some((s) => !s)) { orderIntents.delete(parentId); continue; }
        const shapes = live as TLShape[];
        if (shapes.some((s) => provisionals.has(s.id))) continue; // its locator is still in flight
        // A member left this parent (or was never source-visible): the captured
        // order no longer describes this parent's children.
        if (shapes.some((s) => String(s.parentId) !== parentId || !sourceOf(s))) { orderIntents.delete(parentId); continue; }
        const file = sourceOf(shapes[0])?.file;
        const psrc = managedParentSource(editor, parentId, sceneRoot, file);
        if (!psrc || shapes.length < 2 || shapes.some((s) => sourceOf(s)?.file !== psrc.file)) {
          orderIntents.delete(parentId);
          continue;
        }
        const parent = batch.source(parentId, psrc.stableId === "__root__" ? { ...psrc, revision: sourceOf(shapes[0])?.revision ?? psrc.revision } : psrc);
        batch.operation(psrc.file, { method: "reorderJsxChildren", parent, children: shapes.map((s) => batch.source(s.id)) });
        orderIntents.delete(parentId);
      }
      orderSnapshot.clear();
      const cs = [...creates];
      creates.clear();
      for (const id of cs) {
        const shape = editor.getShape(id);
        if (!shape) continue;
        const tag = tagForNewShape(shape)!;
        const base = shapeToPatchProps(shape, editor);
        let props = { ...base };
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
        provisionals.set(id, { file: p.file, parent: p, parentId: String(shape.parentId), tag, shape, base });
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
        const children = childShapes.filter((s) => sourceOf(s) || provisionals.has(s.id));
        if (children.length < 2) {
          groupWraps.add(gid);
          schedule(120);
          continue;
        }
        const managedChild = children.find((s) => sourceOf(s));
        const child = managedChild && sourceOf(managedChild);
        const parentSid = child?.stableId.includes(".") ? child.stableId.replace(/\.[^.]+$/, "") : "__root__";
        const parentShape = child && editor.getCurrentPageShapes().find((s) => s.meta?.solidrawFile === child.file && s.meta?.solidrawStableId === parentSid);
        const parentSrc = child ? sourceOf(parentShape) ?? { ...child, stableId: "__root__", tag: "__root__" } : provisionals.get(children[0]!.id)!.parent;
        if (children.some((s) => (sourceOf(s)?.file ?? provisionals.get(s.id)?.file) !== parentSrc.file)) throw new Error("Cannot group elements from different source files");
        const gp = shapeToPatchProps(group, editor);
        const groupProps: PatchProps = { x: gp.x as number, y: gp.y as number };
        if (gp.rotation) groupProps.rotation = gp.rotation as number;
        if (gp.opacity != null && gp.opacity !== 1) groupProps.opacity = gp.opacity as number;
        const parent = batch.source(`parent:${parentSrc.file}#${parentSrc.stableId}`, parentSrc);
        batch.operation(parentSrc.file, { method: "wrapJsxChildrenInGroup", parent, children: children.map((s) => provisionals.has(s.id) ? s.id : batch.source(s.id)), props: groupProps, as: gid });
        wrapped.set(gid, parentSrc.file);
      }
      latestShapes.clear();
      bindingIntents.clear();
      for (const fileBatch of batch.files.values()) {
        if (!fileBatch.operations.length) continue;
        const result = await writer.send(fileBatch, batch.rebased.has(fileBatch.file));
        if (!result.ok) { refused(result.error, !!result.conflict); continue; }
        written.set(fileBatch.file, result.revision);
        const locatorError = settleFileProvisionals(fileBatch.file, result.locators, result.revision);
        if (locatorError) refused(locatorError);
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
