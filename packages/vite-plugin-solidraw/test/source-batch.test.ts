import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { api, type ApiContext } from "../src/server/api.ts";
import { computeStructuralIds, jsxTagName } from "../src/server/ids.ts";
import { parseModule } from "../src/server/source-tag.ts";
import { noteServerWrite, recordedHistory, sourceRevision } from "../src/server/source-revision.ts";
import type { SourceBatch, SourceLocator, SourceOperation } from "../src/shared/source-batch.ts";

let root: string, full: string, ctx: ApiContext;
const file = "pages/page.tsx";
const page = (jsx: string) => `// exact outside bytes\nexport default function Page() { return <>${jsx}</>; }\n`;
const read = () => readFileSync(full, "utf8");
function setup(jsx: string) { writeFileSync(full, page(jsx)); return read(); }
function elements(source = read()) {
  return Object.fromEntries(computeStructuralIds(parseModule(source) as never).map(({ node, id }) => [id, {
    stableId: id, line: (node as any).loc.start.line, column: (node as any).loc.start.column, tag: jsxTagName(node)!,
  }])) as Record<string, SourceLocator>;
}
function batch(operations: SourceOperation[], extra: Partial<SourceBatch> = {}) {
  return api.applySourceBatch(ctx, { batchId: randomUUID(), file, revision: sourceRevision(read()), elements: { ...elements(), root: { stableId: "__root__", line: 0, column: 0, tag: "__root__" } }, operations, ...extra });
}
beforeEach(() => {
  root = mkdtempSync("/tmp/opencode/source-batch-"); mkdirSync(path.join(root, "pages")); full = path.join(root, file);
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
  setup(`<group><text>A</text></group><group><text>B</text></group><group><text>C</text></group>`);
  const r = await batch([{ method: "deleteJsxElement", target: "0" }, { method: "patchJsxProps", target: "1", props: { x: 42 } }]);
  expect(r).toMatchObject({ ok: true, locators: { "0": null, "1": { stableId: "0" }, "2": { stableId: "1" } } });
  expect(read()).toContain(`<group x={42}><text>B</text></group><group><text>C</text></group>`);
  expect(read()).not.toContain(">A</text>");
});

