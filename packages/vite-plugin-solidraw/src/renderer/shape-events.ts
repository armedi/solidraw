/**
 * Solid-style pointer handlers for tldraw shapes.
 *
 * Listeners sit on `window` in the capture phase, before tldraw's React
 * handlers, so a normal click still selects, drags, and resizes. `preventDefault()`
 * stops that native event (`isKilled` + stopPropagation). On `pointerdown` that
 * means tldraw never sees the gesture. On `click` / `pointerup` the select tool
 * is cancelled and the pre-gesture selection is restored, so it cannot get stuck
 * in `pointing_shape` / `translating`.
 *
 * `stopPropagation()` only stops Solid bubbling to ancestor frames/groups. It
 * does not affect tldraw.
 *
 * Hit testing uses the topmost shape at the page point, including filled
 * interiors, hollow interiors, and empty frame interiors. tldraw does not hit
 * groups; their handlers run by bubbling from the child that was hit.
 * `pointerenter` / `pointerleave` do not bubble. Other events do, target first.
 */
import type { Editor, TLShapeId } from "tldraw";
import {
  NON_BUBBLING_SHAPE_EVENTS,
  exceedsDragThreshold,
  handlerPropNames,
  type ShapeEventName,
} from "../shared/event-props.ts";
import { findLayoutNodeByKey, shapeTypeForElement, type SolidrawNode } from "./reconcile.ts";

export interface SolidrawPointerEvent {
  readonly type: ShapeEventName;
  /** tldraw id of the shape whose handler is running (DOM currentTarget). */
  shapeId: string;
  /** tldraw id of the topmost hit shape (DOM target). */
  readonly targetShapeId: string;
  /** Same as `shapeId`. Updated as the event bubbles. */
  readonly currentShapeId: string;
  /** `file#structuralId` of the shape whose handler is running. */
  shapeKey: string;
  /** `file#structuralId` of the topmost hit shape. */
  readonly targetShapeKey: string;
  /** Pointer position in tldraw page space. */
  readonly x: number;
  readonly y: number;
  readonly clientX: number;
  readonly clientY: number;
  readonly altKey: boolean;
  readonly ctrlKey: boolean;
  readonly metaKey: boolean;
  readonly shiftKey: boolean;
  readonly button: number;
  readonly buttons: number;
  readonly pointerId: number;
  /** 2 on the second click of a double-click, otherwise 1. */
  readonly detail: number;
  readonly bubbles: boolean;
  /** Enter/leave/over/out: the shape on the other side of the transition. */
  relatedShapeId: string | null;
  relatedShapeKey: string | null;
  readonly nativeEvent: PointerEvent | MouseEvent | null;
  defaultPrevented: boolean;
  propagationStopped: boolean;
  preventDefault(): void;
  stopPropagation(): void;
}

export class ShapePointerEvent implements SolidrawPointerEvent {
  shapeId: string;
  shapeKey = "";
  relatedShapeId: string | null = null;
  relatedShapeKey: string | null = null;
  defaultPrevented = false;
  propagationStopped = false;

  constructor(
    readonly type: ShapeEventName,
    readonly targetShapeId: string,
    readonly targetShapeKey: string,
    readonly x: number,
    readonly y: number,
    readonly clientX: number,
    readonly clientY: number,
    readonly altKey: boolean,
    readonly ctrlKey: boolean,
    readonly metaKey: boolean,
    readonly shiftKey: boolean,
    readonly button: number,
    readonly buttons: number,
    readonly pointerId: number,
    readonly detail: number,
    readonly bubbles: boolean,
    readonly nativeEvent: PointerEvent | MouseEvent | null,
  ) {
    this.shapeId = targetShapeId;
  }

  get currentShapeId() {
    return this.shapeId;
  }

  preventDefault() {
    this.defaultPrevented = true;
  }

  stopPropagation() {
    this.propagationStopped = true;
  }
}

export function layoutChain(node: SolidrawNode): SolidrawNode[] {
  const chain: SolidrawNode[] = [];
  let cur: SolidrawNode | null = node;
  while (cur) {
    if (shapeTypeForElement(cur.type)) chain.push(cur);
    cur = cur.parent;
  }
  return chain;
}

