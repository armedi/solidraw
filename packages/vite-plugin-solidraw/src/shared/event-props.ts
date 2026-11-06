/**
 * Solid-style shape event prop names.
 *
 * The universal JSX transform (`generate: "universal"`) forwards the attribute
 * name unchanged: `onClick`, `onclick`, and `on:click` are three props on the
 * same DOM event `click`. Array handlers (`onClick={[fn, data]}`) are stored
 * as-is and invoked as `fn(data, event)`, matching Solid.
 *
 * `onDrag` / `onDragStart` / `onDragEnd` are shape translations in the select
 * tool (tldraw `select.translating`), not HTML5 drag-and-drop.
 */

export const SHAPE_EVENT_PROPS = {
  click: ["onClick", "onclick", "on:click"],
  dblclick: ["onDblClick", "ondblclick", "on:dblclick"],
  contextmenu: ["onContextMenu", "oncontextmenu", "on:contextmenu"],
  pointerdown: ["onPointerDown", "onpointerdown", "on:pointerdown"],
  pointerup: ["onPointerUp", "onpointerup", "on:pointerup"],
  pointermove: ["onPointerMove", "onpointermove", "on:pointermove"],
  pointerenter: ["onPointerEnter", "onpointerenter", "on:pointerenter"],
  pointerleave: ["onPointerLeave", "onpointerleave", "on:pointerleave"],
  pointerover: ["onPointerOver", "onpointerover", "on:pointerover"],
  pointerout: ["onPointerOut", "onpointerout", "on:pointerout"],
  pointercancel: ["onPointerCancel", "onpointercancel", "on:pointercancel"],
  dragstart: ["onDragStart", "ondragstart", "on:dragstart"],
  drag: ["onDrag", "ondrag", "on:drag"],
  dragend: ["onDragEnd", "ondragend", "on:dragend"],
} as const;

export type ShapeEventName = keyof typeof SHAPE_EVENT_PROPS;

const PROP_TO_EVENT = new Map<string, ShapeEventName>();
for (const [event, names] of Object.entries(SHAPE_EVENT_PROPS) as [ShapeEventName, readonly string[]][]) {
  for (const name of names) PROP_TO_EVENT.set(name, event);
}

/** `pointerenter` / `pointerleave` do not bubble, same as the DOM. */
export const NON_BUBBLING_SHAPE_EVENTS = new Set<ShapeEventName>(["pointerenter", "pointerleave"]);

export function eventNameForProp(name: string): ShapeEventName | null {
  return PROP_TO_EVENT.get(name) ?? null;
}

export function isEventHandlerProp(name: string): boolean {
  return PROP_TO_EVENT.has(name);
}

export function handlerPropNames(event: string): readonly string[] {
  return (SHAPE_EVENT_PROPS as Record<string, readonly string[]>)[event] ?? [];
}

/** Drop handler props so canvas write-back cannot serialize or rewrite them. */
export function omitEventHandlerProps<T extends Record<string, unknown>>(props: T): T {
  let dropped = false;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(props)) {
    if (isEventHandlerProp(key)) {
      dropped = true;
      continue;
    }
    out[key] = value;
  }
  return (dropped ? out : props) as T;
}

/**
 * tldraw starts a translate when page-space distance satisfies
 * `dist² * zoom² > dragDistanceSquared` (see Editor pointer_move).
 */
export function exceedsDragThreshold(dx: number, dy: number, zoom: number, dragDistanceSquared: number): boolean {
  return (dx * dx + dy * dy) * zoom * zoom > dragDistanceSquared;
}
