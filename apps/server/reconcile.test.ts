import {
  buildReconcilePlan,
  collectManagedStableIds,
  nodeStableId,
  type SolidrawNode,
} from "../../packages/solid-tldraw-renderer/src/reconcile.ts";

function node(type: string, stableId: string, children: SolidrawNode[] = []): SolidrawNode {
  return {
    type,
    props: { "data-solidraw-id": stableId },
    children,
    parent: null,
  };
}

Deno.test("buildReconcilePlan preserves existing shape ids for stable nodes", () => {
  const tree = [
    node("frame", "f1", [
      node("rect", "r1"),
      node("rect", "r2"),
    ]),
  ];
  const existing = new Map([
    ["f1", "shape:solidraw-f1" as const],
    ["r1", "shape:solidraw-r1" as const],
    ["r2", "shape:solidraw-r2" as const],
  ]);
  const plan = buildReconcilePlan(tree, existing, null);
  const byId = new Map(plan.map((p) => [p.stableId, p]));
  if (byId.get("r1")?.existingShapeId !== "shape:solidraw-r1") {
    throw new Error("expected r1 shape reuse");
  }
  if (plan.filter((p) => !p.existingShapeId).length !== 0) {
    throw new Error("expected no creates for unchanged tree");
  }
});

Deno.test("buildReconcilePlan marks new nodes without existing shapes", () => {
  const tree = [node("frame", "f1", [node("rect", "r-new")])];
  const existing = new Map([["f1", "shape:solidraw-f1" as const]]);
  const plan = buildReconcilePlan(tree, existing, null);
  const rNew = plan.find((p) => p.stableId === "r-new");
  if (!rNew || rNew.existingShapeId) throw new Error("expected create for r-new");
});

Deno.test("collectManagedStableIds lists all mapped layout nodes", () => {
  const container: SolidrawNode = {
    type: "container",
    props: {},
    children: [node("frame", "f1", [node("text", "t1")])],
    parent: null,
  };
  const ids = collectManagedStableIds(container);
  if (!ids.has("f1") || !ids.has("t1")) throw new Error("missing stable ids");
  if (ids.has("container")) throw new Error("container should not be mapped");
});

Deno.test("nodeStableId reads data-solidraw-id prop", () => {
  const n = node("rect", "abc");
  if (nodeStableId(n) !== "abc") throw new Error("stable id mismatch");
});
