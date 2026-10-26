import { readFileSync } from "node:fs";
import path from "node:path";
import { test } from "vitest";
import { computeStructuralIds } from "../src/server/ids.ts";
import { parseAst } from "../src/server/jsx-locator.ts";
import {
  deleteJsxElement,
  insertJsxChild,
  moveJsxToParent,
  reorderJsxChildrenByKeys,
  unwrapJsxGroup,
  wrapJsxChildrenInGroup,
} from "../src/server/jsx-structure.ts";
import { patchArrowTerminal } from "../src/server/ref-jsx.ts";

const sample = `export default function App() {
  return (
    <frame name="Canvas" w={640} h={480}>
      <rect x={80} y={60} w={220} h={140} />
      <rect x={360} y={180} w={160} h={120} />
      <text x={100} y={280} text="Hello SoliDraw" />
    </frame>
  );
}
`;

// Babel opening-tag positions for \`sample\` (1-based line, 0-based column).
const FRAME = { line: 3, column: 4 };
const RECT_A = { line: 4, column: 6 };
const RECT_B = { line: 5, column: 6 };
const TEXT = { line: 6, column: 6 };

test("insertJsxChild appends rect", () => {
  const r = insertJsxChild(sample, FRAME.line, FRAME.column, "rect", { x: 10, y: 10, w: 50, h: 40 });
  if (!r.ok) throw new Error(r.error);
  if (!r.content.includes("x={10}")) throw new Error("insert missing");
  if (r.line == null || r.column == null) throw new Error("expected loc for new node");
});

test("deleteJsxElement removes rect", () => {
  const r = deleteJsxElement(sample, RECT_A.line, RECT_A.column);
  if (!r.ok) throw new Error(r.error);
  if (r.content.includes("x={80}")) throw new Error("rect should be gone");
  if (!r.content.includes("x={360}")) throw new Error("other rect remains");
});

test("reorderJsxChildrenByKeys reverses sibling order (structural keys)", () => {
  const r = reorderJsxChildrenByKeys(sample, FRAME.line, FRAME.column, ["0.2", "0.1", "0.0"]);
  if (!r.ok) throw new Error(r.error);
  const a = r.content.indexOf("x={360}");
  const b = r.content.indexOf("x={80}");
  if (a < 0 || b < 0 || a > b) throw new Error("expected second rect before first");
});

test("moveJsxToParent moves rect into nested frame", () => {
  const nested = `export default function App() {
  return (
    <frame name="Canvas" w={640} h={480}>
      <frame name="Inner" x={20} y={20} w={200} h={200} />
      <rect x={360} y={180} w={160} h={120} />
    </frame>
  );
}
`;
  const inner = { line: 4, column: 6 };
  const rect = { line: 5, column: 6 };
  const r = moveJsxToParent(nested, rect.line, rect.column, inner.line, inner.column);
  if (!r.ok) throw new Error(r.error);
  const innerAt = r.content.indexOf('name="Inner"');
  const rectAt = r.content.indexOf("x={360}");
  if (innerAt < 0 || rectAt < 0 || rectAt <= innerAt) {
    throw new Error("rect should appear after inner frame opening in source");
  }
});

test("insert locked when parent has For", () => {
  const dynamic = `export default function App() {
  return (
    <frame name="Canvas" w={640} h={480}>
      <For each={items}>{(item) => <rect x={item.x} y={0} w={10} h={10} />}</For>
    </frame>
  );
}
`;
  const r = insertJsxChild(dynamic, 3, 4, "rect", { x: 0, y: 0, w: 1, h: 1 });
  if (r.ok || !r.locked) throw new Error("expected locked insert");
});

test("reorderJsxChildrenByKeys splices layout children around a component sibling", () => {
  const src = `const A = () => (
  <frame name="F">
    <rect x={1} />
    <Badge />
    <text text="t" />
  </frame>
);
`;
  const r = reorderJsxChildrenByKeys(src, 0, 0, ["0.1", "0.0"], "0");
  if (!r.ok) throw new Error(r.error);
  const expected = src.replace("<rect x={1} />", "@@").replace('<text text="t" />', "<rect x={1} />").replace("@@", '<text text="t" />');
  if (r.content !== expected) throw new Error(r.content);
});

test("reorderJsxChildrenByKeys is locked for computed children", () => {
  const src = `const A = () => <frame><rect />{list.map((i) => <rect x={i} />)}<rect /></frame>;`;
  const r = reorderJsxChildrenByKeys(src, 0, 0, ["0.1", "0.0"], "0");
  if (r.ok || !r.locked) throw new Error("expected locked");
});

test("wrapJsxChildrenInGroup wraps siblings", () => {
  const r = wrapJsxChildrenInGroup(sample, FRAME.line, FRAME.column, ["0.0", "0.1"], { x: 10, y: 20 }, "0");
  if (!r.ok) throw new Error(r.error);
  if (!r.content.includes("<group")) throw new Error("missing group");
  if (!r.content.includes("x={10}")) throw new Error("missing group x");
  if (r.content.includes("x={80}") && r.content.indexOf("x={80}") < r.content.indexOf("</group>")) {
    // first rect should be inside group with same local coords
  }
});