test("restored descendants have final locators and ref names do not alias a removed sibling", async () => {
  setup(`<geo ref={geo0} /><geo /><arrow start={{x:0,y:0}} end={{x:100,y:0}} />`);
  writeFileSync(full, read().replace("return", "let geo0; return"));
  const r = await batch([
    { method: "deleteJsxElement", target: "0" },
    { method: "patchArrowTerminal", target: "2", prop: "end", value: { ref: "1" } },
    { method: "restoreJsxElement", parent: "root", index: 0, text: `<group><geo /><text>Restored</text></group>`, as: "restore" },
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

describe("a batch read from an older revision", () => {
  // The client's locators were read from the file as it was then; later the
  // file changes through writes the canvas did not make.
  /** Locators as a client reads them from the file now (nothing is written). */
  function snapshot(source = read()) {
    return { original: source, revision: sourceRevision(source), refs: { ...elements(source), root: { stableId: "__root__", line: 0, column: 0, tag: "__root__" } } };
  }
  const stale = (jsx: string) => snapshot(setup(jsx));
  const diagram = "flowchart LR\n  A-->B";
  const MERMAID = `<mermaid x={1}>{\`${diagram}\`}</mermaid>`;
  async function convert(source = read()) {
    const entry = computeStructuralIds(parseModule(source) as never).find(({ node }) => jsxTagName(node) === "mermaid")!;
    const start = (entry.node as any).loc.start;
    const txId = randomUUID();
    const r = await api.convertMermaidToShapes(ctx, {
      file, line: start.line, column: start.column, stableId: entry.id, txId, expectedSource: diagram,
      children: [{ tag: "geo", props: { x: 1, y: 2, w: 30, h: 20 } }, { tag: "text", props: {}, text: "from the diagram" }],
    });
    expect(r).toMatchObject({ ok: true, written: true });
    return txId;
  }
  const undo = async (txId: string) => expect(await api.undoMermaidConversion(ctx, { txId })).toMatchObject({ ok: true, written: true });
  const redo = async (txId: string) => expect(await api.redoMermaidConversion(ctx, { txId })).toMatchObject({ ok: true, written: true });
  /** The batch conflicts and the file is byte-identical afterwards. */
  async function conflicts(ops: SourceOperation[], from: { revision: string; refs: Record<string, SourceLocator> }) {
    const before = read();
    expect(await batch(ops, { revision: from.revision, elements: from.refs })).toMatchObject({ ok: false, conflict: true, revision: sourceRevision(before) });
    expect(read()).toBe(before);
  }
  // Past the file system's mtime granularity, so a later write by another
  // process gets a different stamp from the server's own last write.
  const nextTick = () => new Promise((resolve) => setTimeout(resolve, 25));

  test("is rebased exactly across a conversion, before and after the replaced tag", async () => {
    const { revision, refs } = stale(`<geo x={0} />${MERMAID}<group x={5}><geo x={1} /></group><text>T</text>`);
    await convert();
    const converted = read();
    const r = await batch([
      { method: "patchJsxProps", target: "0", props: { y: 60 } },
      { method: "patchJsxProps", target: "2.0", props: { x: 70 } },
      { method: "patchJsxProps", target: "3", props: { x: 80 } },
    ], { revision, elements: refs });
    expect(r).toMatchObject({ ok: true, locators: { "0": { stableId: "0", tag: "geo" }, "2.0": { stableId: "2.0", tag: "geo" }, "3": { stableId: "3", tag: "text" } } });
    if (r.ok) expect(r.locators).not.toHaveProperty("1"); // the replaced element maps to nothing
    expect(read()).toBe(converted.replace("<geo x={0} />", "<geo x={0} y={60} />").replace("<group x={5}><geo x={1} /></group><text>T</text>", "<group x={5}><geo x={70} /></group><text x={80}>T</text>"));
  });

  test("follows two recorded conversions in order, and an enclosing container", async () => {
    const { revision, refs } = stale(`<frame x={5}>${MERMAID}<geo x={2} /></frame>${MERMAID}<text>T</text>`);
    await convert();
    await convert();
    const converted = read();
    expect(converted).not.toContain("<mermaid");
    const r = await batch([
      { method: "patchJsxProps", target: "0", props: { y: 7 } },
      { method: "patchJsxProps", target: "0.1", props: { y: 8 } },
      { method: "patchJsxProps", target: "2", props: { y: 9 } },
    ], { revision, elements: refs });
    expect(r).toMatchObject({ ok: true });
    expect(read()).toBe(converted.replace("<frame x={5}>", "<frame x={5} y={7}>").replace("<geo x={2} />", "<geo x={2} y={8} />").replace(`<text>T</text>`, `<text y={9}>T</text>`));
  });

  // Negative cases across a recorded write.
  test("conflicts, writing nothing, for a target the recorded span touched", async () => {
    const { revision, refs } = stale(`<geo x={0} />${MERMAID}`);
    const txId = await convert();
    await conflicts([{ method: "patchJsxProps", target: "1", props: { x: 9 } }], { revision, refs }); // the replaced <mermaid>
    // A generated shape that the undo replaced, from the converted revision.
    const converted = snapshot();
    await undo(txId);
    await conflicts([{ method: "patchJsxProps", target: "1.0", props: { x: 9 } }], converted);
    expect(await batch([{ method: "patchJsxProps", target: "0", props: { x: 9 } }], { revision: converted.revision, elements: converted.refs })).toMatchObject({ ok: true });
  });

  test("identical siblings: the replaced one conflicts, its identical twin maps exactly", async () => {
    const { revision, refs } = stale(`<geo x={1} />${MERMAID}${MERMAID}<geo x={1} />`);
    await convert();
    const converted = read();
    await conflicts([{ method: "deleteJsxElement", target: "1" }], { revision, refs });
    expect(await batch([{ method: "patchJsxProps", target: "2", props: { y: 4 } }, { method: "patchJsxProps", target: "3", props: { y: 5 } }], { revision, elements: refs })).toMatchObject({ ok: true });
    expect(read()).toBe(converted.replace(`${MERMAID}<geo x={1} />`, `<mermaid x={1} y={4}>{\`${diagram}\`}</mermaid><geo x={1} y={5} />`));
  });

  test("conflicts when a revision repeats in the history (convert, undo, redo, undo)", async () => {
    const { revision, refs } = stale(`<geo x={0} />${MERMAID}<text>T</text>`);
    const txId = await convert();
    const converted = snapshot();
    await undo(txId); await redo(txId);
    // Head is the converted revision; the original occurs twice before it.
    await conflicts([{ method: "patchJsxProps", target: "2", props: { y: 5 } }], { revision, refs });
    await undo(txId);
    // Head is the original again; now the converted revision occurs twice.
    await conflicts([{ method: "patchJsxProps", target: "2", props: { y: 5 } }], converted);
  });

  test("a batch write restarts the history; a recorded undo after it extends the new one", async () => {
    const { revision, refs } = stale(`<geo x={0} />${MERMAID}<text>T</text>`);
    const txId = await convert();
    const converted = snapshot();
    const written = await batch([{ method: "patchJsxProps", target: "0", props: { x: 5 } }], { revision: converted.revision, elements: converted.refs });
    expect(written).toMatchObject({ ok: true, written: true });
    const afterBatch = snapshot();
    // Neither revision before the batch write is in the history any more.
    await conflicts([{ method: "patchJsxProps", target: "2", props: { y: 5 } }], { revision, refs });
    await conflicts([{ method: "patchJsxProps", target: "2", props: { y: 5 } }], converted);
    await undo(txId);
    expect(await batch([{ method: "patchJsxProps", target: "2", props: { y: 6 } }], { revision: afterBatch.revision, elements: afterBatch.refs })).toMatchObject({ ok: true });
    expect(read()).toBe(page(`<geo x={5} />${MERMAID}<text y={6}>T</text>`));
  });

  // The second review's sequence: unrecorded writes delete A, then give B A's x.
  // Textually, "B was deleted"; a diff would move A's edit onto B.
  test.each([
    { name: "a patch of A", op: { method: "patchJsxProps", target: "0", props: { y: 99 } } as SourceOperation },
    { name: "a delete of A", op: { method: "deleteJsxElement", target: "0" } as SourceOperation },
    { name: "a patch of the untouched text", op: { method: "patchJsxProps", target: "2", props: { y: 5 } } as SourceOperation },
  ])("conflicts after unrecorded API writes delete A and edit B: $name leaves B untouched", async ({ op }) => {
    const { revision, refs } = stale(`<geo x={1} /><geo x={2} /><text>T</text>`);
    expect(await api.deleteJsxElement(ctx, { file, stableId: "0" })).toMatchObject({ ok: true, written: true });
    expect(await api.patchJsxProps(ctx, { file, stableId: "0", props: { x: 1 } })).toMatchObject({ ok: true, written: true });
    expect(read()).toBe(page(`<geo x={1} /><text>T</text>`));
    await conflicts([op], { revision, refs });
  });

  // The third review's sequence: after a recorded conversion R0 → R1, unrecorded
  // API writes delete A, move B to A's place and restore C in B's, and a save
  // reformats the file back to exactly R1. The old R0 → R1 record must not
  // bridge that: B now stands where A was.
  test("conflicts when unrecorded writes bring the file back to a recorded revision", async () => {
    const { revision, refs } = stale(`<geo x={1} /><geo x={2} />${MERMAID}`);
    await convert();
    const converted = read();
    expect(await api.deleteJsxElement(ctx, { file, stableId: "0" })).toMatchObject({ ok: true, written: true });
    expect(await api.patchJsxProps(ctx, { file, stableId: "0", props: { x: 1 } })).toMatchObject({ ok: true, written: true });
    expect(await api.restoreJsxElement(ctx, { file, parentStableId: "__root__", index: 1, text: "<geo x={2} />" })).toMatchObject({ ok: true, written: true });
    await nextTick();
    writeFileSync(full, read().replace(/\s+(?=<geo x=\{2\} \/>)/g, "").replace(/(<geo x=\{2\} \/>)\s+(?=<group)/g, "$1"));
    expect(read()).toBe(converted);
    await conflicts([{ method: "patchJsxProps", target: "0", props: { y: 99 } }], { revision, refs });
  });

  test("conflicts when another process writes the file back to the recorded head", async () => {
    const { revision, refs } = stale(`<geo x={0} />${MERMAID}`);
    await convert();
    const converted = read();
    await nextTick();
    writeFileSync(full, converted.replace("<geo x={0} />", "<geo x={9} />"));
    await nextTick();
    writeFileSync(full, converted);
    await conflicts([{ method: "patchJsxProps", target: "0", props: { y: 5 } }], { revision, refs });
  });

  test("conflicts after a touch that changes only the file's mtime", async () => {
    const { revision, refs } = stale(`<geo x={0} />${MERMAID}`);
    await convert();
    const converted = read();
    const later = new Date(Date.now() + 60_000);
    utimesSync(full, later, later);
    expect(read()).toBe(converted);
    await conflicts([{ method: "patchJsxProps", target: "0", props: { y: 5 } }], { revision, refs });
  });

  test("conflicts after an editor save, even one that touched nothing the batch names", async () => {
    const { revision, refs } = stale(`<geo x={1} /><text>T</text>`);
    writeFileSync(full, read().replace("// exact outside bytes", "// edited elsewhere"));
    await conflicts([{ method: "patchJsxProps", target: "0", props: { y: 5 } }], { revision, refs });
  });

  test("conflicts when an editor save follows a recorded conversion", async () => {
    const { revision, refs } = stale(`<geo x={0} />${MERMAID}`);
    await convert();
    writeFileSync(full, read().replace("// exact outside bytes", "// edited elsewhere"));
    await conflicts([{ method: "patchJsxProps", target: "0", props: { y: 5 } }], { revision, refs });
  });

  test("conflicts for a revision the server has not seen", async () => {
    const original = setup(`<geo />`);
    expect(await batch([{ method: "patchJsxProps", target: "0", props: { x: 1 } }], { revision: sourceRevision("never served") })).toMatchObject({ ok: false, conflict: true });
    expect(read()).toBe(original);
  });

  test("a replacement that is not exactly the write is no record at all", () => {
    const stamp = "1:10:1";
    for (const [before, after, r] of [
      ["<a /><b />", "<a /><c />", { start: 0, oldLength: 4, newLength: 4 }],
      ["<a /><b />", "<x /><c />", { start: 5, oldLength: 4, newLength: 4 }],
    ] as const) {
      noteServerWrite(full, before, undefined, after, stamp, r);
      expect(recordedHistory(full, sourceRevision(before), after, stamp)).toBeUndefined();
    }
    noteServerWrite(full, "<a /><b />", undefined, "<a /><cc />", stamp, { start: 5, oldLength: 4, newLength: 5 });
    expect(recordedHistory(full, sourceRevision("<a /><b />"), "<a /><cc />", stamp)).toEqual({ source: "<a /><b />", writes: [expect.objectContaining({ start: 5, oldLength: 4, newLength: 5 })] });
  });
});

describe("a replayed batch", () => {
  test("returns the first result and is not applied twice", async () => {
    setup(`<group><geo /></group>`);
    const replay = { batchId: randomUUID(), revision: sourceRevision(read()), elements: { "0": elements()["0"] } };
    const ops: SourceOperation[] = [{ method: "insertJsxChild", parent: "0", tag: "text", props: { richText: JSON.stringify({ type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "NEW" }] }] }) }, as: "new" }];
    const first = await batch(ops, replay);
    expect(first).toMatchObject({ ok: true, written: true });
    const once = read();
    expect(once.match(/>NEW<\/text>/g)).toHaveLength(1);
    const [again, concurrent] = await Promise.all([batch(ops, replay), batch(ops, replay)]);
    expect(again).toEqual(first);
    expect(concurrent).toEqual(first);
    expect(read()).toBe(once);
  });

  test("that failed is applied when retried with the same id, and an id is required", async () => {
    const original = setup(`<geo />`);
    const batchId = randomUUID();
    const ops: SourceOperation[] = [{ method: "patchJsxProps", target: "0", props: { x: 1 } }];
    expect(await batch(ops, { batchId, revision: "stale" })).toMatchObject({ ok: false, conflict: true });
    expect(await batch(ops, { batchId })).toMatchObject({ ok: true, written: true });
    expect(read()).toBe(original.replace("<geo />", "<geo x={1} />"));
    expect(await batch(ops, { batchId: undefined as never })).toMatchObject({ ok: false, error: expect.stringMatching(/batchId/) });
  });
});

