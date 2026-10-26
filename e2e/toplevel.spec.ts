import { expect, test } from "@playwright/test";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  APP, ARTIFACTS, center, expectNoReload, expectParses, expectSettled, ids, openEditor, read, save, shapes,
} from "./helpers.ts";

const SCENE_FIXTURES = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "fixtures/scene");
const TOP_LEVEL = read(path.join(SCENE_FIXTURES, "TopLevelApp.tsx"));
const FRAMELESS = read(path.join(SCENE_FIXTURES, "FramelessApp.tsx"));
let appOriginal = "";

test.beforeAll(() => {
  appOriginal = read(APP);
});

test.afterEach(async ({ page }) => {
  save(APP, appOriginal);
  await page.waitForTimeout(600);
});

async function drag(page: import("@playwright/test").Page, from: { x: number; y: number }, to: { x: number; y: number }) {
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  await page.mouse.move(to.x, to.y, { steps: 32 });
  await page.mouse.up();
}

test("renders top-level shapes from a fragment root entry", async ({ page }) => {
  save(APP, TOP_LEVEL);
  const loads = await openEditor(page);
  const all = await shapes(page);
  expect(Object.keys(all)).toEqual(expect.arrayContaining(["pages/canvas.tsx#0", "pages/canvas.tsx#1", "pages/canvas.tsx#2"]));
  expect(all["pages/canvas.tsx#1"].color).toBe("violet");
  await page.screenshot({ path: path.join(ARTIFACTS, "toplevel-01-render.png") });
  await expectNoReload(page, loads);
});

test("drawing on empty page area inserts root-level JSX (wraps lone frame when needed)", async ({ page }) => {
  save(APP, appOriginal);
  const loads = await openEditor(page);
  const before = await shapes(page);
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
  await drag(page, { x: drawOnPage.ax, y: drawOnPage.ay }, { x: drawOnPage.bx, y: drawOnPage.by });
  await expect.poll(() => read(APP), { timeout: 15_000 }).toMatch(new RegExp(`x=\\{${drawOnPage.x}\\}`));
  const drawn = expectParses(APP);
  expect(drawn).toMatch(/<>[\s\S]*<frame name="Canvas"/);
  const canvasFrame = drawn.match(/<frame name="Canvas"[\s\S]*?<\/frame>/)?.[0] ?? "";
  expect(canvasFrame).not.toMatch(new RegExp(`x=\\{${drawOnPage.x}\\}`));
  await expect.poll(async () => Object.keys(await shapes(page)).length).toBe(Object.keys(before).length + 1);
  await page.screenshot({ path: path.join(ARTIFACTS, "toplevel-02-draw-on-page.png") });
  await expectNoReload(page, loads);
});

test("drawing on a frameless page inserts root-level JSX", async ({ page }) => {
  save(APP, FRAMELESS);
  const loads = await openEditor(page);
  const before = await shapes(page);
  const [a, b] = await page.evaluate(() => {
    const ed = (window as any).__solidrawEditor;
    return [ed.pageToScreen({ x: 400, y: 80 }), ed.pageToScreen({ x: 520, y: 180 })];
  });
  await page.getByTestId("tools.rectangle").click();
  await drag(page, a, b);
  await expect.poll(() => read(APP), { timeout: 15_000 }).toContain("x={400}");
  expect(expectParses(APP)).toMatch(/<>[\s\S]*<rect x=\{400\}/);
  await expect.poll(async () => Object.keys(await shapes(page)).length).toBe(Object.keys(before).length + 1);
  await expectNoReload(page, loads);
});

test("moving a shape out of a frame to the page moves JSX to the scene root", async ({ page }) => {
  save(APP, TOP_LEVEL);
  const loads = await openEditor(page);
  const key = "pages/canvas.tsx#0.0";
  const c = await center(page, key);
  await page.evaluate((k) => {
    const ed = (window as any).__solidrawEditor;
    const s = ed.getCurrentPageShapes().find((sh: any) => sh.meta?.solidrawKey === k);
    ed.select(s.id);
  }, key);
  const zoom = await page.evaluate(() => (window as any).__solidrawEditor.getZoomLevel());
  await drag(page, c, { x: c.x, y: c.y + 520 / zoom });
  await page.waitForTimeout(800);
  await expect.poll(() => {
    const src = read(APP);
    const block = src.match(/<frame name="Inner"[\s\S]*?<\/frame>/)?.[0] ?? "";
    return !block.includes('color="blue"') && /color="blue"/.test(src);
  }, { timeout: 15_000 }).toBe(true);
  const src = expectParses(APP);
  const frameBlock = src.match(/<frame name="Inner"[\s\S]*?<\/frame>/)?.[0] ?? "";
  expect(frameBlock).not.toContain('color="blue"');
  expect(src).toMatch(/<rect x=\{[\d.]+\} y=\{[\d.]+\} w=\{120\} h=\{90\} color="blue"/);
  await page.screenshot({ path: path.join(ARTIFACTS, "toplevel-03-move-out-of-frame.png") });
  await expectNoReload(page, loads);
});

