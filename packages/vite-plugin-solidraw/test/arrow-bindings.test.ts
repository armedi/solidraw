import { describe, expect, test } from "vitest";
import type { SolidrawNode } from "../src/renderer/reconcile.ts";
import { collectRefNodes, resolveRefNode } from "../src/renderer/arrow-bindings.ts";

/**
 * A ref name is only unique inside the scope that declares it. `resolveRefNode`
 * must bind an arrow to the nearest same-file match, searching outward from the
 * arrow, or two instances of one component (or two `<For>` items) would share
 * the first match.
 */
function node(type: string, props: Record<string, unknown> = {}, children: SolidrawNode[] = []): SolidrawNode {
  const n: SolidrawNode = { type, props, children, parent: null };
  for (const c of children) c.parent = n;
  return n;
}

const ref = (name: string, file = "pages/a.tsx", type = "geo") =>
  node(type, { "data-solidraw-ref": name, "data-solidraw-file": file, "data-solidraw-id": name });

const arrow = (start: string, end: string, file = "pages/a.tsx") =>
  node("arrow", {
    "data-solidraw-file": file,
    "data-solidraw-start-ref": start,
    "data-solidraw-end-ref": end,
  });

describe("resolveRefNode", () => {
  test("a component rendered twice: each instance's arrow binds to its own rect", () => {
    // <><Panel/><Panel/></> where Panel renders <frame><rect ref={a}/><arrow start={a}/></frame>
    const panel = () => node("frame", {}, [ref("a", "pages/a.tsx", "rect"), arrow("a", "a")]);
    const root = node("container", {}, [panel(), panel()]);
    const index = collectRefNodes(root);
    const [first, second] = root.children as [SolidrawNode, SolidrawNode];
    const firstRect = first.children[0]!;
    const secondRect = second.children[0]!;
    expect(resolveRefNode(index, first.children[1]!, "a", "pages/a.tsx")).toBe(firstRect);
    expect(resolveRefNode(index, second.children[1]!, "a", "pages/a.tsx")).toBe(secondRect);
    expect(secondRect).not.toBe(firstRect);
  });

  test("a <For> over items: each item's arrow binds to that item's rect", () => {
    // {list.map(item => <group><rect ref={a}/><arrow start={a}/></group>)}
    const item = () => node("group", {}, [ref("a", "pages/a.tsx", "rect"), arrow("a", "a")]);
    const root = node("container", {}, [node("frame", {}, [item(), item(), item()])]);
    const index = collectRefNodes(root);
    const frame = root.children[0]!;
    for (const group of frame.children) {
      const ownRect = group.children[0]!;
      expect(resolveRefNode(index, group.children[1]!, "a", "pages/a.tsx")).toBe(ownRect);
    }
    const rects = frame.children.map((g) => resolveRefNode(index, g.children[1]!, "a", "pages/a.tsx"));
    expect(new Set(rects).size).toBe(3);
  });

  test("a flat <For> of siblings (rect and arrow side by side) keeps each pair", () => {
    const root = node("container", {}, [
      node("frame", {}, [ref("a"), arrow("a", "a"), ref("a"), arrow("a", "a")]),
    ]);
    const index = collectRefNodes(root);
    const flat = root.children[0]!.children;
    expect(resolveRefNode(index, flat[1]!, "a", "pages/a.tsx")).toBe(flat[0]);
    expect(resolveRefNode(index, flat[3]!, "a", "pages/a.tsx")).toBe(flat[2]);
  });

  test("an arrow reaches a ref in an enclosing frame in the same file", () => {
    const rect = ref("outer");
    const root = node("container", {}, [node("frame", {}, [rect, arrow("outer", "outer")])]);
    const index = collectRefNodes(root);
    expect(resolveRefNode(index, root.children[0]!.children[1]!, "outer", "pages/a.tsx")).toBe(rect);
  });

  test("names never cross files", () => {
    const otherFileRect = ref("a", "pages/b.tsx");
    const root = node("container", {}, [node("frame", {}, [otherFileRect]), node("frame", {}, [arrow("a", "a")])]);
    const index = collectRefNodes(root);
    expect(resolveRefNode(index, root.children[1]!.children[0]!, "a", "pages/a.tsx")).toBeNull();
  });

  test("a missing name resolves to nothing rather than another scope's node", () => {
    const root = node("container", {}, [node("frame", {}, [ref("a"), arrow("nope", "nope")])]);
    const index = collectRefNodes(root);
    expect(resolveRefNode(index, root.children[0]!.children[1]!, "nope", "pages/a.tsx")).toBeNull();
  });

  test("collectRefNodes keeps every instance of a repeated name", () => {
    const root = node("container", {}, [ref("a"), ref("a"), ref("a", "pages/b.tsx")]);
    const index = collectRefNodes(root);
    expect(index.get("a")?.get("pages/a.tsx")).toHaveLength(2);
    expect(index.get("a")?.get("pages/b.tsx")).toHaveLength(1);
  });
});