test("a table cell edit patches that cell only, and a dynamic cell refuses the batch untouched", async () => {
  const original = setup(`<table x={10} y={20}><tr><td>Auth</td><td>OK</td></tr></table>`);
  const doc = (text: string) => JSON.stringify({ type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text }] }] });
  const ok = await batch([{ method: "patchJsxProps", target: "0", props: { "cell:0.1": doc("Edited") } }], { revision: sourceRevision(original) });
  expect(ok).toMatchObject({ ok: true });
  expect(read()).toContain("<td>Auth</td><td>Edited</td>");
  // The table element's own attributes are untouched.
  expect(read()).toContain(`<table x={10} y={20}>`);
  // An unknown path is a locked refusal, and the file is byte-identical.
  const before = read();
  const refused = await batch([{ method: "patchJsxProps", target: "0", props: { "cell:9.9": doc("nope") } }], { revision: sourceRevision(before) });
  expect(refused).toMatchObject({ ok: false, locked: true });
  expect(read()).toBe(before);
});

test("a dynamic cell refuses and keeps its expression, while a literal sibling still writes", async () => {
  const original = setup(`<table><tr><td>{label}</td><td>Literal</td></tr></table>`);
  const doc = (text: string) => JSON.stringify({ type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text }] }] });
  const refused = await batch([{ method: "patchJsxProps", target: "0", props: { "cell:0.0": doc("x") } }], { revision: sourceRevision(original) });
  expect(refused).toMatchObject({ ok: false, locked: true });
  expect(read()).toBe(original);
  const ok = await batch([{ method: "patchJsxProps", target: "0", props: { "cell:0.1": doc("Still writable") } }], { revision: sourceRevision(original) });
  expect(ok).toMatchObject({ ok: true });
  expect(read()).toContain("{label}");
  expect(read()).toContain("<td>Still writable</td>");
});

