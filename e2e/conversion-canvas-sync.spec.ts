/**
 * Canvas edits around the conversion API's own writes. The conversion
 * endpoints write through commitSource (src/server/convert-mermaid.ts), not the
 * canvas batch endpoint, so a canvas flush can carry locators read from the
 * revision before a conversion, undo or redo. It must land on the element the
 * user edited (rebased exactly across the write, or after a conflict and a
 * retry), and every write must reach the canvas without a scene refresh.
 */
import { randomUUID } from "node:crypto";
import path from "node:path";
import { parse } from "@babel/parser";
import { expect, test, type Page } from "@playwright/test";
import { registerExampleIsolation } from "./example-isolation.ts";
import { delayHmr, dragOnCanvas, expectEditorSyncIdle, expectParses, openEditor, read, reloadEditor, save } from "./helpers.ts";

registerExampleIsolation();
// A canvas that crashes or throws while following these writes must fail the
// test with its cause, not time out waiting for shapes.
const pageErrors = new WeakMap<Page, string[]>();
test.beforeEach(async ({ page }) => {
  const errors: string[] = [];
  pageErrors.set(page, errors);
  page.on("pageerror", (e) => errors.push(`${e.message}\n${e.stack ?? ""}`));
  page.on("console", (m) => { if (m.type() === "error") errors.push(m.text()); });
});
test.afterEach(async ({ page }) => {
  expect(pageErrors.get(page) ?? []).toEqual([]);
});
const FILE = path.resolve("examples/basic/pages/diagrams.tsx");
const REL = "pages/diagrams.tsx";
const DIAGRAM = `<mermaid x={40} y={40}>{\`flowchart LR
  A[One] --> B[Two]
  B --> C[Three]\`}</mermaid>`;
const GEO = `<geo x={700} y={420} w={120} h={80} />`;
const fixture = () => `/** @solidraw-page-id solidraw-e2e000000000004 */
export const name = "Diagrams";
export default function DiagramsPage() {
  return (
    <>
      ${DIAGRAM}
      ${GEO}
    </>
  );
}
`;

type Slice = { tag: string; text: string; start: number };
/** Exact source text of every JSX element, outermost first. */
function slices(source: string): Slice[] {
  const out: Slice[] = [];
  const walk = (node: any) => {
    if (!node || typeof node !== "object") return;
    if (Array.isArray(node)) { node.forEach(walk); return; }
    if (node.type === "JSXElement") out.push({ tag: node.openingElement.name.name, text: source.slice(node.start, node.end), start: node.start });
    for (const [k, v] of Object.entries(node)) if (!["loc", "tokens", "comments", "extra"].includes(k)) walk(v);
  };
  walk(parse(source, { sourceType: "module", plugins: ["jsx", "typescript"] }).program);
  return out;
}
const geoTag = (source: string) => slices(source).find((s) => s.tag === "geo" && s.text.includes("w={120} h={80}"))!.text;
const num = (tag: string, attr: string) => Number(tag.match(new RegExp(`\\b${attr}=\\{([-\\d.]+)\\}`))![1]);
const convertedGroup = (source: string) => slices(source).find((s) => s.tag === "group")!.text;

