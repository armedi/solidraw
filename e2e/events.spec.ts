import { expect, test } from "@playwright/test";
import path from "node:path";
import { registerExampleIsolation } from "./example-isolation.ts";
import {
  ARTIFACTS,
  EVENTS,
  center,
  dragOnCanvas,
  expectCanvasQuiescent,
  expectNoReload,
  ids,
  openEditor,
  read,
  save,
  shapes,
} from "./helpers.ts";

registerExampleIsolation();

const K = (id: string) => `components/Events.tsx#${id}`;

function firstRect(src: string) {
  const start = src.indexOf("<rect");
  return src.slice(start, src.indexOf("/>", start));
}

async function selectedKeys(page: import("@playwright/test").Page) {
  return page.evaluate(() => {
    const ed = (window as any).__solidrawEditor;
    return ed.getSelectedShapes().map((s: any) => s.meta?.solidrawKey).filter(Boolean);
  }) as Promise<string[]>;
}

async function pagePoint(page: import("@playwright/test").Page, screen: { x: number; y: number }) {
  return page.evaluate((p) => (window as any).__solidrawEditor.screenToPage(p), screen) as Promise<{ x: number; y: number }>;
}

test("click updates a signal label in place, selects, and still drags and resizes", async ({ page }) => {
  const loads = await openEditor(page, { pageName: "Events" });
  const key = K("0");
  const before = (await shapes(page))[key];
  expect(before.text).toBe("Clicks 0");
  const at = await center(page, key);
  await page.mouse.click(at.x, at.y);
  await expect.poll(async () => (await shapes(page))[key]?.text, { timeout: 15_000 }).toBe("Clicks 1");
  const afterClick = (await shapes(page))[key];
  expect(afterClick.id).toBe(before.id);
  expect(await selectedKeys(page)).toContain(key);

  const corner = await page.evaluate((k) => {
    const ed = (window as any).__solidrawEditor;
    const s = ed.getCurrentPageShapes().find((shape: any) => shape.meta?.solidrawKey === k);
    const b = ed.getShapePageBounds(s.id);
    return ed.pageToScreen({ x: b.maxX, y: b.maxY });
  }, key);
  await dragOnCanvas(page, corner, { x: corner.x + 50, y: corner.y + 30 });
  await expect.poll(() => firstRect(read(EVENTS)), { timeout: 15_000 }).not.toContain("w={180}");
  expect(read(EVENTS)).toContain("onClick={() => setClicks((c) => c + 1)}");
  expect((await shapes(page))[key].id).toBe(before.id);

  const moved = await center(page, key);
  await dragOnCanvas(page, moved, { x: moved.x + 60, y: moved.y + 28 });
  await expectCanvasQuiescent(page);
  await expect.poll(() => firstRect(read(EVENTS)), { timeout: 15_000 }).not.toContain("x={40}");
  const source = read(EVENTS);
  expect(source).toContain("onClick={() => setClicks((c) => c + 1)}");
  expect(source).toContain('on:click={() => setColon((c) => c + 1)}');
  expect(source).toContain("onclick={() => setLower((c) => c + 1)}");
  expect((await shapes(page))[key].id).toBe(before.id);
  expect(await selectedKeys(page)).toContain(key);
  await page.screenshot({ path: path.join(ARTIFACTS, "events-01-click-drag.png"), fullPage: true });
  await expectNoReload(page, loads);
});

test("pointer enter and leave update the hover label", async ({ page }) => {
  await openEditor(page, { pageName: "Events" });
  const key = K("4");
  const id = (await shapes(page))[key].id;
  expect((await shapes(page))[key].text).toBe("out");
  const at = await center(page, key);
  await page.mouse.move(at.x, at.y);
  await expect.poll(async () => (await shapes(page))[key]?.text, { timeout: 15_000 }).toBe("in");
  expect((await shapes(page))[key].color).toBe("orange");
  const away = await page.evaluate(() => (window as any).__solidrawEditor.pageToScreen({ x: 500, y: 500 }));
  await page.mouse.move(away.x, away.y);
  await expect.poll(async () => (await shapes(page))[key]?.text, { timeout: 15_000 }).toBe("out");
  expect((await shapes(page))[key].id).toBe(id);
  await page.screenshot({ path: path.join(ARTIFACTS, "events-02-hover.png"), fullPage: true });
});

