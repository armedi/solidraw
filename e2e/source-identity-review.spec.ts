/**
 * Reproductions from the second independent review of canvas → source
 * batching, adapted into the suite:
 * - a stale canvas edit must never land on another sibling after a write the
 *   server did not record (it is refused visibly, the other sibling untouched);
 * - replacing a child component's container with another container type keeps
 *   its children on the canvas;
 * - a top-level reorder is written.
 * (The review's binding to a target created in the same flush is a provisional
 * shape case that fails at 2f8deee too; it belongs to separate work.)
 */
import path from "node:path";
import { expect, test, type Page } from "@playwright/test";
import { registerExampleIsolation } from "./example-isolation.ts";
import { BADGE, delayHmr, dragOnCanvas, expectEditorSyncIdle, expectNoReload, openEditor, read, save } from "./helpers.ts";

registerExampleIsolation();
const pageErrors = new WeakMap<Page, string[]>();
test.beforeEach(async ({ page }) => {
  const errors: string[] = [];
  pageErrors.set(page, errors);
  page.on("pageerror", (e) => errors.push(`${e.message}\n${e.stack ?? ""}`));
});
test.afterEach(async ({ page }) => {
  expect(pageErrors.get(page) ?? []).toEqual([]);
});

const FILE = path.resolve("examples/basic/pages/diagrams.tsx");
const REL = "pages/diagrams.tsx";
const fixture = (jsx: string) => `/** @solidraw-page-id solidraw-e2e000000000004 */
export const name = "Diagrams";
export default function DiagramsPage() {
  return <>${jsx}</>;
}
`;

type Shape = { id: string; type: string; x: number; y: number; parent: string; key: string };
async function shapes(page: Page): Promise<Shape[]> {
  return page.evaluate(() => {
    const ed = (window as any).__solidrawEditor;
    return ed.getCurrentPageShapes().map((s: any) => ({ id: s.id, type: s.type, x: s.x, y: s.y, parent: s.parentId, key: String(s.meta?.solidrawKey ?? "") }));
  });
}
async function drag(page: Page, id: string, dx: number) {
  const from = await page.evaluate((id) => {
    const ed = (window as any).__solidrawEditor;
    ed.setCurrentTool("select"); ed.select(id); ed.focus();
    const b = ed.getShapePageBounds(id);
    return ed.pageToScreen({ x: b.x + b.w / 2, y: b.y + b.h / 2 });
  }, id);
  await page.waitForTimeout(650);
  await dragOnCanvas(page, from, { x: from.x + dx, y: from.y });
}
async function post(page: Page, method: string, data: Record<string, unknown>) {
  const response = await page.request.post(`/__solidraw/api/${method}`, { data, headers: { connection: "close" } });
  expect(response.ok()).toBe(true);
  return response.json();
}

test("a stale drag of a deleted shape is refused visibly and never lands on the surviving sibling", async ({ page }) => {
  const hmr = await delayHmr(page);
  save(FILE, fixture(`<geo x={100} y={100} w={100} h={60} /><geo x={300} y={100} w={100} h={60} /><text x={100} y={300} text="T" />`));
  const loads = await openEditor(page, { pageName: "Diagrams" });
  await expectEditorSyncIdle(page, { ms: 300 });
  const old = await shapes(page);
  const a = old.find((s) => s.type === "geo" && s.x === 100)!;
  expect(a.key).toBe(`${REL}#0`);

  // Writes this canvas did not make, while its scene still shows A: delete A,
  // then give the surviving B A's old x. Textually, "B was deleted".
  hmr.hold();
  expect(await post(page, "deleteJsxElement", { file: REL, stableId: "0" })).toMatchObject({ ok: true, written: true });
  expect(await post(page, "patchJsxProps", { file: REL, stableId: "0", props: { x: 100 } })).toMatchObject({ ok: true, written: true });
  const outside = read(FILE);
  expect(outside).toContain(`<geo x={100} y={100} w={100} h={60} /><text`);

  const responses: any[] = [];
  page.on("response", async (r) => { if (r.url().endsWith("/__solidraw/api/applySourceBatch")) responses.push(await r.json().catch(() => null)); });
  await drag(page, a.id, 40);
  await expect.poll(() => responses.length, { timeout: 10_000 }).toBeGreaterThan(0);
  expect(responses[0]).toMatchObject({ ok: false, conflict: true });
  hmr.release();

  // Refused where the user can see it; B is untouched; the canvas follows source.
  await expect(page.getByTestId("scene-error")).toContainText("Source changed outside this canvas", { timeout: 15_000 });
  await expectEditorSyncIdle(page, { timeout: 25_000, ms: 300 });
  expect(responses.every((r) => r?.ok === false)).toBe(true);
  expect(read(FILE)).toBe(outside);
  const now = await shapes(page);
  expect(now.map((s) => s.type).sort()).toEqual(["geo", "text"]);
  expect(now.find((s) => s.type === "geo")).toMatchObject({ x: 100, y: 100 });
  await expectNoReload(page, loads);
});

