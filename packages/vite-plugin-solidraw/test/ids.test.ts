import { describe, expect, test } from "vitest";
import { parse } from "@babel/parser";
import { computeStructuralIds } from "../src/server/ids.ts";
import { findJsxElementPath, parseAst } from "../src/server/jsx-locator.ts";
import { patchJsxAttribute } from "../src/server/patch-jsx.ts";
import { tagLayoutElements } from "../src/server/source-tag.ts";

const src = `import Badge from "./Badge";
export default function App() {
  const n = 3;
  return (
    <frame name="Canvas" w={640} h={480}>
      <rect x={80} y={100} w={200} h={110} />
      {n > 1 && <rect x={1} y={2} />}
      <Badge label={<text text="inside prop" />} />
      <text x={100} y={280} text="Hello" />
    </frame>
  );
}
export function Other() {
  return <rect x={9} />;
}
`;

const babelIds = (code: string) =>
  computeStructuralIds(parse(code, { sourceType: "module", plugins: ["jsx", "typescript"] }) as never).map((e) => e.id);
const recastIds = (code: string) => {
  const parsed = parseAst(code);
  if (parsed.error) throw new Error(parsed.error);
  return computeStructuralIds(parsed.ast).map((e) => e.id);
};

describe("structural ids", () => {
  test("are hierarchical, in source order, including nested expressions", () => {
    expect(babelIds(src)).toEqual(["0", "0.0", "0.1", "0.2", "0.3", "Other.0"]);
  });

  test("Babel (Vite transform) and recast (server patcher) agree", () => {
    expect(recastIds(src)).toEqual(babelIds(src));
  });

  test("survive prop edits, formatting changes and edits elsewhere in the file", () => {
    const edited = src
      .replace("x={80}", "x={123.5}")
      .replace('<text x={100} y={280} text="Hello" />', '<text\n        x={100}\n        y={280}\n        text="Changed"\n      />')
      .replace("const n = 3;", "// a comment\n  const n = 3;\n  const unused = 1;");
    expect(babelIds(edited)).toEqual(babelIds(src));
  });

  test("an explicit data-solidraw-id overrides the structural id", () => {
    expect(babelIds(`const a = <frame data-solidraw-id="hero"><rect /></frame>;`)).toEqual(["hero", "hero.0"]);
  });

  test("the server finds the element by structural id even when line/column are stale", () => {
    const shifted = "// new first line\n" + src;
    const r = patchJsxAttribute(shifted, 6, 6, "w", 999, "0.3");
    if (!r.ok) throw new Error(r.error);
    expect(r.content).toContain('<text x={100} y={280} text="Hello" w={999} />');
    const parsed = parseAst(r.content);
    expect(findJsxElementPath(parsed.ast, { stableId: "0.0" })?.node.openingElement.loc.start.line).toBe(7);
  });
});

describe("tagLayoutElements (Vite transform)", () => {
  test("tags compiled output only; user code keeps no ids", () => {
    const out = tagLayoutElements(src, "src/App.tsx")!;
    expect(out.code).toContain('<rect data-solidraw-id="0.0" data-solidraw-file="src/App.tsx" data-solidraw-loc="6:6" x={80}');
    expect(out.code).toContain('<Badge label={<text data-solidraw-id="0.2"');
    expect(out.code).not.toContain('<Badge data-solidraw');
    expect(out.map.mappings.length).toBeGreaterThan(0);
  });

  test("throws on unparseable code (Vite reports, canvas keeps last good state)", () => {
    expect(() => tagLayoutElements("<frame><rect></frame>", "a.tsx")).toThrow();
  });

  test("records identifier arrow terminals for late ref resolution", () => {
    const source = `export default function App() { let a; let b; return <frame><rect ref={a} /><arrow start={a} end={b} /><arrow start={{ x: 0, y: 0 }} end={b} /></frame>; }`;
    const out = tagLayoutElements(source, "a.tsx")!;
    expect(out.code).toContain('data-solidraw-ref="a"');
    expect(out.code).toContain('data-solidraw-start-ref="a"');
    expect(out.code.match(/data-solidraw-end-ref="b"/g)).toHaveLength(2);
    // A literal point is not a ref and gets no marker.
    expect(out.code.match(/data-solidraw-start-ref/g)).toHaveLength(1);
  });
});
