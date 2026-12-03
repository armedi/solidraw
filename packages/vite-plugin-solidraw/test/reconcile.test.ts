import { expect, test } from "vitest";
import { buildPlan, contentSignature, type SolidrawNode } from "../src/renderer/reconcile.ts";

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

test("top-level layout siblings have null parentKey (page-level shapes)", () => {
  const root: SolidrawNode = {
    type: "container",
    props: {},
    parent: null,
    children: [
      el("rect", "0", "src/App.tsx"),
      el("frame", "1", "src/App.tsx", [el("rect", "1.0")]),
      el("text", "2", "src/App.tsx"),
    ],
  };
  const plan = buildPlan(root);
  expect(plan.filter((p) => !p.parentKey).map((p) => p.key)).toEqual([
    "src/App.tsx#0",
    "src/App.tsx#1",
    "src/App.tsx#2",
  ]);
  expect(plan.find((p) => p.key === "src/App.tsx#1.0")?.parentKey).toBe("src/App.tsx#1");
});

test("same source → same keys (prop edits reuse every shape)", () => {
  const make = (x: number) => ({
    type: "container", props: {}, parent: null,
    children: [el("frame", "0", "src/App.tsx", [{ ...el("rect", "0.0"), props: { ...el("rect", "0.0").props, x } }])],
  }) as SolidrawNode;
  expect(buildPlan(make(1)).map((p) => p.key)).toEqual(buildPlan(make(2)).map((p) => p.key));
});

test("a table is one plan entry and its cells are never shapes", () => {
  const root: SolidrawNode = {
    type: "container", props: {}, parent: null,
    children: [el("table", "0", "src/App.tsx", [
      el("thead", "unused", "src/App.tsx", [el("tr", "unused", "src/App.tsx", [el("th", "unused", "src/App.tsx", [el("text", "unused", "src/App.tsx")])])]),
      el("tr", "unused", "src/App.tsx", [el("td", "unused", "src/App.tsx", [el("text", "unused", "src/App.tsx")])]),
    ])],
  };
  expect(buildPlan(root).map((e) => e.key)).toEqual(["src/App.tsx#0"]);
});

test("two tables with equal attributes but different cells are distinct shapes by signature", () => {
  // A table's text lives in its cells, so an attributes-only signature would
  // collapse two different grids onto one identity.
  const table = (text: string): SolidrawNode => {
    const cell: SolidrawNode = { type: "td", props: { "data-solidraw-cell": "0.0" }, children: [], parent: null };
    const textNode: SolidrawNode = {
      type: "text", props: { "data-solidraw-cell-bare": "" }, children: [{ type: "#text", props: { text }, children: [], parent: null }], parent: null,
    };
    textNode.children[0]!.parent = textNode;
    cell.children.push(textNode);
    const row: SolidrawNode = { type: "tr", props: {}, children: [cell], parent: null };
    const node: SolidrawNode = { type: "table", props: {}, children: [row], parent: null };
    textNode.parent = cell; cell.parent = row; row.parent = node;
    return node;
  };
  const sig = (text: string) => contentSignature({ node: table(text), file: "src/App.tsx" });
  expect(sig("A")).not.toBe(sig("B"));
});

test("an owner lookup inside a table resolves the table, not the cell text", async () => {
  const { ownerNode, isShapeNode } = await import("../src/renderer/reconcile.ts");
  const table: SolidrawNode = { type: "table", props: { "data-solidraw-id": "0" }, children: [], parent: null };
  const row: SolidrawNode = { type: "tr", props: {}, children: [], parent: table };
  const cell: SolidrawNode = { type: "td", props: {}, children: [], parent: row };
  const text: SolidrawNode = { type: "text", props: {}, children: [], parent: cell };
  table.children.push(row); row.children.push(cell); cell.children.push(text);
  expect(isShapeNode(text)).toBe(false);
  expect(isShapeNode(cell)).toBe(false);
  expect(ownerNode(text)).toBe(table);
  expect(ownerNode(row)).toBe(table);
});