test("moving a page-level shape into a frame nests its JSX under that frame", async ({ page }) => {
  save(APP, TOP_LEVEL);
  const loads = await openEditor(page);
  const key = "pages/canvas.tsx#1";
  const dragPts = await page.evaluate((k) => {
    const ed = (window as any).__solidrawEditor;
    const zoom = ed.getZoomLevel();
    const s = ed.getCurrentPageShapes().find((sh: any) => sh.meta?.solidrawKey === k);
    const inner = ed.getCurrentPageShapes().find((sh: any) => sh.meta?.solidrawKey === "pages/canvas.tsx#0");
    const sb = ed.getShapePageBounds(s.id);
    const ib = ed.getShapePageBounds(inner.id);
    const fromPage = { x: sb.x + sb.w / 2, y: sb.y + sb.h / 2 };
    const toPage = { x: ib.x + ib.w / 2, y: ib.y + ib.h / 2 };
    const from = ed.pageToScreen(fromPage);
    return {
      from,
      to: {
        x: from.x + (toPage.x - fromPage.x) * zoom,
        y: from.y + (toPage.y - fromPage.y) * zoom,
      },
    };
  }, key);
  await page.evaluate((k) => {
    const ed = (window as any).__solidrawEditor;
    const s = ed.getCurrentPageShapes().find((sh: any) => sh.meta?.solidrawKey === k);
    ed.select(s.id);
  }, key);
  await drag(page, dragPts.from, dragPts.to);
  await expect.poll(
    () =>
      page.evaluate(() => {
        const ed = (window as any).__solidrawEditor;
        const s = ed.getCurrentPageShapes().find((sh: any) => sh.meta?.solidrawKey === "pages/canvas.tsx#1");
        const inner = ed.getCurrentPageShapes().find((sh: any) => sh.meta?.solidrawKey === "pages/canvas.tsx#0");
        return !!(inner && s && String(s.parentId) === String(inner.id));
      }),
    { timeout: 15_000 },
  ).toBe(true);
  await expect.poll(() => {
    const block = read(APP).match(/<frame name="Inner"[\s\S]*?<\/frame>/)?.[0] ?? "";
    return block.includes('color="violet"') && block.includes("w={160}");
  }, { timeout: 15_000 }).toBe(true);
  const frameBlock = expectParses(APP).match(/<frame name="Inner"[\s\S]*?<\/frame>/)?.[0] ?? "";
  expect(frameBlock).toMatch(/w=\{160\} h=\{100\}[\s\S]*color="violet"/);
  expect(read(APP)).not.toMatch(/<>[\s\S]*<rect[^>]*x=\{200\}[^>]*color="violet"/);
  await page.screenshot({ path: path.join(ARTIFACTS, "toplevel-04-move-into-frame.png") });
  await expectNoReload(page, loads);
});

test("z-order at the page root reorders top-level JSX siblings", async ({ page }) => {
  save(APP, TOP_LEVEL);
  const loads = await openEditor(page);
  const key = "pages/canvas.tsx#1";
  const c = await center(page, key);
  const app = page.getByRole("application", { name: "tldraw" });
  await page.mouse.click(c.x, c.y);
  await app.focus();
  await app.press("[");
  await expect.poll(() => read(APP), { timeout: 10_000 }).not.toBe(TOP_LEVEL);
  await expect.poll(() => {
    const src = read(APP);
    return src.indexOf("x={620}") < src.indexOf('name="Inner"');
  }, { timeout: 10_000 }).toBe(true);
  expectParses(APP);
  await expectSettled(page);
  await page.screenshot({ path: path.join(ARTIFACTS, "toplevel-05-reorder-root.png") });
  await expectNoReload(page, loads);
});

test("deleting a page-level shape removes its JSX from the scene root", async ({ page }) => {
  save(APP, TOP_LEVEL);
  const loads = await openEditor(page);
  const before = await shapes(page);
  const c = await center(page, "pages/canvas.tsx#2");
  await page.mouse.click(c.x, c.y);
  await page.keyboard.press("Delete");
  await expect.poll(() => read(APP), { timeout: 10_000 }).not.toContain("Top-level label");
  expect(Object.keys(await shapes(page)).length).toBe(Object.keys(before).length - 1);
  expect(expectParses(APP)).not.toContain("Top-level label");
  await page.screenshot({ path: path.join(ARTIFACTS, "toplevel-06-delete-root.png") });
  await expectNoReload(page, loads);
});

test("a frameless entry file works end-to-end", async ({ page }) => {
  save(APP, FRAMELESS);
  const loads = await openEditor(page);
  const all = await shapes(page);
  expect(Object.keys(all)).toEqual(expect.arrayContaining(["pages/canvas.tsx#0", "pages/canvas.tsx#1", "pages/canvas.tsx#2"]));
  const c = await center(page, "pages/canvas.tsx#0");
  await drag(page, c, { x: c.x + 80, y: c.y + 40 });
  await expect.poll(() => read(APP), { timeout: 10_000 }).not.toBe(FRAMELESS);
  expect(expectParses(APP)).toContain("color=\"green\"");
  const initialIds = ids(all);
  expect(ids(await shapes(page))["pages/canvas.tsx#0"]).toBe(initialIds["pages/canvas.tsx#0"]);
  await page.screenshot({ path: path.join(ARTIFACTS, "toplevel-07-frameless.png") });
  await expectNoReload(page, loads);
});
