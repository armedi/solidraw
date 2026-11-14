/**
 * Canvas → code. Listens to *user* changes in the tldraw store (anything done
 * through tldraw's default UI: select/drag/resize/rotate, style panel, text
 * editing, toolbar tools, delete, z-order actions) and turns them into source
 * edits. Code-driven reconciles are remote changes and never reach here.
 */
import type { Editor, TLShape, TLShapeId } from "tldraw";
import {
  adoptShapeSource,
  appliedSourceRevision,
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
import {
  adoptedSource,
  parentKey,
  refKey,
  sameParent,
  sameTerminal,
  sourceRef,
  TERMINALS,
  type AdoptedSource,
  type OrderIntent,
  type ParentRef,
  type ShapeIntent,
  type ShapeRef,
  type Terminal,
  type TerminalDesire,
} from "./shape-intent.ts";

export { sourceOf };

/** sessionStorage hand-over of a refusal that had to reload the page. */
export const SOURCE_EDIT_REFUSED_KEY = "solidraw:source-edit-refused";

export { shapeToPatchProps };

const byIndex = (a: TLShape, b: TLShape) => (a.index < b.index ? -1 : a.index > b.index ? 1 : 0);
const round2 = (n: number) => Math.round(n * 100) / 100;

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

function filterPatchProps(shape: TLShape, changed: PatchProps, bound: boolean): PatchProps {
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
    // A bound arrow's position comes from its targets, not its own x/y.
    if (bound) {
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

/** Drop stale order captures when the scene is replaced; desired orders are kept. */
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

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, Math.max(0, ms)));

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

  /** One authoritative record per logical shape. */
  const intents = new Map<string, ShapeIntent>();
  /** Current tldraw instance → intent key. Re-bound when HMR replaces an instance. */
  const byShape = new Map<TLShapeId, string>();
  /** Pending z-order choices, by parent identity. */
  const orders = new Map<string, OrderIntent>();
  /** Live sibling order just before an index change, used to skip no-op orders. */
  const orderBefore = new Map<string, { parent: ParentRef; members: ShapeRef[] }>();
  let editSeq = 0;

  const writer = new CanvasBatchWriter(editor);
  const groupWraps = new Set<TLShapeId>();
  const pendingUnwrap = new Map<TLShapeId, SolidrawSource>();
  /** Groups whose children are moving out as part of an unwrap, not a user move. */
  const dissolvingGroups = new Set<TLShapeId>();
  let selectAfterReconcile: string | null = null;

  const pageFile = () => activeEntryFile?.replace(/^\//, "") ?? sceneRoot?.file ?? "";

  const intentFor = (shape: TLShape): ShapeIntent | undefined => {
    const known = byShape.get(shape.id);
    if (known) return intents.get(known) ?? undefined;
    const src = sourceOf(shape);
    return src ? intents.get(`src:${src.key}`) : undefined;
  };

  const pendingIntent = (shape: TLShape): ShapeIntent | undefined => {
    const intent = intentFor(shape);
    return intent && !intent.source && (intent.state === "pending" || intent.state === "inserted") ? intent : undefined;
  };

  /** Parent identity of the shape as it is right now (no live read at replay time). */
  const immediateParentRef = (shape: TLShape): ParentRef => {
    const ownFile = sourceOf(shape)?.file ?? pageFile();
    if (isPageParent(editor, String(shape.parentId))) return { kind: "page", file: ownFile };
    const parent = editor.getShape(shape.parentId);
    if (!parent) return { kind: "page", file: ownFile };
    const src = sourceOf(parent);
    if (src) return { kind: "source", source: adoptedSource(src), shapeId: parent.id };
    const intent = intentFor(parent);
    if (intent && !intent.source) return { kind: "provisional", key: intent.key, shapeId: parent.id };
    return { kind: "unmanaged", id: parent.id };
  };

  /** The parent the source says this element already has, if it is known. */
  const sourceParentRef = (shape: TLShape): ParentRef | undefined => {
    const src = sourceOf(shape);
    if (!src) return undefined;
    if (src.parentKey == null) return { kind: "page", file: src.file };
    const parent = editor.getCurrentPageShapes().find((s) => sourceOf(s)?.key === src.parentKey);
    if (parent) return { kind: "source", source: adoptedSource(sourceOf(parent)!), shapeId: parent.id };
    const at = src.parentKey.indexOf("#");
    if (at < 0) return undefined;
    return {
      kind: "source",
      source: { key: src.parentKey, file: src.parentKey.slice(0, at), stableId: src.parentKey.slice(at + 1), line: 0, column: 0, tag: "group", revision: src.revision },
    };
  };

  /** Parent identity for a new element: skip unmanaged tldraw groups, as inserts do. */
  const managedParentRef = (shape: TLShape): ParentRef => {
    const ownFile = sourceOf(shape)?.file ?? pageFile();
    let parentId = shape.parentId;
    while (parentId && !isPageParent(editor, String(parentId))) {
      const parent = editor.getShape(parentId);
      if (!parent) break;
      const src = sourceOf(parent);
      if (src) return { kind: "source", source: adoptedSource(src), shapeId: parent.id };
      const intent = intentFor(parent);
      if (intent && !intent.source) return { kind: "provisional", key: intent.key, shapeId: parent.id };
      parentId = parent.parentId;
    }
    return { kind: "page", file: ownFile };
  };

  const refForShape = (shape: TLShape): ShapeRef | undefined => {
    const src = sourceOf(shape);
    if (src) return { kind: "source", source: adoptedSource(src), shapeId: shape.id };
    const intent = pendingIntent(shape);
    return intent ? { kind: "provisional", key: intent.key, shapeId: shape.id } : undefined;
  };

  const liveRefs = (parentId: string): ShapeRef[] =>
    editor
      .getCurrentPageShapes()
      .filter((s) => String(s.parentId) === parentId)
      .sort(byIndex)
      .flatMap((s) => {
        const ref = refForShape(s);
        return ref ? [ref] : [];
      });

  const parentRefForId = (parentId: string): ParentRef => {
    if (isPageParent(editor, parentId)) return { kind: "page", file: pageFile() };
    const parent = editor.getShape(parentId as TLShapeId);
    if (!parent) return { kind: "page", file: pageFile() };
    const src = sourceOf(parent);
    if (src) return { kind: "source", source: adoptedSource(src), shapeId: parent.id };
    const intent = intentFor(parent);
    if (intent && !intent.source) return { kind: "provisional", key: intent.key, shapeId: parent.id };
    return { kind: "unmanaged", id: parent.id };
  };

  const terminalDesire = (shape: TLShape, term: Terminal): TerminalDesire => {
    const binding = editor
      .getBindingsFromShape(shape.id, "arrow")
      .find((b) => (b.props as { terminal: string }).terminal === term);
    if (binding) {
      const target = editor.getShape(binding.toId);
      if (target) {
        const src = sourceOf(target);
        if (src) return { kind: "target", ref: { kind: "source", source: adoptedSource(src), shapeId: target.id } };
        const targetIntent = intentFor(target);
        if (targetIntent && !targetIntent.source) {
          return { kind: "target", ref: { kind: "provisional", key: targetIntent.key, shapeId: target.id } };
        }
      }
    }
    const point = (shape.props as Record<string, unknown>)[term] as { x: number; y: number } | undefined;
    return { kind: "point", x: round2(point?.x ?? 0), y: round2(point?.y ?? 0) };
  };

  const ensureIntent = (shape: TLShape, prev?: TLShape): ShapeIntent | undefined => {
    let key = byShape.get(shape.id);
    let intent = key ? intents.get(key) : undefined;
    if (!intent) {
      const src = sourceOf(shape);
      if (!src) return undefined;
      key = `src:${src.key}`;
      intent = intents.get(key);
      if (!intent) {
        const parent = sourceParentRef(shape) ?? immediateParentRef(shape);
        intent = {
          key,
          seq: ++editSeq,
          shapeId: shape.id,
          shape,
          desired: shapeToPatchProps(shape, editor),
          file: src.file,
          tag: src.tag ?? "geo",
          base: shapeToPatchProps(prev ?? shape, editor),
          exists: true,
          source: adoptedSource(src),
          state: "adopted",
          fromParent: (prev && sourceParentRef(prev)) ?? parent,
          parent,
          parentDirty: false,
          terminals: {},
          terminalDirty: new Set(),
        };
        if (shape.type === "arrow") {
          for (const term of TERMINALS) intent.terminals[term] = terminalDesire(shape, term);
        }
        intents.set(key, intent);
      }
      byShape.set(shape.id, key);
    }
    return intent;
  };

  const touchIntent = (shape: TLShape, prev?: TLShape): ShapeIntent | undefined => {
    const intent = ensureIntent(shape, prev);
    if (!intent) return undefined;
    intent.seq = ++editSeq;
    intent.shape = shape;
    intent.desired = shapeToPatchProps(shape, editor);
    intent.shapeId = shape.id;
    byShape.set(shape.id, intent.key);
    return intent;
  };

  const recordTerminal = (shape: TLShape, term: Terminal): void => {
    const intent = touchIntent(shape);
    if (!intent) return;
    intent.terminals[term] = terminalDesire(shape, term);
    intent.terminalDirty.add(term);
  };

  /**
   * A scene update is the source's truth. Rebase the parts of the record the
   * user did not touch (a signal label, a remote parent) so a later drag does
   * not carry an unrelated computed prop back into the file. A prop the user
   * has changed is kept until it is written.
   */
  const rebaseFromScene = (shape: TLShape) => {
    const intent = intentFor(shape);
    if (!intent?.source) return;
    const remote = shapeToPatchProps(shape, editor);
    const keys = new Set([...Object.keys(remote), ...Object.keys(intent.base), ...Object.keys(intent.desired)]);
    for (const key of keys) {
      if (intent.desired[key] !== intent.base[key]) continue; // a user edit is pending
      if (remote[key] === undefined) {
        delete intent.base[key];
        delete intent.desired[key];
      } else {
        intent.base[key] = remote[key];
        intent.desired[key] = remote[key];
      }
    }
    intent.shape = shape;
    intent.shapeId = shape.id;
    byShape.set(shape.id, intent.key);
    for (const term of TERMINALS) {
      if (!intent.terminalDirty.has(term)) intent.terminals[term] = terminalDesire(shape, term);
    }
    const parent = sourceParentRef(shape);
    if (parent && !intent.parentDirty) {
      intent.parent = parent;
      intent.fromParent = parent;
    }
  };

  /** A fast capture of the live order before an index change is applied. */
  const captureOrderBefore = (parentId: string) => {
    const key = parentKey(parentRefForId(parentId));
    if (orderBefore.has(key)) return;
    orderBefore.set(key, { parent: parentRefForId(parentId), members: liveRefs(parentId) });
  };

  const recordOrder = (parentId: string) => {
    captureOrderBefore(parentId);
    const key = parentKey(parentRefForId(parentId));
    const before = orderBefore.get(key);
    orderBefore.delete(key);
    const members = liveRefs(parentId);
    const existing = orders.get(key);
    if (existing) {
      existing.members = members;
      existing.seq = ++editSeq;
    } else {
      orders.set(key, { seq: ++editSeq, parent: before?.parent ?? parentRefForId(parentId), before: before?.members ?? members, members });
    }
    schedule(0);
  };

  (globalThis as typeof globalThis & { __solidrawPendingProvisionals?: () => number }).__solidrawPendingProvisionals =
    () => {
      let n = 0;
      for (const intent of intents.values()) if (!intent.source && (intent.state === "pending" || intent.state === "inserted")) n++;
      return n;
    };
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

  const patchFor = (intent: ShapeIntent) => {
    const changed: PatchProps = {};
    for (const [k, v] of Object.entries(intent.desired)) if (intent.base[k] !== v) changed[k] = v;
    const bound = intent.shape.type === "arrow" && TERMINALS.some((term) => intent.terminals[term]?.kind === "target");
    return { now: intent.desired, filtered: filterPatchProps(intent.shape, changed, bound) };
  };

  const pendingProvisionals = () => {
    let n = 0;
    for (const intent of intents.values()) if (!intent.source && (intent.state === "pending" || intent.state === "inserted")) n++;
    return n;
  };

  const hasPendingWriteback = () => {
    if (running !== null || timer !== null) return true;
    if (groupWraps.size > 0 || pendingUnwrap.size > 0 || orders.size > 0) return true;
    for (const intent of intents.values()) {
      if (!intent.source) return true;
      if (!intent.exists || intent.parentDirty || intent.terminalDirty.size > 0) return true;
      if (Object.keys(patchFor(intent).filtered).length > 0) return true;
    }
    return false;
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
  flushIdle = async () => {
    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline) {
      const remaining = deadline - Date.now();
      if (running) { await Promise.race([running, sleep(remaining)]); continue; }
      if (gestureActive()) { await sleep(Math.min(25, remaining)); continue; }
      // No flush can replay intent against a locator that has not arrived, and
      // the insert response itself is what ends the wait. Do not resolve while
      // a provisional has queued work.
      if (pendingProvisionals() > 0) { await sleep(Math.min(25, remaining)); continue; }
      if (!hasPendingWriteback()) return;
      if (timer) { clearTimeout(timer); timer = null; }
      await Promise.race([startFlush(), sleep(remaining)]);
    }
    throw new Error("Canvas write-back did not finish within 15 seconds.");
  };

  clearOrderSnapshotHook = () => orderBefore.clear();

  const isUserEdit = (source: string) => source !== "remote" && !isApplyingScene();

  onReconcile((_stats, reason) => {
    if (reason === "mount" || reason === "fallback") {
      orderBefore.clear();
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
    const intent = touchIntent(next, prev);
    if (!intent) return next;
    if (prev.parentId !== next.parentId) {
      const desired = immediateParentRef(next);
      // tldraw reparents its own children while groups are built/dissolved and
      // while a binding is drawn. Only a move that differs from the parent the
      // source already has is the user's intent.
      const known = sourceParentRef(next) ?? sourceParentRef(prev);
      if (dissolvingGroups.has(prev.parentId as TLShapeId)) {
        // The unwrap moves the children in JSX; no extra move is wanted.
        intent.parent = known ?? intent.fromParent;
        intent.parentDirty = false;
      } else if (desired.kind === "unmanaged") {
        // An unmanaged tldraw group is being wrapped; the wrapper moves the
        // children in JSX. A move intent here would race the wrap.
        intent.parent = known ?? intent.fromParent;
        intent.parentDirty = false;
        groupWraps.add(desired.id);
      } else {
        const unchanged = !!known && sameParent(desired, known);
        intent.parent = unchanged ? known! : desired;
        intent.parentDirty = !unchanged;
        const newParent = editor.getShape(next.parentId);
        if (newParent?.type === "group" && !sourceOf(newParent) && !intentFor(newParent)) groupWraps.add(newParent.id);
      }
    }
    if (next.type === "arrow") {
      const p0 = prev.props as { start?: unknown; end?: unknown };
      const p1 = next.props as { start?: unknown; end?: unknown };
      for (const term of TERMINALS) {
        if (JSON.stringify(p0[term]) !== JSON.stringify(p1[term])) {
          intent.terminals[term] = terminalDesire(next, term);
          intent.terminalDirty.add(term);
        }
      }
    }
    if (prev.index !== next.index) captureOrderBefore(String(next.parentId));
    schedule();
    return next;
  });

  editor.sideEffects.registerAfterChangeHandler("shape", (prev, next, source) => {
    if (bypassCanvasSync) return;
    if (!isUserEdit(source)) { rebaseFromScene(next); return; }
    if (prev.index !== next.index) recordOrder(String(next.parentId));
    if (prev.parentId !== next.parentId) schedule(0);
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
    const existing = intentFor(shape);
    if (existing) {
      // History re-created a shape whose intent already exists. Undo of a
      // provisional delete clears the delete; it never re-inserts a duplicate.
      if (!existing.exists) {
        existing.exists = true;
        existing.seq = ++editSeq;
        existing.shape = shape;
        existing.shapeId = shape.id;
        byShape.set(shape.id, existing.key);
        schedule(0);
      }
      return;
    }
    if (shape.type === "group" && !sourceOf(shape)) {
      groupWraps.add(shape.id);
      schedule(150);
      return;
    }
    if (sourceOf(shape) || !tagForNewShape(shape)) return;
    const tag = tagForNewShape(shape)!;
    const parent = managedParentRef(shape);
    const parentIntent = parent.kind === "provisional" ? intents.get(parent.key) : undefined;
    const file =
      parent.kind === "page"
        ? parent.file
        : parent.kind === "source"
          ? parent.source.file
          : parentIntent?.file ?? pageFile();
    const key = `prov:${crypto.randomUUID()}`;
    const intent: ShapeIntent = {
      key,
      seq: ++editSeq,
      shapeId: shape.id,
      shape,
      desired: shapeToPatchProps(shape, editor),
      file,
      tag,
      base: {},
      exists: true,
      state: "pending",
      fromParent: parent,
      parent,
      parentDirty: false,
      terminals: {},
      terminalDirty: new Set(),
    };
    if (shape.type === "arrow") {
      for (const term of TERMINALS) {
        intent.terminals[term] = terminalDesire(shape, term);
        intent.terminalDirty.add(term);
      }
    }
    intents.set(key, intent);
    byShape.set(shape.id, key);
    schedule();
  });

  editor.sideEffects.registerBeforeDeleteHandler("shape", (shape, source) => {
    if (bypassCanvasSync || !isUserEdit(source)) return;
    const src = sourceOf(shape);
    if (shape.type === "group" && src) {
      pendingUnwrap.set(shape.id, src);
      dissolvingGroups.add(shape.id);
      queueMicrotask(() => dissolvingGroups.delete(shape.id));
      for (const [key, order] of [...orders]) {
        if (order.parent.kind === "source" && order.parent.source.key === src.key) orders.delete(key);
      }
      schedule(0);
      return;
    }
    const intent = intentFor(shape) ?? (src ? ensureIntent(shape) : undefined);
    if (!intent) return;
    if (intent.state === "pending" && !intent.source) {
      // The insert never left: cancelling the create is the whole edit.
      intents.delete(intent.key);
      byShape.delete(shape.id);
      schedule(0);
      return;
    }
    intent.exists = false;
    intent.seq = ++editSeq;
    intent.shape = shape;
    schedule(0);
  });

  /** Capture the terminal after the binding transaction settles, not mid-change. */
  const recordTerminalSoon = (arrowId: TLShapeId, term: Terminal) => {
    const arrow = editor.getShape(arrowId);
    if (arrow) recordTerminal(arrow, term);
    queueMicrotask(() => {
      const shape = editor.getShape(arrowId);
      if (shape) recordTerminal(shape, term);
    });
    schedule(150);
  };
  editor.sideEffects.registerAfterCreateHandler("binding", (binding, source) => {
    if (!isUserEdit(source) || binding.type !== "arrow") return;
    recordTerminalSoon(binding.fromId, (binding.props as { terminal: Terminal }).terminal);
  });
  editor.sideEffects.registerBeforeDeleteHandler("binding", (binding, source) => {
    if (!isUserEdit(source) || binding.type !== "arrow") return;
    // A before-delete still sees the binding; recapture after it is gone so a
    // detached terminal becomes the literal point, not a stale ref.
    const arrow = editor.getShape(binding.fromId);
    const term = (binding.props as { terminal: Terminal }).terminal;
    if (arrow) recordTerminal(arrow, term);
    queueMicrotask(() => {
      const shape = editor.getShape(binding.fromId);
      if (shape) recordTerminal(shape, term);
    });
    schedule(150);
  });
  editor.sideEffects.registerBeforeChangeHandler("binding", (prev, next, source) => {
    if (!isUserEdit(source) || next.type !== "arrow") return next;
    recordTerminalSoon(next.fromId, (next.props as { terminal: Terminal }).terminal);
    return next;
  });

  editor.on("event", (info) => {
    if (info.name === "pointer_up" || info.name === "key_up") schedule(0);
  });

  const resolveShapeRef = (ref: ShapeRef): ShapeRef | "wait" | undefined => {
    if (ref.kind === "source") return ref;
    const intent = intents.get(ref.key);
    if (!intent) return undefined;
    if (intent.source) return { kind: "source", source: intent.source, shapeId: intent.shapeId };
    if (intent.state === "pending" || intent.state === "inserted") return "wait";
    return undefined;
  };

  const resolveParentRef = (parent: ParentRef): { source: AdoptedSource; handle: string } | "wait" | undefined => {
    if (parent.kind === "page") {
      const src = pageParentSource(editor, parent.file, sceneRoot);
      if (!src) return undefined;
      const source = adoptedSource(src);
      // The scene root holds in every revision; pair it with the revision the
      // canvas has actually applied, not the file's newer on-disk revision.
      const applied = appliedSourceRevision(source.file);
      if (applied) source.revision = applied;
      return { source, handle: `parent:${source.file}#${source.stableId}` };
    }
    if (parent.kind === "source") return { source: parent.source, handle: `src:${parent.source.key}` };
    if (parent.kind === "provisional") {
      const intent = intents.get(parent.key);
      if (!intent) return undefined;
      if (intent.source) return { source: intent.source, handle: `src:${intent.source.key}` };
      if (intent.state === "pending" || intent.state === "inserted") return "wait";
      return undefined;
    }
    return undefined;
  };

  /** Update every logical reference to an adopted provisional. */
  function resolveProvisionalRefs(provKey: string, source: AdoptedSource, parentReplacement: ParentRef = sourceRef(source)) {
    const refReplacement = sourceRef(source);
    for (const intent of intents.values()) {
      if (intent.parent.kind === "provisional" && intent.parent.key === provKey) intent.parent = parentReplacement;
      if (intent.fromParent.kind === "provisional" && intent.fromParent.key === provKey) intent.fromParent = parentReplacement;
      for (const term of TERMINALS) {
        const desire = intent.terminals[term];
        if (desire?.kind === "target" && desire.ref.kind === "provisional" && desire.ref.key === provKey) {
          intent.terminals[term] = { kind: "target", ref: refReplacement };
        }
      }
    }
    for (const [key, order] of [...orders]) {
      if (order.parent.kind === "provisional" && order.parent.key === provKey) {
        orders.delete(key);
        order.parent = parentReplacement;
        const next = parentKey(parentReplacement);
        const cur = orders.get(next);
        if (!cur || order.seq >= cur.seq) orders.set(next, order);
      }
      order.before = order.before.map((ref) => (ref.kind === "provisional" && ref.key === provKey ? refReplacement : ref));
      order.members = order.members.map((ref) => (ref.kind === "provisional" && ref.key === provKey ? refReplacement : ref));
    }
  }

  /**
   * Adoption transfers identity, never intent. If the scene already made a
   * canonical shape and the user edited it, the newer edit sequence wins.
   */
  function adoptIdentity(
    provKey: string,
    source: AdoptedSource,
    liveShapeId: TLShapeId,
    parentReplacement?: ParentRef,
  ) {
    const prov = intents.get(provKey);
    if (!prov) return;
    const sourceKey = `src:${source.key}`;
    const canonical = intents.get(sourceKey);
    const winner = canonical && canonical.seq > prov.seq ? canonical : prov;
    intents.delete(provKey);
    intents.delete(sourceKey);
    winner.key = sourceKey;
    winner.source = source;
    winner.state = "adopted";
    winner.shapeId = liveShapeId;
    winner.file = source.file;
    intents.set(sourceKey, winner);
    byShape.set(liveShapeId, sourceKey);
    if (liveShapeId !== prov.shapeId) byShape.delete(prov.shapeId);
    resolveProvisionalRefs(provKey, source, parentReplacement);
  }

  /**
   * Publish the locator returned for a provisional insert and return the live
   * shape that represents it. A canonical shape created by an earlier scene
   * update is kept; its children are moved off the provisional before it is
   * deleted so a newly drawn child is not destroyed with it.
   */
  const promoteProvisional = (
    provId: TLShapeId,
    intent: ShapeIntent,
    res: { stableId: string; line?: number | null; column?: number | null; revision: string },
  ): { id: TLShapeId; source: AdoptedSource; replacement?: ParentRef } => {
    const source: AdoptedSource = {
      key: `${intent.file}#${res.stableId}`,
      file: intent.file,
      stableId: res.stableId,
      line: res.line ?? 0,
      column: res.column ?? 0,
      tag: intent.tag,
      revision: res.revision,
    };
    const expectKey = source.key;
    const exact = editor
      .getCurrentPageShapes()
      .find((s) => s.id !== provId && sourceOf(s)?.key === expectKey && sourceOf(s)?.revision === res.revision);
    const canonical =
      exact ??
      editor.getCurrentPageShapes().find((s) => s.id !== provId && sourceOf(s)?.key === expectKey);
    if (canonical) {
      const canonicalShape = editor.getShape(canonical.id);
      const isContainer = canonicalShape?.type === "frame" || canonicalShape?.type === "group";
      const replacement: ParentRef = isContainer
        ? { kind: "source", source: adoptedSource(sourceOf(canonical)!), shapeId: canonical.id }
        : canonicalShape?.parentId
          ? parentRefForId(String(canonicalShape.parentId))
          : { kind: "page", file: source.file };
      const children = editor.getSortedChildIdsForParent(provId).filter((id) => editor.getShape(id));
      withoutCanvasSync(() => {
        editor.store.mergeRemoteChanges(() =>
          editor.run(() => {
            if (children.length) editor.reparentShapes(children, isContainer ? canonical.id : canonicalShape!.parentId);
            editor.deleteShapes([provId]);
          }, { history: "ignore" }),
        );
      });
      selectAfterReconcile = expectKey;
      return { id: canonical.id, source, replacement };
    }
    if (!editor.getShape(provId)) {
      selectAfterReconcile = expectKey;
      return { id: provId, source };
    }
    withoutCanvasSync(() => {
      editor.run(() => {
        editor.updateShape({
          id: provId,
          type: intent.shape.type,
          meta: {
            ...(editor.getShape(provId)?.meta ?? {}),
            solidrawKey: expectKey,
            solidrawFile: source.file,
            solidrawLine: res.line ?? 0,
            solidrawColumn: res.column ?? 0,
            solidrawStableId: res.stableId,
            solidrawTag: intent.tag,
          },
        });
      }, { history: "ignore" });
      adoptShapeSource(provId, { key: source.key, file: source.file, stableId: source.stableId, line: source.line, column: source.column, tag: source.tag, revision: source.revision });
    });
    selectAfterReconcile = expectKey;
    return { id: provId, source };
  };

  /**
   * Our own writes can renumber stable ids; HMR can replace the instance that
   * represents a logical shape. Re-anchor each record to the renderer's current
   * source map before building a batch, so a record never names a sibling that
   * inherited its old positional id.
   */
  function refreshRecordIdentities() {
    const refreshRef = (ref: ShapeRef): ShapeRef => {
      if (ref.kind !== "source") return ref;
      const live = liveShapeForSource(ref.source);
      const src = live && sourceOf(live);
      return live && src ? { kind: "source", source: adoptedSource(src), shapeId: live.id } : ref;
    };
    for (const intent of intents.values()) {
      if (!intent.source) continue;
      const live = editor.getShape(intent.shapeId) ?? liveShapeForSource(intent.source);
      const src = live && sourceOf(live);
      if (!live || !src) continue;
      intent.shapeId = live.id;
      byShape.set(live.id, intent.key);
      intent.source = adoptedSource(src);
      const parent = sourceParentRef(live);
      if (parent) {
        intent.fromParent = parent;
        if (!intent.parentDirty) intent.parent = parent;
      }
      for (const term of TERMINALS) {
        const desire = intent.terminals[term];
        if (desire?.kind !== "target") continue;
        intent.terminals[term] = { kind: "target", ref: refreshRef(desire.ref) };
      }
    }
    for (const order of orders.values()) {
      order.parent = order.parent.kind === "source" ? refreshRef(order.parent) : order.parent;
      order.before = order.before.map(refreshRef);
      order.members = order.members.map(refreshRef);
    }
  }

  async function flush() {
    flushing = true;
    await refreshSceneRoot();
    refreshRecordIdentities();
    const batch = new CanvasBatch(editor, writer);
    /** tldraw groups written as <group>: the scene, not this shape, represents them afterwards. */
    const wrapped = new Map<TLShapeId, string>();
    const written = new Map<string, string>();
    let anyRefused = false;
    type ResolvedParent = { source: AdoptedSource; handle: string };

    const refused = (error: string, reload = false) => {
      anyRefused = true;
      console.warn("[solidraw] source edit refused:", error);
      window.dispatchEvent(new CustomEvent("solidraw:source-edit-refused", { detail: error }));
      const provisionalIds = new Set<TLShapeId>();
      for (const intent of intents.values()) if (!intent.source) provisionalIds.add(intent.shapeId);
      for (const id of groupWraps) provisionalIds.add(id);
      for (const id of wrapped.keys()) provisionalIds.add(id);
      intents.clear(); byShape.clear(); orders.clear(); orderBefore.clear();
      groupWraps.clear(); pendingUnwrap.clear(); dissolvingGroups.clear();
      if (timer) { clearTimeout(timer); timer = null; }
      withoutCanvasSync(() => {
        editor.store.mergeRemoteChanges(() => {
          editor.run(() => editor.deleteShapes([...provisionalIds].filter((id) => editor.getShape(id) && !sourceOf(editor.getShape(id)))), { history: "ignore" });
        });
      });
      reconcile("restore");
      if (reload) {
        sessionStorage.setItem(SOURCE_EDIT_REFUSED_KEY, error);
        if (activeEntryFile) sessionStorage.setItem("solidraw:restore-page", activeEntryFile);
        window.location.reload();
      }
    };

    type PatchApplied = { intent: ShapeIntent; sent: PatchProps; seq: number; file: string };
    type ParentApplied = { intent: ShapeIntent; parent: ParentRef; seq: number; file: string };
    type DeleteApplied = { intent: ShapeIntent; seq: number; file: string };
    type TerminalApplied = { intent: ShapeIntent; terms: Terminal[]; desires: Partial<Record<Terminal, TerminalDesire>>; file: string };
    type InsertApplied = { intent: ShapeIntent; handle: TLShapeId; seq: number; file: string };
    type OrderApplied = { key: string; order: OrderIntent };
    const patchApplied: PatchApplied[] = [];
    const parentApplied: ParentApplied[] = [];
    const deleteApplied: DeleteApplied[] = [];
    const terminalApplied: TerminalApplied[] = [];
    const insertApplied: InsertApplied[] = [];
    const orderApplied: OrderApplied[] = [];
    const insertedThisFlush = new Set<TLShapeId>();
    const reparentedThisFlush = new Set<string>();
    const unwritable = new Map<string, string>();

    const sourceHandle = (source: AdoptedSource) => `src:${source.key}`;

    const writeTerminals = (intent: ShapeIntent, file: string, created: boolean) => {
      if (!intent.terminalDirty.size || intent.shape.type !== "arrow") return;
      if (!created && !intent.source) return;
      const arrowHandle = created ? intent.shapeId : sourceHandle(intent.source!);
      if (!created) batch.source(arrowHandle, intent.source!);
      const terms: Terminal[] = [];
      const desires: Partial<Record<Terminal, TerminalDesire>> = {};
      for (const term of [...intent.terminalDirty]) {
        const desire = intent.terminals[term];
        if (!desire) { intent.terminalDirty.delete(term); continue; }
        const binding = editor
          .getBindingsFromShape(intent.shapeId, "arrow")
          .find((b) => (b.props as { terminal: string }).terminal === term);
        let value: string | { ref: string };
        if (desire.kind === "target") {
          const resolved = resolveShapeRef(desire.ref);
          if (resolved === "wait") continue;
          if (!resolved) throw new Error("Arrow target no longer exists");
          if (resolved.kind !== "source") continue;
          if (resolved.source.file !== file) throw new Error("Arrow target has no source locator in this file");
          value = { ref: batch.source(`src:${resolved.source.key}`, resolved.source) };
        } else {
          value = JSON.stringify({ x: desire.x, y: desire.y });
          if (binding) withoutCanvasSync(() => editor.deleteBindings([binding]));
        }
        batch.operation(file, { method: "patchArrowTerminal", target: arrowHandle, prop: term, value });
        terms.push(term);
        desires[term] = desire;
      }
      if (terms.length) terminalApplied.push({ intent, terms, desires, file });
    };

    /** Source elements removed by an unwrap earlier in this same batch. */
    const unwrappingNow = new Set<string>();
    const orderResolve = (ref: ShapeRef): ShapeRef | "wait" | undefined => {
      if (ref.kind === "source" && unwrappingNow.has(ref.source.key)) return undefined;
      const alive = (r: ShapeRef): boolean => {
        if (r.kind === "provisional") return !!intents.get(r.key);
        const intent = intents.get(`src:${r.source.key}`);
        if (intent && !intent.exists) return false;
        if (intent) return true;
        return editor.getCurrentPageShapes().some((s) => sourceOf(s)?.key === r.source.key);
      };
      if (!alive(ref)) return undefined;
      return resolveShapeRef(ref);
    };

    const sameRefs = (a: ShapeRef[], b: ShapeRef[]) =>
      a.length === b.length && a.every((ref, i) => refKey(ref) === refKey(b[i]!));

    try {
      const uw = [...pendingUnwrap.entries()];
      pendingUnwrap.clear();
      for (const [, src] of uw) unwrappingNow.add(src.key ?? `${src.file}#${src.stableId}`);
      for (const [id, src] of uw) {
        batch.operation(src.file, { method: "unwrapJsxGroup", target: batch.source(id, src) });
      }

      // Parent moves. A provisional parent is a logical identity; wait for its
      // adoption rather than reading a live parent shape at replay time.
      for (const intent of intents.values()) {
        if (!intent.source || !intent.parentDirty || !intent.exists) continue;
        if (intent.parent.kind === "unmanaged") {
          // A tldraw group wrap owns this structure; see groupWraps.
          intent.parent = intent.fromParent;
          intent.parentDirty = false;
          continue;
        }
        const parent = resolveParentRef(intent.parent);
        if (parent === "wait") continue;
        if (!parent) {
          unwritable.set(intent.key, `${intent.source.key} cannot move into an unmanaged parent`);
          continue;
        }
        const previous = resolveParentRef(intent.fromParent);
        if (previous && previous !== "wait" && previous.source.key === parent.source.key) {
          intent.parentDirty = false;
          continue;
        }
        const target = batch.source(sourceHandle(intent.source), intent.source);
        const parentHandle = batch.source(parent.handle, parent.source);
        const props = shapeToPatchProps(intent.shape, editor);
        batch.operation(intent.source.file, {
          method: "moveJsxToParent",
          target,
          parent: parentHandle,
          props: { x: props.x!, y: props.y!, rotation: props.rotation! },
        });
        reparentedThisFlush.add(intent.key);
        parentApplied.push({ intent, parent: intent.parent, seq: intent.seq, file: intent.source.file });
      }

      // Arrows already in source.
      for (const intent of intents.values()) {
        if (intent.source && intent.exists && intent.shape.type === "arrow") writeTerminals(intent, intent.source.file, false);
      }

      // Props and deletes.
      for (const intent of intents.values()) {
        if (!intent.source || unwritable.has(intent.key)) continue;
        if (!intent.exists) {
          batch.operation(intent.source.file, { method: "deleteJsxElement", target: batch.source(sourceHandle(intent.source), intent.source) });
          deleteApplied.push({ intent, seq: intent.seq, file: intent.source.file });
          continue;
        }
        const { now, filtered } = patchFor(intent);
        if (reparentedThisFlush.has(intent.key)) { delete filtered.x; delete filtered.y; delete filtered.rotation; }
        if (!Object.keys(filtered).length) continue;
        batch.operation(intent.source.file, { method: "patchJsxProps", target: batch.source(sourceHandle(intent.source), intent.source), props: filtered });
        patchApplied.push({ intent, sent: now, seq: intent.seq, file: intent.source.file });
      }

      // Z-order. Members are logical identities; a member deleted while the
      // order was pending is dropped, and the surviving relative order is kept.
      for (const [key, order] of [...orders]) {
        const parent = resolveParentRef(order.parent);
        if (parent === "wait") continue;
        if (!parent) { orders.delete(key); continue; }
        const parentLiveId =
          order.parent.kind === "page"
            ? String(editor.getCurrentPageId())
            : order.parent.kind === "source"
              ? String(liveShapeForSource(order.parent.source)?.id ?? "")
              : "";
        const stillInParent = (ref: ShapeRef) => {
          if (ref.kind === "provisional" || !parentLiveId) return true;
          const live = liveShapeForSource(ref.source);
          // A member that moved out of this parent is not part of its order.
          return !live || String(live.parentId) === parentLiveId;
        };
        const resolvedMembers: ShapeRef[] = [];
        let wait = false;
        for (const ref of order.members) {
          const resolved = orderResolve(ref);
          if (resolved === "wait") { wait = true; break; }
          if (!resolved || !stillInParent(resolved)) continue;
          if (resolved.kind === "source" && resolved.source.file === parent.source.file) resolvedMembers.push(resolved);
        }
        if (wait) continue;
        const resolvedBefore: ShapeRef[] = [];
        for (const ref of order.before) {
          const resolved = orderResolve(ref);
          if (resolved === "wait" || !resolved || !stillInParent(resolved)) continue;
          if (resolved.kind === "source" && resolved.source.file === parent.source.file) resolvedBefore.push(resolved);
        }
        if (resolvedMembers.length < 2) { orders.delete(key); continue; }
        if (sameRefs(resolvedBefore, resolvedMembers)) { orders.delete(key); continue; }
        const parentHandle = batch.source(parent.handle, parent.source);
        batch.operation(parent.source.file, {
          method: "reorderJsxChildren",
          parent: parentHandle,
          children: resolvedMembers.map((ref) => (ref.kind === "source" ? batch.source(`src:${ref.source.key}`, ref.source) : batch.source(`prov:${ref.key}`, intents.get(ref.key)!.source!))),
        });
        orderApplied.push({ key, order });
        orders.delete(key);
      }

      // Inserts, parent source first. A child whose parent is still in flight
      // keeps its record and waits; it is never silently moved to the page.
      for (const intent of intents.values()) {
        if (intent.source || intent.state !== "pending" || !intent.exists) continue;
        const parent = resolveParentRef(intent.parent);
        if (parent === "wait") continue;
        if (!parent) throw new Error(`No managed parent for new ${intent.tag}`);
        let shape = editor.getShape(intent.shapeId);
        if (!shape) {
          // HMR deleted the provisional instance; the record still owns the
          // element, so restore a canvas instance for the insert handle.
          const nextId = `shape:solidraw-${crypto.randomUUID()}` as TLShapeId;
          withoutCanvasSync(() => editor.run(() => editor.createShape({ ...intent.shape, id: nextId } as never), { history: "ignore" }));
          shape = editor.getShape(nextId);
          if (!shape) continue;
          byShape.delete(intent.shapeId);
          intent.shape = shape;
          intent.shapeId = nextId;
          byShape.set(nextId, intent.key);
        }
        const base = shapeToPatchProps(shape, editor);
        let props = { ...base };
        props = filterInsertProps(shape, props);
        if (!props.rotation) delete props.rotation;
        if (props.opacity === 1) delete props.opacity;
        if (intent.tag === "text" && !String(props.text ?? "").trim()) {
          intents.delete(intent.key);
          byShape.delete(shape.id);
          continue;
        }
        if (intent.tag === "arrow") {
          delete props.start;
          delete props.end;
          for (const k of Object.keys(props)) {
            if (["x", "y", "color", "kind", "arrowheadStart", "arrowheadEnd", "bend", "text", "scale"].includes(k)) continue;
            delete props[k];
          }
        }
        intent.base = base;
        intent.desired = base;
        intent.state = "inserted";
        intent.file = parent.source.file;
        const parentHandle = batch.source(parent.handle, parent.source);
        batch.operation(intent.file, { method: "insertJsxChild", parent: parentHandle, tag: intent.tag, props, as: shape.id });
        insertedThisFlush.add(shape.id);
        insertApplied.push({ intent, handle: shape.id, seq: intent.seq, file: intent.file });
        if (intent.shape.type === "arrow") writeTerminals(intent, intent.file, true);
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
        const children = childShapes.filter((s) => sourceOf(s) || pendingIntent(s));
        if (children.length < 2 || children.some((s) => pendingIntent(s) && !insertedThisFlush.has(s.id))) {
          groupWraps.add(gid);
          schedule(120);
          continue;
        }
        const managedChild = children.find((s) => sourceOf(s));
        const child = managedChild && sourceOf(managedChild);
        const parentSid = child?.stableId.includes(".") ? child.stableId.replace(/\.[^.]+$/, "") : "__root__";
        const parentShape = child && editor.getCurrentPageShapes().find((s) => s.meta?.solidrawFile === child.file && s.meta?.solidrawStableId === parentSid);
        let parentSrc: AdoptedSource | undefined;
        if (child) {
          const ps = sourceOf(parentShape);
          parentSrc = ps ? adoptedSource(ps) : adoptedSource({ ...child, stableId: "__root__", tag: "__root__" });
        } else {
          const pi = pendingIntent(children[0]!);
          const rp = pi ? resolveParentRef(pi.parent) : undefined;
          if (rp === "wait") { groupWraps.add(gid); schedule(120); continue; }
          parentSrc = rp ? rp.source : undefined;
        }
        if (!parentSrc) continue;
        const childFiles = children.map((s) => sourceOf(s)?.file ?? pendingIntent(s)?.file);
        if (childFiles.some((f) => f !== parentSrc!.file)) throw new Error("Cannot group elements from different source files");
        const gp = shapeToPatchProps(group, editor);
        const groupProps: PatchProps = { x: gp.x as number, y: gp.y as number };
        if (gp.rotation) groupProps.rotation = gp.rotation as number;
        if (gp.opacity != null && gp.opacity !== 1) groupProps.opacity = gp.opacity as number;
        const parent = batch.source(`parent:${parentSrc.file}#${parentSrc.stableId}`, parentSrc);
        batch.operation(parentSrc.file, {
          method: "wrapJsxChildrenInGroup",
          parent,
          children: children.map((s) => (pendingIntent(s) ? s.id : batch.source(sourceHandle(sourceOf(s)!), sourceOf(s)!))),
          props: groupProps,
          as: gid,
        });
        wrapped.set(gid, parentSrc.file);
      }

      for (const fileBatch of batch.files.values()) {
        if (!fileBatch.operations.length) continue;
        const result = await writer.send(fileBatch, batch.rebased.has(fileBatch.file));
        if (!result.ok) { refused(result.error, !!result.conflict); continue; }
        written.set(fileBatch.file, result.revision);
        for (const applied of insertApplied) {
          if (applied.file !== fileBatch.file) continue;
          const loc = result.locators[applied.handle];
          if (!loc) { refused(`The server returned no locator for a new element in ${fileBatch.file}`); continue; }
          const promoted = promoteProvisional(applied.handle, applied.intent, { ...loc, revision: result.revision });
          adoptIdentity(applied.intent.key, promoted.source, promoted.id, promoted.replacement);
          schedule(0);
        }
        for (const applied of patchApplied) {
          if (applied.file !== fileBatch.file) continue;
          if (intents.get(applied.intent.key) !== applied.intent) continue;
          applied.intent.base = applied.sent;
        }
        for (const applied of parentApplied) {
          if (applied.file !== fileBatch.file) continue;
          if (intents.get(applied.intent.key) !== applied.intent) continue;
          applied.intent.fromParent = applied.parent;
          if (applied.intent.seq === applied.seq) applied.intent.parentDirty = false;
        }
        for (const applied of deleteApplied) {
          if (applied.file !== fileBatch.file) continue;
          if (intents.get(applied.intent.key) !== applied.intent) continue;
          if (!applied.intent.exists && applied.intent.seq === applied.seq) {
            intents.delete(applied.intent.key);
            byShape.delete(applied.intent.shapeId);
          }
        }
        for (const applied of terminalApplied) {
          if (applied.file !== fileBatch.file) continue;
          if (intents.get(applied.intent.key) !== applied.intent) continue;
          for (const term of applied.terms) {
            if (sameTerminal(applied.intent.terminals[term], applied.desires[term])) applied.intent.terminalDirty.delete(term);
            const desire = applied.desires[term];
            if (desire?.kind === "target") ensureCanvasBinding(applied.intent, term, desire);
          }
        }
        for (const applied of orderApplied) {
          if (orders.get(applied.key) === applied.order) orders.delete(applied.key);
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
        for (const key of unwritable.keys()) {
          const intent = intents.get(key);
          if (intent) { intent.parent = intent.fromParent; intent.parentDirty = false; }
        }
        for (const [file, revision] of written) await writer.waitForScene(file, revision, Date.now() + 6000);
        reconcile("restore");
      }
      if (!anyRefused && [...batch.files.values()].some((b) => b.operations.length)) window.dispatchEvent(new Event("solidraw:source-edit-accepted"));
    } catch (e) {
      refused(e instanceof Error ? e.message : String(e));
    } finally {
      groupWrapInProgress = false;
      flushing = false;
    }
    if (groupWraps.size > 0) schedule(120);
  }

  /**
   * Find the live instance of a logical source element. Our own writes can
   * renumber stable ids; the writer's receipts translate the recorded locator
   * to the revision the renderer has applied.
   */
  function liveShapeForSource(source: AdoptedSource): TLShape | undefined {
    let locator: { stableId: string; line: number; column: number; tag: string } = source;
    const applied = appliedSourceRevision(source.file);
    if (applied && applied !== source.revision) {
      const translated = writer.translate(source.file, source.revision, applied, source);
      if (translated) locator = translated;
    }
    return editor
      .getCurrentPageShapes()
      .find((s) => sourceOf(s)?.file === source.file && sourceOf(s)?.stableId === locator.stableId && sourceOf(s)?.tag === locator.tag);
  }

  /** Restore the canvas binding a source ref implies when a scene update removed it. */
  function ensureCanvasBinding(intent: ShapeIntent, term: Terminal, desire: TerminalDesire) {
    if (desire.kind !== "target") return;
    const ref = desire.ref;
    const arrow =
      (intent.source ? liveShapeForSource(intent.source) : undefined) ??
      editor.getShape(intent.shapeId);
    if (arrow && arrow.id !== intent.shapeId) {
      byShape.delete(intent.shapeId);
      intent.shapeId = arrow.id;
      byShape.set(arrow.id, intent.key);
    }
    const targetShapeId =
      ref.kind === "source"
        ? liveShapeForSource(ref.source)?.id
        : editor.getShape(ref.shapeId ?? ("" as TLShapeId))?.id;
    if (!arrow || arrow.type !== "arrow" || !targetShapeId) return;
    const existing = editor.getBindingsFromShape(arrow.id, "arrow").find((b) => (b.props as { terminal: string }).terminal === term);
    if (existing) return;
    withoutCanvasSync(() => editor.store.mergeRemoteChanges(() => editor.run(() => {
      editor.createBinding({
        type: "arrow",
        fromId: arrow.id,
        toId: targetShapeId,
        props: { terminal: term, normalizedAnchor: { x: 0.5, y: 0.5 }, isExact: false, isPrecise: false, snap: "none" },
      });
    }, { history: "ignore" })));
  }
}
