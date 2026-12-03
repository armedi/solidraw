import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { api } from "../src/server/api.ts";
import { computeStructuralIds, jsxTagName } from "../src/server/ids.ts";
import { parseModule } from "../src/server/source-tag.ts";

let root: string;
let full: string;
const file = "Page.tsx";
const read = () => readFileSync(full, "utf8");
const context = () => ({ root, log: () => {} });
const setup = (jsx: string) => {
  const source = `export default () => (${jsx});\n`;
  writeFileSync(full, source);
  return source;
};
function success<T extends { ok: boolean }>(value: T): Extract<T, { ok: true }> {
  expect(value).toMatchObject({ ok: true });
  return value as Extract<T, { ok: true }>;
}
function firstId(): string {
  return computeStructuralIds(parseModule(read()) as never).find(({ node }) => jsxTagName(node) !== "__root__")!.id;
}
const doc = (text: string, marks?: string) => JSON.stringify({
  type: "doc",
  content: [{ type: "paragraph", content: [{ type: "text", text, ...(marks ? { marks: [{ type: marks }] } : {}) }] }],
});
const bold = (text: string) => doc(text, "bold");

beforeEach(() => {
  root = mkdtempSync("/tmp/solidraw-text-");
  full = path.join(root, file);
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

async function writeContent(jsx: string, value: string) {
  setup(jsx);
  const id = firstId();
  return success(await api.patchJsxProps(context(), { file, stableId: id, props: { richText: value } }));
}

describe("plain text writes JSX children", () => {
  test("a plain edit rewrites existing children", async () => {
    await writeContent(`<text x={1} y={2}>Hello</text>`, doc("Hello!"));
    expect(read()).toContain(`<text x={1} y={2}>Hello!</text>`);
  });

  test("a plain edit removes a richText attribute and writes children", async () => {
    await writeContent(`<text x={1} richText={${bold("Old")}} />`, doc("Plain"));
    expect(read()).toContain(`<text x={1}>Plain</text>`);
    expect(read()).not.toContain("richText");
  });

  test("empty plain text clears children and richText", async () => {
    await writeContent(`<text x={1} richText={${bold("Old")}}>Old</text>`, doc(""));
    expect(read()).toContain(`<text x={1} />`);
    expect(read()).not.toContain("richText");
  });

  test("text that JSX would parse as markup becomes a string child", async () => {
    await writeContent(`<text x={1}>Old</text>`, doc('a < b & "c"'));
    expect(read()).toContain(`<text x={1}>{"a < b & \\"c\\""}</text>`);
  });

  test("geo convenience tags and notes use the same writer", async () => {
    await writeContent(`<rect x={1} w={10} h={10} />`, doc("Label"));
    expect(read()).toContain(`<rect x={1} w={10} h={10}>Label</rect>`);
    setup(`<note x={5}>Old</note>`);
    success(await api.patchJsxProps(context(), { file, stableId: firstId(), props: { richText: doc("Sticky") } }));
    expect(read()).toContain(`<note x={5}>Sticky</note>`);
  });
});

describe("formatted text writes richText and clears children", () => {
  test("marks replace plain children with a richText attribute", async () => {
    await writeContent(`<text x={1}>Hello</text>`, bold("Hello"));
    expect(read()).toContain(`<text x={1} richText={${bold("Hello")}} />`);
    expect(read()).not.toMatch(/<text x=\{1\} richText=\{[^\n]*\}>Hello<\/text>/);
  });

  test("an existing richText value is replaced", async () => {
    await writeContent(`<text x={1} richText={${bold("Old")}} />`, bold("New"));
    expect(read()).toContain(`richText={${bold("New")}}`);
    expect(read()).not.toContain("Old");
  });

  test("multi-block content is formatted even without marks", async () => {
    const twoBlocks = JSON.stringify({
      type: "doc",
      content: [
        { type: "paragraph", content: [{ type: "text", text: "one" }] },
        { type: "paragraph", content: [{ type: "text", text: "two" }] },
      ],
    });
    await writeContent(`<arrow x={1}>Old</arrow>`, twoBlocks);
    expect(read()).toContain(`richText={${twoBlocks}}`);
  });
});

describe("unsafe text writeback refuses", () => {
  test("computed children are locked", async () => {
    const source = setup(`<text x={1}>{label()}</text>`);
    const id = firstId();
    expect(await api.patchJsxProps(context(), { file, stableId: id, props: { richText: doc("x") } }))
      .toMatchObject({ ok: false, locked: true });
    expect(read()).toBe(source);
  });

  test("nested shapes are locked", async () => {
    const source = setup(`<geo x={1}><rect /></geo>`);
    const id = firstId();
    expect(await api.patchJsxProps(context(), { file, stableId: id, props: { richText: doc("x") } }))
      .toMatchObject({ ok: false, locked: true });
    expect(read()).toBe(source);
  });

  test("a computed richText attribute is locked", async () => {
    const source = setup(`<text x={1} richText={value()} />`);
    const id = firstId();
    expect(await api.patchJsxProps(context(), { file, stableId: id, props: { richText: doc("x") } }))
      .toMatchObject({ ok: false, locked: true });
    expect(read()).toBe(source);
  });
});

describe("inserts emit children, never text=", () => {
  test("a plain new text emits its label as children", async () => {
    setup(`<frame w={200} h={100} />`);
    const parent = firstId();
    success(await api.insertJsxChild(context(), {
      file,
      parentStableId: parent,
      parentLine: 1,
      parentColumn: 0,
      tag: "text",
      props: { x: 10, y: 20, richText: doc("New label") },
    }));
    expect(read()).toContain(">New label</text>");
    expect(read()).not.toContain("richText=");
  });

  test("a formatted new text emits richText", async () => {
    setup(`<frame w={200} h={100} />`);
    const parent = firstId();
    success(await api.insertJsxChild(context(), {
      file,
      parentStableId: parent,
      parentLine: 1,
      parentColumn: 0,
      tag: "text",
      props: { x: 10, y: 20, richText: bold("Bold label") },
    }));
    expect(read()).toContain(`richText={${bold("Bold label")}}`);
  });
});
