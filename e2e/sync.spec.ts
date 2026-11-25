import { expect, test } from "@playwright/test";
import path from "node:path";
import { pristineApp, pristineBadge, registerExampleIsolation } from "./example-isolation.ts";
import {
  APP, ARTIFACTS, BADGE, center, expectCanvasQuiescent, expectEditorSyncIdle, expectNoReload, expectParses, expectSettled, focusTldrawApplication, ids, metrics, openEditor, read, reloadEditor, resetMetrics, save, shapes,
} from "./helpers.ts";

registerExampleIsolation();

const RECT_A = "pages/canvas.tsx#0.0";
const TEXT = "pages/canvas.tsx#0.2";
const RECT_B = "pages/canvas.tsx#0.1";
const BADGE_KEY = "components/Badge.tsx#0";

test("sequential on-disk edits (with an invalid intermediate save) reconcile in place, once per save", async ({ page }) => {
  const loads = await openEditor(page);
  const before = await shapes(page);
  const initialIds = ids(before);
  for (const k of [RECT_A, RECT_B, TEXT, BADGE_KEY, "pages/canvas.tsx#0", "components/Counter.tsx#0"]) {
    expect(initialIds[k], k).toBeTruthy();
  }
  await page.screenshot({ path: path.join(ARTIFACTS, "ui-01-default-ui-canvas.png") });

  // Edit 1: move a rect.
  let src = pristineApp().replace("x={80} y={100}", "x={150} y={100}");
  save(APP, src);
  await expect.poll(async () => (await shapes(page))[RECT_A].x).toBe(150);
  let m = await expectSettled(page);
  expect(m.hmrBatchCount).toBeGreaterThanOrEqual(1);
  expect(m.fallbackRemountCount).toBe(0);
  expect(m.sceneChangeEvents).toBe(1);
  expect(ids(await shapes(page))).toEqual(initialIds);
  expect(expectParses(APP)).toBe(src);
  await page.screenshot({ path: path.join(ARTIFACTS, "ui-02-after-disk-edit.png") });

  // Edit 2: resize it.
  src = src.replace("w={200} h={110}", "w={260} h={110}");
  save(APP, src);
  await expect.poll(async () => (await shapes(page))[RECT_A].w).toBe(260);
  m = await expectSettled(page);
  expect(m.hmrBatchCount).toBeGreaterThanOrEqual(2);
  expect(m.sceneChangeEvents).toBe(2);
  expect(ids(await shapes(page))).toEqual(initialIds);

  // Edit 3: invalid intermediate state (unclosed tag) — canvas keeps last good state, no reconcile.
  const broken = src.replace("</frame>", "</fram");
  save(APP, broken);
  await expect(page.getByTestId("scene-error")).toBeVisible();
  m = await expectSettled(page);
  expect(m.hmrBatchCount).toBeGreaterThanOrEqual(2);
  expect(m.sceneErrors).toBeGreaterThanOrEqual(1);
  expect(read(APP)).toBe(broken); // SoliDraw never "fixes" or rewrites the user's file
  expect((await shapes(page))[RECT_A].w).toBe(260);
  expect(ids(await shapes(page))).toEqual(initialIds);
  await page.screenshot({ path: path.join(ARTIFACTS, "ui-03-invalid-intermediate-save.png") });

  // Edit 4: valid again, with a text change.
  src = src.replace('text="Hello SoliDraw"', 'text="Edited on disk"');
  save(APP, src);
  await expect.poll(async () => (await shapes(page))[TEXT].text).toBe("Edited on disk");
  await expect(page.getByTestId("scene-error")).toHaveCount(0);
  m = await expectSettled(page);
  expect(m.hmrBatchCount).toBeGreaterThanOrEqual(3);
  expect(m.shapesCreated).toBe(0);
  expect(m.shapesDeleted).toBe(0);
  expect(ids(await shapes(page))).toEqual(initialIds);
  expect(expectParses(APP)).toBe(src);

  // Edit 5: add an element — only the new node is created; existing ids are kept.
  const beforeInsert = await metrics(page);
  src = src.replace('<text x={100}', '<rect x={40} y={380} w={80} h={40} color="red" />\n      <text x={100}');
  save(APP, src);
  await expect.poll(async () => Object.keys(await shapes(page)).length).toBe(Object.keys(initialIds).length + 1);
  m = await expectSettled(page);
  expect(m.shapesCreated - beforeInsert.shapesCreated).toBeGreaterThanOrEqual(1);
  const after = ids(await shapes(page));
  // The text was renumbered 0.2 → 0.3 by the insert, but keeps its tldraw shape id.
  expect(after["pages/canvas.tsx#0.3"]).toBe(initialIds[TEXT]);
  expect(after["pages/canvas.tsx#0"]).toBe(initialIds["pages/canvas.tsx#0"]);
  expect(after[RECT_A]).toBe(initialIds[RECT_A]);
  expect(after[BADGE_KEY]).toBe(initialIds[BADGE_KEY]);
  await page.screenshot({ path: path.join(ARTIFACTS, "ui-04-after-sequential-edits.png") });

  // Edit 6: remove the element on disk — one source-driven delete, other ids kept.
  const beforeDelete = await metrics(page);
  src = src.replace('<rect x={40} y={380} w={80} h={40} color="red" />\n      ', "");
  save(APP, src);
  await expect.poll(async () => Object.keys(await shapes(page)).length).toBe(Object.keys(initialIds).length);
  m = await expectSettled(page);
  expect(m.shapesDeleted - beforeDelete.shapesDeleted).toBeGreaterThanOrEqual(1);
  expect(m.fallbackRemountCount).toBe(0);
  const afterDelete = ids(await shapes(page));
  expect(afterDelete[RECT_A]).toBe(initialIds[RECT_A]);
  expect(afterDelete[BADGE_KEY]).toBe(initialIds[BADGE_KEY]);

  await expectNoReload(page, loads);
});

