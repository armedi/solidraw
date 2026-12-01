import { describe, expect, test } from "vitest";
import { parse } from "@babel/parser";
import { computeStructuralIds } from "../src/server/ids.ts";
import { tagLayoutElements, CELL_ATTR, CELL_BARE_ATTR } from "../src/server/source-tag.ts";
import { cellAtPath, cellPathOf, cellContent, isHeaderCell, plainTextOfLiteral, tableRows } from "../src/server/table-source.ts";
import { parseAst } from "../src/server/jsx-locator.ts";

const babelIds = (code: string) =>
  computeStructuralIds(parse(code, { sourceType: "module", plugins: ["jsx", "typescript"] }) as never).map((e) => e.id);

const table = (body: string) => `export default function App() { return (<>
  <rect x={0} y={0} w={10} h={10} />
  <table x={10} y={20}>${body}</table>
  <text x={0} y={300} text="after" />
</>); }\n`;

describe("structural ids and tables", () => {
  test("a table is one slot and its cells never take ids", () => {
    expect(babelIds(table(`<tr><td>Auth</td><td><b>OK</b></td></tr>`))).toEqual(["0", "1", "2"]);
    expect(babelIds(table(`<thead><tr><th>H</th></tr></thead><tbody><tr><td><text textAlign="end">1</text></td></tr></tbody>`))).toEqual(["0", "1", "2"]);
  });

  test("adding or removing a table does not renumber sibling elements", () => {
    const before = `export default function App() { return <><rect /><text text="x" /></>; }`;
    const withTable = `export default function App() { return <><rect /><table><tr><td>a</td></tr></table><text text="x" /></>; }`;
    expect(babelIds(withTable)).toEqual(["0", "1", "2"]);
    const removed = `export default function App() { return <><rect /><text text="x" /></>; }`;
    expect(babelIds(removed)).toEqual(babelIds(before));
  });

  test("compile-time normalization wraps bare cells and tags each static cell", () => {
    const out = tagLayoutElements(table(`<tr><td>Auth</td><td><b>OK</b></td></tr>`), "pages/a.tsx")!;
    expect(out.code).toContain(`<td ${CELL_ATTR}="1.0.0"><text ${CELL_BARE_ATTR}="">Auth</text></td>`);
    expect(out.code).toContain(`<td ${CELL_ATTR}="1.0.1"><text ${CELL_BARE_ATTR}=""><b>OK</b></text></td>`);
    // The table and siblings are still tagged as before.
    expect(out.code).toContain('data-solidraw-id="1"');
    expect(out.code).toContain('data-solidraw-id="2"');
  });

  test("explicit <text> cells, empty cells and sectioned rows are handled", () => {
    const src = table(`<thead><tr><th>Head</th></tr></thead><tbody>
      <tr><td><text textAlign="end" color="green">12ms</text></td><td /></tr>
    </tbody>`);
    const out = tagLayoutElements(src, "pages/a.tsx")!;
    expect(out.code).toContain(`<th ${CELL_ATTR}="1.0.0"><text ${CELL_BARE_ATTR}="">Head</text></th>`);
    // Explicit text is left exactly as authored (no nested synthetic text).
    expect(out.code).toContain(`<td ${CELL_ATTR}="1.1.0"><text textAlign="end" color="green">12ms</text></td>`);
    expect(out.code).toContain(`<td ${CELL_ATTR}="1.1.1" />`);
  });

  test("a dynamic cell is normalized too, but stays recognizably dynamic", () => {
    const out = tagLayoutElements(table(`<tr><td>{row.name}</td></tr>`), "pages/a.tsx")!;
    expect(out.code).toContain(`<td ${CELL_ATTR}="1.0.0"><text ${CELL_BARE_ATTR}="">{row.name}</text></td>`);
  });

  test("duplicate explicit ids on two tables keep cell paths local", () => {
    const src = `export default () => <><table data-solidraw-id="t"><tr><td>a</td></tr></table><table data-solidraw-id="u"><tr><td>b</td></tr></table></>;`;
    const out = tagLayoutElements(src, "a.tsx")!;
    expect(out.code).toContain(`${CELL_ATTR}="t.0.0"`);
    expect(out.code).toContain(`${CELL_ATTR}="u.0.0"`);
  });

  test("unexpected children never fail the module compile", () => {
    expect(() => tagLayoutElements(`export default () => <table><tr>{x}</tr></table>;`, "a.tsx")).not.toThrow();
  });
});

describe("table source extraction", () => {
  const ast = (jsx: string) => parseAst(`const x = (${jsx});`).ast;
  const element = (code: string) => (code.program.body[0] as any).declarations[0].init;

  test("bare <tr> and thead/tbody rows share one ordered list", () => {
    const el = element(ast(`<table><tr><td>a</td></tr><thead><tr><th>b</th></tr></thead><tbody><tr><td>c</td><td>d</td></tr></tbody></table>`));
    const rows = tableRows(el);
    expect(rows.map((r) => r.cells.length)).toEqual([1, 1, 2]);
    expect(isHeaderCell(el, rows[0].cells[0])).toBe(false);
    expect(isHeaderCell(el, rows[1].cells[0])).toBe(true);
    expect(isHeaderCell(el, rows[0].cells[0])).toBe(false);
  });

  test("paths address cells and round-trip", () => {
    const el = element(ast(`<table><tr><td>a</td><td>b</td></tr><tr><td>c</td></tr></table>`));
    const rows = tableRows(el);
    expect(cellPathOf(el, rows[1].cells[0])).toBe("1.0");
    expect(cellAtPath(el, "0.1")).toBe(rows[0].cells[1]);
    expect(cellAtPath(el, "9.9")).toBeUndefined();
    expect(cellAtPath(el, "nope")).toBeUndefined();
  });

  test("content classification: explicit, bare, empty, dynamic", () => {
    const row = (cell: string) => tableRows(element(ast(`<table><tr>${cell}</tr></table>`)))[0].cells[0];
    expect(cellContent(row(`<td><text>hi</text></td>`)).kind).toBe("explicit");
    expect(cellContent(row(`<td><b>hi</b></td>`)).kind).toBe("bare");
    expect(cellContent(row(`<td />`)).kind).toBe("empty");
    expect(cellContent(row(`<td></td>`)).kind).toBe("empty");
    expect(plainTextOfLiteral((cellContent(row(`<td>hi</td>`)) as any).children)).toBe("hi");
    expect(plainTextOfLiteral((cellContent(row(`<td><b>hi</b></td>`)) as any).children)).toBeNull();
    expect(plainTextOfLiteral((cellContent(row(`<td>{x}</td>`)) as any).children)).toBeNull();
  });
});

describe("table content is not a layout slot", () => {
  test("a cell's <text> is not counted as an extra layout slot", async () => {
    const { layoutSlotFingerprint } = await import("../src/server/jsx-structure.ts");
    // The table is one slot. Its cells' `<text>` elements must not each be one,
    // or editing them would look like a sibling reorder.
    const withCells = layoutSlotFingerprint(
      `const page = <><table><tr><td><text text="A" /></td><td><text text="B" /></td></tr></table></>;`,
    );
    const bareTable = layoutSlotFingerprint(`const page = <><table><tr><td>A</td><td>B</td></tr></table></>;`);
    expect(withCells.slots).toBe(bareTable.slots);
    expect(withCells.slotSet).toBe(bareTable.slotSet);
  });
});