describe("redirectTerminalDesire", () => {
  test("retargets a terminal but keeps its binding props", async () => {
    const { redirectTerminalDesire, sameTerminal } = await import("../src/client/shape-intent.ts");
    const binding = { normalizedAnchor: { x: 0.25, y: 0.5 }, isExact: true, isPrecise: true, snap: "edge" };
    const before = { kind: "target" as const, ref: { kind: "intent" as const, key: "old" }, binding };
    const after = redirectTerminalDesire(before, "old", { kind: "intent", key: "new" });
    expect(after).toEqual({ ...before, ref: { kind: "intent", key: "new" } });
    expect(after.kind === "target" && after.binding).toEqual(binding);
    expect(sameTerminal(after, { kind: "target", ref: { kind: "intent", key: "new" } })).toBe(false);
  });
});

describe("syncArrowBindings", () => {
  test("creates with the terminal's binding props and updates when they change", async () => {
    const { syncArrowBindings } = await import("../src/renderer/arrow-bindings.ts");
    const target = node("rect", { "data-solidraw-ref": "box", "data-solidraw-file": "a.tsx", "data-solidraw-id": "1", "data-solidraw-revision": "r1" });
    target.shapeId = "shape:target" as never;
    const arrow = node("arrow", {
      "data-solidraw-file": "a.tsx",
      "data-solidraw-id": "0",
      "data-solidraw-revision": "r1",
      start: { to: "box", normalizedAnchor: { x: 0.25, y: 0.5 }, isExact: true, isPrecise: true, snap: "edge" },
    });
    arrow.shapeId = "shape:arrow" as never;
    const root = node("container", {}, [target, arrow]);
    const plan = [{ key: "a.tsx#0", sourceId: "0", file: "a.tsx", node: arrow, parentKey: null, siblingIndex: 0 }];
    const keyTo = new Map([["a.tsx#1", "shape:target" as never]]);
    const bound = [] as any[];
    const editor = {
      getBindingsFromShape: () => bound,
      createBinding: (b: any) => { bound.push({ ...b, id: "binding:1" }); },
      updateBinding: (b: any) => { bound[0] = b; },
      deleteBinding: () => { bound.length = 0; },
    } as never;
    syncArrowBindings(editor, plan as never, keyTo, root);
    expect(bound).toHaveLength(1);
    expect(bound[0]).toMatchObject({
      toId: "shape:target",
      props: { terminal: "start", normalizedAnchor: { x: 0.25, y: 0.5 }, isExact: true, isPrecise: true, snap: "edge" },
    });

    // Same target, new props: update in place rather than delete + create.
    arrow.props.start = { to: "box", normalizedAnchor: { x: 0.5, y: 0.5 }, isExact: false, isPrecise: false, snap: "none" };
    syncArrowBindings(editor, plan as never, keyTo, root);
    expect(bound).toHaveLength(1);
    expect(bound[0].props).toMatchObject({ normalizedAnchor: { x: 0.5, y: 0.5 }, isExact: false, isPrecise: false, snap: "none" });
  });
});
