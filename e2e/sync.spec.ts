import { expect, test } from "@playwright/test";
import path from "node:path";
import {
  APP, ARTIFACTS, BADGE, expectNoReload, expectParses, expectSettled, ids, metrics, openEditor, read, save, shapes,
} from "./helpers.ts";

const RECT_A = "src/App.tsx#0.0";
const TEXT = "src/App.tsx#0.2";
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

test("sequential on-disk edits (with an invalid intermediate save) reconcile in place, once per save", async ({ page }) => {
  const loads = await openEditor(page);
  const before = await shapes(page);
  const initialIds = ids(before);
  expect(Object.keys(initialIds)).toEqual(expect.arrayContaining([RECT_A, TEXT, BADGE_KEY, "src/App.tsx#0"]));
  await page.screenshot({ path: path.join(ARTIFACTS, "01-canvas-with-panels.png") });

  // Edit 1: move a rect.
  let src = appOriginal.replace("x={80} y={100}", "x={150} y={100}");
  save(APP, src);
  await expect.poll(async () => (await shapes(page))[RECT_A].x).toBe(150);
  let m = await expectSettled(page);
  expect(m.reconcileCount).toBe(1);
  expect(m.sceneChangeEvents).toBe(1);
  expect(ids(await shapes(page))).toEqual(initialIds);
  expect(expectParses(APP)).toBe(src);
  await page.screenshot({ path: path.join(ARTIFACTS, "02-after-edit-move-rect.png") });

  // Edit 2: resize it.
  src = src.replace("w={200} h={110}", "w={260} h={110}");
  save(APP, src);
  await expect.poll(async () => (await shapes(page))[RECT_A].w).toBe(260);
  m = await expectSettled(page);
  expect(m.reconcileCount).toBe(2);
  expect(m.sceneChangeEvents).toBe(2);
  expect(ids(await shapes(page))).toEqual(initialIds);

  // Edit 3: invalid intermediate state (unclosed tag) — canvas keeps last good state, no reconcile.
  const broken = src.replace("</frame>", "</fram");
  save(APP, broken);
  await expect(page.getByTestId("scene-error")).toBeVisible();
  m = await expectSettled(page);
  expect(m.reconcileCount).toBe(2);
  expect(m.sceneErrors).toBeGreaterThanOrEqual(1);
  expect(read(APP)).toBe(broken); // SoliDraw never "fixes" or rewrites the user's file
  expect((await shapes(page))[RECT_A].w).toBe(260);
  expect(ids(await shapes(page))).toEqual(initialIds);
  await page.screenshot({ path: path.join(ARTIFACTS, "03-invalid-intermediate-save.png") });

  // Edit 4: valid again, with a text change.
  src = src.replace('text="Hello SoliDraw"', 'text="Edited on disk"');
  save(APP, src);
  await expect.poll(async () => (await shapes(page))[TEXT].text).toBe("Edited on disk");
  await expect(page.getByTestId("scene-error")).toHaveCount(0);
  m = await expectSettled(page);
  expect(m.reconcileCount).toBe(3);
  expect(m.shapesCreated).toBe(0);
  expect(m.shapesDeleted).toBe(0);
  expect(ids(await shapes(page))).toEqual(initialIds);
  expect(expectParses(APP)).toBe(src);

  // Edit 5: add an element — only the new node is created; existing ids are kept.
  src = src.replace('<text x={100}', '<rect x={40} y={380} w={80} h={40} color="red" />\n      <text x={100}');
  save(APP, src);
  await expect.poll(async () => Object.keys(await shapes(page)).length).toBe(Object.keys(initialIds).length + 1);
  m = await expectSettled(page);
  expect(m.reconcileCount).toBe(4);
  expect(m.shapesCreated).toBe(1);
  expect(m.shapesDeleted).toBe(0);
  const after = ids(await shapes(page));
  // The text was renumbered 0.2 → 0.3 by the insert, but keeps its tldraw shape.
  expect(after["src/App.tsx#0.3"]).toBe(initialIds[TEXT]);
  expect(after["src/App.tsx#0"]).toBe(initialIds["src/App.tsx#0"]);
  expect(after[RECT_A]).toBe(initialIds[RECT_A]);
  expect(after[BADGE_KEY]).toBe(initialIds[BADGE_KEY]);
  await page.screenshot({ path: path.join(ARTIFACTS, "04-after-sequential-edits.png") });

  await expectNoReload(page, loads);
});

