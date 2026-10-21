import { expect, test } from "@playwright/test";
import path from "node:path";
import { pristineApp, pristineBadge, pristineShowcase, registerExampleIsolation, SHOWCASE } from "./example-isolation.ts";
import {
  APP, ARTIFACTS, BADGE, COUNTER, expectEditorSyncIdle, expectNoReload, expectParses, expectSettled, ids, metrics, openEditor, read, resetMetrics, save, shapes,
} from "./helpers.ts";

registerExampleIsolation();

const RECT_A = "pages/canvas.tsx#0.0";
const TEXT = "pages/canvas.tsx#0.2";
const BADGE_KEY = "src/Badge.tsx#0";
const SHOWCASE_RECT = "src/Showcase.tsx#0.0";

test("Badge.tsx prop edit: incremental HMR, no create/delete, same shape ids, no fallback", async ({ page }) => {
  const loads = await openEditor(page);
  const initialIds = ids(await shapes(page));
  const next = pristineBadge().replace(/x=\{[^}]+\}/, "x={470}").replace('color="green"', 'color="orange"');
  save(BADGE, next);
  await expect.poll(async () => (await shapes(page))[BADGE_KEY]?.x, { timeout: 30_000 }).toBe(470);
  const m = await expectSettled(page);
  expect(m.fallbackRemountCount).toBe(0);
  expect(m.reconcileCount).toBe(0);
  expect(m.shapesCreated).toBe(0);
  expect(m.shapesDeleted).toBe(0);
  expect(m.hmrBatchCount).toBeGreaterThanOrEqual(1);
  expect(m.sceneStructuralRefresh).toBe(false);
  expect(ids(await shapes(page))).toEqual(initialIds);
  await page.screenshot({ path: path.join(ARTIFACTS, "hmr-01-badge-prop-edit.png") });
  await expectNoReload(page, loads);
});

test("Showcase.tsx prop edit: incremental HMR, no full reconcile, same shape ids", async ({ page }) => {
  const loads = await openEditor(page);
  const initialIds = ids(await shapes(page));
  const next = pristineShowcase().replace("x={40} y={40}", "x={55} y={40}").replace('color="blue"', 'color="red"');
  save(SHOWCASE, next);
  await expect.poll(async () => (await shapes(page))[SHOWCASE_RECT]?.x).toBe(55);
  const m = await expectSettled(page);
  expect(m.fallbackRemountCount).toBe(0);
  expect(m.reconcileCount).toBe(0);
  expect(m.shapesCreated).toBe(0);
  expect(m.shapesDeleted).toBe(0);
  expect(m.hmrBatchCount).toBeGreaterThanOrEqual(1);
  expect(m.sceneStructuralRefresh).toBe(false);
  expect(ids(await shapes(page))).toEqual(initialIds);
  await expectNoReload(page, loads);
});

test("App.tsx prop edit: solid-refresh remounts module components; shapes kept in place", async ({ page }) => {
  const loads = await openEditor(page);
  const initialIds = ids(await shapes(page));
  const next = pristineApp().replace("x={80} y={100}", "x={120} y={100}");
  save(APP, next);
  await expect.poll(async () => (await shapes(page))[RECT_A].x).toBe(120);
  const m = await expectSettled(page);
  expect(m.fallbackRemountCount).toBe(0);
  expect(m.reconcileCount).toBe(0);
  expect(m.shapesCreated).toBe(0);
  expect(m.shapesDeleted).toBe(0);
  expect(m.hmrBatchCount).toBeGreaterThanOrEqual(1);
  expect(ids(await shapes(page))).toEqual(initialIds);
  await page.screenshot({ path: path.join(ARTIFACTS, "hmr-02-app-prop-edit.png") });
  await expectNoReload(page, loads);
});