export function findNodeByShapeId(root: SolidrawNode | null, shapeId: string): SolidrawNode | null {
  if (!root) return null;
  const walk = (node: SolidrawNode): SolidrawNode | null => {
    if (node.shapeId === shapeId) return node;
    for (const child of node.children) {
      const hit = walk(child);
      if (hit) return hit;
    }
    return null;
  };
  return walk(root);
}

/** Solid calls `fn(event)` or, for `onX={[fn, data]}`, `fn(data, event)`. */
export function callHandler(value: unknown, event: SolidrawPointerEvent) {
  try {
    if (typeof value === "function") {
      value(event);
      return;
    }
    if (Array.isArray(value) && typeof value[0] === "function") {
      value[0](value[1], event);
    }
  } catch (err) {
    console.error("[solidraw] shape event handler failed", err);
  }
}

export function invokeHandlers(node: SolidrawNode, event: SolidrawPointerEvent) {
  if (!node.shapeId) return;
  event.shapeId = node.shapeId;
  for (const prop of handlerPropNames(event.type)) {
    if (!Object.prototype.hasOwnProperty.call(node.props, prop)) continue;
    callHandler(node.props[prop], event);
  }
}

/** Bubble from the hit shape through ancestor frames/groups (and any ancestor shape). */
export function dispatchBubbling(node: SolidrawNode, event: SolidrawPointerEvent, shapeKey: (id: string) => string) {
  for (const current of layoutChain(node)) {
    if (!current.shapeId) continue;
    event.shapeKey = shapeKey(current.shapeId);
    invokeHandlers(current, event);
    if (event.propagationStopped) break;
  }
}

export function dispatchOnShape(node: SolidrawNode, event: SolidrawPointerEvent, shapeKey: (id: string) => string) {
  if (!node.shapeId) return;
  event.shapeKey = shapeKey(node.shapeId);
  invokeHandlers(node, event);
}

export type HoverEffect =
  | { kind: "out"; from: SolidrawNode; related: SolidrawNode | null }
  | { kind: "leave"; node: SolidrawNode; related: SolidrawNode | null }
  | { kind: "over"; to: SolidrawNode; related: SolidrawNode | null }
  | { kind: "enter"; node: SolidrawNode; related: SolidrawNode | null };

/** DOM pointerover/out (bubble) and pointerenter/leave (no bubble) when the hit shape changes. */
export function planHover(prev: SolidrawNode | null, next: SolidrawNode | null): HoverEffect[] {
  if (prev === next) return [];
  const oldChain = prev ? layoutChain(prev) : [];
  const newChain = next ? layoutChain(next) : [];
  const oldSet = new Set(oldChain);
  const newSet = new Set(newChain);
  const effects: HoverEffect[] = [];
  if (prev) {
    effects.push({ kind: "out", from: prev, related: next });
    for (const node of oldChain) {
      if (newSet.has(node)) break;
      effects.push({ kind: "leave", node, related: next });
    }
  }
  if (next) {
    effects.push({ kind: "over", to: next, related: prev });
    const entered: SolidrawNode[] = [];
    for (const node of newChain) {
      if (oldSet.has(node)) break;
      entered.push(node);
    }
    for (let i = entered.length - 1; i >= 0; i--) {
      effects.push({ kind: "enter", node: entered[i]!, related: prev });
    }
  }
  return effects;
}

type Gesture = {
  pointerId: number;
  button: number;
  originPageX: number;
  originPageY: number;
  originClientX: number;
  originClientY: number;
  node: SolidrawNode | null;
  shapeId: string | null;
  selectionBefore: TLShapeId[];
  stoppedDown: boolean;
};

type Session = {
  hovered: SolidrawNode | null;
  /** Geometric shape under the pointer, which may be a mermaid part inside `hovered`. */
  hoveredTargetId: string | null;
  gestures: Map<number, Gesture>;
  lastClick: { time: number; x: number; y: number; shapeId: string } | null;
  dragStarted: boolean;
  swallowContextMenu: boolean;
  alive: boolean;
};