test("editing an imported child component file updates the canvas in place", async ({ page }) => {
  const loads = await openEditor(page);
  const initialIds = ids(await shapes(page));
  const next = badgeOriginal.replace("x={420}", "x={470}").replace('color="green"', 'color="orange"');
  save(BADGE, next);
  await expect.poll(async () => (await shapes(page))[BADGE_KEY].x).toBe(470);
  expect((await shapes(page))[BADGE_KEY].color).toBe("orange");
  const m = await expectSettled(page);
  expect(m.reconcileCount).toBe(1);
  expect(m.sceneChangeEvents).toBe(1);
  expect(ids(await shapes(page))).toEqual(initialIds);
  expect(read(APP)).toBe(appOriginal);
  await page.screenshot({ path: path.join(ARTIFACTS, "05-child-component-edit.png") });
  await expectNoReload(page, loads);
});

test("a real mouse drag on the canvas rewrites x/y in the source", async ({ page }) => {
  const loads = await openEditor(page);
  const before = await shapes(page);
  const { center, zoom } = await page.evaluate((key) => {
    const ed = (window as any).__solidrawEditor;
    const s = ed.getCurrentPageShapes().find((s: any) => s.meta?.solidrawKey === key);
    const b = ed.getShapePageBounds(s.id);
    return { center: ed.pageToScreen({ x: b.x + b.w / 2, y: b.y + b.h / 2 }), zoom: ed.getZoomLevel() };
  }, RECT_A);

  const dx = 120, dy = 60;
  await page.mouse.move(center.x, center.y);
  await page.mouse.down();
  for (let i = 1; i <= 12; i++) await page.mouse.move(center.x + (dx * i) / 12, center.y + (dy * i) / 12);
  await page.mouse.up();

  const expX = Math.round((80 + dx / zoom) * 100) / 100;
  const expY = Math.round((100 + dy / zoom) * 100) / 100;
  await expect.poll(() => read(APP), { timeout: 10_000 }).not.toBe(appOriginal);
  const src = expectParses(APP);
  const m = src.match(/<rect x=\{([\d.]+)\} y=\{([\d.]+)\} w=\{200\}/);
  expect(m, src).not.toBeNull();
  expect(Math.abs(Number(m![1]) - expX)).toBeLessThan(2);
  expect(Math.abs(Number(m![2]) - expY)).toBeLessThan(2);
  // Only that element's x/y changed; the rest of the file is byte-identical.
  expect(src.replace(/<rect x=\{[\d.]+\} y=\{[\d.]+\} w=\{200\}/, "<rect x={80} y={100} w={200}")).toBe(appOriginal);

  const settled = await expectSettled(page);
  expect(settled.reconcileCount).toBe(1);
  const after = await shapes(page);
  expect(after[RECT_A].id).toBe(before[RECT_A].id);
  expect(after[RECT_A].x).toBeCloseTo(Number(m![1]), 1);
  await page.screenshot({ path: path.join(ARTIFACTS, "06-after-mouse-drag.png") });
  await expectNoReload(page, loads);
});

test("typing into an inspector field rewrites the source", async ({ page }) => {
  const loads = await openEditor(page);
  const before = await shapes(page);
  const center = await page.evaluate((key) => {
    const ed = (window as any).__solidrawEditor;
    const s = ed.getCurrentPageShapes().find((s: any) => s.meta?.solidrawKey === key);
    const b = ed.getShapePageBounds(s.id);
    return ed.pageToScreen({ x: b.x + b.w / 2, y: b.y + b.h / 2 });
  }, RECT_A);
  await page.mouse.click(center.x, center.y);
  const w = page.getByTestId("inspector-w");
  await expect(w).toHaveValue("200");

  await w.click();
  await w.press("ControlOrMeta+a");
  await w.pressSequentially("275", { delay: 40 });
  await expect.poll(() => read(APP), { timeout: 10_000 }).toContain("w={275}");
  const src = expectParses(APP);
  expect(src.replace("w={275}", "w={200}")).toBe(appOriginal);
  await expect.poll(async () => (await shapes(page))[RECT_A].w).toBe(275);

  const m = await expectSettled(page);
  // Keystrokes are coalesced into one write → one reconcile.
  expect(m.reconcileCount).toBe(1);
  expect((await shapes(page))[RECT_A].id).toBe(before[RECT_A].id);

  // Text content via the inspector too.
  const tc = await page.evaluate((key) => {
    const ed = (window as any).__solidrawEditor;
    const s = ed.getCurrentPageShapes().find((s: any) => s.meta?.solidrawKey === key);
    const b = ed.getShapePageBounds(s.id);
    return ed.pageToScreen({ x: b.x + b.w / 2, y: b.y + b.h / 2 });
  }, TEXT);
  await page.mouse.click(tc.x, tc.y);
  const text = page.getByTestId("inspector-text");
  await expect(text).toHaveValue("Hello SoliDraw");
  await text.click();
  await text.press("End");
  await text.pressSequentially("!!", { delay: 40 });
  await expect.poll(() => read(APP), { timeout: 10_000 }).toContain('text="Hello SoliDraw!!"');
  expectParses(APP);
  await expect.poll(async () => (await shapes(page))[TEXT].text).toBe("Hello SoliDraw!!");
  const m2 = await expectSettled(page);
  expect(m2.reconcileCount).toBe(2);
  await page.screenshot({ path: path.join(ARTIFACTS, "07-after-inspector-edit.png") });
  await expectNoReload(page, loads);
});