test("editing an imported child component file updates the canvas in place", async ({ page }) => {
  const loads = await openEditor(page);
  const initialIds = ids(await shapes(page));
  // Counter's signal state lives in a different module; an edit to Badge.tsx
  // must not remount it and reset the running interval.
  const counterKey = "components/Counter.tsx#0";
  await expect.poll(async () => {
    const t = (await shapes(page))[counterKey]?.text ?? "";
    return t.startsWith("Tick ") && Number(t.replace("Tick ", "")) >= 2;
  }, { timeout: 30_000 }).toBe(true);
  const tickBefore = (await shapes(page))[counterKey].text!;
  const next = pristineBadge().replace(/x=\{[^}]+\}/, "x={470}").replace('color="green"', 'color="orange"');
  save(BADGE, next);
  await expect.poll(async () => (await shapes(page))[BADGE_KEY].x).toBe(470);
  expect((await shapes(page))[BADGE_KEY].color).toBe("orange");
  await page.waitForTimeout(800);
  const tickAfter = (await shapes(page))[counterKey].text!;
  expect(Number(tickAfter.replace("Tick ", ""))).toBeGreaterThan(Number(tickBefore.replace("Tick ", "")));
  const m = await expectSettled(page);
  expect(m.hmrBatchCount).toBeGreaterThanOrEqual(1);
  expect(m.fallbackRemountCount).toBe(0);
  expect(m.sceneChangeEvents).toBe(1);
  expect(ids(await shapes(page))).toEqual(initialIds);
  expect(read(APP)).toBe(pristineApp());
  await page.screenshot({ path: path.join(ARTIFACTS, "ui-05-child-component-edit.png") });
  await expectNoReload(page, loads);
});

test("a real mouse drag on the canvas rewrites x/y in the source", async ({ page }) => {
  const loads = await openEditor(page);
  const before = await shapes(page);
  const c = await center(page, RECT_A);
  const zoom = await page.evaluate(() => (window as any).__solidrawEditor.getZoomLevel());
  const dx = 120, dy = 60;
  await drag(page, c, { x: c.x + dx, y: c.y + dy });

  await expect.poll(() => read(APP), { timeout: 10_000 }).not.toBe(pristineApp());
  const src = expectParses(APP);
  const m = src.match(/<rect x=\{([\d.]+)\} y=\{([\d.]+)\} w=\{200\}/);
  expect(m, src).not.toBeNull();
  expect(Math.abs(Number(m![1]) - (80 + dx / zoom))).toBeLessThan(2);
  expect(Math.abs(Number(m![2]) - (100 + dy / zoom))).toBeLessThan(2);
  // Only that element's x/y bytes changed.
  expect(src.replace(/<rect x=\{[\d.]+\} y=\{[\d.]+\} w=\{200\}/, "<rect x={80} y={100} w={200}")).toBe(pristineApp());
  const settled = await expectSettled(page);
  expect(settled.hmrBatchCount).toBeGreaterThanOrEqual(1);
  expect((await shapes(page))[RECT_A].id).toBe(before[RECT_A].id);
  await page.screenshot({ path: path.join(ARTIFACTS, "ui-06-after-mouse-drag.png") });
  await expectNoReload(page, loads);
});