test("drag events report page positions and do not also click", async ({ page }) => {
  await openEditor(page, { pageName: "Events" });
  const dragKey = K("13");
  const labelKey = K("14");
  const from = await center(page, dragKey);
  const to = { x: from.x + 70, y: from.y + 36 };
  const fromPage = await pagePoint(page, from);
  const toPage = await pagePoint(page, to);
  await dragOnCanvas(page, from, to);
  await expect.poll(async () => (await shapes(page))[labelKey]?.text ?? "", { timeout: 15_000 }).toMatch(/^drag [1-9]\d* /);
  const text = (await shapes(page))[labelKey].text!;
  const match = text.match(/^drag (\d+) ([\d.-]+),([\d.-]+) ([\d.-]+),([\d.-]+)$/);
  expect(match, text).toBeTruthy();
  const moves = Number(match![1]);
  const start = { x: Number(match![2]), y: Number(match![3]) };
  const end = { x: Number(match![4]), y: Number(match![5]) };
  expect(moves).toBeGreaterThan(0);
  expect(Math.hypot(start.x - fromPage.x, start.y - fromPage.y)).toBeLessThan(80);
  expect(Math.hypot(end.x - toPage.x, end.y - toPage.y)).toBeLessThan(12);
  expect(Math.hypot(end.x - start.x, end.y - start.y)).toBeGreaterThan(20);
  expect((await shapes(page))[dragKey].text).toBe("Drag");
  await page.screenshot({ path: path.join(ARTIFACTS, "events-03-drag.png"), fullPage: true });
});

test("bubbling, stopPropagation, preventDefault, and topmost hit", async ({ page }) => {
  await openEditor(page, { pageName: "Events" });
  const bubble = K("5.0");
  await page.mouse.click((await center(page, bubble)).x, (await center(page, bubble)).y);
  await expect.poll(async () => (await shapes(page))[bubble]?.text).toBe("Bubble 1/1");

  const stopped = K("6.0");
  await page.mouse.click((await center(page, stopped)).x, (await center(page, stopped)).y);
  await expect.poll(async () => (await shapes(page))[stopped]?.text).toBe("Stop 1/0");

  const grouped = K("7.0");
  await page.mouse.click((await center(page, grouped)).x, (await center(page, grouped)).y);
  await expect.poll(async () => (await shapes(page))[grouped]?.text).toBe("Group 1/1");

  const blocked = K("8");
  const blockedId = (await shapes(page))[blocked].id;
  await page.mouse.click((await center(page, blocked)).x, (await center(page, blocked)).y);
  await expect.poll(async () => selectedKeys(page)).not.toContain(blocked);
  expect((await shapes(page))[blocked].id).toBe(blockedId);

  const back = K("11");
  const top = K("12");
  const backBefore = (await shapes(page))[back].text;
  await page.mouse.click((await center(page, top)).x, (await center(page, top)).y);
  await expect.poll(async () => (await shapes(page))[top]?.text).toBe("Top 1");
  expect((await shapes(page))[back].text).toBe(backBefore);

  const backCorner = await page.evaluate((k) => {
    const ed = (window as any).__solidrawEditor;
    const s = ed.getCurrentPageShapes().find((shape: any) => shape.meta?.solidrawKey === k);
    const b = ed.getShapePageBounds(s.id);
    return ed.pageToScreen({ x: b.x + 12, y: b.y + 12 });
  }, back);
  await page.mouse.click(backCorner.x, backCorner.y);
  await expect.poll(async () => (await shapes(page))[back]?.text).toBe("Back 1");
  expect((await shapes(page))[top].text).toBe("Top 1");
});

test("on:click, lowercase onclick, and the array form", async ({ page }) => {
  await openEditor(page, { pageName: "Events" });
  const colon = K("1");
  const array = K("2");
  const lower = K("3");
  await page.mouse.click((await center(page, colon)).x, (await center(page, colon)).y);
  await page.mouse.click((await center(page, array)).x, (await center(page, array)).y);
  await page.mouse.click((await center(page, lower)).x, (await center(page, lower)).y);
  await expect.poll(async () => (await shapes(page))[colon]?.text).toBe("Colon 1");
  await expect.poll(async () => (await shapes(page))[array]?.text).toBe("Array 5");
  await expect.poll(async () => (await shapes(page))[lower]?.text).toBe("Lower 1");
  const id = (await shapes(page))[array].id;
  expect(ids(await shapes(page))[array]).toBe(id);
});

