import { describe, expect, test } from "vitest";
import {
  parseFlowSpec,
  parsePadding,
  parseSizeDecl,
  slotIfAttached,
  solveLayout,
  type LayoutMeasurer,
  type LayoutNode,
  type SizeValue,
} from "../src/layout/index.ts";

type LeafOptions = {
  nw?: number;
  nh?: number;
  heightAt?: (width: number) => number;
  x?: number;
  y?: number;
  overlay?: boolean;
  inFlow?: boolean;
  canSet?: { w?: boolean; h?: boolean };
};

const leafMeta = new Map<string, LeafOptions>();

const leaf = (id: string, w: SizeValue = "hug", h: SizeValue = "hug", opts: LeafOptions = {}): LayoutNode => {
  const node: LayoutNode = {
    id,
    w: parseSizeDecl(w),
    h: parseSizeDecl(h),
    canSet: opts.canSet ?? { w: true, h: true },
    flow: null,
    inFlow: opts.inFlow ?? true,
    overlay: opts.overlay,
    x: opts.x,
    y: opts.y,
    children: [],
  };
  leafMeta.set(id, opts);
  return node;
};

const container = (
  id: string,
  flow: Record<string, unknown>,
  children: LayoutNode[],
  w: SizeValue = "hug",
  h: SizeValue = "hug",
  opts: { x?: number; y?: number; inFlow?: boolean } = {},
): LayoutNode => {
  const node: LayoutNode = {
    id,
    w: parseSizeDecl(w),
    h: parseSizeDecl(h),
    flow: parseFlowSpec("frame", { ...flow, direction: flow.direction ?? "column" }),
    inFlow: opts.inFlow ?? true,
    x: opts.x,
    y: opts.y,
    children,
  };
  for (const child of node.children) child.inFlow = child.inFlow ?? true;
  return node;
};

function measurer(natural: Record<string, [number, number]> = {}, heightFns: Record<string, (w: number) => number> = {}): LayoutMeasurer {
  return {
    naturalWidth: (id) => {
      const entry = natural[id];
      if (entry) return entry[0];
      const meta = leafMeta.get(id);
      if (meta) return meta.nw ?? 0;
      return heightFns[id] ? 100 : 0;
    },
    heightAt: (id, width) => {
      const fn = heightFns[id];
      if (fn) return fn(width);
      const meta = leafMeta.get(id);
      if (meta) {
        if (meta.heightAt) return meta.heightAt(width);
        return meta.nh ?? 0;
      }
      return natural[id]?.[1] ?? 0;
    },
  };
}

function solve(root: LayoutNode, natural: Record<string, [number, number]> = {}, heightFns: Record<string, (w: number) => number> = {}) {
  return solveLayout(root, measurer(natural, heightFns));
}

function expectBox(map: Map<string, { x: number; y: number; w: number; h: number }>, id: string, expected: [number, number, number, number]) {
  const box = map.get(id);
  expect(box, `missing box ${id}`).toBeTruthy();
  expect(box!.x).toBeCloseTo(expected[0], 5);
  expect(box!.y).toBeCloseTo(expected[1], 5);
  expect(box!.w).toBeCloseTo(expected[2], 5);
  expect(box!.h).toBeCloseTo(expected[3], 5);
}

describe("parse helpers", () => {
  test("size, padding, flow specs and defaults", () => {
    expect(parseSizeDecl(120)).toEqual({ kind: "fixed", value: 120 });
    expect(parseSizeDecl("fill")).toEqual({ kind: "fill" });
    expect(parseSizeDecl("hug")).toEqual({ kind: "hug", explicit: true });
    expect(parseSizeDecl(undefined)).toEqual({ kind: "hug", explicit: false });
    expect(parseSizeDecl("oops")).toEqual({ kind: "hug", explicit: false });
    expect(parsePadding(8)).toEqual({ top: 8, right: 8, bottom: 8, left: 8 });
    expect(parsePadding([4, 10])).toEqual({ top: 4, right: 10, bottom: 4, left: 10 });
    expect(parsePadding([1, 2, 3, 4])).toEqual({ top: 1, right: 2, bottom: 3, left: 4 });
    expect(parsePadding([1, 2, 3])).toEqual({ top: 0, right: 0, bottom: 0, left: 0 });
    expect(parseFlowSpec("stack", {})).toMatchObject({ direction: "column", gap: 0, align: "start", justify: "start" });
    expect(parseFlowSpec("stack", { direction: "row", gap: 12 })).toMatchObject({ direction: "row", gap: 12 });
    expect(parseFlowSpec("frame", {})).toBeNull();
    expect(parseFlowSpec("frame", { direction: "row" })).toMatchObject({ direction: "row" });
    expect(parseFlowSpec("rect", { direction: "row" })).toBeNull();
  });
});

