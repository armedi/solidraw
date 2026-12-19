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
  parseSizeDecl,
  reconcile,
  setLayoutOverrideProvider,
  shapeLayout,
  type LayoutOverride,
  type ShapeLayoutInfo,
} from "vite-plugin-solidraw/renderer";
import {
  resolveSceneRoot,
  type PatchProps,
  type SolidrawSource,
} from "./design-bridge.ts";
import { shapeToPatchProps, tableChildrenSource, tagForNewShape } from "./shape-patch.ts";
import { CanvasBatch, CanvasBatchWriter, sourceOf } from "./canvas-batch.ts";
import { plainTextFromRichText } from "../shared/rich-text.ts";
import { REMOVE_PROP } from "../shared/source-batch.ts";
import {
  adoptedSource,
  desiredProps,
  exists,
  parentKey,
  sameParent,
  sameTerminal,
  sourceIndex,
  redirectTerminalDesire,
  TERMINALS,
  type AdoptedSource,
  type Change,
  type OrderIntent,
  type ParentRef,
  type PropChanges,
  type ShapeIntent,
  type ShapeRef,
  type Terminal,
  type TerminalDesire,
} from "./shape-intent.ts";
import type { ArrowBindingValues } from "./shape-intent.ts";

export { sourceOf };

/** sessionStorage hand-over of a refusal that had to reload the page. */
export const SOURCE_EDIT_REFUSED_KEY = "solidraw:source-edit-refused";

export { shapeToPatchProps };

const byIndex = (a: TLShape, b: TLShape) => (a.index < b.index ? -1 : a.index > b.index ? 1 : 0);
const round2 = (n: number) => Math.round(n * 100) / 100;
const bindingValues = (b: { normalizedAnchor: { x: number; y: number }; isExact: boolean; isPrecise: boolean; snap: string }): ArrowBindingValues => ({
  normalizedAnchor: { x: b.normalizedAnchor.x, y: b.normalizedAnchor.y },
  isExact: b.isExact,
  isPrecise: b.isPrecise,
  snap: b.snap,
});
const DEFAULT_BINDING: ArrowBindingValues = {
  normalizedAnchor: { x: 0.5, y: 0.5 },
  isExact: false,
  isPrecise: false,
  snap: "none",
};
const isDefaultBinding = (b: ArrowBindingValues) =>
  b.normalizedAnchor.x === DEFAULT_BINDING.normalizedAnchor.x &&
  b.normalizedAnchor.y === DEFAULT_BINDING.normalizedAnchor.y &&
  b.isExact === DEFAULT_BINDING.isExact &&
  b.isPrecise === DEFAULT_BINDING.isPrecise &&
  b.snap === DEFAULT_BINDING.snap;

/** Plain label carried by a `richText` patch prop (used to detect an empty insert). */
function plainOfRichProp(value: unknown): string {
  try {
    return plainTextFromRichText(JSON.parse(String(value ?? "")));
  } catch {
    return "";
  }
}
const sameRefs = (a: { key: string }[], b: { key: string }[]) =>
  a.length === b.length && a.every((ref, i) => ref.key === b[i]!.key);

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
  "flipX",
  "flipY",
  "geo",
  "isLocked",
  "richText",
]);

/**
 * Table-level JSX props. Cells travel as separate `cell:<path>` keys and are
 * routed to the cell patcher, never to the table element's attributes.
 */
const TABLE_JSX_PROPS = new Set([
  "x",
  "y",
  "w",
  "rotation",
  "opacity",
  "color",
  "labelColor",
  "fill",
  "dash",
  "font",
  "size",
  "isLocked",
]);

/** Patch keys `shapeToPatchProps` reads from the shape record, not its props. */
const RECORD_PATCH_KEYS = new Set(["x", "y", "rotation", "opacity", "isLocked"]);

