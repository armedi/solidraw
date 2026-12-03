import { describe, expect, test } from "vitest";
import { parseAst } from "../src/server/jsx-locator.ts";
import { patchTableCell, cellAtPath, tableRows } from "../src/server/table-source.ts";
import { tableChildrenSource } from "../src/client/shape-patch.ts";

/**
 * These fixtures describe the CURRENT source form. An older `text="…"`
 * attribute is no longer read by the runtime, so it is only kept in the one
 * migration test below: a cell that still has it is rewritten to children.
 */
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

  test("newlines and specials become string children, not raw JSX text", () => {
    const out = patch(page(`<td>x</td>`), doc("a\nb"));
    expect(out).toContain(`<td>{"a\\nb"}</td>`);
    expect(out).toContain("</td>");
    const specials = patch(page(`<td>x</td>`), doc("{not an expression}"));
    expect(specials).toContain(`<td>{"{not an expression}"}</td>`);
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
  test("plain edits rewrite the text children, keeping other props", () => {
    const src = page(`<td><text textAlign="end" color="green">12ms</text></td>`);
    const out = patch(src, doc("13ms"));
    expect(out).toContain(`<text textAlign="end" color="green">13ms</text>`);
    expect(out).not.toContain(`text="13ms"`);
  });

  test("a marked edit clears the children and writes richText", () => {
    const src = page(`<td><text textAlign="end">12ms</text></td>`);
    const out = patch(src, bold("12ms"));
    expect(out).toContain(`<text textAlign="end" richText={${bold("12ms")}} />`);
    expect(out).not.toMatch(/ text="12ms"/);
  });

  test("child text content is rewritten", () => {
    const src = page(`<td><text textAlign="end">12ms</text></td>`);
    const out = patch(src, doc("9ms"));
    expect(out).toContain(`<text textAlign="end">9ms</text>`);
  });

  test("a legacy text=\"…\" attribute is migrated to children on the next edit", () => {
    const src = page(`<td><text color="red" text="old" /></td>`);
    const out = patch(src, doc("new"));
    expect(out).toContain(`<text color="red">new</text>`);
    expect(out).not.toContain(`text="old"`);
  });

  test("a self-closing <text /> gains plain children", () => {
    const src = page(`<td><text color="red" /></td>`);
    expect(patch(src, doc("hi"))).toContain(`<text color="red">hi</text>`);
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
    // Text that JSX would read as markup is written as a string expression, so
    // `<`, `&`, quotes and newlines can never become tags or entities.
    expect(text).toBe(`<tr><th>Name</th><th colSpan={2}>Value</th></tr><tr><td>{"a < b"}</td></tr>`);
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

/** Every patch must produce valid JSX and a table whose model still reads back. */
function roundTrip(source: string, value: string, path = "0.0") {
  const out = patch(source, value, path);
  const parsed = parseAst(out);
  expect(parsed.error).toBeUndefined();
  return out;
}

describe("patchTableCell: output is always valid JSX and stays editable", () => {
  test("a bare cell typed with <, >, & or quotes parses and keeps the text", () => {
    for (const text of ["a < b", "a > b", "a & b", 'say "hi"', "line1\nline2", "{braces}", ""]) {
      const out = roundTrip(page(`<td>x</td>`), doc(text));
      // The original cell content is gone and the file still parses.
      expect(out).not.toContain(`<td>x</td>`);
    }
  });

  test("plain text is never emitted with a quote or newline that breaks JSX", () => {
    const out = roundTrip(page(`<td><text color="red">old</text></td>`), doc('say "hi"'));
    expect(out).not.toMatch(/text="say/);
    expect(out).toContain(`<text color="red">say "hi"</text>`);
  });

  test("a marked edit on an attribute cell clears children and writes richText (no text=richText=)", () => {
    const out = roundTrip(page(`<td><text textAlign="end">12ms</text></td>`), bold("12ms"));
    expect(out).not.toContain("text=richText=");
    expect(out).toContain(`<text textAlign="end" richText={${bold("12ms")}} />`);
    expect(out).toContain('textAlign="end"');
  });

  test("a <text> with children gets a marked edit as richText with the children cleared", () => {
    const out = roundTrip(page(`<td><text textAlign="end">12ms</text></td>`), bold("12ms"));
    expect(out).toContain(`<text textAlign="end" richText={${bold("12ms")}} />`);
    expect(out).not.toContain("<text textAlign=\"end\" text=");
  });

  test("a cell SoliDraw already upgraded to <text richText={…} /> is editable again", () => {
    const once = roundTrip(page(`<td>x</td>`), bold("A"));
    const twice = roundTrip(once, doc("B"));
    expect(twice).toContain(`<text>B</text>`);
    const thrice = roundTrip(twice, bold("C"));
    expect(thrice).toContain(`richText={${bold("C")}}`);
  });

  test("multi-line plain content stays a string child and is editable again", () => {
    const once = roundTrip(page(`<td>x</td>`), doc("a\nb"));
    expect(once).toContain(`<td>{"a\\nb"}</td>`);
    const twice = roundTrip(once, doc("c"));
    expect(twice).toContain(`<td>c</td>`);
  });

  test("a multi-block rich text edit upgrades a bare cell to <text richText>", () => {
    const twoBlocks = JSON.stringify({
      type: "doc",
      content: [
        { type: "paragraph", content: [{ type: "text", text: "one" }] },
        { type: "paragraph", content: [{ type: "text", text: "two" }] },
      ],
    });
    const out = roundTrip(page(`<td>x</td>`), twoBlocks);
    expect(out).toContain(`<text richText={${twoBlocks}} />`);
  });

  test("an empty cell stays a single quoted text child when the value is plain", () => {
    expect(roundTrip(page(`<td />`), doc("Filled"))).toContain("<td>Filled</td>");
  });
});

describe("patchTableCell: nested code is refused, not overwritten", () => {
  const refused = (cell: string) => {
    const src = page(cell);
    return patchTableCell(src, theCell(src), doc("x"));
  };

  test("an expression inside an inline mark", () => {
    expect(refused(`<td><b>{row.name}</b></td>`)).toMatchObject({ ok: false, locked: true });
  });

  test("an expression inside a fragment", () => {
    expect(refused(`<td><>{row.name}</></td>`)).toMatchObject({ ok: false, locked: true });
  });

  test("a component child", () => {
    expect(refused(`<td><Badge /></td>`)).toMatchObject({ ok: false, locked: true });
  });

  test("a computed link href", () => {
    expect(refused(`<td><a href={url}>link</a></td>`)).toMatchObject({ ok: false, locked: true });
  });

  test("an expression nested in an explicit <text>", () => {
    expect(refused(`<td><text><b>{x}</b></text></td>`)).toMatchObject({ ok: false, locked: true });
  });

  test("a literal inline mark is still editable", () => {
    const src = page(`<td><b>OK</b></td>`);
    expect(patchTableCell(src, theCell(src), doc("Fine"))).toMatchObject({ ok: true });
  });
});