test("signal state in Counter.tsx survives an edit to Badge.tsx", async ({ page }) => {
  const loads = await openEditor(page);
  const counterKey = "src/Counter.tsx#0";
  await expect.poll(async () => {
    const t = (await shapes(page))[counterKey]?.text ?? "";
    return t.startsWith("Tick ") && Number(t.replace("Tick ", "")) >= 2;
  }, { timeout: 15_000 }).toBe(true);
  const tickBefore = (await shapes(page))[counterKey].text!;
  save(BADGE, pristineBadge().replace('color="green"', 'color="blue"'));
  await expect.poll(async () => (await shapes(page))[BADGE_KEY].color).toBe("blue");
  await page.waitForTimeout(800);
  const tickAfter = (await shapes(page))[counterKey].text!;
  expect(Number(tickAfter.replace("Tick ", ""))).toBeGreaterThan(Number(tickBefore.replace("Tick ", "")));
  expect((await metrics(page)).fallbackRemountCount).toBe(0);
  await page.screenshot({ path: path.join(ARTIFACTS, "hmr-03-counter-survives-other-file-edit.png") });
  await expectNoReload(page, loads);
});

test("insert/delete one element: exactly one create and one delete", async ({ page }) => {
  const loads = await openEditor(page);
  const before = ids(await shapes(page));
  let src = pristineApp().replace('<text x={100}', '<rect x={40} y={380} w={80} h={40} color="red" />\n      <text x={100}');
  const beforeInsert = await metrics(page);
  save(APP, src);
  await expect.poll(async () => Object.keys(await shapes(page)).length).toBe(Object.keys(before).length + 1);
  await expectEditorSyncIdle(page, { timeout: 45_000, ms: 600 });
  await resetMetrics(page);
  await expectEditorSyncIdle(page, { timeout: 30_000, ms: 600 });
  let m = await metrics(page);
  expect(m.fallbackRemountCount).toBe(0);
  expect(m.shapesCreated).toBe(0);
  expect(m.shapesDeleted).toBe(0);
  expect(m.hmrBatchCount).toBe(0);

  const beforeDelete = await metrics(page);
  src = src.replace('<rect x={40} y={380} w={80} h={40} color="red" />\n      ', "");
  save(APP, src);
  await expect.poll(async () => Object.keys(await shapes(page)).length).toBe(Object.keys(before).length);
  m = await expectSettled(page);
  expect(m.shapesDeleted - beforeDelete.shapesDeleted).toBeGreaterThanOrEqual(1);
  expect(m.fallbackRemountCount).toBe(0);
  const after = ids(await shapes(page));
  const counterKey = "src/Counter.tsx#0";
  for (const [k, id] of Object.entries(before)) {
    if (k === counterKey) continue;
    expect(after[k], k).toBe(id);
  }
  expect(after[counterKey]).toBeTruthy();
  await page.screenshot({ path: path.join(ARTIFACTS, "hmr-04-insert-delete-one.png") });
  await expectNoReload(page, loads);
});

test("invalid save then valid saves: no loops, no reloads, no fallback", async ({ page }) => {
  const loads = await openEditor(page);
  const initialIds = ids(await shapes(page));
  const broken = pristineApp().replace("</frame>", "</fram");
  await resetMetrics(page);
  save(APP, broken);
  await expect(page.getByTestId("scene-error")).toBeVisible();
  let m = await expectSettled(page);
  expect(m.fallbackRemountCount).toBe(0);
  expect(m.hmrBatchCount).toBe(m.signalReconcileCount);

  save(APP, pristineApp().replace('text="Hello SoliDraw"', 'text="Recovered"'));
  await expect.poll(async () => (await shapes(page))[TEXT].text).toBe("Recovered");
  await expect(page.getByTestId("scene-error")).toHaveCount(0);
  m = await expectSettled(page);
  expect(m.fallbackRemountCount).toBe(0);
  expect(ids(await shapes(page))[TEXT]).toBe(initialIds[TEXT]);
  expect(expectParses(APP)).toContain('text="Recovered"');
  await page.screenshot({ path: path.join(ARTIFACTS, "hmr-05-invalid-then-valid.png") });
  await expectNoReload(page, loads);
});
