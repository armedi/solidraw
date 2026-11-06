import { readFileSync } from "node:fs";
import { expect, test } from "vitest";
import { SHAPE_EVENT_PROPS, eventNameForProp, exceedsDragThreshold, isEventHandlerProp, omitEventHandlerProps } from "../src/shared/event-props.ts";
import { signature } from "../src/renderer/shape-props.ts";
import { findLayoutNodeByKey, type SolidrawNode } from "../src/renderer/reconcile.ts";
import {
  ShapePointerEvent,
  callHandler,
  dispatchBubbling,
  dispatchOnShape,
  planHover,
} from "../src/renderer/shape-events.ts";
import { patchJsxAttribute } from "../src/server/patch-jsx.ts";

function node(type: string, id: string, props: Record<string, unknown> = {}, children: SolidrawNode[] = []): SolidrawNode {
  const n: SolidrawNode = { type, props: { "data-solidraw-id": id, ...props }, children, parent: null, shapeId: `shape:${id}` as SolidrawNode["shapeId"] };
  for (const child of children) child.parent = n;
  return n;
}

function pointer(type: ShapePointerEvent["type"], shapeId = "shape:t") {
  return new ShapePointerEvent(type, shapeId, "file#t", 10, 20, 1, 2, false, false, false, false, 0, 1, 3, 1, type !== "pointerenter" && type !== "pointerleave", null);
}

test("prop aliases map to DOM event names", () => {
  expect(eventNameForProp("onClick")).toBe("click");
  expect(eventNameForProp("onclick")).toBe("click");
  expect(eventNameForProp("on:click")).toBe("click");
  expect(eventNameForProp("onDblClick")).toBe("dblclick");
  expect(eventNameForProp("onDragStart")).toBe("dragstart");
  expect(eventNameForProp("on:drag")).toBe("drag");
  expect(eventNameForProp("onPointerEnter")).toBe("pointerenter");
  expect(isEventHandlerProp("opacity")).toBe(false);
  expect(isEventHandlerProp("onNope")).toBe(false);
});

test("jsx.d.ts lists every handler alias and the event object", () => {
  const dts = readFileSync(new URL("../jsx.d.ts", import.meta.url), "utf8");
  expect(dts).toContain("interface SolidrawPointerEvent");
  expect(dts).toContain("preventDefault()");
  expect(dts).toContain("stopPropagation()");
  for (const names of Object.values(SHAPE_EVENT_PROPS)) {
    for (const name of names) expect(dts).toContain(name === "on:click" || name.includes(":") ? `"${name}"` : name);
  }
});

test("array form calls fn(data, event); a bare function receives the event", () => {
  const seen: unknown[] = [];
  const event = pointer("click");
  callHandler((e: ShapePointerEvent) => seen.push(e.type), event);
  callHandler([(data: number, e: ShapePointerEvent) => seen.push([data, e.x]), 5], event);
  callHandler([5, 5], event);
  expect(seen).toEqual(["click", [5, 10]]);
});

test("click bubbles to ancestor frames and stopPropagation cuts the chain", () => {
  const log: string[] = [];
  const child = node("rect", "c", { onClick: () => log.push("child") });
  const frame = node("frame", "f", { onClick: () => log.push("frame") }, [child]);
  const event = pointer("click", child.shapeId!);
  dispatchBubbling(child, event, () => "k");
  expect(log).toEqual(["child", "frame"]);
  expect(event.shapeId).toBe(frame.shapeId);

  log.length = 0;
  child.props.onClick = (e: ShapePointerEvent) => {
    e.stopPropagation();
    log.push("child");
  };
  const stopped = pointer("click", child.shapeId!);
  dispatchBubbling(child, stopped, () => "k");
  expect(log).toEqual(["child"]);
  expect(stopped.propagationStopped).toBe(true);
});

