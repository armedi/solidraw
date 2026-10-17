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
  resolveSceneRoot,
  richTextToPlain,
  SCENE_ROOT_STABLE_ID,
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

function isPageParent(editor: Editor, parentId: string) {
  return String(parentId) === String(editor.getCurrentPageId());
}

function managedParentSource(
  editor: Editor,
  parentId: string,
  sceneRoot: SolidrawSource | null,
): SolidrawSource | undefined {
  if (isPageParent(editor, parentId)) return sceneRoot ?? undefined;
  const parent = editor.getShape(parentId as TLShapeId);
  return metaFromShape(parent?.meta);
}

function insertManagedParent(editor: Editor, shape: TLShape, sceneRoot: SolidrawSource | null) {
  if (!sceneRoot) return undefined;
  if (isPageParent(editor, String(shape.parentId))) return sceneRoot;
  const moveOut = geometricMoveOutTarget(editor, shape, sceneRoot);
  if (moveOut) return moveOut;
  const sb = editor.getShapePageBounds(shape.id);
  if (sb) {
    for (const s of editor.getCurrentPageShapes()) {
      if (s.type !== "frame" || !metaFromShape(s.meta)) continue;
      const fb = editor.getShapePageBounds(s.id);
      if (!fb) continue;
      const outside =
        sb.x + sb.w <= fb.x || sb.x >= fb.x + fb.w || sb.y + sb.h <= fb.y || sb.y >= fb.y + fb.h;
      if (outside) return sceneRoot;
    }
  }
  return nearestManagedParent(editor, shape, sceneRoot);
}

function nearestManagedParent(editor: Editor, shape: TLShape, sceneRoot: SolidrawSource | null) {
  let pid = shape.parentId;
  while (pid && !isPageParent(editor, String(pid))) {
    const p = editor.getShape(pid);
    if (!p) break;
    const src = metaFromShape(p.meta);
    if (src) return src;
    pid = p.parentId;
  }
  if (isPageParent(editor, String(shape.parentId))) return sceneRoot ?? undefined;
  return undefined;
}

/**
 * tldraw often keeps parentId=page when a shape is dropped onto a frame.
 * Only promote page-level shapes whose center lies inside a managed frame.
 */
/** Page-level scene root when the shape sits fully outside its managed frame parent. */
function geometricMoveOutTarget(
  editor: Editor,
  shape: TLShape,
  sceneRoot: SolidrawSource | null,
): SolidrawSource | undefined {
  if (!sceneRoot || isPageParent(editor, String(shape.parentId))) return undefined;
  const parent = editor.getShape(shape.parentId);
  if (!parent || parent.type !== "frame") return undefined;
  const parentSrc = metaFromShape(parent.meta);
  if (!parentSrc) return undefined;
  const pb = editor.getShapePageBounds(parent.id);
  const sb = editor.getShapePageBounds(shape.id);
  if (!pb || !sb) return undefined;
  const outside =
    sb.x + sb.w <= pb.x || sb.x >= pb.x + pb.w || sb.y + sb.h <= pb.y || sb.y >= pb.y + pb.h;
  return outside ? sceneRoot : undefined;
}

function geometricMoveInTarget(editor: Editor, shape: TLShape): SolidrawSource | undefined {
  if (!isPageParent(editor, String(shape.parentId))) return undefined;
  const bounds = editor.getShapePageBounds(shape.id);
  if (!bounds) return undefined;
  const pt = { x: bounds.x + bounds.w / 2, y: bounds.y + bounds.h / 2 };
  const inFrame = (fb: { x: number; y: number; w: number; h: number }) =>
    pt.x >= fb.x && pt.x <= fb.x + fb.w && pt.y >= fb.y && pt.y <= fb.y + fb.h;

  const frames: { area: number; src: SolidrawSource }[] = [];
  for (const s of editor.getCurrentPageShapes()) {
    if (s.type !== "frame") continue;
    const src = metaFromShape(s.meta);
    if (!src) continue;
    const fb = editor.getShapePageBounds(s.id);
    if (!fb || !inFrame(fb)) continue;
    frames.push({ area: fb.w * fb.h, src });
  }
  frames.sort((a, b) => a.area - b.area);
  return frames[0]?.src;
}

