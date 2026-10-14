import { test } from "vitest";
import {
  deleteJsxElement,
  insertJsxChild,
  moveJsxToParent,
  reorderJsxChildrenByKeys,
} from "../src/server/jsx-structure.ts";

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