async function canvas(page: Page) {
  return page.evaluate(() => {
    const ed = (window as any).__solidrawEditor;
    return ed.getCurrentPageShapes().map((s: any) => ({ id: s.id, type: s.type, x: s.x, y: s.y, stableId: String(s.meta?.solidrawStableId ?? ""), key: String(s.meta?.solidrawKey ?? "") }));
  }) as Promise<{ id: string; type: string; x: number; y: number; stableId: string; key: string }[]>;
}
async function diagramReady(page: Page) {
  await expect.poll(() => page.evaluate(() => {
    const s = (window as any).__solidrawEditor.getCurrentPageShapes().find((x: any) => x.type === "solidraw-mermaid");
    return Boolean(s && s.props.fontReady && s.props.w > 0);
  }), { timeout: 45_000 }).toBe(true);
}
async function call(page: Page, method: string, body: Record<string, unknown>) {
  // A fresh connection per call: reusing a keep-alive socket the dev server is
  // closing (Node's 5 s keepAliveTimeout) resets the request.
  const response = await page.request.post(`/__solidraw/api/${method}`, { data: body, headers: { connection: "close" } });
  expect(response.ok()).toBe(true);
  return response.json();
}
/** Convert the displayed diagram exactly as T4's action does, through the API. */
async function convertThroughApi(page: Page) {
  const shape = (await canvas(page)).find((s) => s.type === "solidraw-mermaid")!;
  const meta = await page.evaluate((id) => (window as any).__solidrawEditor.getShape(id).meta, shape.id);
  const converted = await page.evaluate((id) => (window as any).__solidrawConvertDiagram(id), shape.id);
  expect(converted.ok, JSON.stringify(converted)).toBe(true);
  const txId = randomUUID();
  const result = await call(page, "convertMermaidToShapes", {
    file: REL, line: meta.solidrawLine, column: meta.solidrawColumn, stableId: meta.solidrawStableId,
    txId, expectedSource: converted.source, children: converted.children,
  });
  expect(result.ok, JSON.stringify(result)).toBe(true);
  expect(result.written).toBe(true);
  return { txId, ids: result.ids as string[] };
}
async function drag(page: Page, id: string, dx: number, dy = 0) {
  const from = await page.evaluate((id) => {
    const ed = (window as any).__solidrawEditor;
    ed.setCurrentTool("select"); ed.select(id); ed.focus();
    const b = ed.getShapePageBounds(id);
    return ed.pageToScreen({ x: b.x + b.w / 2, y: b.y + b.h / 2 });
  }, id);
  await page.waitForTimeout(150);
  await dragOnCanvas(page, from, { x: from.x + dx, y: from.y + dy });
}
/** Every canvas batch response, in order. */
function batchResponses(page: Page) {
  const seen: any[] = [];
  page.on("response", async (r) => { if (r.url().endsWith("/__solidraw/api/applySourceBatch")) seen.push(await r.json().catch(() => null)); });
  return seen;
}
const generatedOnCanvas = async (page: Page, ids: string[]) => {
  const shapes = await canvas(page);
  return ids.every((id) => shapes.some((s) => s.stableId === id)) && !shapes.some((s) => s.type === "solidraw-mermaid");
};