test("deleting a shape on the canvas removes its JSX element", async ({ page }) => {
  const loads = await openEditor(page);
  const before = await shapes(page);
  const c = await page.evaluate(() => {
    const ed = (window as any).__solidrawEditor;
    const s = ed.getCurrentPageShapes().find((s: any) => s.meta?.solidrawKey === "src/App.tsx#0.1");
    const b = ed.getShapePageBounds(s.id);
    return ed.pageToScreen({ x: b.x + b.w / 2, y: b.y + b.h / 2 });
  });
  await page.mouse.click(c.x, c.y);
  await page.keyboard.press("Delete");
  await expect.poll(() => read(APP), { timeout: 10_000 }).not.toContain("x={360}");
  const src = expectParses(APP);
  expect(src).toBe(appOriginal.replace("      <rect x={360} y={180} w={160} h={120} />\n", ""));
  const m = await expectSettled(page);
  expect(m.reconcileCount).toBe(1);
  const after = await shapes(page);
  expect(Object.keys(after).length).toBe(Object.keys(before).length - 1);
  expect(after[RECT_A].id).toBe(before[RECT_A].id);
  // The text was renumbered 0.2 → 0.1 and keeps its shape.
  expect(after["src/App.tsx#0.1"].id).toBe(before[TEXT].id);
  await expectNoReload(page, loads);
});

test("drawing a rect with the toolbar tool inserts a JSX element", async ({ page }) => {
  const loads = await openEditor(page);
  const before = await shapes(page);
  const [a, b] = await page.evaluate(() => {
    const ed = (window as any).__solidrawEditor;
    return [ed.pageToScreen({ x: 120, y: 360 }), ed.pageToScreen({ x: 220, y: 430 })];
  });
  await page.getByTitle("Rectangle").click();
  await page.mouse.move(a.x, a.y);
  await page.mouse.down();
  for (let i = 1; i <= 10; i++) await page.mouse.move(a.x + ((b.x - a.x) * i) / 10, a.y + ((b.y - a.y) * i) / 10);
  await page.mouse.up();
  await expect.poll(() => read(APP), { timeout: 10_000 }).toMatch(/<Badge \/>\n\s+<rect x=\{[\d.]+\} y=\{[\d.]+\} w=\{[\d.]+\} h=\{[\d.]+\}[^\n]*\/>\n\s+<\/frame>/);
  const src = expectParses(APP);
  expect(src).not.toContain("data-solidraw");
  await expect.poll(async () => Object.keys(await shapes(page)).length).toBe(Object.keys(before).length + 1);
  const m = await expectSettled(page);
  expect(m.reconcileCount).toBe(1);
  const after = await shapes(page);
  expect(after["src/App.tsx#0.3"]).toBeTruthy();
  // Provisional tldraw shape is gone; only managed shapes remain.
  expect(await page.evaluate(() => (window as any).__solidrawEditor.getCurrentPageShapes().filter((s: any) => !s.meta?.solidrawKey).length)).toBe(0);
  await page.screenshot({ path: path.join(ARTIFACTS, "08-after-toolbar-create.png") });
  await expectNoReload(page, loads);
});
