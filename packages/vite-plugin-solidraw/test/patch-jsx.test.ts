import { test } from "vitest";
import { literalText, patchJsxAttribute } from "../src/server/patch-jsx.ts";
import { REMOVE_PROP } from "../src/shared/source-batch.ts";

const sample = `export default function App() {
  return (
    <frame name="Canvas" w={640} h={480}>
      <rect x={80} y={60} w={220} h={140} />
    </frame>
  );
}
`;

test("patchJsxAttribute updates numeric prop", () => {
  // Column for `<rect` opening tag in sample (0-based babel column).
  const result = patchJsxAttribute(sample, 4, 6, "x", 120);
  if (!result.ok) throw new Error(result.error);
  if (!result.content.includes("x={120}")) throw new Error("expected x={120}");
});

test("patchJsxAttribute removes detached x/y and writes layout size keywords", () => {
  const src = `export default function App() {
  return (
    <stack id="board" direction="column">
      <rect id="a" x={5} y={10} w="hug" h={40} />
    </stack>
  );
}
`;
  const noX = patchJsxAttribute(src, 0, 0, "x", REMOVE_PROP, "0.0");
  if (!noX.ok) throw new Error(noX.error);
  if (noX.content.includes("x={5}")) throw new Error(noX.content);
  if (!noX.content.includes("y={10}")) throw new Error(noX.content);
  const noY = patchJsxAttribute(noX.content, 0, 0, "y", REMOVE_PROP, "0.0");
  if (!noY.ok) throw new Error(noY.error);
  if (noY.content.includes("y={10}")) throw new Error(noY.content);
  const fill = patchJsxAttribute(noY.content, 0, 0, "w", "fill", "0.0");
  if (!fill.ok) throw new Error(fill.error);
  if (!fill.content.includes('w="fill"')) throw new Error(fill.content);
  const removedW = patchJsxAttribute(fill.content, 0, 0, "w", REMOVE_PROP, "0.0");
  if (!removedW.ok) throw new Error(removedW.error);
  if (removedW.content.includes('w="fill"')) throw new Error(removedW.content);
  // Removing a non-removable or computed prop is still refused.
  const refused = patchJsxAttribute(src, 0, 0, "color", REMOVE_PROP, "0.0");
  if (refused.ok || !refused.locked) throw new Error("expected color removal refusal");
  const computed = patchJsxAttribute(`<rect x={pos.x} />`, 1, 0, "x", REMOVE_PROP);
  if (computed.ok || !computed.locked) throw new Error("expected computed removal refusal");
});

test("patchJsxAttribute removes a stack's border attributes and a text's autoSize, and nothing else of theirs", () => {
  const stack = `<stack color="red" dash="draw" size="m" fill="semi" />`;
  let content = stack;
  for (const prop of ["color", "dash", "size"]) {
    const r = patchJsxAttribute(content, 1, 0, prop, REMOVE_PROP);
    if (!r.ok) throw new Error(r.error);
    content = r.content;
  }
  if (content !== `<stack fill="semi" />`) throw new Error(content);
  const fill = patchJsxAttribute(stack, 1, 0, "fill", REMOVE_PROP);
  if (fill.ok || !fill.locked) throw new Error("expected fill removal refusal");

  const text = patchJsxAttribute(`<text w={460} autoSize={false}>Hi</text>`, 1, 0, "autoSize", REMOVE_PROP);
  if (!text.ok) throw new Error(text.error);
  if (text.content.includes("autoSize")) throw new Error(text.content);
  const rect = patchJsxAttribute(`<rect autoSize={false} />`, 1, 0, "autoSize", REMOVE_PROP);
  if (rect.ok || !rect.locked) throw new Error("expected autoSize removal refusal outside text");
});

test("literalText writes a copied padding array as an expression", () => {
  if (literalText("padding", "[8,16]", true) !== "{[8,16]}") throw new Error(literalText("padding", "[8,16]", true));
  if (literalText("padding", 8, true) !== "{8}") throw new Error(literalText("padding", 8, true));
});

test("patchJsxAttribute rejects computed props", () => {
  const src = `<rect x={offset + 1} y={10} w={100} h={50} />`;
  const result = patchJsxAttribute(src, 1, 0, "x", 5);
  if (result.ok || !result.locked) throw new Error("expected locked failure");
});

test("patchJsxAttribute splices only the value bytes (formatting preserved)", () => {
  const src = `export default () => (
  <frame   name='Canvas'   w={640}>
    <rect
      x={80}   // keep this comment
      y={60}
      color={"blue"} />
  </frame>
);
`;
  const r = patchJsxAttribute(src, 0, 0, "x", 123.456, "0.0");
  if (!r.ok) throw new Error(r.error);
  if (r.content !== src.replace("x={80}", "x={123.46}")) throw new Error(r.content);
  const r2 = patchJsxAttribute(r.content, 0, 0, "color", "red", "0.0");
  if (!r2.ok || r2.content !== r.content.replace('{"blue"}', '{"red"}')) throw new Error("color");
  const r3 = patchJsxAttribute(src, 0, 0, "h", 10, "0");
  if (!r3.ok || r3.content !== src.replace("w={640}>", "w={640} h={10}>")) throw new Error("insert");
  const r4 = patchJsxAttribute(src, 0, 0, "name", 'say "hi"', "0");
  if (!r4.ok || !r4.content.includes(`name={"say \\"hi\\""}`)) throw new Error(r4.ok ? r4.content : r4.error);
});