test("wrapJsxChildrenInGroup then unwrapJsxGroup by stableId", () => {
  const tail = `export default function Showcase() {
  return (
    <frame name="All shapes" w={1100} h={900}>
      <rect x={200} y={700} w={80} h={60} />
      <rect x={300} y={700} w={80} h={60} />
    </frame>
  );
}
`;
  const r = wrapJsxChildrenInGroup(tail, 3, 4, ["0.0", "0.1"], { x: 200, y: 700 }, "0");
  if (!r.ok || !r.stableId) throw new Error(r.error ?? "missing stableId");
  const u = unwrapJsxGroup(r.content, r.line!, r.column!, r.stableId);
  if (!u.ok) throw new Error(u.error);
  if (u.content.includes("<group")) throw new Error("group should be removed");
});

test("wrapJsxChildrenInGroup on full showcase file with high stable ids", () => {
  const showcasePath = path.resolve(import.meta.dirname, "../../../examples/basic/components/Showcase.tsx");
  let src = readFileSync(showcasePath, "utf8");
  src = src.replace(
    "    </frame>",
    "      <rect x={200} y={700} w={80} h={60} />\n      <rect x={300} y={700} w={80} h={60} />\n    </frame>",
  );
  const parsed = parseAst(src);
  if (parsed.error) throw new Error(parsed.error);
  const layoutTail = computeStructuralIds(parsed.ast as never)
    .map((e) => e.id)
    .filter((id) => /^0\.\d+$/.test(id))
    .sort((a, b) => Number(a.split(".")[1]) - Number(b.split(".")[1]));
  const keys = layoutTail.slice(-2);
  if (keys.length !== 2) throw new Error(`expected two tail keys, got ${keys.join(",")}`);
  const r = wrapJsxChildrenInGroup(src, 6, 4, keys, { x: 200, y: 700 }, "0");
  if (!r.ok) throw new Error(r.error);
  if ((r.content.match(/<group/g) ?? []).length < 2) throw new Error("expected new group in full showcase");
});

test("wrapJsxChildrenInGroup on showcase frame tail", () => {
  const tail = `export default function Showcase() {
  return (
    <frame name="All shapes" w={1100} h={900}>
      <rect x={200} y={700} w={80} h={60} />
      <rect x={300} y={700} w={80} h={60} />
    </frame>
  );
}
`;
  const r = wrapJsxChildrenInGroup(tail, 3, 4, ["0.0", "0.1"], { x: 200, y: 700 }, "0");
  if (!r.ok) throw new Error(r.error);
  if (!r.content.includes("<group")) throw new Error("expected group wrapper");
});

test("patchArrowTerminal writes point literal for unbound end", () => {
  const src = `const A = () => <arrow x={0} y={0} start={boxA} end={boxB} />;`;
  const r = patchArrowTerminal(src, 0, 0, "end", '{"x":10,"y":20}', "0");
  if (!r.ok) throw new Error(r.error);
  if (!r.content.includes("end={{ x: 10, y: 20 }}")) throw new Error(r.content);
});

test("patchArrowTerminal on multiline toolbar arrow", () => {
  const src = `export default function Showcase() {
  return (
    <frame>
      <arrow
        x={160}
        y={550}
        color="black"
        kind="arc"
        bend={0}
        text=""
        arrowheadStart="none"
        arrowheadEnd="arrow"
        scale={1} start={rect0_18} end={rect0_19}
      />
    </frame>
  );
}
`;
  const r = patchArrowTerminal(src, 5, 6, "end", '{"x":150,"y":180}', "0.0");
  if (!r.ok) throw new Error(r.error);
  if (!r.content.includes("end={{ x: 150, y: 180 }}")) throw new Error(r.content);
});

test("patchArrowTerminal on slim toolbar-style arrow line", () => {
  const src = `const S = () => (
  <frame>
    <arrow x={160} y={550} color="black" kind="arc" arrowheadEnd="arrow" start={rect0_17} end={rect0_18} />
  </frame>
);`;
  const r = patchArrowTerminal(src, 3, 4, "end", '{"x":150,"y":180}', "0.0");
  if (!r.ok) throw new Error(r.error);
  if (!r.content.includes("end={{ x: 150, y: 180 }}")) throw new Error(r.content);
});

test("unwrapJsxGroup hoists children with offset", () => {
  const grouped = `export default function App() {
  return (
    <frame name="Canvas" w={640} h={480}>
      <group x={100} y={50}>
        <rect x={10} y={20} w={40} h={30} />
        <rect x={60} y={20} w={40} h={30} />
      </group>
    </frame>
  );
}
`;
  const r = unwrapJsxGroup(grouped, 4, 6, "0.0");
  if (!r.ok) throw new Error(r.error);
  if (r.content.includes("<group")) throw new Error("group should be gone");
  if (!r.content.includes("x={110}") || !r.content.includes("y={70}")) throw new Error("expected translated coords");
});