test("inserting a table with server-generated children keeps the rows and the new locator", async () => {
  setup(`<frame name="Board" w={600} h={400} />`);
  const r = await batch([{
    method: "insertJsxChild", parent: "0", tag: "table", props: { x: 40, y: 40 }, as: "t",
    children: "<tr><th>Name</th></tr><tr><td>Value</td></tr>",
  }]);
  expect(r).toMatchObject({ ok: true });
  expect(read()).toContain("<tr><th>Name</th></tr><tr><td>Value</td></tr>");
  const loc = (r as { locators: Record<string, SourceLocator | null> }).locators.t;
  expect(loc).toMatchObject({ tag: "table" });
  // The new table's rows and cells survive as real JSX.
  expect(read()).toMatch(/<table[^>]*>\s*<tr><th>Name<\/th><\/tr><tr><td>Value<\/td><\/tr>\s*<\/table>/);
  expect(read()).not.toContain("data-solidraw-batch-");
});

describe("canvas patch encodings", () => {
  test("a binding object terminal is written as `{{ to: ref, … }}`", async () => {
    setup(`<rect ref={boxA} /><arrow start={{x:0,y:0}} end={boxA} />`);
    const r = await batch([
      { method: "patchArrowTerminal", target: "1", prop: "start", value: { ref: "0", binding: {
        normalizedAnchor: { x: 0.25, y: 0.5 }, isExact: true, isPrecise: true, snap: "edge",
      } } },
    ]);
    expect(r).toMatchObject({ ok: true });
    expect(read()).toContain(
      'start={{ to: boxA, normalizedAnchor: { x: 0.25, y: 0.5 }, isExact: true, isPrecise: true, snap: "edge" }}',
    );
  });

  test("a removable prop deletes an existing attribute", async () => {
    setup(`<image x={10} crop={{ topLeft: { x: 0, y: 0 }, bottomRight: { x: 1, y: 1 } }} />`);
    const r = await batch([{ method: "patchJsxProps", target: "0", props: { crop: "@remove:" } }]);
    expect(r).toMatchObject({ ok: true });
    expect(read()).toContain(`<image x={10} />`);
  });
});
