import { expect, test } from "vitest";
import { buildPlan, type SolidrawNode } from "../src/renderer/reconcile.ts";

function el(type: string, id: string, file = "src/App.tsx", children: SolidrawNode[] = []): SolidrawNode {
  const n: SolidrawNode = { type, props: { "data-solidraw-id": id, "data-solidraw-file": file }, children, parent: null };
  for (const c of children) c.parent = n;
  return n;
}

test("plan keys are file#id, parents first, repeated instances get ~n", () => {
  const badge = () => el("rect", "0", "src/Badge.tsx");
  const root: SolidrawNode = {
    type: "container", props: {}, parent: null,
    children: [el("frame", "0", "src/App.tsx", [el("rect", "0.0"), badge(), badge(), el("text", "0.1")])],
  };
  const plan = buildPlan(root);
  expect(plan.map((p) => [p.key, p.parentKey, p.siblingIndex])).toEqual([
    ["src/App.tsx#0", null, 0],
    ["src/App.tsx#0.0", "src/App.tsx#0", 0],
    ["src/Badge.tsx#0", "src/App.tsx#0", 1],
    ["src/Badge.tsx#0~1", "src/App.tsx#0", 2],
    ["src/App.tsx#0.1", "src/App.tsx#0", 3],
  ]);
});

test("same source → same keys (prop edits reuse every shape)", () => {
  const make = (x: number) => ({
    type: "container", props: {}, parent: null,
    children: [el("frame", "0", "src/App.tsx", [{ ...el("rect", "0.0"), props: { ...el("rect", "0.0").props, x } }])],
  }) as SolidrawNode;
  expect(buildPlan(make(1)).map((p) => p.key)).toEqual(buildPlan(make(2)).map((p) => p.key));
});
