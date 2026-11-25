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