test("resizing with the default selection handle rewrites w/h", async ({ page }) => {
  const loads = await openEditor(page);
  await expect.poll(async () => (await shapes(page))[RECT_A], { timeout: 30_000 }).toBeTruthy();
  const w0 = Number(read(APP).match(/<rect x=\{80\} y=\{100\} w=\{([\d.]+)\}/)?.[1] ?? 200);
  const h0 = Number(read(APP).match(/<rect x=\{80\} y=\{100\} w=\{[\d.]+\} h=\{([\d.]+)\}/)?.[1] ?? 110);
  const c = await center(page, RECT_A);
  await focusTldrawApplication(page, c);
  const corner = await page.evaluate((key) => {
    const ed = (window as any).__solidrawEditor;
    const s = ed.getCurrentPageShapes().find((s: any) => s.meta?.solidrawKey === key);
    const b = ed.getShapePageBounds(s.id);
    return ed.pageToScreen({ x: b.maxX, y: b.maxY });
  }, RECT_A);
  await drag(page, corner, { x: corner.x + 120, y: corner.y + 60 });
  await expect.poll(() => read(APP), { timeout: 30_000 }).not.toBe(pristineApp());
  await expectCanvasQuiescent(page, 30_000);
  await expect
    .poll(() => {
      const m = read(APP).match(/<rect x=\{[\d.]+\} y=\{[\d.]+\} w=\{([\d.]+)\} h=\{([\d.]+)\}[^/]*color="blue"/);
      return m ? Number(m[1]) : 0;
    }, { timeout: 30_000 })
    .toBeGreaterThan(w0 + 12);
  await expect
    .poll(() => {
      const m = read(APP).match(/<rect x=\{[\d.]+\} y=\{[\d.]+\} w=\{([\d.]+)\} h=\{([\d.]+)\}[^/]*color="blue"/);
      return m ? Number(m[2]) : 0;
    }, { timeout: 30_000 })
    .toBeGreaterThan(h0 + 8);
  expectParses(APP);
  expect((await expectSettled(page)).hmrBatchCount).toBeGreaterThanOrEqual(1);
  await expectNoReload(page, loads);
});

test("the default style panel (color, fill, dash) rewrites the source", async ({ page }) => {
  const loads = await openEditor(page);
  const before = await shapes(page);
  const c = await center(page, RECT_A);
  await page.mouse.click(c.x, c.y);
  await expect(page.getByTestId("style.panel")).toBeVisible();

  await page.getByTestId("style.color.red").click();
  await expect.poll(() => read(APP), { timeout: 10_000 }).toContain('color="red"');
  expect(expectParses(APP)).toBe(pristineApp().replace('color="blue"', 'color="red"'));
  await expect.poll(async () => (await shapes(page))[RECT_A].color).toBe("red");
  expect((await expectSettled(page)).hmrBatchCount).toBeGreaterThanOrEqual(1);

  await page.getByTestId("style.fill.solid").click();
  await expect.poll(() => read(APP), { timeout: 10_000 }).toContain('fill="solid"');
  await page.getByTestId("style.dash.dashed").click();
  await expect.poll(() => read(APP), { timeout: 10_000 }).toContain('dash="dashed"');
  const src = expectParses(APP);
  expect(src).toContain('<rect x={80} y={100} w={200} h={110} color="red" fill="solid" dash="dashed" />');
  const m = await expectSettled(page);
  expect(m.hmrBatchCount).toBeGreaterThanOrEqual(3);
  expect(m.shapesCreated).toBe(0);
  const after = await shapes(page);
  expect(after[RECT_A].id).toBe(before[RECT_A].id);
  // Selection survives the code → canvas reconciles.
  expect(await page.evaluate(() => (window as any).__solidrawEditor.getSelectedShapeIds())).toEqual([before[RECT_A].id]);
  await page.screenshot({ path: path.join(ARTIFACTS, "ui-07-after-style-panel.png") });
  await expectNoReload(page, loads);
});

