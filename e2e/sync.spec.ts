import { expect, test } from "@playwright/test";
import path from "node:path";
import {
  APP, ARTIFACTS, BADGE, center, expectNoReload, expectParses, expectSettled, ids, metrics, openEditor, read, save, shapes,
} from "./helpers.ts";

const RECT_A = "src/App.tsx#0.0";
const TEXT = "src/App.tsx#0.4";
const BADGE_KEY = "src/Badge.tsx#0";

let appOriginal = "";
let badgeOriginal = "";

test.beforeAll(() => {
  appOriginal = read(APP);
  badgeOriginal = read(BADGE);
});

test.afterEach(async ({ page }) => {
  save(APP, appOriginal);
  save(BADGE, badgeOriginal);
  await page.waitForTimeout(600);
});

test("sequential on-disk edits reconcile in place", async ({ page }) => {
  const loads = await openEditor(page);
  const before = await shapes(page);
  const initialIds = ids(before);
  expect(Object.keys(initialIds)).toEqual(expect.arrayContaining([RECT_A, TEXT, BADGE_KEY, "src/App.tsx#0"]));

  let src = appOriginal.replace('text="Hello SoliDraw"', 'text="Edited on disk"');
  save(APP, src);
  await expect.poll(async () => (await shapes(page))[TEXT].text, { timeout: 20_000 }).toBe("Edited on disk");
  const m = await expectSettled(page);
  expect(m.reconcileCount).toBe(1);
  expect(ids(await shapes(page))).toEqual(initialIds);
  await expectNoReload(page, loads);
});

test("editing an imported child component file updates the canvas in place", async ({ page }) => {
  const loads = await openEditor(page);
  const initialIds = ids(await shapes(page));
  const next = badgeOriginal.replace(/x=\{\d+\}/, "x={950}").replace('color="green"', 'color="orange"');
  save(BADGE, next);
  await expect.poll(async () => (await shapes(page))[BADGE_KEY].x).toBe(950);
  expect((await shapes(page))[BADGE_KEY].color).toBe("orange");
  const m = await expectSettled(page);
  expect(m.reconcileCount).toBe(1);
  expect(ids(await shapes(page))).toEqual(initialIds);
  await expectNoReload(page, loads);
});

test("a real mouse drag on the canvas rewrites x/y in the source", async ({ page }) => {
  const loads = await openEditor(page);
  const c = await center(page, RECT_A);
  const zoom = await page.evaluate(() => (window as any).__solidrawEditor.getZoomLevel());
  const dx = 80, dy = 40;
  await drag(page, c, { x: c.x + dx, y: c.y + dy });
  await expect.poll(() => read(APP), { timeout: 10_000 }).not.toBe(appOriginal);
  const src = expectParses(APP);
  expect(src).toMatch(/<rect x=\{[\d.]+\} y=\{[\d.]+\} w=\{120\}/);
  await expectSettled(page);
  await expectNoReload(page, loads);
});

test("the default style panel rewrites the source", async ({ page }) => {
  const loads = await openEditor(page);
  const c = await center(page, RECT_A);
  await page.mouse.click(c.x, c.y);
  await expect(page.getByTestId("style.panel")).toBeVisible();
  await page.getByTestId("style.color.red").click();
  await expect.poll(() => read(APP), { timeout: 10_000 }).toContain('color="red"');
  await expectSettled(page);
  await expectNoReload(page, loads);
});

test("editing text on the canvas rewrites the text prop", async ({ page }) => {
  const loads = await openEditor(page);
  const c = await center(page, TEXT);
  await page.mouse.dblclick(c.x, c.y);
  await expect.poll(() => page.evaluate(() => !!(window as any).__solidrawEditor.getEditingShapeId())).toBe(true);
  await page.keyboard.press("ControlOrMeta+a");
  await page.keyboard.type("Typed on canvas", { delay: 20 });
  await page.keyboard.press("Escape");
  await expect.poll(() => read(APP), { timeout: 10_000 }).toContain('text="Typed on canvas"');
  await expectSettled(page);
  await expectNoReload(page, loads);
});

test("default toolbar tools create shapes that become JSX elements", async ({ page }) => {
  const loads = await openEditor(page);
  const before = await shapes(page);
  const [a, b] = await page.evaluate(() => {
    const ed = (window as any).__solidrawEditor;
    return [ed.pageToScreen({ x: 800, y: 700 }), ed.pageToScreen({ x: 900, y: 780 })];
  });
  await page.getByTestId("tools.rectangle").click();
  await drag(page, a, b);
  await expect.poll(() => read(APP), { timeout: 10_000 }).toMatch(/<rect x=\{[\d.]+\}/);
  await expect.poll(async () => Object.keys(await shapes(page)).length).toBeGreaterThan(Object.keys(before).length);
  await expectSettled(page);
  await expectNoReload(page, loads);
});

test("duplicate strips shared solidraw meta and inserts a new JSX element", async ({ page }) => {
  const loads = await openEditor(page);
  const before = await shapes(page);
  const c = await center(page, RECT_A);
  await page.mouse.click(c.x, c.y);
  await page.keyboard.press("ControlOrMeta+d");
  await expect.poll(() => read(APP), { timeout: 15_000 }).not.toBe(appOriginal);
  await expect.poll(async () => Object.keys(await shapes(page)).length, { timeout: 15_000 }).toBe(
    Object.keys(before).length + 1,
  );
  const after = await shapes(page);
  const idSet = new Set(Object.values(after).map((s) => s.id));
  expect(idSet.size).toBe(Object.keys(after).length);
  await expectSettled(page);
  await expectNoReload(page, loads);
});

async function drag(page: import("@playwright/test").Page, from: { x: number; y: number }, to: { x: number; y: number }) {
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  for (let i = 1; i <= 12; i++) await page.mouse.move(from.x + ((to.x - from.x) * i) / 12, from.y + ((to.y - from.y) * i) / 12);
  await page.mouse.up();
}