function filterPatchProps(shape: TLShape, changed: PatchProps, bound: boolean): PatchProps {
  if (shape.type === "solidraw-mermaid") {
    const out: PatchProps = {};
    for (const key of ["x", "y", "rotation", "opacity"] as const) {
      if (changed[key] !== undefined) out[key] = changed[key];
    }
    return out;
  }
  if (shape.type === "solidraw-table") {
    const out: PatchProps = {};
    for (const [k, v] of Object.entries(changed)) {
      if (TABLE_JSX_PROPS.has(k) || k.startsWith("cell:")) out[k] = v;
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

const FLOW_CONTAINER_PROPS = ["direction", "gap", "padding", "align", "justify"] as const;

/**
 * Give a copy the layout declarations of the element it was copied from. The
 * shape only holds resolved sizes, which would freeze hug and fill into
 * numbers and drop the container's flow settings.
 */
function applyCopiedLayout(props: PatchProps, tag: string, layout: ShapeLayoutInfo, intoFlow: boolean): void {
  const jsx = layout.jsx;
  if (layout.container) {
    for (const key of FLOW_CONTAINER_PROPS) {
      const value = jsx[key];
      if (typeof value === "string" || typeof value === "number") props[key] = value;
      else if (Array.isArray(value)) props[key] = JSON.stringify(value);
    }
  }
  // A child's fill or hug only means something inside a flow container.
  const flowChild = !!layout.parentFlow && intoFlow;
  if (!layout.container && !flowChild) return;
  for (const axis of ["w", "h"] as const) {
    const raw = jsx[axis];
    if (raw === "fill") {
      if (flowChild) props[axis] = raw;
    } else if (raw === "hug") props[axis] = raw;
    // An omitted size is an implicit hug; a number is already on the shape.
    else if (raw == null) delete props[axis];
  }
  if (tag === "text" && flowChild && typeof jsx.w !== "number") delete props.autoSize;
  // An attached flow child takes its place from layout, not from coordinates.
  if (flowChild && layout.inFlow) {
    delete props.x;
    delete props.y;
  }
}

function filterInsertProps(shape: TLShape, props: PatchProps): PatchProps {
  const withoutRemovals = Object.fromEntries(Object.entries(props).filter(([, v]) => v !== REMOVE_PROP));
  if (shape.type === "solidraw-table") {
    // A new table is inserted from its generated rows, not from cell keys.
    const out: PatchProps = {};
    for (const [k, v] of Object.entries(withoutRemovals)) if (k !== "rows" && !k.startsWith("cell:") && TABLE_JSX_PROPS.has(k)) out[k] = v;
    return out;
  }
  if (shape.type !== "geo" && shape.type !== "solidraw-rect") return withoutRemovals;
  const out: PatchProps = {};
  for (const [k, v] of Object.entries(withoutRemovals)) if (GEO_JSX_PROPS.has(k)) out[k] = v;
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
 * Rejects if write-back is not idle within 15 seconds of the call or of the
 * last send, but never while a send is still inside the writer's budget (a
 * slow server answer may take up to WRITER_BUDGET.answerTotalMs).
 */
export function flushCanvasSyncAndIdle(): Promise<void> {
  return flushIdle?.() ?? Promise.resolve();
}

export function setCanvasSyncEntryFile(entryFile: string | null) {
  activeEntryFile = entryFile?.replace(/^\//, "") ?? null;
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, Math.max(0, ms)));
const IDLE_MS = 15_000;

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
  /**
   * Each record's *current* revision-scoped locator → its immutable id. A
   * revision is a content hash and can recur with the elements permuted, so a
   * locator from an earlier occurrence is never kept as an alias: see recordAt.
   */
  const bySource = new Map<string, string>();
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
  /** Original flow size keyword per intent, so undo can put `"fill"` / `"hug"` / omitted back. */
  const sizeRestore = new Map<string, Partial<Record<"w" | "h", { value: number; replacement: string }>>>();
  /** `"fill"` sizes a detaching drag pinned to numbers, per intent, until the child is back in its slot. */
  const detachPins = new Map<string, { w?: number; h?: number; autoSize?: true }>();
  /**
   * Layout of the element a new shape was copied from (duplicate, paste), by
   * new shape id. Flow declarations live only in JSX, so the copy's insert
   * takes them from here instead of from the resolved sizes on the shape.
   */
  const copiedLayout = new Map<TLShapeId, ShapeLayoutInfo>();

  const pageFile = () => activeEntryFile?.replace(/^\//, "") ?? sceneRoot?.file ?? "";

  /** Pending user edits are the layout pass's view of canvas truth until source catches up. */
  const overrideForShape = (shapeId: string): LayoutOverride | undefined => {
    let intent: ShapeIntent | undefined;
    const key = byShape.get(shapeId as TLShapeId);
    if (key) intent = intents.get(key);
    if (!intent) {
      for (const candidate of intents.values()) {
        if (candidate.shape?.id === shapeId) {
          intent = candidate;
          break;
        }
      }
    }
    if (!intent) return undefined;
    const override: LayoutOverride = {};
    const xChange = intent.props.x;
    const yChange = intent.props.y;
    if (xChange || yChange) {
      if (xChange?.value === REMOVE_PROP || yChange?.value === REMOVE_PROP) {
        override.detached = false;
      } else {
        const live = editor.getShape(shapeId as TLShapeId);
        const px = typeof xChange?.value === "number" ? xChange.value : live?.x;
        const py = typeof yChange?.value === "number" ? yChange.value : live?.y;
        const slot = shapeLayout(shapeId)?.slot;
        override.detached = !(
          slot && px !== undefined && py !== undefined &&
          Math.abs(px - slot.x) <= 0.5 && Math.abs(py - slot.y) <= 0.5
        );
      }
    }
    const wChange = intent.props.w;
    const hChange = intent.props.h;
    if (wChange) override.w = parseSizeDecl(wChange.value);
    if (hChange) override.h = parseSizeDecl(hChange.value);
    return Object.keys(override).length > 0 ? override : undefined;
  };
  setLayoutOverrideProvider(overrideForShape);

  const intentFor = (shape: TLShape): ShapeIntent | undefined => {
    const src = sourceOf(shape);
    const exact = src && recordAt(adoptedSource(src));
    if (exact) return exact;
    const known = byShape.get(shape.id);
    const intent = known && intents.get(known);
    if (!intent) return undefined;
    if (!src && !intent.source) return intent;
    if (src && intent.source && provenSameSource(intent.source, adoptedSource(src))) return intent;
    // Renderer reuse is not a transition of logical identity.
    byShape.delete(shape.id);
    return undefined;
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
    const intent = ensureIntent(parent);
    if (intent) return { kind: "intent", key: intent.key };
    return { kind: "unmanaged", id: parent.id };
  };

  /** The parent the source says this element already has, if it is known. */
  const sourceParentRef = (shape: TLShape): ParentRef | undefined => {
    const src = sourceOf(shape);
    if (!src) return undefined;
    if (src.parentKey === null) return { kind: "page", file: src.file };
    if (src.parentKey === undefined) return undefined; // an insert receipt has no parent metadata
    const parent = editor.getCurrentPageShapes().find((s) => sourceOf(s)?.key === src.parentKey && sourceOf(s)?.revision === src.revision);
    if (parent) return { kind: "intent", key: ensureIntent(parent)!.key };
    const at = src.parentKey.indexOf("#");
    if (at < 0) return undefined;
    const intent = ensureSourceIntent({ key: src.parentKey, file: src.parentKey.slice(0, at), stableId: src.parentKey.slice(at + 1), line: 0, column: 0, tag: "group", revision: src.revision });
    return { kind: "intent", key: intent.key };
  };

  /** Parent identity for a new element: skip unmanaged tldraw groups, as inserts do. */
  const managedParentRef = (shape: TLShape): ParentRef => {
    const ownFile = sourceOf(shape)?.file ?? pageFile();
    let parentId = shape.parentId;
    while (parentId && !isPageParent(editor, String(parentId))) {
      const parent = editor.getShape(parentId);
      if (!parent) break;
      const intent = ensureIntent(parent);
      if (intent) return { kind: "intent", key: intent.key };
      parentId = parent.parentId;
    }
    return { kind: "page", file: ownFile };
  };

  const refForShape = (shape: TLShape): ShapeRef | undefined => {
    const intent = ensureIntent(shape);
    return intent ? { kind: "intent", key: intent.key } : undefined;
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
    const intent = ensureIntent(parent);
    if (intent) return { kind: "intent", key: intent.key };
    return { kind: "unmanaged", id: parent.id };
  };

  const terminalDesire = (shape: TLShape, term: Terminal): TerminalDesire => {
    const binding = editor
      .getBindingsFromShape(shape.id, "arrow")
      .find((b) => (b.props as { terminal: string }).terminal === term);
    if (binding) {
      const target = editor.getShape(binding.toId);
      if (target) {
        const targetIntent = ensureIntent(target);
        if (targetIntent) {
          return {
            kind: "target",
            ref: { kind: "intent", key: targetIntent.key },
            binding: bindingValues(binding.props),
          };
        }
      }
    }
    const point = (shape.props as Record<string, unknown>)[term] as { x: number; y: number } | undefined;
    return { kind: "point", x: round2(point?.x ?? 0), y: round2(point?.y ?? 0) };
  };

  function bindInstance(intent: ShapeIntent, shape: TLShape) {
    for (const [id, key] of byShape) if (key === intent.key && id !== shape.id) byShape.delete(id);
    intent.shape = shape;
    byShape.set(shape.id, intent.key);
  }

  /**
   * The record whose current locator is exactly this one. An index entry is
   * proof only while it is that record's current locator; anything else is a
   * leftover from an earlier occurrence of the revision hash and is dropped.
   */
  function recordAt(source: AdoptedSource): ShapeIntent | undefined {
    const index = sourceIndex(source);
    const key = bySource.get(index);
    if (!key) return undefined;
    const intent = intents.get(key);
    if (intent?.source && sourceIndex(intent.source) === index) return intent;
    bySource.delete(index);
    return undefined;
  }

  /** Move a record to a new locator; its previous index entry goes with it. */
  function setSource(intent: ShapeIntent, source: AdoptedSource) {
    if (intent.source) {
      const old = sourceIndex(intent.source);
      if (bySource.get(old) === intent.key) bySource.delete(old);
    }
    intent.source = source;
    bySource.set(sourceIndex(source), intent.key);
  }

  function ensureSourceIntent(source: AdoptedSource): ShapeIntent {
    const existing = recordAt(source);
    if (existing) return existing;
    const intent: ShapeIntent = {
      key: crypto.randomUUID(), file: source.file, tag: source.tag,
      base: {}, props: {}, state: "adopted",
      fromParent: { kind: "page", file: source.file }, baseTerminals: {}, terminals: {},
    };
    intents.set(intent.key, intent);
    setSource(intent, source);
    return intent;
  }

  function ensureIntent(shape: TLShape, prev?: TLShape): ShapeIntent | undefined {
    const existing = intentFor(shape);
    if (existing?.shape) return existing;
    const src = sourceOf(shape);
    if (!src) return undefined;
    const intent = ensureSourceIntent(adoptedSource(src));
    const initialized = !!intent.shape;
    bindInstance(intent, prev ?? shape);
    if (!initialized) {
      intent.base = shapeToPatchProps(prev ?? shape, editor);
      intent.fromParent = sourceParentRef(prev ?? shape) ?? immediateParentRef(prev ?? shape);
      if (shape.type === "arrow") {
        for (const term of TERMINALS) intent.baseTerminals[term] = terminalDesire(prev ?? shape, term);
      }
    }
    return intent;
  }

  const touchIntent = (shape: TLShape, prev?: TLShape): ShapeIntent | undefined => {
    const intent = ensureIntent(shape, prev);
    if (!intent) return undefined;
    if (prev) {
      const before = shapeToPatchProps(prev, editor);
      const after = shapeToPatchProps(shape, editor);
      const changed = Object.fromEntries(Object.entries(after).filter(([key, value]) => before[key] !== value));
      const bound = shape.type === "arrow" && TERMINALS.some((term) =>
        (intent.terminals[term]?.value ?? intent.baseTerminals[term])?.kind === "target");
      const seq = ++editSeq;
      const filtered = filterPatchProps(shape, changed, bound);
      const info = shapeLayout(shape.id);
      const flowChild = !!info?.parentFlow;
      // tldraw re-measures auto-sized text as its content changes. In flow that
      // width belongs to layout: writing it would turn hug sizing into a fixed
      // width. An explicit resize turns autoSize off, so it still writes `w`.
      // The same remeasure shifts the text's anchor; that is not a detaching
      // drag, which changes nothing but the position.
      if (
        shape.type === "text" && info?.inFlow && info.decl.w.kind !== "fixed" &&
        (prev.props as { autoSize?: boolean }).autoSize !== false &&
        (shape.props as { autoSize?: boolean }).autoSize !== false
      ) {
        delete filtered.w;
        if (Object.keys(changed).some((key) => key !== "x" && key !== "y")) {
          delete filtered.x;
          delete filtered.y;
        }
      }
      // A resized attached flow child stays in flow; its position belongs to layout.
      if (info?.inFlow && (filtered.w !== undefined || filtered.h !== undefined)) {
        delete filtered.x;
        delete filtered.y;
        if (shape.type === "text") delete filtered.autoSize;
      }
      // Detaching drags write both coordinates, even when only one axis moved.
      if (flowChild && (filtered.x !== undefined || filtered.y !== undefined)) {
        if (filtered.x === undefined) filtered.x = after.x!;
        if (filtered.y === undefined) filtered.y = after.y!;
      }
      // Remember the source keyword before a flow resize overwrites it with a number.
      if (info && (filtered.w !== undefined || filtered.h !== undefined)) {
        const map = sizeRestore.get(intent.key) ?? {};
        for (const axis of ["w", "h"] as const) {
          if (filtered[axis] === undefined) continue;
          if (map[axis]) continue;
          const decl = axis === "w" ? info.decl.w : info.decl.h;
          if (decl.kind === "fixed") continue;
          const beforeValue = before[axis];
          if (typeof beforeValue !== "number") continue;
          map[axis] = {
            value: beforeValue,
            replacement: decl.kind === "fill" ? "fill" : decl.explicit ? "hug" : REMOVE_PROP,
          };
        }
        if (Object.keys(map).length > 0) sizeRestore.set(intent.key, map);
      }
      // Once detached, layout no longer sizes a `"fill"` axis, and a fresh
      // render would fall back to a default size. Pin it to the size it shows;
      // putting the child back into its slot writes `"fill"` again. Text keeps
      // its wrapping width only with autoSize off. Tables measure their own size.
      if (
        flowChild && info?.inFlow && shape.type !== "solidraw-table" &&
        typeof filtered.x === "number" && typeof filtered.y === "number"
      ) {
        const pins = detachPins.get(intent.key) ?? {};
        for (const axis of shape.type === "text" ? ["w"] as const : ["w", "h"] as const) {
          const decl = axis === "w" ? info.decl.w : info.decl.h;
          const value = after[axis];
          if (decl.kind !== "fill" || filtered[axis] !== undefined || typeof value !== "number") continue;
          filtered[axis] = value;
          pins[axis] = value;
          if (shape.type === "text") {
            filtered.autoSize = false;
            pins.autoSize = true;
          }
        }
        if (pins.w !== undefined || pins.h !== undefined) detachPins.set(intent.key, pins);
      }
      for (const [key, value] of Object.entries(filtered)) {
        intent.props[key] = { value, seq };
      }
    }
    bindInstance(intent, shape);
    return intent;
  };

  const recordTerminal = (shape: TLShape, term: Terminal): void => {
    const intent = touchIntent(shape);
    if (!intent) return;
    intent.terminals[term] = { value: terminalDesire(shape, term), seq: ++editSeq };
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
    const keys = new Set([...Object.keys(remote), ...Object.keys(intent.base)]);
    for (const key of keys) {
      if (intent.props[key]) continue;
      if (remote[key] === undefined) {
        delete intent.base[key];
      } else {
        intent.base[key] = remote[key];
      }
    }
    bindInstance(intent, shape);
    if (shape.type === "arrow") for (const term of TERMINALS) {
      if (!intent.terminals[term]) intent.baseTerminals[term] = terminalDesire(shape, term);
    }
    const parent = sourceParentRef(shape);
    if (parent && !intent.parent) intent.fromParent = parent;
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
    // An index key can change without changing relative order. Do not record a
    // user change in that case. Once recorded, only its exact receipt clears it.
    if (sameRefs(before?.members ?? members, members)) return;
    if (existing && sameRefs(existing.value, members)) return;
    orders.set(key, { seq: ++editSeq, parent: before?.parent ?? parentRefForId(parentId), value: members });
    schedule(0);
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

  const pendingProvisionals = () => {
    let n = 0;
    for (const intent of intents.values()) if (!intent.source && (intent.state === "pending" || intent.state === "inserted")) n++;
    return n;
  };
  (globalThis as typeof globalThis & { __solidrawPendingProvisionals?: () => number }).__solidrawPendingProvisionals = pendingProvisionals;

  const hasPendingWriteback = () => {
    if (running !== null || timer !== null) return true;
    if (groupWraps.size > 0 || pendingUnwrap.size > 0 || orders.size > 0) return true;
    for (const intent of intents.values()) {
      if (!intent.source) return true;
      if (intent.existence || intent.parent || Object.keys(intent.terminals).length > 0) return true;
      if (Object.keys(intent.props).length > 0) return true;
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
    // 15 s to become idle, counted from the call or from the end of the last
    // send, and extended while a send is inside its own budget
    // (writer.activeUntil): never reject while the server may legitimately
    // still be committing.
    const idleBy = Date.now() + IDLE_MS;
    const deadline = () => Math.max(idleBy, writer.activeUntil, writer.lastSendEnded + IDLE_MS);
    while (Date.now() < deadline()) {
      const remaining = deadline() - Date.now();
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
    throw new Error("Canvas write-back did not become idle within 15 seconds of its last activity.");
  };

  clearOrderSnapshotHook = () => orderBefore.clear();

  const isUserEdit = (source: string) => source !== "remote" && !isApplyingScene();

  onReconcile((_stats, reason) => {
    // noteApplied has published the scene's locators by this point. Shape store
    // side effects run earlier, while sourceOf still describes the old scene.
    refreshRecordIdentities();
    for (const intent of intents.values()) {
      if (!intent.source) continue;
      const live = liveShapeForSource(intent.source);
      if (live) rebaseFromScene(live);
      if (live) {
        const info = shapeLayout(live.id);
        const map = sizeRestore.get(intent.key);
        if (info && map && reason !== "layout") {
          for (const axis of ["w", "h"] as const) {
            const restore = map[axis];
            if (!restore || intent.props[axis]) continue;
            const decl = axis === "w" ? info.decl.w : info.decl.h;
            const restored =
              restore.replacement === "fill"
                ? decl.kind === "fill"
                : restore.replacement === "hug"
                  ? decl.kind === "hug" && decl.explicit
                  : decl.kind === "hug" && !decl.explicit;
            if (restored) delete map[axis];
          }
          if (!map.w && !map.h) sizeRestore.delete(intent.key);
        }
      }
    }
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

  /**
   * The record of a source-backed shape, without the identity bookkeeping that
   * `intentFor` does. Safe to call while a scene is being applied, when
   * `sourceOf` still describes the revision the canvas is leaving.
   */
  const sourceIntentOf = (shape: TLShape): ShapeIntent | undefined => {
    const src = sourceOf(shape);
    if (!src) return undefined;
    const exact = recordAt(adoptedSource(src));
    if (exact) return exact;
    const key = byShape.get(shape.id);
    const intent = key ? intents.get(key) : undefined;
    return intent?.source && provenSameSource(intent.source, adoptedSource(src)) ? intent : undefined;
  };

  /**
   * A scene update can be older than the canvas: the module update for an
   * earlier write may arrive after the user has moved, resized or edited the
   * shape again. Applying its values would show the old state until the
   * pending write lands and its own update puts the user's back. A prop the
   * user changed and source has not yet acknowledged keeps its canvas value;
   * once the write is acknowledged the scene owns it again.
   */
  const keepPendingProps = (prev: TLShape, next: TLShape): TLShape => {
    if (prev.parentId !== next.parentId || prev.type !== next.type) return next;
    const intent = sourceIntentOf(prev);
    if (!intent || intent.parent) return next;
    const record: Record<string, unknown> = {};
    const props: Record<string, unknown> = {};
    const prevProps = prev.props as Record<string, unknown>;
    const nextProps = next.props as Record<string, unknown>;
    for (const key of Object.keys(intent.props)) {
      if (RECORD_PATCH_KEYS.has(key)) {
        const field = key as keyof TLShape;
        if (prev[field] !== next[field]) record[key] = prev[field];
        continue;
      }
      // Every `cell:<path>` key is read from the table's `rows`.
      const field = key.startsWith("cell:") ? "rows" : key;
      if (field in prevProps && prevProps[field] !== nextProps[field]) props[field] = prevProps[field];
    }
    if (!Object.keys(record).length && !Object.keys(props).length) return next;
    return { ...next, ...record, props: { ...next.props, ...props } } as TLShape;
  };

  editor.sideEffects.registerBeforeChangeHandler("shape", (prev, next, source) => {
    if (bypassCanvasSync) return next;
    if (isApplyingScene()) return keepPendingProps(prev, next);
    if (!isUserEdit(source)) return next;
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
        intent.fromParent = known ?? intent.fromParent;
        delete intent.parent;
      } else if (desired.kind === "unmanaged") {
        // An unmanaged tldraw group is being wrapped; the wrapper moves the
        // children in JSX. A move intent here would race the wrap.
        intent.fromParent = known ?? intent.fromParent;
        delete intent.parent;
        groupWraps.add(desired.id);
      } else {
        const unchanged = !!known && sameParent(desired, known);
        if (!unchanged || intent.parent) intent.parent = { value: desired, seq: ++editSeq };
        const newParent = editor.getShape(next.parentId);
        if (newParent?.type === "group" && !sourceOf(newParent) && !intentFor(newParent)) groupWraps.add(newParent.id);
      }
    }
    if (next.type === "arrow") {
      const p0 = prev.props as { start?: unknown; end?: unknown };
      const p1 = next.props as { start?: unknown; end?: unknown };
      for (const term of TERMINALS) {
        if (JSON.stringify(p0[term]) !== JSON.stringify(p1[term])) {
          intent.terminals[term] = { value: terminalDesire(next, term), seq: ++editSeq };
        }
      }
    }
    if (prev.index !== next.index) captureOrderBefore(String(next.parentId));
    schedule();
    return next;
  });

  editor.sideEffects.registerAfterChangeHandler("shape", (prev, next, source) => {
    if (bypassCanvasSync) return;
    if (!isUserEdit(source)) return;
    if (prev.index !== next.index) recordOrder(String(next.parentId));
    if (prev.parentId !== next.parentId) schedule(0);
  });

  editor.sideEffects.registerBeforeCreateHandler("shape", (shape, source) => {
    if (bypassCanvasSync || !isUserEdit(source)) return shape;
    const key = shape.meta?.solidrawKey;
    if (typeof key !== "string" || !key) return shape;
    const original = editor.getCurrentPageShapes().find((s) => s.id !== shape.id && s.meta?.solidrawKey === key);
    const clash = !!original;
    const layout = original && shapeLayout(original.id);
    if (layout) copiedLayout.set(shape.id, layout);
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
      if (!exists(existing)) {
        existing.existence = { value: true, seq: ++editSeq };
        bindInstance(existing, shape);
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
    const parentIntent = parent.kind === "intent" ? intents.get(parent.key) : undefined;
    const file =
      parent.kind === "page"
        ? parent.file
        : parentIntent?.file ?? pageFile();
    const key = crypto.randomUUID();
    const intent: ShapeIntent = {
      key,
      shape,
      file,
      tag,
      base: shapeToPatchProps(shape, editor),
      props: {},
      existence: { value: true, seq: ++editSeq },
      state: "pending",
      fromParent: parent,
      baseTerminals: {},
      terminals: {},
    };
    if (shape.type === "arrow") {
      for (const term of TERMINALS) {
        intent.terminals[term] = { value: terminalDesire(shape, term), seq: ++editSeq };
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
        if (order.parent.kind === "intent" && intents.get(order.parent.key)?.source?.key === src.key) orders.delete(key);
      }
      schedule(0);
      return;
    }
    const intent = intentFor(shape) ?? (src ? ensureIntent(shape) : undefined);
    if (!intent) return;
    if (intent.state === "pending" && !intent.source) {
      // The insert never left: cancelling the create is the whole edit.
      removeIntent(intent);
      schedule(0);
      return;
    }
    intent.existence = { value: false, seq: ++editSeq };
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
    if (bypassCanvasSync || !isUserEdit(source) || binding.type !== "arrow") return;
    recordTerminalSoon(binding.fromId, (binding.props as { terminal: Terminal }).terminal);
  });
  editor.sideEffects.registerBeforeDeleteHandler("binding", (binding, source) => {
    if (bypassCanvasSync || !isUserEdit(source) || binding.type !== "arrow") return;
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
    if (bypassCanvasSync || !isUserEdit(source) || next.type !== "arrow") return next;
    recordTerminalSoon(next.fromId, (next.props as { terminal: Terminal }).terminal);
    return next;
  });

  editor.on("event", (info) => {
    if (info.name === "pointer_up" || info.name === "key_up") schedule(0);
  });

  const resolveShapeRef = (ref: ShapeRef): { source: AdoptedSource; handle: string } | "wait" | undefined => {
    const intent = intents.get(ref.key);
    if (!intent) return undefined;
    if (intent.source) return { source: intent.source, handle: intent.key };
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
    if (parent.kind === "intent") return resolveShapeRef(parent);
    return undefined;
  };

  /** Receipt-proven transitions can join two previously separate records.
   * Rewrite all indexes and references together; never mutate a record's key. */
  function redirectRefs(oldKey: string, replacement: ShapeRef, parentReplacement: ParentRef = replacement) {
    const parent = (ref: ParentRef) => ref.kind === "intent" && ref.key === oldKey ? parentReplacement : ref;
    const terminal = (desire: TerminalDesire): TerminalDesire => redirectTerminalDesire(desire, oldKey, replacement);
    for (const intent of intents.values()) {
      if (intent.parent) intent.parent = { ...intent.parent, value: parent(intent.parent.value) };
      intent.fromParent = parent(intent.fromParent);
      for (const term of TERMINALS) {
        const desire = intent.terminals[term];
        if (desire) intent.terminals[term] = { ...desire, value: terminal(desire.value) };
        const base = intent.baseTerminals[term];
        if (base) intent.baseTerminals[term] = terminal(base);
      }
    }
    for (const [key, order] of [...orders]) {
      const nextOrder = {
        ...order,
        value: order.value.map((ref) => ref.key === oldKey ? replacement : ref),
      };
      if (order.parent.kind === "intent" && order.parent.key === oldKey) {
        orders.delete(key);
        nextOrder.parent = parentReplacement;
        const next = parentKey(parentReplacement);
        const cur = orders.get(next);
        if (!cur || order.seq >= cur.seq) orders.set(next, nextOrder);
      } else orders.set(key, nextOrder);
    }
  }

  const newer = <T,>(a: Change<T> | undefined, b: Change<T> | undefined) =>
    !a || b && b.seq > a.seq ? b : a;

  /** Called only with proof that both records denote the same source element. */
  function mergeIntents(target: ShapeIntent, other: ShapeIntent) {
    for (const [key, change] of Object.entries(other.props)) target.props[key] = newer(target.props[key], change)!;
    target.existence = newer(target.existence, other.existence);
    target.parent = newer(target.parent, other.parent);
    for (const term of TERMINALS) {
      const change = newer(target.terminals[term], other.terminals[term]);
      if (change) target.terminals[term] = change;
      else delete target.terminals[term];
      if (!target.terminals[term]) target.baseTerminals[term] = other.baseTerminals[term];
    }
    for (const [key, value] of Object.entries(other.base)) if (!target.props[key]) target.base[key] = value;
    if (!target.parent) target.fromParent = other.fromParent;
    redirectRefs(other.key, { kind: "intent", key: target.key });
    // The caller moves target onto the shared locator; other's entries go.
    removeIntent(other);
  }

  /** Adoption merges each field by its own sequence, never whole snapshots. */
  function adoptIdentity(
    provKey: string,
    source: AdoptedSource,
    liveShapeId: TLShapeId,
    parentReplacement?: ParentRef,
  ) {
    const prov = intents.get(provKey);
    if (!prov) return;
    const canonical = recordAt(source);
    if (canonical && canonical !== prov) mergeIntents(prov, canonical);
    // Remove *all* aliases of both instances (mergeIntents removed the
    // canonical's), including an earlier provisional id replaced by HMR. Only
    // the receipt-proven live instance is re-bound.
    for (const [id, key] of byShape) if (key === prov.key) byShape.delete(id);
    setSource(prov, source);
    prov.state = "adopted";
    prov.file = source.file;
    const live = editor.getShape(liveShapeId);
    if (live) bindInstance(prov, live);
    if (parentReplacement) redirectRefs(prov.key, { kind: "intent", key: prov.key }, parentReplacement);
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
    const applied = appliedSourceRevision(source.file);
    const root = { stableId: "__root__", line: 0, column: 0, tag: "__root__" };
    if (applied && applied !== source.revision &&
        !writer.translate(source.file, applied, source.revision, root) &&
        !writer.translate(source.file, source.revision, applied, source)) {
      throw new Error("Source changed outside this canvas; insert identity could not be established. The canvas has been restored to source.");
    }
    const found = liveShapeForSource(source);
    const canonical = found?.id !== provId ? found : undefined;
    if (canonical) {
      const canonicalShape = editor.getShape(canonical.id);
      const isContainer =
        canonicalShape?.type === "frame" ||
        canonicalShape?.type === "group" ||
        canonicalShape?.type === "solidraw-stack";
      const replacement: ParentRef = isContainer
        ? { kind: "intent", key: intent.key }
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
    const existingSource = sourceOf(editor.getShape(provId));
    if (existingSource && !provenSameSource(source, adoptedSource(existingSource))) {
      throw new Error("Insert identity could not be established; the canvas has been restored to source.");
    }
    withoutCanvasSync(() => {
      editor.run(() => {
        editor.updateShape({
          id: provId,
          type: intent.shape!.type,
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
   * source map only through exact receipts. If an outside edit has overtaken
   * it, keep its old revision for the server to rebase or visibly refuse.
   */
  function refreshRecordIdentities() {
    for (const intent of intents.values()) {
      if (!intent.source) continue;
      const source = intent.source;
      const applied = appliedSourceRevision(source.file);
      if (applied) advanceIdentity(intent, applied);
      const live = liveShapeForSource(intent.source!);
      if (live) bindInstance(intent, live);
      else {
        for (const [id, key] of byShape) if (key === intent.key) byShape.delete(id);
      }
    }
  }

  function advanceIdentity(intent: ShapeIntent, revision: string) {
    const source = intent.source;
    if (!source || source.revision === revision) return;
    const loc = writer.translate(source.file, source.revision, revision, source);
    if (!loc) return;
    const next = { ...source, ...loc, key: `${source.file}#${loc.stableId}`, revision };
    // Merge only with a record whose *current* locator is next: by our own
    // receipt both then denote the same element.
    const existing = recordAt(next);
    if (existing && existing !== intent) mergeIntents(intent, existing);
    setSource(intent, next);
  }

  function removeIntent(intent: ShapeIntent) {
    intents.delete(intent.key);
    sizeRestore.delete(intent.key);
    detachPins.delete(intent.key);
    for (const [id, key] of byShape) if (key === intent.key) byShape.delete(id);
    for (const [locator, key] of bySource) if (key === intent.key) bySource.delete(locator);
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

    /** An insert was left for a later flush because its label editor is open. */
    let deferredInserts = false;

    const refused = (error: string, reload = false) => {
      anyRefused = true;
      console.warn("[solidraw] source edit refused:", error);
      window.dispatchEvent(new CustomEvent("solidraw:source-edit-refused", { detail: error }));
      const provisionalIds = new Set<TLShapeId>();
      for (const intent of intents.values()) if (!intent.source && intent.shape) provisionalIds.add(intent.shape.id);
      for (const id of groupWraps) provisionalIds.add(id);
      for (const id of wrapped.keys()) provisionalIds.add(id);
      // The restore must not keep an unwritten change in a prop the JSX omits.
      const fromSource = new Map<string, Set<string>>();
      for (const intent of intents.values()) {
        if (!intent.source) continue;
        // A refused cell edit restores the table's `rows` (cells are rebuilt
        // from source; there is no per-cell canvas prop to discard).
        const keys = new Set(Object.keys(intent.props).map((k) =>
          k.startsWith("cell:") ? "rows" : k));
        if (!keys.size) continue;
        const ids = new Set<string>([...byShape].filter(([, key]) => key === intent.key).map(([id]) => id));
        if (intent.shape) ids.add(intent.shape.id);
        for (const id of ids) fromSource.set(id, new Set([...(fromSource.get(id) ?? []), ...keys]));
      }
      intents.clear(); byShape.clear(); bySource.clear(); orders.clear(); orderBefore.clear(); sizeRestore.clear(); detachPins.clear();
      groupWraps.clear(); pendingUnwrap.clear(); dissolvingGroups.clear();
      if (timer) { clearTimeout(timer); timer = null; }
      withoutCanvasSync(() => {
        editor.store.mergeRemoteChanges(() => {
          editor.run(() => editor.deleteShapes([...provisionalIds].filter((id) => editor.getShape(id) && !sourceOf(editor.getShape(id)))), { history: "ignore" });
        });
      });
      if (reload) {
        // The scene is behind the source; that is why the edit was refused. A
        // reconcile from it would show an older revision than the file holds,
        // so the reload, which reads the committed file, is the restore.
        sessionStorage.setItem(SOURCE_EDIT_REFUSED_KEY, error);
        if (activeEntryFile) sessionStorage.setItem("solidraw:restore-page", activeEntryFile);
        window.location.reload();
      } else {
        reconcile("restore", { fromSource });
      }
    };

    type InsertApplied = { intent: ShapeIntent; handle: TLShapeId; file: string };
    const insertApplied: InsertApplied[] = [];
    const acknowledgements: { file: string; apply: () => void }[] = [];
    const insertedThisFlush = new Set<TLShapeId>();
    const reparentedThisFlush = new Set<string>();
    const unwritable = new Map<string, string>();

    const acknowledge = (file: string, apply: () => void) => acknowledgements.push({ file, apply });
    const current = (intent: ShapeIntent) => intents.get(intent.key) === intent;
    const ackProps = (intent: ShapeIntent, sent: PatchProps, changes: PropChanges) => {
      const snapshot = { ...changes };
      acknowledge(intent.file, () => {
        if (!current(intent)) return;
        for (const [key, value] of Object.entries(sent)) {
          if (value === REMOVE_PROP) delete intent.base[key];
          else intent.base[key] = value;
          const change = snapshot[key], pending = intent.props[key];
          if (change && pending?.seq === change.seq && pending.value === change.value) delete intent.props[key];
        }
      });
    };
    const ackParent = (intent: ShapeIntent, sent: ParentRef, change = intent.parent) => {
      acknowledge(intent.file, () => {
        if (!current(intent)) return;
        intent.fromParent = sent;
        if (change && intent.parent?.seq === change.seq && sameParent(intent.parent.value, change.value)) delete intent.parent;
      });
    };
    const ackExistence = (intent: ShapeIntent) => {
      const change = intent.existence;
      if (!change) return;
      acknowledge(intent.file, () => {
        if (!current(intent) || intent.existence?.seq !== change.seq || intent.existence.value !== change.value) return;
        if (!change.value) removeIntent(intent);
        else delete intent.existence;
      });
    };

    const writeTerminals = (intent: ShapeIntent, file: string, created: boolean) => {
      if (!Object.keys(intent.terminals).length || intent.shape?.type !== "arrow") return;
      if (!created && !intent.source) return;
      const arrowHandle = created ? intent.shape.id : intent.key;
      if (!created) batch.source(arrowHandle, intent.source!);
      for (const term of TERMINALS) {
        const change = intent.terminals[term];
        if (!change) continue;
        const desire = change.value;
        const binding = editor
          .getBindingsFromShape(intent.shape.id, "arrow")
          .find((b) => (b.props as { terminal: string }).terminal === term);
        let value: string | { ref: string; binding?: ArrowBindingValues };
        if (desire.kind === "target") {
          const resolved = resolveShapeRef(desire.ref);
          if (resolved === "wait") continue;
          if (!resolved) throw new Error("Arrow target no longer exists");
          if (resolved.source.file !== file) throw new Error("Arrow target has no source locator in this file");
          const ref = batch.source(resolved.handle, resolved.source);
          value = desire.binding && !isDefaultBinding(desire.binding) ? { ref, binding: desire.binding } : { ref };
        } else {
          value = JSON.stringify({ x: desire.x, y: desire.y });
          if (binding) withoutCanvasSync(() => editor.deleteBindings([binding]));
        }
        batch.operation(file, { method: "patchArrowTerminal", target: arrowHandle, prop: term, value });
        acknowledge(file, () => {
          if (!current(intent)) return;
          intent.baseTerminals[term] = desire;
          const pending = intent.terminals[term];
          if (pending?.seq === change.seq && sameTerminal(pending.value, desire)) {
            delete intent.terminals[term];
            if (desire.kind === "target") ensureCanvasBinding(intent, term, desire);
          }
        });
      }
    };

    /** Source elements removed by an unwrap earlier in this same batch. */
    const unwrappingNow = new Set<string>();
    const orderResolve = (ref: ShapeRef) => {
      const intent = intents.get(ref.key);
      if (!intent || !exists(intent) || intent.source && unwrappingNow.has(intent.source.key)) return undefined;
      return resolveShapeRef(ref);
    };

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
        if (!intent.source || !intent.parent || !exists(intent)) continue;
        if (intent.parent.value.kind === "unmanaged") {
          // A tldraw group wrap owns this structure; see groupWraps.
          delete intent.parent;
          continue;
        }
        const parent = resolveParentRef(intent.parent.value);
        if (parent === "wait") continue;
        if (!parent) {
          unwritable.set(intent.key, `${intent.source.key} cannot move into an unmanaged parent`);
          continue;
        }
        const target = batch.source(intent.key, intent.source);
        const parentHandle = batch.source(parent.handle, parent.source);
        const props = desiredProps(intent);
        const coords = { x: props.x!, y: props.y!, rotation: props.rotation! };
        batch.operation(intent.source.file, {
          method: "moveJsxToParent",
          target,
          parent: parentHandle,
          props: coords,
        });
        reparentedThisFlush.add(intent.key);
        ackParent(intent, intent.parent.value);
        ackProps(intent, coords, intent.props);
      }

      // Arrows already in source.
      for (const intent of intents.values()) {
        if (intent.source && exists(intent) && intent.shape?.type === "arrow") writeTerminals(intent, intent.source.file, false);
      }

      // tldraw deletes a container with its descendants. The container's
      // delete removes their source as well, so a descendant's own delete would
      // name an element the batch has already removed and fail the batch.
      const removedWithAncestor = (intent: ShapeIntent): boolean => {
        if (intent.parent) return false;
        const seen = new Set<string>();
        let ref = intent.fromParent;
        while (ref.kind === "intent" && !seen.has(ref.key)) {
          seen.add(ref.key);
          const parent = intents.get(ref.key);
          if (!parent || parent.parent) return false;
          if (
            parent.source && !exists(parent) && !unwritable.has(parent.key) &&
            parent.source.file === intent.source?.file
          ) return true;
          ref = parent.fromParent;
        }
        return false;
      };

      // Props and deletes.
      for (const intent of intents.values()) {
        if (!intent.source || unwritable.has(intent.key)) continue;
        if (!exists(intent)) {
          if (!removedWithAncestor(intent)) {
            batch.operation(intent.source.file, { method: "deleteJsxElement", target: batch.source(intent.key, intent.source) });
          }
          ackExistence(intent);
          continue;
        }
        const filtered: Record<string, string | number | boolean> = Object.fromEntries(
          Object.entries(intent.props).map(([key, change]) => [key, change.value]),
        );
        if (reparentedThisFlush.has(intent.key)) { delete filtered.x; delete filtered.y; delete filtered.rotation; }
        const live = liveShapeForIntent(intent);
        const info = live ? shapeLayout(live.id) : intent.shape ? shapeLayout(intent.shape.id) : undefined;
        const restore = sizeRestore.get(intent.key);
        if (info && restore) {
          for (const axis of ["w", "h"] as const) {
            const value = filtered[axis];
            const r = restore[axis];
            if (r && typeof value === "number" && Math.abs(value - r.value) <= 0.5) {
              filtered[axis] = r.replacement;
            }
          }
        }
        if (info?.parentFlow && (filtered.x !== undefined || filtered.y !== undefined)) {
          const slot = info.slot;
          const cur = live ?? intent.shape;
          const px = typeof filtered.x === "number" ? filtered.x : cur?.x;
          const py = typeof filtered.y === "number" ? filtered.y : cur?.y;
          if (
            slot && typeof px === "number" && typeof py === "number" &&
            Math.abs(px - slot.x) <= 0.5 && Math.abs(py - slot.y) <= 0.5
          ) {
            filtered.x = REMOVE_PROP;
            filtered.y = REMOVE_PROP;
            const pins = detachPins.get(intent.key);
            const props = cur?.props as Record<string, unknown> | undefined;
            if (pins) {
              for (const axis of ["w", "h"] as const) {
                const pinned = pins[axis];
                const size = typeof filtered[axis] === "number" ? filtered[axis] : props?.[axis];
                if (pinned !== undefined && typeof size === "number" && Math.abs(size - pinned) <= 0.5) {
                  filtered[axis] = "fill";
                  // Layout turns autoSize off for fill text by itself.
                  if (axis === "w" && pins.autoSize) filtered.autoSize = REMOVE_PROP;
                }
              }
              detachPins.delete(intent.key);
            }
          }
        }
        if (!Object.keys(filtered).length && !intent.existence) continue;
        batch.operation(intent.source.file, { method: "patchJsxProps", target: batch.source(intent.key, intent.source), props: filtered });
        ackProps(intent, filtered, intent.props);
        ackExistence(intent);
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
            : order.parent.kind === "intent"
              ? String(liveShapeForIntent(intents.get(order.parent.key))?.id ?? "")
              : "";
        const stillInParent = (ref: ShapeRef) => {
          if (!parentLiveId) return true;
          const live = liveShapeForIntent(intents.get(ref.key));
          // A member that moved out of this parent is not part of its order.
          return !live || String(live.parentId) === parentLiveId;
        };
        const resolvedMembers: { key: string; source: AdoptedSource; handle: string }[] = [];
        let wait = false;
        for (const ref of order.value) {
          const resolved = orderResolve(ref);
          if (resolved === "wait") { wait = true; break; }
          if (!resolved || !stillInParent(ref)) continue;
          if (resolved.source.file === parent.source.file) resolvedMembers.push({ ...resolved, key: ref.key });
        }
        if (wait) continue;
        if (resolvedMembers.length < 2) { orders.delete(key); continue; }
        const parentHandle = batch.source(parent.handle, parent.source);
        batch.operation(parent.source.file, {
          method: "reorderJsxChildren",
          parent: parentHandle,
          children: resolvedMembers.map((ref) => batch.source(ref.handle, ref.source)),
        });
        acknowledge(parent.source.file, () => {
          const pending = orders.get(key);
          if (pending?.seq === order.seq && sameRefs(pending.value, order.value)) orders.delete(key);
        });
      }

      // Inserts, parent source first. A child whose parent is still in flight
      // keeps its record and waits; it is never silently moved to the page.
      // Siblings go in canvas order: a copy creates them in no particular order.
      const pendingInserts = [...intents.values()]
        .filter((intent) => !intent.source && intent.state === "pending" && exists(intent) && intent.shape)
        .sort((a, b) => byIndex(editor.getShape(a.shape!.id) ?? a.shape!, editor.getShape(b.shape!.id) ?? b.shape!));
      for (const intent of pendingInserts) {
        if (intent.source || intent.state !== "pending" || !exists(intent) || !intent.shape) continue;
        // A copied child can be created before its copied container has a
        // record, so it saw no managed parent. Look again now.
        const live = editor.getShape(intent.shape.id);
        if (!intent.parent && intent.fromParent.kind === "page" && live && !isPageParent(editor, String(live.parentId))) {
          intent.fromParent = managedParentRef(live);
        }
        const desiredParent = intent.parent?.value ?? intent.fromParent;
        const parent = resolveParentRef(desiredParent);
        if (parent === "wait") continue;
        if (!parent) throw new Error(`No managed parent for new ${intent.tag}`);
        let shape = editor.getShape(intent.shape.id);
        if (!shape) {
          // HMR deleted the provisional instance; the record still owns the
          // element, so restore a canvas instance for the insert handle.
          const nextId = `shape:solidraw-${crypto.randomUUID()}` as TLShapeId;
          withoutCanvasSync(() => editor.run(() => editor.createShape({ ...intent.shape, id: nextId } as never), { history: "ignore" }));
          shape = editor.getShape(nextId);
          if (!shape) continue;
          bindInstance(intent, shape);
        }
        const props = filterInsertProps(shape, desiredProps(intent));
        const copied = copiedLayout.get(shape.id) ?? (intent.shape ? copiedLayout.get(intent.shape.id) : undefined);
        if (copied) {
          const parentShape = editor.getShape(shape.parentId);
          const intoFlow = !!parentShape && !!(shapeLayout(parentShape.id)?.container ?? copiedLayout.get(parentShape.id)?.container);
          const resolved = { ...props };
          applyCopiedLayout(props, intent.tag, copied, intoFlow);
          // What the user changed on the copy since it was made wins.
          for (const key of Object.keys(intent.props)) {
            if (key in resolved) props[key] = resolved[key]!;
          }
        }
        // A duplicated/pasted table carries its literal grid; the server turns
        // it into child markup (raw JSX is never accepted from the client).
        const tableRows = intent.tag === "table" ? tableChildrenSource((shape.props as { rows?: unknown }).rows) : undefined;
        if (!props.rotation) delete props.rotation;
        if (props.opacity === 1) delete props.opacity;
        if (intent.tag === "text" && !plainOfRichProp(props.richText).trim()) {
          // A new text shape is empty until its label editor commits. Flushing
          // between creation and the first keystroke (flush() awaits before it
          // reads the shapes) must not treat that as "the user cancelled": the
          // insert would be dropped and the typed text never written. Wait for
          // the edit to end instead.
          if (editor.getEditingShapeId() === shape.id) {
            deferredInserts = true;
            continue;
          }
          removeIntent(intent);
          continue;
        }
        if (intent.tag === "arrow") {
          delete props.start;
          delete props.end;
          for (const k of Object.keys(props)) {
            if (["x", "y", "rotation", "opacity", "color", "fill", "dash", "size", "kind", "arrowheadStart", "arrowheadEnd", "bend", "richText", "labelPosition", "elbowMidPoint", "font", "labelColor", "scale"].includes(k)) continue;
            delete props[k];
          }
        }
        intent.state = "inserted";
        intent.file = parent.source.file;
        const parentHandle = batch.source(parent.handle, parent.source);
        batch.operation(intent.file, {
          method: "insertJsxChild", parent: parentHandle, tag: intent.tag, props, as: shape.id,
          ...(tableRows ? { children: tableRows } : {}),
        });
        insertedThisFlush.add(shape.id);
        insertApplied.push({ intent, handle: shape.id, file: intent.file });
        ackProps(intent, props, intent.props);
        ackParent(intent, desiredParent);
        ackExistence(intent);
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
          const rp = pi ? resolveParentRef(pi.parent?.value ?? pi.fromParent) : undefined;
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
          children: children.map((s) => {
            if (pendingIntent(s)) return s.id;
            const intent = ensureIntent(s)!;
            return batch.source(intent.key, intent.source!);
          }),
          props: groupProps,
          as: gid,
        });
        wrapped.set(gid, parentSrc.file);
      }

      // Preserve renderer receipts for every visible instance, even when its
      // scene is older than an intent's newly acknowledged locator. Normalizing
      // these handles also makes the unchanged writer wait for that scene.
      // An unrelated revision cannot be normalized and is refused, never guessed.
      for (const shape of editor.getCurrentPageShapes()) {
        const source = sourceOf(shape);
        if (source && batch.files.get(source.file)?.operations.length) batch.source(shape.id, source);
      }

      for (const fileBatch of batch.files.values()) {
        if (!fileBatch.operations.length) continue;
        const result = await writer.send(fileBatch, batch.rebased.has(fileBatch.file));
        if (!result.ok) { refused(result.error, !!result.conflict); continue; }
        written.set(fileBatch.file, result.revision);
        // The writer cached the exact server-returned locators, including any
        // recorded-history rebase. Follow them to the *applied scene*, not ahead
        // of it: a still-visible older scene must be able to submit a stale edit
        // for the unchanged writer/server to rebase (e.g. across conversion undo).
        refreshRecordIdentities();
        for (const applied of insertApplied) {
          if (applied.file !== fileBatch.file) continue;
          const loc = result.locators[applied.handle];
          if (!loc) { refused(`The server returned no locator for a new element in ${fileBatch.file}`); continue; }
          const promoted = promoteProvisional(applied.handle, applied.intent, { ...loc, revision: result.revision });
          adoptIdentity(applied.intent.key, promoted.source, promoted.id, promoted.replacement);
          schedule(0);
        }
        for (const ack of acknowledgements) if (ack.file === fileBatch.file) ack.apply();
        refreshRecordIdentities();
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
          if (intent) delete intent.parent;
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
    // The label editor writes its text on commit; retry until it has.
    if (deferredInserts) schedule(120);
  }

  /**
   * Find the live instance of a logical source element. Our own writes can
   * renumber stable ids; the writer's receipts translate the recorded locator
   * to the revision the renderer has applied.
   */
  function liveShapeForSource(source: AdoptedSource): TLShape | undefined {
    const matches = editor
      .getCurrentPageShapes()
      .filter((shape) => {
        const src = sourceOf(shape);
        return src && provenSameSource(source, adoptedSource(src));
      });
    return matches.length === 1 ? matches[0] : undefined;
  }

  function provenSameSource(a: AdoptedSource, b: AdoptedSource): boolean {
    if (a.file !== b.file || a.tag !== b.tag) return false;
    if (a.revision === b.revision) return a.stableId === b.stableId;
    const forward = writer.translate(a.file, a.revision, b.revision, a);
    if (forward?.stableId === b.stableId && forward.tag === b.tag) return true;
    const backward = writer.translate(b.file, b.revision, a.revision, b);
    return backward?.stableId === a.stableId && backward.tag === a.tag;
  }

  function liveShapeForIntent(intent: ShapeIntent | undefined): TLShape | undefined {
    if (!intent) return undefined;
    if (intent.source) return liveShapeForSource(intent.source);
    return intent.shape && editor.getShape(intent.shape.id);
  }

  /** Restore the canvas binding a source ref implies when a scene update removed it. */
  function ensureCanvasBinding(intent: ShapeIntent, term: Terminal, desire: TerminalDesire) {
    if (desire.kind !== "target") return;
    const ref = desire.ref;
    const arrow = liveShapeForIntent(intent);
    if (arrow) bindInstance(intent, arrow);
    const targetShapeId = liveShapeForIntent(intents.get(ref.key))?.id;
    if (!arrow || arrow.type !== "arrow" || !targetShapeId) return;
    const existing = editor.getBindingsFromShape(arrow.id, "arrow").find((b) => (b.props as { terminal: string }).terminal === term);
    const binding = desire.binding ?? DEFAULT_BINDING;
    const props = {
      normalizedAnchor: binding.normalizedAnchor,
      isExact: binding.isExact,
      isPrecise: binding.isPrecise,
      snap: binding.snap as never,
    };
    if (existing) {
      const same =
        existing.toId === targetShapeId &&
        existing.props.normalizedAnchor.x === props.normalizedAnchor.x &&
        existing.props.normalizedAnchor.y === props.normalizedAnchor.y &&
        existing.props.isExact === props.isExact &&
        existing.props.isPrecise === props.isPrecise &&
        existing.props.snap === props.snap;
      if (same) return;
      withoutCanvasSync(() => editor.store.mergeRemoteChanges(() => editor.run(() => {
        if (existing.toId !== targetShapeId) {
          editor.deleteBindings([existing]);
          editor.createBinding({
            type: "arrow",
            fromId: arrow.id,
            toId: targetShapeId,
            props: { terminal: term, ...props },
          });
        } else {
          editor.updateBinding({ ...existing, props: { ...existing.props, ...props } });
        }
      }, { history: "ignore" })));
      return;
    }
    withoutCanvasSync(() => editor.store.mergeRemoteChanges(() => editor.run(() => {
      editor.createBinding({
        type: "arrow",
        fromId: arrow.id,
        toId: targetShapeId,
        props: { terminal: term, ...props },
      });
    }, { history: "ignore" })));
  }
}