test("editing text on the canvas rewrites the text prop", async ({ page }) => {
  const loads = await openEditor(page);
  await page.evaluate((key) => {
    const ed = (window as any).__solidrawEditor;
    const s = ed.getCurrentPageShapes().find((s: any) => s.meta?.solidrawKey === key);
    ed.select(s.id);
  }, TEXT);
  const c = await center(page, TEXT);
  await page.mouse.dblclick(c.x, c.y);
  await expect.poll(() => page.evaluate(() => !!(window as any).__solidrawEditor.getEditingShapeId())).toBe(true);
  await page.keyboard.press("ControlOrMeta+a");
  await page.keyboard.type("Typed on canvas", { delay: 20 });
  await page.waitForTimeout(400);
  expect(read(APP)).toBe(pristineApp()); // nothing is written while still editing
  await page.keyboard.press("Escape");
  await expect.poll(() => read(APP), { timeout: 10_000 }).toContain('text="Typed on canvas"');
  expect(expectParses(APP)).toContain('text="Typed on canvas"');
  expect(expectParses(APP)).not.toContain('text="Hello SoliDraw"');
  expect((await expectSettled(page)).hmrBatchCount).toBeGreaterThanOrEqual(1);
  await expectNoReload(page, loads);
});

test("deleting a shape right after HMR still removes JSX and survives reload", async ({ page }) => {
  const loads = await openEditor(page);
  const before = await shapes(page);
  save(APP, pristineApp().replace("x={80} y={100}", "x={88} y={100}"));
  await expect.poll(async () => (await shapes(page))[RECT_A].x).toBe(88);
  const c = await center(page, TEXT);
  await page.mouse.click(c.x, c.y);
  await page.keyboard.press("Delete");
  await expect.poll(() => read(APP), { timeout: 10_000 }).not.toContain('text="Hello SoliDraw"');
  const m = await expectSettled(page);
  expect(m.hmrBatchCount).toBeGreaterThanOrEqual(1);
  expect(m.fallbackRemountCount).toBe(0);
  // Only that element left; its siblings keep their ids.
  const after = await shapes(page);
  expect(Object.keys(after).length).toBe(Object.keys(before).length - 1);
  expect(after[TEXT]).toBeUndefined();
  expect(after[RECT_A].id).toBe(before[RECT_A].id);
  expect(after["pages/canvas.tsx#0.1"].id).toBe(before[RECT_B].id);
  await expectNoReload(page, loads);
  await reloadEditor(page);
  expect(read(APP)).not.toContain('text="Hello SoliDraw"');
  expect(expectParses(APP)).not.toContain('text="Hello SoliDraw"');
});

test("z-order via the default context menu and shortcut reorders JSX siblings", async ({ page }) => {
  const loads = await openEditor(page);
  const before = await shapes(page);
  // The three literal layout children of the frame in App.tsx, by their original shape id.
  const lines: Record<string, string> = {
    [before[RECT_A].id]: '<rect x={80} y={100} w={200} h={110} color="blue" fill="semi" />',
    [before[RECT_B].id]: "<rect x={360} y={180} w={160} h={120} />",
    [before[TEXT].id]: '<text x={100} y={280} text="Hello SoliDraw" />',
  };
  const canvasOrder = () => page.evaluate((ids) => {
    const ed = (window as any).__solidrawEditor;
    return ids.map((id: string) => ed.getShape(id)).sort((a: any, b: any) => (a.index < b.index ? -1 : 1)).map((s: any) => s.id);
  }, Object.keys(lines)) as Promise<string[]>;
  const sourceFor = (order: string[]) => {
    const original = Object.values(lines);
    let out = pristineApp();
    original.forEach((l, i) => (out = out.replace(l, `@@${i}`)));
    order.forEach((id, i) => (out = out.replace(`@@${i}`, lines[id])));
    return out;
  };
  expect(read(APP)).toBe(sourceFor(await canvasOrder()));

  const c = await center(page, RECT_A);
  await page.mouse.click(c.x, c.y);
  await page.mouse.click(c.x, c.y, { button: "right" });
  await page.getByTestId("context-menu-sub.reorder-button").click();
  await page.getByTestId("context-menu.bring-to-front").click();
  await expect.poll(() => read(APP), { timeout: 10_000 }).not.toBe(pristineApp());
  let order = await canvasOrder();
  expect(order[0]).not.toBe(before[RECT_A].id);
  expect(expectParses(APP)).toBe(sourceFor(order));
  await expectCanvasQuiescent(page, 30_000);
  await expectEditorSyncIdle(page, { timeout: 45_000, ms: 600 });
  await resetMetrics(page);
  await expectEditorSyncIdle(page, { timeout: 30_000, ms: 600 });
  let m = await metrics(page);
  expect(m.fallbackRemountCount).toBe(0);
  expect(m.shapesCreated).toBe(0);
  expect(m.shapesDeleted).toBe(0);
  expect(await canvasOrder()).toEqual(order); // reconcile keeps the order and every shape id
  expect(await page.evaluate(() => (window as any).__solidrawEditor.getSelectedShapeIds())).toEqual([before[RECT_A].id]);

  // tldraw's "send to back" shortcut (`[`) restores the source order.
  await page.keyboard.press("Escape");
  await page.mouse.click(c.x, c.y);
  await page.evaluate(() => {
    (window as any).__solidrawEditor.focus();
  });
  await page.getByRole("application", { name: "tldraw" }).press("[");
  await expect.poll(() => read(APP), { timeout: 10_000 }).toBe(pristineApp());
  order = await canvasOrder();
  expect(order[0]).toBe(before[RECT_A].id);
  m = await expectSettled(page);
  expect(m.hmrBatchCount).toBeGreaterThanOrEqual(2);
  expect(ids(await shapes(page))[RECT_A]).toBe(before[RECT_A].id);
  await expectNoReload(page, loads);
});

