import { expect, test } from "@playwright/test";
import path from "node:path";
import { registerExampleIsolation } from "./example-isolation.ts";
import {
  APP,
  ARTIFACTS,
  dragOnCanvas,
  expectNoUnmanagedShapes,
  expectParses,
  expectSettled,
  ids,
  openEditor,
  read,
<<<<<<< HEAD
=======
  reloadEditor,
  save,
>>>>>>> e2e138b (feat(pages): optional _meta.ts ordering with canvas write-back)
  shapes,
} from "./helpers.ts";

registerExampleIsolation();

test("pointer draw: rect stays after release, writes JSX, survives reload", async ({ page }) => {
  const loads = await openEditor(page);
  const beforeIds = ids(await shapes(page));
  const draw = await page.evaluate(() => {
    const ed = (window as any).__solidrawEditor;
    const a = ed.pageToScreen({ x: 130, y: 370 });
    const b = ed.pageToScreen({ x: 240, y: 450 });
    return { ax: a.x, ay: a.y, bx: b.x, by: b.y };
  });
  await page.getByTestId("tools.rectangle").click();
  await dragOnCanvas(page, { x: draw.ax, y: draw.ay }, { x: draw.bx, y: draw.by });
  await expect
    .poll(async () => Object.keys(await shapes(page)).length, { timeout: 20_000 })
    .toBe(Object.keys(beforeIds).length + 1);
  await expect.poll(() => read(APP), { timeout: 20_000 }).toMatch(/<rect[\s\S]*y=\{3[67]\d/);
  await expectNoUnmanagedShapes(page);
  const srcAfterDraw = expectParses(APP);
  const createdKey = Object.keys(await shapes(page)).find((k) => !beforeIds[k]);
  expect(createdKey).toBeTruthy();
  await expect
    .poll(
      () =>
        page.evaluate((key) => {
          const ed = (window as any).__solidrawEditor;
          return ed.getCurrentPageShapes().filter((s: any) => s.meta?.solidrawKey === key).length;
        }, createdKey!),
      { timeout: 10_000 },
    )
    .toBe(1);
  await expectSettled(page);
  await page.screenshot({ path: path.join(ARTIFACTS, "user-path-01-after-draw.png"), fullPage: true });

  await reloadEditor(page, { pageName: "canvas" });
  expect(read(APP)).toBe(srcAfterDraw);
  await expect.poll(async () => (await shapes(page))[createdKey!], { timeout: 20_000 }).toBeTruthy();
  expect(loads.count).toBe(2);
  await page.screenshot({ path: path.join(ARTIFACTS, "user-path-02-after-reload.png"), fullPage: true });
});

async function screenDrag(
  page: import("@playwright/test").Page,
  from: { x: number; y: number },
  to: { x: number; y: number },
) {
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  await page.mouse.move(to.x, to.y, { steps: 32 });
  await page.mouse.up();
}

test("pointer draw on page area outside frame inserts scene-root JSX", async ({ page }) => {
  await openEditor(page);
  const drawOnPage = await page.evaluate(() => {
    const ed = (window as any).__solidrawEditor;
    const frame = ed.getCurrentPageShapes().find((s: any) => s.meta?.solidrawKey === "pages/canvas.tsx#0");
    const fb = ed.getShapePageBounds(frame.id);
    const x = Math.round(fb.x + fb.w + 20);
    const y = Math.round(fb.y + 40);
    const a = ed.pageToScreen({ x, y });
    const b = ed.pageToScreen({ x: x + 100, y: y + 80 });
    return { x, ax: a.x, ay: a.y, bx: b.x, by: b.y };
  });
  await page.getByTestId("tools.rectangle").click();
  await screenDrag(page, { x: drawOnPage.ax, y: drawOnPage.ay }, { x: drawOnPage.bx, y: drawOnPage.by });
  await expect.poll(() => read(APP), { timeout: 20_000 }).toMatch(new RegExp(`x=\\{${drawOnPage.x}[.\\d]*\\}`));
  expect(expectParses(APP)).toMatch(/<>[\s\S]*<frame name="Canvas"/);
});

test("Counter signal text increments on canvas over time", async ({ page }) => {
  await openEditor(page);
  const counterKey = "src/Counter.tsx#0";
  await expect.poll(async () => {
    const t = (await shapes(page))[counterKey]?.text ?? "";
    return t.startsWith("Tick ") && Number(t.replace("Tick ", "")) >= 2;
  }, { timeout: 15_000 }).toBe(true);
  const n1 = Number(((await shapes(page))[counterKey].text ?? "").replace("Tick ", ""));
  await page.waitForTimeout(1600);
  const n2 = Number(((await shapes(page))[counterKey].text ?? "").replace("Tick ", ""));
  expect(n2).toBeGreaterThan(n1);
  await page.screenshot({ path: path.join(ARTIFACTS, "user-path-03-counter-ticks.png"), fullPage: true });
});