let clearOrderSnapshotHook: (() => void) | null = null;

/** Drop stale z-order snapshots when the scene source file changes (HMR). */
export function clearCanvasOrderSnapshot() {
  clearOrderSnapshotHook?.();
}

export function wireCanvasToCode(editor: Editor, entryFile: string | null) {
  let sceneRoot: SolidrawSource | null = null;
  const refreshSceneRoot = async () => {
    if (!entryFile) {
      sceneRoot = null;
      return;
    }
    const rel = entryFile.replace(/^\//, "");
    const r = await resolveSceneRoot(rel);
    if (r.ok && r.line != null && r.column != null) {
      sceneRoot = { file: rel, line: r.line, column: r.column, stableId: SCENE_ROOT_STABLE_ID };
    }
  };
  void refreshSceneRoot();
  const patches = new Map<TLShapeId, { source: SolidrawSource; original: PatchProps }>();
  const creates = new Set<TLShapeId>();
  const deletes = new Map<TLShapeId, SolidrawSource>();
  const reparents = new Map<TLShapeId, { source: SolidrawSource; originalParent: string }>();
  const reorderParents = new Set<string>();
  /** Shapes the user changed this gesture (for geometry move-in when parentId stays page). */
  const geomCheck = new Set<TLShapeId>();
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
    const psrc = managedParentSource(editor, parentId, sceneRoot);
    const file = psrc?.file ?? String(editor.getShape(parentId as TLShapeId)?.meta?.solidrawFile ?? "");
    orderSnapshot.set(parentId, siblingKeys(editor, parentId, file).join("|"));
  };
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
    if (source !== "user") return next;
    const src = metaFromShape(next.meta);
    if (src) geomCheck.add(next.id);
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

  editor.on("event", (info) => {
    if (info.name === "pointer_up" || info.name === "key_up") schedule(0);
  });

  async function flush() {
    flushing = true;
    await refreshSceneRoot();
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
        const psrc = managedParentSource(editor, parentId, sceneRoot);
        if (!psrc) continue;
        const keys = siblingKeys(editor, parentId, psrc.file);
        if (keys.join("|") === orderSnapshot.get(parentId) || keys.length < 2) continue;
        check(await reorderJsxChildren(psrc, keys));
      }
      orderSnapshot.clear();
      // 4. Reparent (store parentId changes + geometry when tldraw keeps the old parent).
      const ms = [...reparents.entries()];
      reparents.clear();
      const reparentedIds = new Set<TLShapeId>();
      for (const [id, { source, originalParent }] of ms) {
        const shape = editor.getShape(id);
        if (!shape || String(shape.parentId) === originalParent) continue;
        const parentSrc = managedParentSource(editor, String(shape.parentId), sceneRoot);
        if (parentSrc) {
          check(await moveJsxToParent(source, parentSrc));
          reparentedIds.add(id);
        } else refused = true;
      }
      if (sceneRoot) {
        const geomCandidates = new Set<TLShapeId>([...geomCheck]);
        geomCheck.clear();
        for (const id of geomCandidates) {
          if (reparentedIds.has(id)) continue;
          const shape = editor.getShape(id);
          const source = metaFromShape(shape?.meta);
          if (!shape || !source) continue;
          const outTarget = geometricMoveOutTarget(editor, shape, sceneRoot);
          const inTarget = isPageParent(editor, String(shape.parentId)) ? geometricMoveInTarget(editor, shape) : undefined;
          const target = outTarget ?? inTarget;
          if (!target) continue;
          check(await moveJsxToParent(source, target));
        }
      } else geomCheck.clear();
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
        const parent = insertManagedParent(editor, shape, sceneRoot);
        if (!parent) {
          refused = true;
          continue;
        }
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
}