test("default toolbar tools create shapes that become JSX elements", async ({ page }) => {
  const loads = await openEditor(page);
  const before = await shapes(page);
  const [a, b, t] = await page.evaluate(() => {
    const ed = (window as any).__solidrawEditor;
    return [ed.pageToScreen({ x: 120, y: 360 }), ed.pageToScreen({ x: 220, y: 430 }), ed.pageToScreen({ x: 300, y: 400 })];
  });
  await page.getByTestId("tools.rectangle").click();
  await drag(page, a, b);
  await expect.poll(() => read(APP), { timeout: 10_000 })
    .toMatch(/<rect[\s\S]*?\/>\s*\n\s*<\/frame>/);
  expect(expectParses(APP)).not.toContain("data-solidraw");
  await expect.poll(async () => Object.keys(await shapes(page)).length).toBe(Object.keys(before).length + 1);
  let m = await expectSettled(page);
  expect(m.hmrBatchCount).toBeGreaterThanOrEqual(1);
  expect(m.fallbackRemountCount).toBe(0);
  const unmanaged = () => page.evaluate(() =>
    (window as any).__solidrawEditor.getCurrentPageShapes().filter((s: any) => !s.meta?.solidrawKey).length);
  expect(await unmanaged()).toBe(0); // provisional tldraw shape replaced by the JSX-rendered one
  const afterRect = await shapes(page);
  const newRectKey = Object.keys(afterRect).find((k) => k.match(/^pages\/canvas\.tsx#0\.\d+$/) && before[k] === undefined && afterRect[k]?.type === "geo");
  expect(newRectKey).toBeTruthy();
  const created = afterRect[newRectKey!]!;
  expect(await page.evaluate(() => (window as any).__solidrawEditor.getSelectedShapeIds())).toEqual([created.id]);

  await page.getByTestId("tools.text").click();
  await page.mouse.click(t.x, t.y);
  await expect.poll(() => page.evaluate(() => !!(window as any).__solidrawEditor.getEditingShapeId())).toBe(true);
  // tldraw 5's rich text editor mounts TipTap and focuses it on a timer after
  // creation, so the plain-textarea auto-focus is not enough: type only once
  // the ProseMirror element itself holds focus, or the keys go to the canvas.
  const labelFocused = () => page.evaluate(() => !!document.activeElement?.classList.contains("ProseMirror"));
  if (!await labelFocused()) await page.locator('[data-testid="rich-text-area"] [contenteditable="true"]').first().click();
  await expect.poll(labelFocused).toBe(true);
  await page.keyboard.type("New label", { delay: 20 });
  // The keystrokes must reach the editing shape before Escape commits it: an
  // empty text shape is dropped on write-back, which would look like a
  // canvas→source failure.
  await expect.poll(() => page.evaluate(() => {
    const ed = (window as any).__solidrawEditor;
    const shape = ed.getShape(ed.getEditingShapeId() as any) as any;
    return JSON.stringify(shape?.props?.richText ?? "").includes("New label");
  })).toBe(true);
  await page.keyboard.press("Escape");
  await expect.poll(() => read(APP), { timeout: 10_000 }).toMatch(/<text[\s\S]*?text="New label"[\s\S]*?\/>\s*\n\s*<\/frame>/);
  expectParses(APP);
  await expect.poll(async () => {
    const all = await shapes(page);
    return Object.values(all).some((s) => s.text === "New label");
  }).toBe(true);
  m = await expectSettled(page);
  expect(m.hmrBatchCount).toBeGreaterThanOrEqual(2);
  expect(await unmanaged()).toBe(0);

  // Other create tools map their own tldraw type to a JSX tag. Draw them inside
  // the Canvas frame (0..640 × 0..480) so they belong to this page. Use the
  // editor's tool API so the tool is deterministically active.
  await page.evaluate(() => { (window as any).__solidrawEditor.setCurrentTool("note"); });
  const noteAt = await page.evaluate(() => (window as any).__solidrawEditor.pageToScreen({ x: 520, y: 120 }));
  await page.mouse.click(noteAt.x, noteAt.y);
  // The note tool opens the text editor on the new note; Escape commits it.
  await page.waitForTimeout(300);
  await page.keyboard.press("Escape");
  await expect.poll(() => read(APP), { timeout: 20_000 }).toMatch(/<note /);

  await page.evaluate(() => { (window as any).__solidrawEditor.setCurrentTool("draw"); });
  const [drawFrom, drawTo] = await page.evaluate(() => {
    const ed = (window as any).__solidrawEditor;
    return [ed.pageToScreen({ x: 470, y: 420 }), ed.pageToScreen({ x: 560, y: 455 })];
  });
  await drag(page, drawFrom, drawTo);
  await expect.poll(() => read(APP), { timeout: 20_000 }).toMatch(/<draw\b/);
  expect(read(APP)).toContain("segments=");
  // The draw's provisional tldraw shape is replaced by the JSX-rendered one.
  await expect.poll(unmanaged, { timeout: 20_000 }).toBe(0);

  await page.screenshot({ path: path.join(ARTIFACTS, "ui-08-after-toolbar-create.png") });
  await expectNoReload(page, loads);
});

async function drag(page: import("@playwright/test").Page, from: { x: number; y: number }, to: { x: number; y: number }) {
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  for (let i = 1; i <= 12; i++) await page.mouse.move(from.x + ((to.x - from.x) * i) / 12, from.y + ((to.y - from.y) * i) / 12);
  await page.mouse.up();
}

test("rotating with the default rotate handle rewrites rotation (and x/y) in the source", async ({ page }) => {
  const loads = await openEditor(page);
  const before = await shapes(page);
  const c = await center(page, RECT_A);
  await page.mouse.click(c.x, c.y);
  const corner = await page.evaluate((key) => {
    const ed = (window as any).__solidrawEditor;
    const s = ed.getCurrentPageShapes().find((s: any) => s.meta?.solidrawKey === key);
    const b = ed.getShapePageBounds(s.id);
    return ed.pageToScreen({ x: b.maxX, y: b.minY });
  }, RECT_A);
  // Just outside the top-right corner is tldraw's rotate handle; sweep it ~30° clockwise.
  const start = { x: corner.x + 8, y: corner.y - 8 };
  const r = Math.hypot(start.x - c.x, start.y - c.y);
  const a0 = Math.atan2(start.y - c.y, start.x - c.x);
  await page.mouse.move(start.x, start.y);
  await page.mouse.down();
  for (let i = 1; i <= 12; i++) {
    const a = a0 + ((Math.PI / 6) * i) / 12;
    await page.mouse.move(c.x + r * Math.cos(a), c.y + r * Math.sin(a));
  }
  await page.mouse.up();
  await expect.poll(() => read(APP), { timeout: 10_000 }).toMatch(/rotation=\{/);
  const src = expectParses(APP);
  const m = src.match(/<rect x=\{(-?[\d.]+)\} y=\{(-?[\d.]+)\} w=\{200\} h=\{110\} color="blue" fill="semi" rotation=\{(-?\d+\.?\d*)\} \/>/);
  expect(m, src).not.toBeNull();
  expect(Math.abs(Number(m![3]))).toBeGreaterThan(10);
  expect((await expectSettled(page)).hmrBatchCount).toBeGreaterThanOrEqual(1);
  const after = await shapes(page);
  expect(after[RECT_A].id).toBe(before[RECT_A].id);
  expect(after[RECT_A].x).toBeCloseTo(Number(m![1]), 1);
  await page.screenshot({ path: path.join(ARTIFACTS, "ui-10-after-rotate.png") });
  await expectNoReload(page, loads);
});
