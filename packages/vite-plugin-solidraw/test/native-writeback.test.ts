import { expect, test } from "vitest";
import { DefaultDashStyle, DefaultFillStyle, toRichText, type TLShape } from "tldraw";
import { shapeToPatchProps } from "../src/client/shape-patch.ts";
import { shapeRecord } from "../src/renderer/shape-props.ts";
import type { PlanEntry, SolidrawNode } from "../src/renderer/reconcile.ts";

const textNode = (text: string): SolidrawNode => ({ type: "#text", props: { text }, children: [], parent: null });
const plainText = (richText: unknown): string => {
  const doc = richText as { content?: Array<{ content?: Array<{ text?: string }> }> } | undefined;
  return (doc?.content ?? []).flatMap((block) => block.content ?? []).map((span) => span.text ?? "").join("");
};
const parseRich = (value: unknown) => JSON.parse(String(value));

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

test("arrow labels map to richText on the canvas and back to a richText patch", () => {
  const entry: PlanEntry = {
    key: "a.tsx#0", file: "a.tsx", sourceId: "0", parentKey: null, siblingIndex: 0,
    node: {
      type: "arrow", parent: null, children: [textNode("Hello")],
      props: { x: 10, y: 20, start: { x: 0, y: 0 }, end: { x: 100, y: 0 } },
    },
  };
  const record = shapeRecord(entry, "page:1");
  expect(record.props.text).toBeUndefined();
  expect(plainText(record.props.richText)).toBe("Hello");

  const shape = { ...record, props: { ...record.props, richText: toRichText("Edited") } } as unknown as TLShape;
  const patch = shapeToPatchProps(shape);
  expect(plainText(parseRich(patch.richText))).toBe("Edited");

  const bold = {
    type: "doc",
    content: [{ type: "paragraph", content: [{ type: "text", text: "Bold", marks: [{ type: "bold" }] }] }],
  };
  const richEntry: PlanEntry = {
    ...entry,
    node: { ...entry.node, children: [], props: { ...entry.node.props, richText: bold } },
  };
  expect(shapeRecord(richEntry, "page:1").props.richText).toEqual(bold);

  const markedShape = { ...record, props: { ...record.props, richText: bold } } as unknown as TLShape;
  expect(parseRich(shapeToPatchProps(markedShape).richText)).toEqual(bold);
});

test("arrow labels cleared on the canvas write empty rich text to source", () => {
  const entry: PlanEntry = {
    key: "a.tsx#0", file: "a.tsx", sourceId: "0", parentKey: null, siblingIndex: 0,
    node: {
      type: "arrow", parent: null, children: [textNode("Label")],
      props: { x: 0, y: 0, start: { x: 0, y: 0 }, end: { x: 100, y: 0 } },
    },
  };
  const record = shapeRecord(entry, "page:1");
  const patch = shapeToPatchProps({ ...record, props: { ...record.props, richText: toRichText("") } } as unknown as TLShape);
  expect(plainText(parseRich(patch.richText))).toBe("");
});

test("stack props map styles/outline and resolved sizes back to JSX", () => {
  const styled: PlanEntry = {
    key: "a.tsx#0", file: "a.tsx", sourceId: "0", parentKey: null, siblingIndex: 0,
    node: { type: "stack", parent: null, children: [], props: { w: "hug", h: "fill", color: "red", fill: "semi", dash: "dashed", size: "l" } },
  };
  const prev = { type: "solidraw-stack", props: { w: 300, h: 180 } } as unknown as TLShape;
  const record = shapeRecord(styled, "page:1", prev);
  expect(record.type).toBe("solidraw-stack");
  expect(record.props).toMatchObject({ w: 300, h: 180, color: "red", fill: "semi", dash: "dashed", size: "l", outline: true });
  expect(Object.keys(record.props).sort()).toEqual(["color", "dash", "fill", "h", "outline", "size", "w"]);
  const patch = shapeToPatchProps({ ...record, type: "solidraw-stack" } as unknown as TLShape);
  expect(patch).toMatchObject({ w: 300, h: 180, color: "red", fill: "semi", dash: "dashed", size: "l" });
  expect(patch.outline).toBeUndefined();

  const plain: PlanEntry = {
    ...styled,
    node: { type: "stack", parent: null, children: [], props: {} },
  };
  const fresh = shapeRecord(plain, "page:1");
  expect(fresh.props).toMatchObject({ w: 0, h: 0, color: "blue", fill: "none", dash: "draw", size: "m", outline: false });
  // A chromeless stack writes no border attribute, which would turn its outline on.
  const freshPatch = shapeToPatchProps({ ...fresh, type: "solidraw-stack" } as unknown as TLShape);
  expect(freshPatch).toMatchObject({ fill: "none" });
  for (const k of ["color", "dash", "size"]) expect(freshPatch[k]).toBeUndefined();
  expect(shapeRecord({ ...plain, node: { ...plain.node, props: freshPatch } }, "page:1").props.outline).toBe(false);
});

test("every fill style tldraw 5's panel offers survives canvas → source → canvas", () => {
  // The expected set comes from tldraw itself, not from our own constant: a
  // value the mapping does not accept is silently replaced by the fallback on
  // the next reconcile, so the canvas edit would look applied and then revert.
  const fills = DefaultFillStyle.values;
  expect(fills).toContain("lined-fill");
  for (const fill of fills) {
    const entry: PlanEntry = {
      key: "a.tsx#0", file: "a.tsx", sourceId: "0", parentKey: null, siblingIndex: 0,
      node: { type: "rect", parent: null, children: [], props: { x: 0, y: 0, w: 100, h: 60, fill } },
    };
    const record = shapeRecord(entry, "page:1");
    expect(record.props.fill, `source fill ${fill}`).toBe(fill);
    expect(shapeToPatchProps({ ...record, type: "geo" } as unknown as TLShape).fill).toBe(fill);
  }
});

test("every dash style tldraw 5's panel offers survives source → canvas → source", () => {
  const dashes = DefaultDashStyle.values;
  expect(dashes).toContain("none");
  for (const dash of dashes) {
    const entry: PlanEntry = {
      key: "a.tsx#0", file: "a.tsx", sourceId: "0", parentKey: null, siblingIndex: 0,
      node: { type: "rect", parent: null, children: [], props: { x: 0, y: 0, w: 100, h: 60, dash } },
    };
    const record = shapeRecord(entry, "page:1");
    expect(record.props.dash, `source dash ${dash}`).toBe(dash);
    expect(shapeToPatchProps({ ...record, type: "geo" } as unknown as TLShape).dash).toBe(dash);
  }
});
