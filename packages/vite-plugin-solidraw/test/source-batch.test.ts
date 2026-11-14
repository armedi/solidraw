import { mkdtempSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { api, type ApiContext } from "../src/server/api.ts";
import { computeStructuralIds, jsxTagName } from "../src/server/ids.ts";
import { parseModule, tagLayoutElements } from "../src/server/source-tag.ts";
import { sourceRevision } from "../src/server/source-revision.ts";
import type { SourceBatch, SourceLocator, SourceOperation } from "../src/shared/source-batch.ts";

let root: string, full: string, ctx: ApiContext;
const file = "page.tsx";
const page = (jsx: string) => `// exact outside bytes\nexport default function Page() { return <>${jsx}</>; }\n`;
const read = () => readFileSync(full, "utf8");
function setup(jsx: string) { writeFileSync(full, page(jsx)); return read(); }
function elements(source = read()) {
  return Object.fromEntries(computeStructuralIds(parseModule(source) as never).map(({ node, id }) => [id, {
    stableId: id, line: (node as any).loc.start.line, column: (node as any).loc.start.column, tag: jsxTagName(node)!,
  }])) as Record<string, SourceLocator>;
}
function batch(operations: SourceOperation[], extra: Partial<SourceBatch> = {}) {
  return api.applySourceBatch(ctx, { file, revision: sourceRevision(read()), elements: { ...elements(), root: { stableId: "__root__", line: 0, column: 0, tag: "__root__" } }, operations, ...extra });
}
beforeEach(() => {
  root = mkdtempSync("/tmp/opencode/source-batch-"); full = path.join(root, file);
  ctx = { root, log: () => {} };
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

test("a revision conflict (including concurrent batches) writes nothing", async () => {
  const original = setup(`<geo x={10} /><geo x={10} />`);
  expect(await batch([{ method: "deleteJsxElement", target: "0" }], { revision: "old" })).toMatchObject({ ok: false, conflict: true, revision: sourceRevision(original) });
  expect(read()).toBe(original);
  const revision = sourceRevision(original), refs = elements();
  const results = await Promise.all([1, 2].map((x) => batch([{ method: "patchJsxProps", target: "0", props: { x } }], { revision, elements: refs })));
  expect(results.map((r) => r.ok)).toEqual([true, false]);
  expect(results[1]).toMatchObject({ conflict: true });
  expect(read()).toBe(original.replace("x={10}", "x={1}"));
});

test("a failing later operation rolls the entire batch back byte-exactly", async () => {
  const original = setup(`<group><geo x={10} /><geo x={10} /></group>`);
  expect(await batch([
    { method: "patchJsxProps", target: "0.0", props: { x: 70 } },
    { method: "deleteJsxElement", target: "0.0" },
    { method: "patchJsxProps", target: "0.0", props: { y: 99 } },
  ])).toMatchObject({ ok: false, error: expect.stringMatching(/removed earlier/) });
  expect(read()).toBe(original);
});

test("identity survives every id-shifting operation, and all returned locators are final", async () => {
  setup(`<group><geo x={10} /><geo x={10} /><geo x={10} /></group><group /><line points={[{x:0,y:0},{x:10,y:20}]} />`);
  const r = await batch([
    { method: "deleteJsxElement", target: "0.0" },
    { method: "patchJsxProps", target: "0.1", props: { x: 77 } },
    { method: "moveJsxToParent", target: "0.2", parent: "1", props: { x: 31, y: 42, rotation: 30 } },
    { method: "insertJsxChild", parent: "0", tag: "geo", props: { x: 50 }, as: "new" },
    { method: "reorderJsxChildren", parent: "0", children: ["new", "0.1"] },
    { method: "wrapJsxChildrenInGroup", parent: "0", children: ["new", "0.1"], props: { x: 5 }, as: "wrapped" },
    { method: "patchJsxProps", target: "0.1", props: { y: 90 } },
    { method: "unwrapJsxGroup", target: "wrapped" },
    { method: "restoreJsxElement", parent: "1", index: 0, text: `<geo x={200} />`, as: "restored" },
    { method: "patchJsxProps", target: "restored", props: { y: 300 } },
    { method: "patchJsxProps", target: "2", props: { color: "red" } },
  ]);
  expect(r).toMatchObject({ ok: true });
  if (!r.ok) return;
  const final = elements();
  for (const [handle, loc] of Object.entries(r.locators)) {
    if (["0.0", "wrapped"].includes(handle)) expect(loc).toBeNull();
    else if (handle !== "root") expect(loc).toEqual(final[loc!.stableId]);
  }
  expect(read()).toContain(`<geo x={82} y={90}`);
  expect(read()).toContain(`<geo x={31} y={42} rotation={30}`);
  expect(read()).toContain(`<geo x={200} y={300}`);
  expect(read()).toContain(`color="red"`);
  expect(r.revision).toBe(sourceRevision(read()));
  expect(read()).not.toContain("data-solidraw-batch-");
  expect(r.removed["0.0"].text).toBe(`<geo x={10} />`);
  expect(JSON.stringify(r)).not.toContain("data-solidraw-batch-");
});

test("three identical-opening groups: delete first, patch second, leave third untouched", async () => {
  setup(`<group><text text="A" /></group><group><text text="B" /></group><group><text text="C" /></group>`);
  const r = await batch([{ method: "deleteJsxElement", target: "0" }, { method: "patchJsxProps", target: "1", props: { x: 42 } }]);
  expect(r).toMatchObject({ ok: true, locators: { "0": null, "1": { stableId: "0" }, "2": { stableId: "1" } } });
  expect(read()).toContain(`<group x={42}><text text="B" /></group><group><text text="C" /></group>`);
  expect(read()).not.toContain(`text="A"`);
});

test("restored descendants have final locators and ref names do not alias a removed sibling", async () => {
  setup(`<geo ref={geo0} /><geo /><arrow start={{x:0,y:0}} end={{x:100,y:0}} />`);
  writeFileSync(full, read().replace("return", "let geo0; return"));
  const r = await batch([
    { method: "deleteJsxElement", target: "0" },
    { method: "patchArrowTerminal", target: "2", prop: "end", value: { ref: "1" } },
    { method: "restoreJsxElement", parent: "root", index: 0, text: `<group><geo /><text text="Restored" /></group>`, as: "restore" },
    { method: "patchJsxProps", target: "restore/1", props: { x: 88 } },
  ]);
  expect(r).toMatchObject({ ok: true, locators: { restore: { stableId: "0", tag: "group" }, "restore/1": { stableId: "0.0", tag: "geo" }, "restore/2": { stableId: "0.1", tag: "text" } } });
  expect(read()).toContain("let geo0_2;");
  expect(read()).toContain(`<geo ref={geo0_2} />`);
  expect(read()).toContain(`end={geo0_2}`);
  expect(read()).toContain(`<geo x={88} />`);
  expect(read()).not.toContain("data-solidraw-batch-");
});

test("move to root and bind both terminals without touching the shifted line", async () => {
  const line = `<line x={7} points={[{x:0,y:0},{x:10,y:20},{x:30,y:0}]} />`;
  setup(`<group><geo /><geo /><arrow start={{x:0,y:0}} end={{x:100,y:0}} />${line}</group>`);
  const r = await batch([
    { method: "moveJsxToParent", target: "0.2", parent: "root", props: { x: 400, y: 200, rotation: 30 } },
    { method: "patchArrowTerminal", target: "0.2", prop: "start", value: { ref: "0.0" } },
    { method: "patchArrowTerminal", target: "0.2", prop: "end", value: { ref: "0.1" } },
  ]);
  expect(r).toMatchObject({ ok: true, locators: { "0.2": { stableId: "1", tag: "arrow" } } });
  expect(read()).toContain(line);
  expect(read()).toMatch(/<arrow[^>]*start=\{geo0_0\} end=\{geo0_1\}[^>]*x=\{400\} y=\{200\} rotation=\{30\}/);
});

test.each([
  { method: "patchArrowTerminal", target: "0", prop: "end", value: "{\"x\":1,\"y\":2}" },
  { method: "ensureRefOnShape", target: "1" },
  { method: "unwrapJsxGroup", target: "0" },
  { method: "insertJsxChild", parent: "0", tag: "geo", props: {}, as: "new" },
] as SourceOperation[])("tag refusals are atomic ($method)", async (op) => {
  const original = setup(`<geo /><arrow /><group />`);
  expect(await batch([{ method: "patchJsxProps", target: "2", props: { x: 22 } }, op])).toMatchObject({ ok: false, error: expect.stringMatching(/mismatch/) });
  expect(read()).toBe(original);
});

test("a wrong client tag refuses, and legacy callers work without a revision but still cannot write arrow terminals to a line", async () => {
  const original = setup(`<line /><geo />`);
  const refs = elements(); refs["1"].tag = "text";
  expect(await batch([{ method: "patchJsxProps", target: "1", props: { x: 2 } }], { elements: refs })).toMatchObject({ ok: false });
  expect(await api.patchArrowTerminal(ctx, { file, stableId: "0", prop: "end", value: "{\"x\":1,\"y\":2}" })).toMatchObject({ ok: false });
  expect(read()).toBe(original);
  expect(await api.patchJsxProps(ctx, { file, stableId: "1", props: { x: 8 } })).toMatchObject({ ok: true });
  expect(read()).toBe(original.replace("<geo />", "<geo x={8} />"));
});

describe("a batch read from an older served revision", () => {
  // The client's locators come from the module Vite served; tagLayoutElements is
  // that transform. Then something the canvas did not do rewrites the file.
  function served(jsx: string) {
    const original = setup(jsx);
    tagLayoutElements(original, file);
    return { original, revision: sourceRevision(original), refs: { ...elements(original), root: { stableId: "__root__", line: 0, column: 0, tag: "__root__" } } };
  }
  const external = (from: string, to: string) => writeFileSync(full, read().replace(from, to));

  test("is rebased exactly across an edit elsewhere, before or after the target", async () => {
    const { revision, refs } = served(`<geo x={0} /><mermaid x={1}>{"a"}</mermaid><group x={5}><geo x={1} /></group><text text="T" />`);
    external(`<mermaid x={1}>{"a"}</mermaid>`, `<group x={1}>\n  <geo />\n  <text text="from the diagram" />\n</group>`);
    const r = await batch([
      { method: "patchJsxProps", target: "0", props: { y: 60 } },
      { method: "patchJsxProps", target: "2.0", props: { x: 70 } },
      { method: "patchJsxProps", target: "3", props: { x: 80 } },
    ], { revision, elements: refs });
    expect(r).toMatchObject({ ok: true, locators: { "0": { stableId: "0", tag: "geo" }, "2.0": { stableId: "2.0", tag: "geo" }, "3": { stableId: "3", tag: "text" } } });
    expect(read()).toContain(`<geo x={0} y={60} /><group x={1}>`);
    expect(read()).toContain(`<group x={5}><geo x={70} /></group><text text="T" x={80} />`);
    expect(read()).toContain(`<text text="from the diagram" />`);
    if (r.ok) expect(r.locators).not.toHaveProperty("1"); // the replaced element maps to nothing
  });

  test("is rebased onto a container whose children changed, when both of its tags are untouched", async () => {
    const { revision, refs } = served(`<group x={5}><text text="A" /></group>`);
    external(`<text text="A" />`, `<text text="B" />`);
    expect(await batch([{ method: "insertJsxChild", parent: "0", tag: "geo", props: { x: 3 }, as: "new" }], { revision, elements: refs })).toMatchObject({ ok: true });
    expect(read()).toMatch(/<group x=\{5\}><text text="B" \/>\s*<geo x=\{3\} \/>\s*<\/group>/);
  });

  test("conflicts, writing nothing, when the edit touched the target", async () => {
    const { revision, refs } = served(`<geo x={1} w={140} /><geo x={2} />`);
    external(`w={140}`, `w={160}`);
    const before = read();
    expect(await batch([{ method: "patchJsxProps", target: "0", props: { x: 9 } }], { revision, elements: refs })).toMatchObject({ ok: false, conflict: true, revision: sourceRevision(before) });
    expect(read()).toBe(before);
  });

  test("conflicts when identical siblings make the mapping ambiguous", async () => {
    const { revision, refs } = served(`<geo x={1} /><geo x={1} /><text text="T" />`);
    external(`<geo x={1} /><geo x={1} />`, `<geo x={1} />`);
    const before = read();
    for (const target of ["0", "1"]) {
      expect(await batch([{ method: "deleteJsxElement", target }], { revision, elements: refs })).toMatchObject({ ok: false, conflict: true });
      expect(read()).toBe(before);
    }
    // The untouched element after the edit is still exact.
    expect(await batch([{ method: "patchJsxProps", target: "2", props: { x: 4 } }], { revision, elements: refs })).toMatchObject({ ok: true });
    expect(read()).toBe(before.replace(`<text text="T" />`, `<text text="T" x={4} />`));
  });

  test.each([
    { name: "an identical copy inserted beside it", from: `<geo x={1} /><text text="T" />`, to: `<geo x={1} /><geo x={1} /><text text="T" />`, target: "0", ok: false },
    { name: "a different element inserted beside it", from: `<geo x={1} /><text text="T" />`, to: `<geo x={1} /><line /><text text="T" />`, target: "0", ok: true },
    { name: "a different element inserted, target after it", from: `<geo x={1} /><text text="T" />`, to: `<geo x={1} /><line /><text text="T" />`, target: "1", ok: true },
  ])("with $name: rebased only when identity is exact", async ({ from, to, target, ok }) => {
    const { revision, refs } = served(from);
    external(from, to);
    const before = read();
    const r = await batch([{ method: "patchJsxProps", target, props: { y: 5 } }], { revision, elements: refs });
    expect(r.ok).toBe(ok);
    if (!ok) { expect(r).toMatchObject({ conflict: true }); expect(read()).toBe(before); return; }
    const tag = target === "0" ? `<geo x={1} />` : `<text text="T" />`;
    expect(read()).toBe(before.replace(tag, tag.replace(" />", " y={5} />")));
  });

  test("conflicts for a revision the server has not served", async () => {
    const original = setup(`<geo />`);
    expect(await batch([{ method: "patchJsxProps", target: "0", props: { x: 1 } }], { revision: sourceRevision("never served") })).toMatchObject({ ok: false, conflict: true });
    expect(read()).toBe(original);
  });
});