test("convert through the API, then drag at once: before HMR the edit is rebased exactly, after HMR it lands on the generated shape", async ({ page }) => {
  const hmr = await delayHmr(page);
  const responses = batchResponses(page);
  save(FILE, fixture());
  await openEditor(page, { pageName: "Diagrams" });
  await diagramReady(page);
  await expectEditorSyncIdle(page, { timeout: 25_000, ms: 300 });

  // 1. The canvas still shows the diagram (HMR held) when the conversion
  //    write lands; a drag of the sibling flushes locators of the old revision.
  hmr.hold();
  const { ids } = await convertThroughApi(page);
  const converted = read(FILE);
  const geo = (await canvas(page)).find((s) => s.type === "geo" && s.stableId === "1")!;
  expect((await canvas(page)).some((s) => s.type === "solidraw-mermaid")).toBe(true);
  await drag(page, geo.id, 90, 40);
  await expect.poll(() => geoTag(read(FILE)), { timeout: 15_000 }).not.toBe(GEO);
  const afterGeo = read(FILE);
  const live = (await canvas(page)).find((s) => s.id === geo.id)!;
  expect(num(geoTag(afterGeo), "x")).toBeCloseTo(live.x, 1);
  expect(num(geoTag(afterGeo), "y")).toBeCloseTo(live.y, 1);
  // Only the geo changed: the converted group is byte-identical, and the
  // write was accepted without a refusal (the server rebased it exactly).
  expect(convertedGroup(afterGeo)).toBe(convertedGroup(converted));
  expect(afterGeo.replace(geoTag(afterGeo), GEO)).toBe(converted);
  // The file can change before the response body has been read, and reading it
  // can lag the write under a loaded run; match the sibling source polls.
  await expect.poll(() => responses.length, { timeout: 15_000 }).toBe(1);
  expect(responses[0]).toMatchObject({ ok: true });
  await expect(page.getByTestId("scene-error")).toHaveCount(0);

  // 2. Release HMR: the canvas follows both writes without any refresh. Drag a
  //    generated node group as soon as it exists.
  hmr.release();
  await expect.poll(() => generatedOnCanvas(page, ids), { timeout: 15_000 }).toBe(true);
  const node = (await canvas(page)).find((s) => s.type === "group" && /^0\.\d+$/.test(s.stableId))!;
  expect(node, "a generated node group").toBeTruthy();
  const at = await page.evaluate((id) => { const m = (window as any).__solidrawEditor.getShape(id).meta; return [m.solidrawLine, m.solidrawColumn]; }, node.id);
  const offset = (source: string, [line, column]: number[]) => source.split("\n").slice(0, line - 1).reduce((n, l) => n + l.length + 1, 0) + column;
  const nodeBefore = slices(afterGeo).find((s) => s.start === offset(afterGeo, at))!;
  expect(nodeBefore.tag).toBe("group");
  await drag(page, node.id, 0, 70);
  await expect.poll(() => read(FILE), { timeout: 15_000 }).not.toBe(afterGeo);
  await expectEditorSyncIdle(page, { timeout: 25_000, ms: 300 });
  const final = read(FILE);
  const moved = (await canvas(page)).find((s) => s.id === node.id)!;
  const changed = slices(afterGeo).filter((s) => !final.includes(s.text));
  // The edited node group and the converted group enclosing it are the only
  // elements whose text changed; inside the node group only its y did.
  expect(changed.map((s) => s.tag)).toEqual(["group", "group"]);
  const nodeAfter = slices(final).find((s) => s.tag === "group" && s.start === nodeBefore.start)!;
  const opening = (text: string) => text.slice(0, text.indexOf(">") + 1);
  const withoutY = (tag: string) => tag.replace(/\s+y=\{[-\d.]+\}/, "");
  expect(nodeAfter.text.slice(opening(nodeAfter.text).length)).toBe(nodeBefore.text.slice(opening(nodeBefore.text).length));
  expect(withoutY(opening(nodeAfter.text))).toBe(withoutY(opening(nodeBefore.text)));
  expect(num(opening(nodeAfter.text), "y")).toBeCloseTo(moved.y, 1);
  expect(geoTag(final)).toBe(geoTag(afterGeo));
  expect(responses.every((r) => r?.ok)).toBe(true);
  await expect(page.getByTestId("scene-error")).toHaveCount(0);

  // No duplicates: one canvas shape per layout element in source, then and after reload.
  const elementCount = slices(expectParses(FILE)).length;
  expect((await canvas(page)).length).toBe(elementCount);
  await reloadEditor(page, { pageName: "Diagrams" });
  // reloadEditor returns once any source shape exists; wait for the full scene,
  // then check again when idle so a late duplicate still fails.
  await expect.poll(async () => (await canvas(page)).length, { timeout: 15_000 }).toBe(elementCount);
  await expectEditorSyncIdle(page, { timeout: 25_000, ms: 300 });
  const reloaded = await canvas(page);
  expect(reloaded.length).toBe(elementCount);
  expect(reloaded.find((s) => s.stableId === node.stableId)!.y).toBeCloseTo(moved.y, 1);
  expect(reloaded.find((s) => s.type === "geo" && s.stableId === "1")!.x).toBeCloseTo(live.x, 1);
});