let session: Session | null = null;

export function resetShapePointerEvents() {
  if (!session) return;
  session.hovered = null;
  session.hoveredTargetId = null;
  session.gestures.clear();
  session.lastClick = null;
  session.dragStarted = false;
  session.swallowContextMenu = false;
}

function shapeKeyOf(editor: Editor, shapeId: string): string {
  const key = editor.getShape(shapeId as TLShapeId)?.meta?.solidrawKey;
  return typeof key === "string" ? key : "";
}

function hitTest(editor: Editor, root: SolidrawNode | null, clientX: number, clientY: number) {
  const page = editor.screenToPage({ x: clientX, y: clientY });
  const zoom = editor.getZoomLevel();
  const shape = editor.getShapeAtPoint(page, {
    margin: editor.options.hitTestMargin / zoom,
    hitInside: true,
    hitLabels: true,
    hitFrameInside: true,
    hitLocked: true,
    renderingOnly: true,
  });
  const shapeId = shape?.id ?? null;
  // Generated mermaid parts are not Solid nodes. Dispatch on the `<mermaid>`
  // group and keep the part id as the event target.
  const node = shape ? resolveDispatchNode(editor, root, shape.id) : null;
  return { page, shapeId, node };
}

function resolveDispatchNode(editor: Editor, root: SolidrawNode | null, shapeId: string): SolidrawNode | null {
  const direct = findNodeByShapeId(root, shapeId);
  if (direct) return direct;
  const meta = editor.getShape(shapeId as TLShapeId)?.meta;
  if (meta?.solidrawMermaidPart !== true) return null;
  const parentKey = typeof meta.solidrawMermaidParent === "string" ? meta.solidrawMermaidParent : "";
  return findLayoutNodeByKey(root, parentKey);
}

function isOnCanvas(editor: Editor, event: Event): boolean {
  const canvas = editor.getContainer().querySelector(".tl-canvas");
  if (!canvas) return false;
  if (typeof event.composedPath === "function" && event.composedPath().includes(canvas)) return true;
  const target = event.target;
  return target instanceof Node && canvas.contains(target);
}

function suppressNative(event: Event) {
  event.preventDefault();
  event.stopPropagation();
  (event as Event & { isKilled?: boolean }).isKilled = true;
}

function makeEvent(
  editor: Editor,
  type: ShapeEventName,
  hit: { shapeId: string },
  point: { x: number; y: number; clientX: number; clientY: number },
  native: PointerEvent | MouseEvent,
  detail: number,
): ShapePointerEvent {
  const targetId = hit.shapeId;
  return new ShapePointerEvent(
    type,
    targetId,
    shapeKeyOf(editor, targetId),
    point.x,
    point.y,
    point.clientX,
    point.clientY,
    native.altKey,
    native.ctrlKey,
    native.metaKey,
    native.shiftKey,
    "button" in native ? native.button : 0,
    "buttons" in native ? native.buttons : 0,
    "pointerId" in native ? native.pointerId : 0,
    detail,
    !NON_BUBBLING_SHAPE_EVENTS.has(type),
    native,
  );
}

function deliver(editor: Editor, node: SolidrawNode, event: ShapePointerEvent) {
  const keys = (id: string) => shapeKeyOf(editor, id);
  if (NON_BUBBLING_SHAPE_EVENTS.has(event.type)) dispatchOnShape(node, event, keys);
  else dispatchBubbling(node, event, keys);
  return event.defaultPrevented;
}