test("a recorded conversion does not bridge later unrecorded writes that restore its exact text (ABA)", async ({ page }) => {
  const hmr = await delayHmr(page);
  const code = "flowchart LR\nA-->B";
  save(FILE, fixture(`<geo x={100} y={100} w={100} h={60} /><geo x={300} y={100} w={100} h={60} /><mermaid x={100} y={300}>{\`${code}\`}</mermaid>`));
  const loads = await openEditor(page, { pageName: "Diagrams" });
  await expectEditorSyncIdle(page, { ms: 300 });
  const a = (await shapes(page)).find((s) => s.type === "geo" && s.x === 100)!;

  // The scene keeps showing A, B and the diagram while: the conversion is
  // recorded; then unrecorded API writes delete A, move B to A's place and
  // restore C in B's; then a save formats the file back to exactly the
  // converted text. B now stands where A was.
  hmr.hold();
  expect(await post(page, "convertMermaidToShapes", { file: REL, stableId: "2", txId: crypto.randomUUID(), expectedSource: code, children: [{ tag: "geo", props: { x: 1, y: 2, w: 30, h: 20 } }, { tag: "text", props: { text: "converted" } }] })).toMatchObject({ ok: true, written: true });
  const converted = read(FILE);
  expect(await post(page, "deleteJsxElement", { file: REL, stableId: "0" })).toMatchObject({ ok: true });
  expect(await post(page, "patchJsxProps", { file: REL, stableId: "0", props: { x: 100 } })).toMatchObject({ ok: true });
  expect(await post(page, "restoreJsxElement", { file: REL, parentStableId: "__root__", index: 1, text: "<geo x={300} y={100} w={100} h={60} />" })).toMatchObject({ ok: true });
  save(FILE, read(FILE).replace(/\s+(?=<geo x=\{300\} y=\{100\} w=\{100\} h=\{60\} \/>)/g, "").replace(/(<geo x=\{300\} y=\{100\} w=\{100\} h=\{60\} \/>)\s+(?=<group)/g, "$1"));
  expect(read(FILE)).toBe(converted);

  const responses: any[] = [];
  page.on("response", async (r) => { if (r.url().endsWith("/__solidraw/api/applySourceBatch")) responses.push(await r.json().catch(() => null)); });
  await drag(page, a.id, 40);
  await expect.poll(() => responses.length, { timeout: 10_000 }).toBeGreaterThan(0);
  expect(responses[0]).toMatchObject({ ok: false, conflict: true });
  hmr.release();

  await expect(page.getByTestId("scene-error")).toContainText("Source changed outside this canvas", { timeout: 15_000 });
  await expectEditorSyncIdle(page, { timeout: 25_000, ms: 300 });
  expect(responses.every((r) => r?.ok === false)).toBe(true);
  expect(read(FILE)).toBe(converted); // B (now in A's place) is untouched
  await expectNoReload(page, loads);
});

const CHILDREN = `<geo x={20} y={20} w={100} h={60} /><text x={20} y={100} text="Child" />`;
for (const where of ["a child component", "the page"] as const) {
  test(`a container replaced by another container type keeps its children (${where})`, async ({ page }) => {
    const target = where === "the page" ? FILE : BADGE;
    if (where === "the page") {
      save(FILE, fixture(`<frame x={100} y={100} w={300} h={200}>${CHILDREN}</frame>`));
    } else {
      save(BADGE, `export default function Badge() {
  return <frame x={100} y={100} w={300} h={200}>${CHILDREN}</frame>;
}
`);
      save(FILE, `/** @solidraw-page-id solidraw-e2e000000000004 */
import Badge from "../components/Badge.tsx";
export const name = "Diagrams";
export default function DiagramsPage() {
  return <><Badge /></>;
}
`);
    }
    await openEditor(page, { pageName: "Diagrams" });
    await expectEditorSyncIdle(page, { ms: 300 });
    expect((await shapes(page)).map((s) => s.type).sort()).toEqual(["frame", "geo", "text"]);

    save(target, read(target).replace("<frame", "<group").replace("</frame>", "</group>"));
    await expect.poll(async () => (await shapes(page)).map((s) => s.type).sort(), { timeout: 15_000 }).toEqual(["geo", "group", "text"]);
    await expectEditorSyncIdle(page, { timeout: 25_000, ms: 600 });
    const now = await shapes(page);
    expect(now.map((s) => s.type).sort()).toEqual(["geo", "group", "text"]);
    const group = now.find((s) => s.type === "group")!;
    for (const child of now.filter((s) => s.type !== "group")) expect(child.parent).toBe(group.id);
    await expect(page.getByTestId("scene-error")).toHaveCount(0);
  });
}

test("a top-level reorder is written", async ({ page }) => {
  save(FILE, fixture(`<geo x={100} y={100} w={100} h={60} /><geo x={300} y={100} w={100} h={60} />`));
  await openEditor(page, { pageName: "Diagrams" });
  await expectEditorSyncIdle(page, { ms: 300 });
  const first = (await shapes(page)).find((s) => s.x === 100)!;
  await page.evaluate((id) => (window as any).__solidrawEditor.bringToFront([id]), first.id);
  await expect.poll(() => read(FILE).indexOf("x={300}") < read(FILE).indexOf("x={100}"), { timeout: 15_000 }).toBe(true);
  await expectEditorSyncIdle(page, { ms: 300 });
  await expect(page.getByTestId("scene-error")).toHaveCount(0);
});