test("undoMermaidConversion through the API right after a flushed canvas edit: the next stale edit conflicts, retries, and lands on the right element", async ({ page }) => {
  const hmr = await delayHmr(page);
  const responses = batchResponses(page);
  save(FILE, fixture());
  await openEditor(page, { pageName: "Diagrams" });
  await diagramReady(page);
  const { txId, ids } = await convertThroughApi(page);
  await expect.poll(() => generatedOnCanvas(page, ids), { timeout: 15_000 }).toBe(true);
  await expectEditorSyncIdle(page, { timeout: 25_000, ms: 300 });
  const converted = read(FILE);
  const geo = (await canvas(page)).find((s) => s.type === "geo" && s.stableId === "1")!;

  // 1. A canvas edit is flushed (HMR held, so the canvas keeps the converted
  //    revision's locators), and undo is called the moment it is on disk.
  hmr.hold();
  await drag(page, geo.id, 90, 0);
  await expect.poll(() => responses.length, { timeout: 15_000 }).toBe(1);
  expect(responses[0]).toMatchObject({ ok: true, written: true });
  const firstX = num(geoTag(read(FILE)), "x");
  const undo = await call(page, "undoMermaidConversion", { txId });
  expect(undo, JSON.stringify(undo)).toMatchObject({ ok: true, written: true });
  const undone = read(FILE);
  expect(undone).toContain(DIAGRAM);
  expect(undone).not.toContain("<group");
  expect(geoTag(undone)).toBe(geoTag(converted).replace(/x=\{[-\d.]+\}/, `x={${firstX}}`));

  // 2. A second edit of the same shape, still against the converted revision's
  //    metas: the server cannot rebase it (it spans our own unseen write), so it
  //    conflicts; once HMR is released the client follows its own receipt and
  //    the server rebases the rest across the undo.
  expect((await canvas(page)).some((s) => s.type === "solidraw-mermaid")).toBe(false);
  await drag(page, geo.id, 0, 60);
  await expect.poll(() => responses.length, { timeout: 15_000 }).toBe(2);
  expect(responses[1]).toMatchObject({ ok: false, conflict: true });
  hmr.release();
  await expect.poll(() => responses.length, { timeout: 15_000 }).toBe(3);
  expect(responses[2]).toMatchObject({ ok: true, written: true });
  await expectEditorSyncIdle(page, { timeout: 25_000, ms: 300 });
  const final = read(FILE);
  const live = (await canvas(page)).find((s) => s.type === "geo" && s.stableId === "1")!;
  // The undo's restored tag is exact, and only the geo carries both edits.
  expect(final).toContain(DIAGRAM);
  expect(final.replace(geoTag(final), GEO)).toBe(undone.replace(geoTag(undone), GEO));
  // The second drag was vertical; x may differ only by pointer rounding.
  expect(num(geoTag(final), "x")).toBeCloseTo(firstX, 0);
  expect(num(geoTag(final), "y")).toBeCloseTo(live.y, 1);
  expect(live.y).toBeGreaterThan(430);
  await expect(page.getByTestId("scene-error")).toHaveCount(0);

  // The canvas follows the undo by itself: one diagram, one geo, nothing generated.
  await diagramReady(page);
  const shapes = await canvas(page);
  expect(shapes.map((s) => s.type).sort()).toEqual(["geo", "solidraw-mermaid"]);
  await reloadEditor(page, { pageName: "Diagrams" });
  await expect.poll(async () => (await canvas(page)).map((s) => s.type).sort(), { timeout: 15_000 }).toEqual(["geo", "solidraw-mermaid"]);
  await expectEditorSyncIdle(page, { timeout: 25_000, ms: 300 });
  const reloaded = await canvas(page);
  expect(reloaded.map((s) => s.type).sort()).toEqual(["geo", "solidraw-mermaid"]);
  expect(reloaded.find((s) => s.type === "geo")!.y).toBeCloseTo(live.y, 1);
});