function applyHover(
  editor: Editor,
  state: Session,
  next: SolidrawNode | null,
  native: PointerEvent,
  page: { x: number; y: number },
  targetShapeId: string | null,
) {
  const keys = (id: string) => shapeKeyOf(editor, id);
  if (
    next &&
    state.hovered === next &&
    targetShapeId &&
    state.hoveredTargetId &&
    targetShapeId !== state.hoveredTargetId &&
    next.shapeId
  ) {
    const point = { x: page.x, y: page.y, clientX: native.clientX, clientY: native.clientY };
    const out = makeEvent(editor, "pointerout", { shapeId: state.hoveredTargetId }, point, native, 0);
    out.relatedShapeId = targetShapeId;
    out.relatedShapeKey = shapeKeyOf(editor, targetShapeId);
    dispatchBubbling(next, out, keys);
    const over = makeEvent(editor, "pointerover", { shapeId: targetShapeId }, point, native, 0);
    over.relatedShapeId = state.hoveredTargetId;
    over.relatedShapeKey = shapeKeyOf(editor, state.hoveredTargetId);
    dispatchBubbling(next, over, keys);
    state.hoveredTargetId = targetShapeId;
    return;
  }
  const effects = planHover(state.hovered, next);
  state.hovered = next;
  state.hoveredTargetId = targetShapeId;
  for (const effect of effects) {
    const fromNode = effect.kind === "out" ? effect.from : effect.kind === "over" ? effect.to : effect.node;
    const related = effect.related;
    const target = effect.kind === "over" ? effect.to : effect.kind === "out" ? effect.from : effect.node;
    if (!target.shapeId) continue;
    const type: ShapeEventName =
      effect.kind === "out" ? "pointerout" : effect.kind === "over" ? "pointerover" : effect.kind === "enter" ? "pointerenter" : "pointerleave";
    const geometric =
      effect.kind === "leave" || effect.kind === "out" ? target.shapeId : (targetShapeId ?? target.shapeId);
    const event = makeEvent(
      editor,
      type,
      { shapeId: geometric },
      { x: page.x, y: page.y, clientX: native.clientX, clientY: native.clientY },
      native,
      0,
    );
    event.relatedShapeId = related?.shapeId ?? null;
    event.relatedShapeKey = related?.shapeId ? shapeKeyOf(editor, related.shapeId) : null;
    if (effect.kind === "enter" || effect.kind === "leave") {
      if (fromNode.shapeId) dispatchOnShape(fromNode, event, (id) => shapeKeyOf(editor, id));
    } else if (effect.kind === "out") {
      dispatchBubbling(effect.from, event, (id) => shapeKeyOf(editor, id));
    } else {
      dispatchBubbling(effect.to, event, (id) => shapeKeyOf(editor, id));
    }
  }
}

function fireDrag(editor: Editor, root: SolidrawNode | null, gesture: Gesture, type: ShapeEventName, native: PointerEvent) {
  const node = gesture.node ?? (gesture.shapeId ? resolveDispatchNode(editor, root, gesture.shapeId) : null);
  if (!node?.shapeId) return;
  const page = editor.screenToPage({ x: native.clientX, y: native.clientY });
  const event = makeEvent(
    editor,
    type,
    { shapeId: gesture.shapeId ?? node.shapeId },
    { x: page.x, y: page.y, clientX: native.clientX, clientY: native.clientY },
    native,
    0,
  );
  deliver(editor, node, event);
}

function restoreSelection(editor: Editor, ids: TLShapeId[]) {
  editor.run(() => {
    editor.setSelectedShapes(ids);
  }, { history: "ignore" });
}

function finishCancelledGesture(editor: Editor, gesture: Gesture) {
  if (!editor.isIn("select.idle")) editor.cancel();
  restoreSelection(editor, gesture.selectionBefore);
}

