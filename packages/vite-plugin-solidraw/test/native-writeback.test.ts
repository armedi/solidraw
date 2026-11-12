import { expect, test } from "vitest";
import type { TLShape } from "tldraw";
import { shapeToPatchProps } from "../src/client/shape-patch.ts";
import { shapeRecord } from "../src/renderer/shape-props.ts";
import type { PlanEntry } from "../src/renderer/reconcile.ts";

test("25-point line JSX round-trips in fractional-index order, not object insertion order", () => {
  const points = Array.from({ length: 25 }, (_, i) => ({ x: i * 12, y: i % 2 ? 40 : 0 }));
  const entry: PlanEntry = {
    key: "a.tsx#0", file: "a.tsx", sourceId: "0", parentKey: null, siblingIndex: 0,
    node: { type: "line", props: { points }, children: [], parent: null },
  };
  const record = shapeRecord(entry, "page:1");
  const indexed = record.props.points as Record<string, { index: string; x: number; y: number }>;
  const inRenderOrder = Object.values(indexed).sort((a, b) => a.index < b.index ? -1 : 1);
  expect(inRenderOrder.map(({ x, y }) => ({ x, y }))).toEqual(points);
  const shape = { ...record, props: { ...record.props, points: Object.fromEntries(Object.entries(indexed).reverse()) } } as unknown as TLShape;
  const patch = shapeToPatchProps(shape);
  expect(JSON.parse(String(patch.points))).toEqual(points);
});
