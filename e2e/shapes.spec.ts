import { expect, test } from "@playwright/test";
import path from "node:path";
import { APP, ARTIFACTS, center, expectParses, expectSettled, openEditor, read, save, shapes } from "./helpers.ts";

const KEYS = {
  rect: "src/App.tsx#0.0",
  ellipse: "src/App.tsx#0.1",
  triangle: "src/App.tsx#0.2",
  star: "src/App.tsx#0.3",
  text: "src/App.tsx#0.4",
  note: "src/App.tsx#0.5",
  geo: "src/App.tsx#0.6",
  arrow: "src/App.tsx#0.9",
  line: "src/App.tsx#0.10",
  group: "src/App.tsx#0.11",
  embed: "src/App.tsx#0.12",
  bookmark: "src/App.tsx#0.13",
} as const;

let appOriginal = "";

test.beforeAll(() => {
  appOriginal = read(APP);
});

test.afterEach(async ({ page }) => {
  save(APP, appOriginal);
  await page.waitForTimeout(600);
});

test("code renders every showcase shape on the canvas", async ({ page }) => {
  await openEditor(page);
  const all = await shapes(page);
  for (const key of Object.values(KEYS)) {
    expect(all[key], key).toBeTruthy();
  }
  await page.screenshot({ path: path.join(ARTIFACTS, "shapes-01-code-to-canvas.png"), fullPage: true });
});

test("canvas resize writeback for geo rect", async ({ page }) => {
  await openEditor(page);
  const c = await center(page, KEYS.rect);
  await page.mouse.click(c.x, c.y);
  const corner = await page.evaluate((key) => {
    const ed = (window as any).__solidrawEditor;
    const s = ed.getCurrentPageShapes().find((s: any) => s.meta?.solidrawKey === key);
    const b = ed.getShapePageBounds(s.id);
    return ed.pageToScreen({ x: b.maxX, y: b.maxY });
  }, KEYS.rect);
  await drag(page, corner, { x: corner.x + 40, y: corner.y + 20 });
  await expect.poll(() => read(APP), { timeout: 10_000 }).toMatch(/w=\{1[3-9]\d|\{2\d\d/);
  expectParses(APP);
  await page.screenshot({ path: path.join(ARTIFACTS, "shapes-02-rect-resize-writeback.png") });
});

test("toolbar ellipse creates ellipse tag writeback", async ({ page }) => {
  await openEditor(page);
  await page.mouse.click(700, 400);
  await page.keyboard.press("o");
  const [a, b] = await page.evaluate(() => {
    const ed = (window as any).__solidrawEditor;
    return [ed.pageToScreen({ x: 850, y: 600 }), ed.pageToScreen({ x: 950, y: 680 })];
  });
  await drag(page, a, b);
  await expect.poll(() => read(APP), { timeout: 10_000 }).toMatch(/<ellipse /);
  await page.screenshot({ path: path.join(ARTIFACTS, "shapes-03-toolbar-ellipse.png") });
});

test("arrow ref survives canvas nudge writeback", async ({ page }) => {
  await openEditor(page);
  expect(read(APP)).toContain("start={boxA}");
  expect(read(APP)).toContain("end={boxB}");
  const c = await center(page, KEYS.arrow);
  await drag(page, c, { x: c.x + 30, y: c.y + 10 });
  await expect.poll(() => read(APP), { timeout: 10_000 }).toContain("start={boxA}");
  await expectSettled(page);
  await page.screenshot({ path: path.join(ARTIFACTS, "shapes-04-arrow-refs.png") });
});

async function drag(page: import("@playwright/test").Page, from: { x: number; y: number }, to: { x: number; y: number }) {
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  for (let i = 1; i <= 10; i++) await page.mouse.move(from.x + ((to.x - from.x) * i) / 10, from.y + ((to.y - from.y) * i) / 10);
  await page.mouse.up();
}