/** Attach capture-phase listeners. Returns a detach function. */
export function attachShapePointerEvents(editor: Editor, getRoot: () => SolidrawNode | null): () => void {
  const state: Session = {
    hovered: null,
    hoveredTargetId: null,
    gestures: new Map(),
    lastClick: null,
    dragStarted: false,
    swallowContextMenu: false,
    alive: true,
  };
  session = state;

  const onPointerDown = (event: PointerEvent) => {
    if (!state.alive || !isOnCanvas(editor, event)) return;
    const root = getRoot();
    const hit = hitTest(editor, root, event.clientX, event.clientY);
    const gesture: Gesture = {
      pointerId: event.pointerId,
      button: event.button,
      originPageX: hit.page.x,
      originPageY: hit.page.y,
      originClientX: event.clientX,
      originClientY: event.clientY,
      node: hit.node,
      shapeId: hit.shapeId,
      selectionBefore: [...editor.getSelectedShapeIds()],
      stoppedDown: false,
    };
    state.gestures.set(event.pointerId, gesture);
    state.dragStarted = false;
    if (hit.node?.shapeId && hit.shapeId) {
      const ev = makeEvent(editor, "pointerdown", { shapeId: hit.shapeId }, {
        x: hit.page.x,
        y: hit.page.y,
        clientX: event.clientX,
        clientY: event.clientY,
      }, event, 1);
      if (deliver(editor, hit.node, ev)) {
        gesture.stoppedDown = true;
        suppressNative(event);
        if (event.button === 2) state.swallowContextMenu = true;
      }
    }
    applyHover(editor, state, hit.node, event, hit.page, hit.shapeId);
  };

  const onPointerMove = (event: PointerEvent) => {
    if (!state.alive) return;
    const root = getRoot();
    if (!isOnCanvas(editor, event)) {
      if (state.hovered) applyHover(editor, state, null, event, editor.screenToPage({ x: event.clientX, y: event.clientY }), null);
      return;
    }
    const hit = hitTest(editor, root, event.clientX, event.clientY);
    applyHover(editor, state, hit.node, event, hit.page, hit.shapeId);
    if (hit.node?.shapeId && hit.shapeId) {
      const ev = makeEvent(editor, "pointermove", { shapeId: hit.shapeId }, {
        x: hit.page.x,
        y: hit.page.y,
        clientX: event.clientX,
        clientY: event.clientY,
      }, event, 0);
      if (deliver(editor, hit.node, ev)) suppressNative(event);
    }
    const gesture = state.gestures.get(event.pointerId);
    if (!gesture || gesture.stoppedDown) return;
    queueMicrotask(() => {
      if (!state.alive || !state.gestures.has(event.pointerId)) return;
      if (!editor.isIn("select.translating")) return;
      if (!state.dragStarted) {
        state.dragStarted = true;
        fireDrag(editor, getRoot(), gesture, "dragstart", event);
      } else {
        fireDrag(editor, getRoot(), gesture, "drag", event);
      }
    });
  };

  const onPointerUp = (event: PointerEvent) => {
    if (!state.alive) return;
    const gesture = state.gestures.get(event.pointerId);
    if (!gesture && !isOnCanvas(editor, event)) return;
    const root = getRoot();
    const hit = hitTest(editor, root, event.clientX, event.clientY);
    const point = { x: hit.page.x, y: hit.page.y, clientX: event.clientX, clientY: event.clientY };
    let prevented = false;
    const upNode = hit.node ?? gesture?.node ?? null;
    if (upNode?.shapeId) {
      const ev = makeEvent(editor, "pointerup", { shapeId: hit.shapeId ?? upNode.shapeId }, point, event, 1);
      if (deliver(editor, upNode, ev)) prevented = true;
    }

    const dragged = state.dragStarted && gesture && !gesture.stoppedDown;
    if (dragged && gesture) {
      fireDrag(editor, root, gesture, "dragend", event);
      state.dragStarted = false;
    } else if (gesture && !gesture.stoppedDown && gesture.button === 0 && event.button === 0) {
      const zoom = editor.getZoomLevel();
      const moved = exceedsDragThreshold(
        hit.page.x - gesture.originPageX,
        hit.page.y - gesture.originPageY,
        zoom,
        editor.options.dragDistanceSquared,
      );
      const downId = gesture.node?.shapeId ?? null;
      const upId = hit.node?.shapeId ?? null;
      // Same dispatch node covers a press and release on different generated
      // parts of one `<mermaid>` diagram. A translate is not a click.
      if (!moved && downId && upId === downId && gesture.node) {
        const now = performance.now();
        const prev = state.lastClick;
        const dx = event.clientX - (prev?.x ?? 0);
        const dy = event.clientY - (prev?.y ?? 0);
        const isDouble =
          !!prev &&
          prev.shapeId === downId &&
          now - prev.time <= editor.options.doubleClickDurationMs &&
          dx * dx + dy * dy <= 40 * 40;
        const detail = isDouble ? 2 : 1;
        const targetId = hit.shapeId ?? gesture.shapeId ?? downId;
        const click = makeEvent(editor, "click", { shapeId: targetId }, point, event, detail);
        if (deliver(editor, gesture.node, click)) prevented = true;
        if (isDouble) {
          const dbl = makeEvent(editor, "dblclick", { shapeId: targetId }, point, event, 2);
          if (deliver(editor, gesture.node, dbl)) prevented = true;
        }
        state.lastClick = { time: now, x: event.clientX, y: event.clientY, shapeId: downId };
      }
    }

    if (gesture?.stoppedDown) {
      // tldraw never received pointerdown; nothing to cancel.
    } else if (prevented && gesture) {
      suppressNative(event);
      finishCancelledGesture(editor, gesture);
    }
    if (gesture) state.gestures.delete(event.pointerId);
  };

  const onPointerCancel = (event: PointerEvent) => {
    if (!state.alive) return;
    const gesture = state.gestures.get(event.pointerId);
    const root = getRoot();
    if (gesture && state.dragStarted) {
      fireDrag(editor, root, gesture, "dragend", event);
      state.dragStarted = false;
    }
    const node = gesture?.node;
    if (node?.shapeId) {
      const page = editor.screenToPage({ x: event.clientX, y: event.clientY });
      const ev = makeEvent(editor, "pointercancel", { shapeId: gesture?.shapeId ?? node.shapeId }, {
        x: page.x,
        y: page.y,
        clientX: event.clientX,
        clientY: event.clientY,
      }, event, 0);
      deliver(editor, node, ev);
    }
    state.gestures.delete(event.pointerId);
  };

  const onContextMenu = (event: MouseEvent) => {
    if (!state.alive) return;
    if (state.swallowContextMenu) {
      state.swallowContextMenu = false;
      suppressNative(event);
      return;
    }
    if (!isOnCanvas(editor, event)) return;
    const root = getRoot();
    const hit = hitTest(editor, root, event.clientX, event.clientY);
    if (!hit.node?.shapeId) return;
    const ev = makeEvent(editor, "contextmenu", { shapeId: hit.shapeId ?? hit.node.shapeId }, {
      x: hit.page.x,
      y: hit.page.y,
      clientX: event.clientX,
      clientY: event.clientY,
    }, event, 1);
    if (deliver(editor, hit.node, ev)) {
      suppressNative(event);
      const gesture = [...state.gestures.values()].find((g) => g.button === 2);
      if (gesture) finishCancelledGesture(editor, gesture);
    }
  };

  const onLeave = (event: PointerEvent) => {
    if (!state.alive || state.hovered == null) return;
    if (event.relatedTarget instanceof Node) {
      const canvas = editor.getContainer().querySelector(".tl-canvas");
      if (canvas?.contains(event.relatedTarget)) return;
    }
    const page = editor.screenToPage({ x: event.clientX, y: event.clientY });
    applyHover(editor, state, null, event, page, null);
  };

  window.addEventListener("pointerdown", onPointerDown, true);
  window.addEventListener("pointermove", onPointerMove, true);
  window.addEventListener("pointerup", onPointerUp, true);
  window.addEventListener("pointercancel", onPointerCancel, true);
  window.addEventListener("contextmenu", onContextMenu, true);
  editor.getContainer().addEventListener("pointerleave", onLeave, true);

  return () => {
    state.alive = false;
    if (session === state) session = null;
    window.removeEventListener("pointerdown", onPointerDown, true);
    window.removeEventListener("pointermove", onPointerMove, true);
    window.removeEventListener("pointerup", onPointerUp, true);
    window.removeEventListener("pointercancel", onPointerCancel, true);
    window.removeEventListener("contextmenu", onContextMenu, true);
    editor.getContainer().removeEventListener("pointerleave", onLeave, true);
  };
}