describe("solveLayout", () => {
  test("column stack: fixed width, hug height, gap and padding", () => {
    const root = container(
      "root",
      { direction: "column", gap: 5, padding: 10 },
      [leaf("a", 100, 30, { nw: 100, nh: 30 }), leaf("b", 120, 20, { nw: 120, nh: 20 }), leaf("c", 80, 40, { nw: 80, nh: 40 })],
      300,
      "hug",
    );
    const map = solve(root);
    expectBox(map, "root", [0, 0, 300, 120]);
    expectBox(map, "a", [10, 10, 100, 30]);
    expectBox(map, "b", [10, 45, 120, 20]);
    expectBox(map, "c", [10, 70, 80, 40]);
  });

  test("row stack: space-between and align", () => {
    const root = container(
      "root",
      { direction: "row", justify: "space-between", align: "middle", padding: [0, 10] },
      [leaf("a", 50, 20, { nw: 50, nh: 20 }), leaf("b", 30, 40, { nw: 30, nh: 40 }), leaf("c", 20, 10, { nw: 20, nh: 10 })],
      300,
      60,
    );
    const map = solve(root);
    // inner width 280; sizes 100; two spaces of 90 each.
    expectBox(map, "a", [10, 20, 50, 20]);
    expectBox(map, "b", [150, 10, 30, 40]);
    expectBox(map, "c", [270, 25, 20, 10]);
  });

  test("justify middle/end/start and middle/end align", () => {
    const base = { direction: "row" as const, padding: 5 };
    for (const [justify, expectedX] of [["start", 5], ["middle", 55], ["end", 105]] as const) {
      const map = solve(
        container("root", { ...base, justify, align: "end" }, [leaf("a", 40, 20, { nw: 40, nh: 20 })], 150, 50),
);
      expectBox(map, "root", [0, 0, 150, 50]);
      expectBox(map, "a", [expectedX, 25, 40, 20]);
    }
    const centered = solve(
      container("root", { direction: "column", align: "middle", padding: [0, 0, 0, 10] }, [leaf("a", 40, 20, { nw: 40, nh: 20 })], 120, 40),
);
    expectBox(centered, "a", [45, 0, 40, 20]);
  });

  test("padding accepts 2-element [vertical, horizontal] and 4-element forms", () => {
    const map = solve(
      container(
        "root",
        { direction: "column", padding: [1, 2, 3, 4] },
        [leaf("a", 50, 10, { nw: 50, nh: 10 })],
        "hug",
        "hug",
      ),
);
    expectBox(map, "root", [0, 0, 56, 14]);
    expectBox(map, "a", [4, 1, 50, 10]);
    const two = solve(
      container("root", { direction: "column", padding: [4, 10] }, [leaf("a", 50, 10, { nw: 50, nh: 10 })], "hug", "hug"),
);
    expectBox(two, "root", [0, 0, 70, 18]);
    expectBox(two, "a", [10, 4, 50, 10]);
  });

  test("main-axis fill splits remaining space equally; cross-axis fill fills the container", () => {
    const row = container(
      "root",
      { direction: "row", gap: 10 },
      [leaf("a", 50, 20, { nw: 50, nh: 20 }), leaf("b", "fill", 20, { nw: 90, nh: 20 }), leaf("c", "fill", 20, { nw: 80, nh: 20 })],
      400,
      30,
    );
    const map = solve(row);
    expectBox(map, "a", [0, 0, 50, 20]);
    expectBox(map, "b", [60, 0, 165, 20]);
    expectBox(map, "c", [235, 0, 165, 20]);

    const column = container(
      "root",
      { direction: "column", padding: 10, gap: 5 },
      [leaf("a", "fill", 20, { nw: 60, nh: 20 }), leaf("b", "fill", "fill", { nw: 40, nh: 10 })],
      300,
      200,
    );
    const colMap = solve(column);
    // inner height 180, gaps 5 => fill main height split: a fixed 20, b fill gets 180-20-5=155.
    expectBox(colMap, "a", [10, 10, 280, 20]);
    expectBox(colMap, "b", [10, 35, 280, 155]);
  });

  test("hug container with fill children uses widest/tallest non-fill sibling", () => {
    const root = container(
      "root",
      { direction: "column", gap: 8 },
      [leaf("wide", "hug", 50, { nw: 300, nh: 50 }), leaf("note", "fill", 80, { nw: 120, nh: 80 })],
      "hug",
      "hug",
    );
    const map = solve(root);
    expectBox(map, "root", [0, 0, 300, 138]);
    expectBox(map, "wide", [0, 0, 300, 50]);
    expectBox(map, "note", [0, 58, 300, 80]);
  });

  test("every child fill inside a hug container falls back to hug", () => {
    const root = container(
      "root",
      { direction: "column" },
      [leaf("a", "fill", "fill", { nw: 120, nh: 30 }), leaf("b", "fill", "fill", { nw: 80, nh: 40 })],
      "hug",
      "hug",
    );
    const map = solve(root);
    expectBox(map, "root", [0, 0, 120, 70]);
    expectBox(map, "a", [0, 0, 120, 30]);
    expectBox(map, "b", [0, 30, 80, 40]);
  });

  test("hug row with fill uses non-fill siblings or falls back to own intrinsic", () => {
    const mixed = container(
      "root",
      { direction: "row", gap: 10 },
      [leaf("a", 100, 20, { nw: 100, nh: 20 }), leaf("b", "fill", 20, { nw: 40, nh: 20 })],
      "hug",
      "hug",
    );
    const map = solve(mixed);
    expectBox(map, "root", [0, 0, 210, 20]);
    expectBox(map, "a", [0, 0, 100, 20]);
    expectBox(map, "b", [110, 0, 100, 20]);

    const all = container(
      "root",
      { direction: "row", gap: 10 },
      [leaf("a", "fill", 20, { nw: 100, nh: 20 }), leaf("b", "fill", 20, { nw: 40, nh: 20 })],
      "hug",
      "hug",
    );
    const allMap = solve(all);
    expectBox(allMap, "root", [0, 0, 150, 20]);
    expectBox(allMap, "a", [0, 0, 100, 20]);
    expectBox(allMap, "b", [110, 0, 40, 20]);
  });

  test("text/table heightAt receives the resolved fill width", () => {
    const heights: Array<[string, number]> = [];
    const m: LayoutMeasurer = {
      naturalWidth: (id) => (id === "text" ? 400 : 10),
      heightAt: (id, width) => {
        heights.push([id, width]);
        if (id === "text") return 20 * Math.ceil(width / 100);
        return 25;
      },
    };
    const root = container(
      "root",
      { direction: "column", padding: 10 },
      [leaf("text", "fill", "hug", { nw: 400, nh: 20 }), leaf("table", 200, "hug", { nw: 10, nh: 25 })],
      210,
      "hug",
    );
    const map = solveLayout(root, m);
    expect(heights.find(([id]) => id === "text")).toEqual(["text", 190]);
    expectBox(map, "text", [10, 10, 190, 40]);
    expectBox(map, "table", [10, 50, 200, 25]);
    expectBox(map, "root", [0, 0, 210, 85]);
  });

  test("nested stack inside a flow frame inside a stack", () => {
    const cardA = container(
      "cardA",
      { direction: "column", gap: 4, padding: 8 },
      [leaf("titleA", "fill", 16, { nw: 100, nh: 16 }), leaf("bodyA", "fill", "hug", { nw: 100, nh: 30 })],
      "fill",
      "fill",
    );
    const cardB = container(
      "cardB",
      { direction: "column", gap: 4, padding: 8 },
      [leaf("titleB", "fill", 16, { nw: 100, nh: 16 }), leaf("bodyB", "fill", "hug", { nw: 100, nh: 30 })],
      "fill",
      "fill",
    );
    const frame = container("frame", { direction: "row", gap: 16, padding: 12 }, [cardA, cardB], 400, 200, { x: 10, y: 20 });
    const root = container("root", { direction: "column", gap: 10 }, [leaf("header", 80, 20, { nw: 80, nh: 20 }), frame], "hug", "hug");
    // frame's w/h are fixed here (400/200); root hugs widest child.
    const map = solve(root);
    expectBox(map, "header", [0, 0, 80, 20]);
    expectBox(map, "frame", [0, 30, 400, 200]);
    expectBox(map, "cardA", [12, 12, 180, 176]);
    expectBox(map, "cardB", [208, 12, 180, 176]);
    expectBox(map, "titleA", [8, 8, 164, 16]);
    expectBox(map, "bodyA", [8, 28, 164, 30]);
    expectBox(map, "root", [0, 0, 400, 230]);
  });

  test("arrows are overlays and explicit x/y children are excluded from flow", () => {
    const root = container(
      "root",
      { direction: "column", gap: 10, padding: 5 },
      [
        leaf("a", 100, 30, { nw: 100, nh: 30 }),
        leaf("arrow", 0, 0, { nw: 0, nh: 0, inFlow: false, overlay: true, x: 7, y: 9 }),
        leaf("detached", 60, 20, { nw: 60, nh: 20, inFlow: false, x: 22, y: 33 }),
        leaf("b", 80, 40, { nw: 80, nh: 40 }),
      ],
      "hug",
      "hug",
    );
    const map = solve(root);
    expectBox(map, "root", [0, 0, 110, 5 + 30 + 10 + 40 + 5]);
    expectBox(map, "a", [5, 5, 100, 30]);
    expectBox(map, "b", [5, 45, 80, 40]);
    expectBox(map, "detached", [22, 33, 60, 20]);
    const arrow = map.get("arrow");
    expect(arrow?.x).toBe(7);
    expect(arrow?.y).toBe(9);
  });

  test("empty container hugs only its padding", () => {
    const map = solve(container("root", { direction: "column", padding: [5, 8] }, [], "hug", "hug"));
    expectBox(map, "root", [0, 0, 16, 10]);
  });

  test("slotIfAttached computes where a detached child would return", () => {
    const root = container(
      "root",
      { direction: "column", gap: 10, padding: 5 },
      [
        leaf("a", 100, 30, { nw: 100, nh: 30 }),
        leaf("b", 80, 20, { nw: 80, nh: 20, inFlow: false, x: 200, y: 300 }),
        leaf("c", 70, 40, { nw: 70, nh: 40 }),
      ],
      "hug",
      "hug",
    );
    const m = measurer({});
    expect(slotIfAttached(root, "b", m)).toEqual({ x: 5, y: 45 });
    expect(slotIfAttached(root, "missing", m)).toBeUndefined();
  });

  test("non-settable axes fall back to natural size (e.g. text height, mermaid)", () => {
    const root = container(
      "root",
      { direction: "column", gap: 4 },
      [
        leaf("text", "fill", "fill", { nw: 300, nh: 24, canSet: { w: true, h: false } }),
        leaf("mermaid", "fill", "fill", { nw: 200, nh: 120, canSet: { w: false, h: false } }),
      ],
      "hug",
      "hug",
    );
    const map = solve(root);
    // fill isn't settable on mermaid, so it becomes a hug sibling (200) and the fill text matches it.
    expectBox(map, "root", [0, 0, 200, 148]);
    expectBox(map, "text", [0, 0, 200, 24]);
    expectBox(map, "mermaid", [0, 28, 200, 120]);
  });

  test("positions/sizes are finite and solving is deterministic", () => {
    const build = () =>
      container(
        "root",
        { direction: "row", gap: 7, padding: [3, 5, 7, 9], justify: "space-between", align: "middle" },
        [leaf("a", "fill", "fill", { nw: 40, nh: 30 }), leaf("b", 50, 25, { nw: 50, nh: 25 })],
        333,
        101,
      );
    const a = solve(build());
    const b = solve(build());
    expect([...a.entries()]).toEqual([...b.entries()]);
    for (const box of a.values()) {
      for (const n of [box.x, box.y, box.w, box.h]) expect(Number.isFinite(n)).toBe(true);
    }
  });
});
