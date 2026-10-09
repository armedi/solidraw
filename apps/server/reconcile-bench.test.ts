import { buildReconcilePlan } from "../../packages/solid-tldraw-renderer/src/reconcile.ts";
import type { SolidrawNode } from "../../packages/solid-tldraw-renderer/src/reconcile.ts";

function makeTree(count: number): SolidrawNode[] {
  const children: SolidrawNode[] = [];
  for (let i = 0; i < count; i++) {
    children.push({
      type: "rect",
      props: { "data-solidraw-id": `r-${i}`, x: i, y: i, w: 10, h: 10 },
      children: [],
      parent: null,
    });
  }
  return [{
    type: "frame",
    props: { "data-solidraw-id": "frame-root", w: 800, h: 600 },
    children,
    parent: null,
  }];
}

Deno.test({
  name: "reconcile plan: prop-only edit reuses all shape ids (bench)",
  ignore: Deno.env.get("SOLIDRAW_BENCH") !== "1",
}, () => {
  const count = 300;
  const tree = makeTree(count);
  const existing = new Map<string, `shape:solidraw-${string}`>();
  existing.set("frame-root", "shape:solidraw-frame");
  for (let i = 0; i < count; i++) existing.set(`r-${i}`, `shape:solidraw-r-${i}`);

  const t0 = performance.now();
  const plan = buildReconcilePlan(tree, existing, null);
  const ms = performance.now() - t0;

  const creates = plan.filter((p) => !p.existingShapeId).length;
  const updates = plan.filter((p) => p.existingShapeId).length;
  console.log(
    `[bench] ${count} rects: plan ${ms.toFixed(2)}ms, creates=${creates}, reuse=${updates}`,
  );
  if (creates !== 0) throw new Error(`expected 0 creates, got ${creates}`);
  if (updates !== count + 1) throw new Error(`expected ${count + 1} reuse entries`);
});