test("double-click fires onDblClick", async ({ page }) => {
  await openEditor(page, { pageName: "Events" });
  const dbl = K("9");
  const label = K("10");
  const at = await center(page, dbl);
  await page.mouse.dblclick(at.x, at.y);
  await expect.poll(async () => (await shapes(page))[label]?.text, { timeout: 15_000 }).toBe("Dbl 1");
  await page.keyboard.press("Escape");
});

function mermaidTag(src: string) {
  const start = src.indexOf("<mermaid");
  return src.slice(start, src.indexOf("</mermaid>", start));
}

test("mermaid handlers fire on the diagram and survive a move", async ({ page }) => {
  await openEditor(page, { pageName: "Events" });
  const groupKey = K("15");
  const labelKey = K("16");
  await expect
    .poll(async () => (await shapes(page))[groupKey]?.type, { timeout: 20_000 })
    .toBe("solidraw-mermaid");
  const rendered = await shapes(page);
  const id = rendered[groupKey].id;
  await expect(page.locator(`[data-mermaid-shape-id="${id}"] svg`)).toBeVisible();
  const at = await center(page, groupKey);
  await page.mouse.move(at.x, at.y);
  await expect.poll(async () => (await shapes(page))[labelKey]?.text ?? "", { timeout: 15_000 }).toContain("in");
  await page.mouse.click(at.x, at.y);
  await expect.poll(async () => (await shapes(page))[labelKey]?.text ?? "", { timeout: 15_000 }).toContain("Diagram 1");
  const label = (await shapes(page))[labelKey].text!;
  expect(label).toContain(`${groupKey}|${groupKey}`);
  const away = await page.evaluate(() => (window as any).__solidrawEditor.pageToScreen({ x: 500, y: 500 }));
  await page.mouse.move(away.x, away.y);
  await expect.poll(async () => (await shapes(page))[labelKey]?.text ?? "").toContain("out");

  const from = await center(page, groupKey);
  await dragOnCanvas(page, from, { x: from.x + 80, y: from.y + 40 });
  await expect.poll(() => mermaidTag(read(EVENTS)), { timeout: 20_000 }).not.toContain("x={40}");
  const tag = mermaidTag(read(EVENTS));
  expect(tag).toContain("onClick={(e) => {");
  expect(tag).toContain("onPointerEnter={() => setDiagramHover(true)}");
  expect(tag).toContain("onPointerLeave={() => setDiagramHover(false)}");
  expect((await shapes(page))[groupKey].id).toBe(id);
  // The move's HMR re-mounts Events (solid-refresh is not granular), which
  // resets its signals. Click after that update has landed, not in a race
  // with it, and expect exactly one more click on the moved diagram.
  await expectCanvasQuiescent(page);
  const clicksBefore = Number(((await shapes(page))[labelKey]?.text ?? "").match(/^Diagram (\d+)/)![1]);
  const after = await center(page, groupKey);
  await page.mouse.click(after.x, after.y);
  await expect
    .poll(async () => (await shapes(page))[labelKey]?.text ?? "")
    .toContain(`Diagram ${clicksBefore + 1} in ${groupKey}|${groupKey}`);
  await page.screenshot({ path: path.join(ARTIFACTS, "events-05-mermaid.png"), fullPage: true });
});

test("HMR rebinds a handler without changing the shape id", async ({ page }) => {
  const loads = await openEditor(page, { pageName: "Events" });
  const key = K("0");
  const id = (await shapes(page))[key].id;
  await page.mouse.click((await center(page, key)).x, (await center(page, key)).y);
  await expect.poll(async () => (await shapes(page))[key]?.text).toBe("Clicks 1");
  save(EVENTS, read(EVENTS).replace("onClick={() => setClicks((c) => c + 1)}", "onClick={() => setClicks((c) => c + 10)}"));
  await expect.poll(async () => (await shapes(page))[key]?.text, { timeout: 30_000 }).toBe("Clicks 0");
  expect((await shapes(page))[key].id).toBe(id);
  await page.mouse.click((await center(page, key)).x, (await center(page, key)).y);
  await expect.poll(async () => (await shapes(page))[key]?.text, { timeout: 15_000 }).toBe("Clicks 10");
  expect((await shapes(page))[key].id).toBe(id);
  expect(read(EVENTS)).toContain("onClick={() => setClicks((c) => c + 10)}");
  await page.screenshot({ path: path.join(ARTIFACTS, "events-04-hmr.png"), fullPage: true });
  await expectNoReload(page, loads);
});