test("onClick, onclick, and on:click all run; preventDefault sticks", () => {
  const log: string[] = [];
  const rect = node("rect", "r", {
    onClick: (e: ShapePointerEvent) => {
      e.preventDefault();
      log.push("on");
    },
    onclick: () => log.push("lower"),
    "on:click": () => log.push("colon"),
  });
  const event = pointer("click", rect.shapeId!);
  dispatchOnShape(rect, event, () => "file#r");
  expect(log).toEqual(["on", "lower", "colon"]);
  expect(event.defaultPrevented).toBe(true);
  expect(event.shapeKey).toBe("file#r");
});

test("pointerenter does not bubble; moving between siblings leaves and enters only the children", () => {
  const a = node("rect", "a");
  const b = node("rect", "b");
  const frame = node("frame", "f", {}, [a, b]);
  const intoChild = planHover(null, a);
  expect(intoChild.map((e) => `${e.kind}:${(e.kind === "over" ? e.to : e.kind === "out" ? e.from : e.node).props["data-solidraw-id"]}`)).toEqual([
    "over:a",
    "enter:f",
    "enter:a",
  ]);
  const between = planHover(a, b);
  expect(between.map((e) => e.kind)).toEqual(["out", "leave", "over", "enter"]);
  expect(between.filter((e) => e.kind === "leave").map((e) => (e.kind === "leave" ? e.node : null)?.props["data-solidraw-id"])).toEqual(["a"]);
  expect(between.filter((e) => e.kind === "enter").map((e) => (e.kind === "enter" ? e.node : null)?.props["data-solidraw-id"])).toEqual(["b"]);
  void frame;
  const out = planHover(a, null);
  expect(out.map((e) => e.kind)).toEqual(["out", "leave", "leave"]);
});

test("handler props are omitted from the shape signature and from write-back prop bags", () => {
  const fn = () => {};
  const withHandler = node("rect", "0", { x: 1, onClick: fn, "on:click": [fn, 2] });
  const plain = node("rect", "0", { x: 1 });
  const entry = { node: withHandler, file: "a.tsx", key: "a", sourceId: "0", parentKey: null, siblingIndex: 0 };
  const plainEntry = { ...entry, node: plain };
  expect(signature(entry)).toBe(signature(plainEntry));
  expect(omitEventHandlerProps({ x: 3, onClick: fn, "on:drag": fn })).toEqual({ x: 3 });
});

test("patching a literal prop leaves handler expressions in the source", () => {
  const src = `<rect x={40} y={40} w={180} h={90} onClick={() => setClicks((c) => c + 1)} on:click={() => setColon((c) => c + 1)} />`;
  const result = patchJsxAttribute(src, 1, 0, "x", 88);
  if (!result.ok) throw new Error(result.error);
  expect(result.content).toContain("x={88}");
  expect(result.content).toContain("onClick={() => setClicks((c) => c + 1)}");
  expect(result.content).toContain("on:click={() => setColon((c) => c + 1)}");
});

test("layout keys find the mermaid node a generated part points at", () => {
  const file = { "data-solidraw-file": "a.tsx" };
  const diagram = node("mermaid", "4", file);
  const frame = node("frame", "0", file, [node("rect", "0.0", file), diagram]);
  const root: SolidrawNode = { type: "container", props: {}, children: [frame], parent: null };
  frame.parent = root;
  expect(findLayoutNodeByKey(root, "a.tsx#4")).toBe(diagram);
  expect(findLayoutNodeByKey(root, "a.tsx#0.0")?.type).toBe("rect");
  expect(findLayoutNodeByKey(root, "missing")).toBeNull();
});

test("drag threshold matches tldraw (4px at zoom 1)", () => {
  expect(exceedsDragThreshold(3, 0, 1, 16)).toBe(false);
  expect(exceedsDragThreshold(5, 0, 1, 16)).toBe(true);
  expect(exceedsDragThreshold(2, 0, 2, 16)).toBe(false);
});
