import { describe, expect, test } from "vitest";
import { parseAst } from "../src/server/jsx-locator.ts";
import { cellAtPath, patchTableCell, tableRows } from "../src/server/table-source.ts";
import { tableChildrenSource } from "../src/client/shape-patch.ts";

const doc = (text: string, marks?: string) => JSON.stringify({
  type: "doc",
  content: [{ type: "paragraph", content: [{ type: "text", text, ...(marks ? { marks: [{ type: marks }] } : {}) }] }],
});
const bold = (text: string) => doc(text, "bold");

const page = (cell: string) => `export default function Page() {\n  return (\n    <table x={10} y={20}>\n      <tr>${cell}</tr>\n    </table>\n  );\n}\n`;
const theCell = (source: string, path = "0.0") => {
  const parsed = parseAst(source);
  if (parsed.error) throw new Error(parsed.error);
  const table = parsed.ast.program.body[0].declaration.body.body[0].argument;
  return cellAtPath(table, path);
};

function patch(source: string, value: string, path = "0.0") {
  const cell = theCell(source, path);
  const r = patchTableCell(source, cell, value);
  if (!r.ok) throw new Error(r.error);
  return r.content;
}

describe("patchTableCell: bare literal cells", () => {
  test("a plain edit rewrites the children in place", () => {
    const out = patch(page(`<td>Auth</td>`), doc("New"));
    expect(out).toContain(`<td>New</td>`);
    // The rest of the file is untouched.
    expect(out).toContain(`<table x={10} y={20}>`);
  });

  test("an empty <td /> becomes a literal cell", () => {
    expect(patch(page(`<td />`), doc("Filled"))).toContain(`<td>Filled</td>`);
    expect(patch(page(`<td></td>`), doc("Filled"))).toContain(`<td>Filled</td>`);
  });

  test("newlines and specials fall back to an expression, not raw JSX text", () => {
    const out = patch(page(`<td>x</td>`), doc("a\nb"));
    expect(out).toContain(`<text text={"a\\nb"} />`);
    expect(out).toContain("</td>");
    const specials = patch(page(`<td>x</td>`), doc("{not an expression}"));
    expect(specials).toContain("<text text=");
    expect(() => parseAst(specials)).not.toThrow();
  });

  test("a marked edit upgrades the cell to <text richText>", () => {
    const out = patch(page(`<td>x</td>`), bold("Bold"));
    expect(out).toContain(`<text richText={${bold("Bold")}} />`);
    expect(out).not.toContain(`<b>`);
  });

  test("inline markup in the old source is replaced cleanly", () => {
    const out = patch(page(`<td><b>OK</b></td>`), doc("Fine"));
    expect(out).toContain(`<td>Fine</td>`);
    expect(out).not.toContain("<b>OK</b>");
  });
});

describe("patchTableCell: explicit <text> cells", () => {
  test("text attributes are patched, keeping other props", () => {
    const src = page(`<td><text textAlign="end" color="green" text="12ms" /></td>`);
    const out = patch(src, doc("13ms"));
    expect(out).toContain(`<text textAlign="end" color="green" text="13ms" />`);
  });

  test("a marked edit switches the attribute to richText", () => {
    const src = page(`<td><text textAlign="end" text="12ms" /></td>`);
    const out = patch(src, bold("12ms"));
    expect(out).toContain(`richText={${bold("12ms")}}`);
    expect(out).not.toMatch(/ text="12ms"/);
  });

  test("child text content is rewritten", () => {
    const src = page(`<td><text textAlign="end">12ms</text></td>`);
    const out = patch(src, doc("9ms"));
    expect(out).toContain(`<text textAlign="end">9ms</text>`);
  });

  test("a self-closing <text /> gains the value", () => {
    const src = page(`<td><text color="red" /></td>`);
    expect(patch(src, doc("hi"))).toContain(`<text color="red" text="hi" />`);
  });
});

describe("patchTableCell: refusals", () => {
  test("a dynamic cell is refused, not rewritten", () => {
    const src = page(`<td>{row.name}</td>`);
    const cell = theCell(src);
    expect(patchTableCell(src, cell, doc("x"))).toMatchObject({ ok: false, locked: true });
  });

  test("a computed <text> is refused", () => {
    const src = page(`<td><text text={label()} /></td>`);
    expect(patchTableCell(src, theCell(src), doc("x"))).toMatchObject({ ok: false, locked: true });
  });

  test("a <For> row has no static cell path", () => {
    const src = `export default function Page() { return (<table><For each={rows}>{(row) => <tr><td>{row.name}</td></tr>}</For></table>); }`;
    const parsed = parseAst(src);
    if (parsed.error) throw new Error(parsed.error);
    const table = parsed.ast.program.body[0].declaration.body.body[0].argument;
    expect(tableRows(table)).toHaveLength(0);
    expect(cellAtPath(table, "0.0")).toBeUndefined();
  });

  test("invalid rich text is refused", () => {
    expect(patchTableCell(page(`<td>x</td>`), theCell(page(`<td>x</td>`)), "not json")).toMatchObject({ ok: false });
  });
});

describe("duplicate serialization", () => {
  test("rows become literal markup with spans and header cells", () => {
    const rows = [[
      { richText: JSON.parse(doc("Name")), span: 1, header: true, path: "0.0" },
      { richText: JSON.parse(doc("Value")), span: 2, header: true, path: "0.1" },
    ], [
      { richText: JSON.parse(doc("a < b")), span: 1, header: false, path: "1.0" },
      { richText: JSON.parse(doc(""), {}) as never, span: 1, header: false },
    ]];
    const text = tableChildrenSource(rows)!;
    // JSX text has escapes: `<` becomes `\u003c` so the markup cannot be read as a tag.
    expect(text).toBe(`<tr><th>Name</th><th colSpan={2}>Value</th></tr><tr><td>a \\u003c b</td></tr>`);
    // The generated markup parses as JSX and keeps the table's shape.
    const source = `export default () => <table>${text}</table>;`;
    const parsed = parseAst(source);
    expect(parsed.error).toBeUndefined();
    const table = parsed.ast.program.body[0].declaration.body;
    expect(tableRows(table).map((r) => r.cells.length)).toEqual([2, 1]);
  });

  test("cells without a static path are dropped from a copy", () => {
    // Every cell of the row is dynamic, so the row has no content and the whole
    // copy would be an empty table: nothing to insert.
    expect(tableChildrenSource([[{ richText: JSON.parse(doc("x")), span: 1, header: false }]])).toBeUndefined();
  });
});
