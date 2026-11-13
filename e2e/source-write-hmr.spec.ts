import { expect, test } from "@playwright/test";
import path from "node:path";
import { registerExampleIsolation } from "./example-isolation.ts";
import { BADGE, openEditor, read, save } from "./helpers.ts";

registerExampleIsolation();
const FILE = path.resolve("examples/basic/pages/diagrams.tsx");

test("closely spaced API writes reach the page canvas without a manual refresh", async ({ page }) => {
  save(FILE, `/** @solidraw-page-id solidraw-e2e000000000004 */
export const name="Diagrams"; export default function DiagramsPage(){return <><geo x={20} y={10} w={140} h={70}/></>}`);
  await openEditor(page, { pageName: "Diagrams" });
  await expect.poll(() => page.evaluate(() => (window as any).__solidrawEditor.getCurrentPageShapes().length)).toBe(1);
  // Two writes issued together land a few milliseconds apart, inside the
  // watcher's 50 ms change throttle, which drops the second change event.
  for (let round = 0; round < 5; round++) {
    const results = await Promise.all([0, 1].map((n) =>
      page.request.post("/__solidraw/api/patchJsxProps", { data: { file: "pages/diagrams.tsx", stableId: "0", expectedTag: "geo", props: { x: 200 + round * 10 + n } } })));
    for (const r of results) expect(await r.json()).toMatchObject({ ok: true });
    const x = Number(read(FILE).match(/<geo x=\{(\d+)\}/)![1]);
    await expect.poll(() => page.evaluate(() => (window as any).__solidrawEditor.getCurrentPageShapes().filter((s: any) => s.type === "geo").map((s: any) => s.x)), { timeout: 15_000 }).toEqual([x]);
  }
});

test("closely spaced child-module structural and prop writes reach the canvas", async ({ page }) => {
  await openEditor(page);
  const file = "components/Badge.tsx";
  for (let i = 0; i < 4; i++) {
    const insert = await (await page.request.post("/__solidraw/api/insertJsxChild", { data: { file, parentStableId: "__root__", tag: "geo", props: { x: 800 + i, y: 300, w: 100, h: 70 } } })).json();
    expect(insert).toMatchObject({ ok: true, stableId: expect.any(String) });
    expect(await (await page.request.post("/__solidraw/api/patchJsxProps", { data: { file, stableId: insert.stableId, expectedTag: "geo", props: { x: 900 + i } } })).json()).toMatchObject({ ok: true });
    expect(read(BADGE)).toContain(`x={${900 + i}}`);
    await expect.poll(() => page.evaluate(() => (window as any).__solidrawEditor.getCurrentPageShapes().filter((s: any) => s.meta?.solidrawFile === "components/Badge.tsx").map((s: any) => ({ type: s.type, x: s.x })).sort((a: any, b: any) => a.x - b.x)), { timeout: 15_000 }).toEqual([{ type: "geo", x: 420 }, { type: "geo", x: 900 + i }]);
    expect(await (await page.request.post("/__solidraw/api/deleteJsxElement", { data: { file, stableId: insert.stableId, expectedTag: "geo" } })).json()).toMatchObject({ ok: true });
    await expect.poll(() => page.evaluate(() => (window as any).__solidrawEditor.getCurrentPageShapes().filter((s: any) => s.meta?.solidrawFile === "components/Badge.tsx").length), { timeout: 15_000 }).toBe(1);
  }
});
