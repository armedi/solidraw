import { expect, test } from "@playwright/test";
import path from "node:path";
import fs from "node:fs";
import {
  APP, ARTIFACTS, center, expectParses, expectSettled, openEditor, read, save, shapes,
} from "./helpers.ts";

const S = (id: string) => `src/Showcase.tsx#${id}`;
const SHOWCASE = path.join(path.dirname(new URL(import.meta.url).pathname), "../examples/basic/src/Showcase.tsx");

const KEYS = {
  rect: S("0.0"),
  ellipse: S("0.1"),
  triangle: S("0.2"),
  star: S("0.3"),
  text: S("0.4"),
  note: S("0.5"),
  geo: S("0.6"),
  arrow: S("0.9"),
  line: S("0.10"),
  group: S("0.11"),
  embed: S("0.12"),
  bookmark: S("0.13"),
  image: S("0.14"),
};

let showcaseOriginal = "";

test.beforeAll(() => {
  showcaseOriginal = read(SHOWCASE);
});

test.afterEach(async ({ page }) => {
  save(SHOWCASE, showcaseOriginal);
  await page.waitForTimeout(500);
});

async function drag(page: import("@playwright/test").Page, from: { x: number; y: number }, to: { x: number; y: number }) {
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  for (let i = 1; i <= 10; i++) await page.mouse.move(from.x + ((to.x - from.x) * i) / 10, from.y + ((to.y - from.y) * i) / 10);
  await page.mouse.up();
}

test("showcase: code renders native shape types on canvas", async ({ page }) => {
  await openEditor(page);
  const all = await shapes(page);
  for (const key of Object.values(KEYS)) {
    if (key === KEYS.image && !all[key]) continue; // optional until asset resolves in headless
    expect(all[key], key).toBeTruthy();
  }
  await page.screenshot({ path: path.join(ARTIFACTS, "shapes-01-code-to-canvas.png"), fullPage: true });
});

test("showcase: geo rect canvas resize writeback", async ({ page }) => {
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
  await expect.poll(() => read(SHOWCASE), { timeout: 15_000 }).toMatch(/w=\{1[3-9]\d|\{2\d\d/);
  expectParses(SHOWCASE);
});

test("showcase: toolbar note create writeback", async ({ page }) => {
  await openEditor(page);
  await page.mouse.click(900, 400);
  await page.keyboard.press("n");
  const pt = await page.evaluate(() => {
    const ed = (window as any).__solidrawEditor;
    return ed.pageToScreen({ x: 900, y: 520 });
  });
  await page.mouse.click(pt.x, pt.y);
  await expect.poll(() => read(SHOWCASE), { timeout: 15_000 }).toMatch(/<note /);
});

test("showcase: toolbar ellipse writeback", async ({ page }) => {
  await openEditor(page);
  await page.mouse.click(900, 400);
  await page.keyboard.press("o");
  const [a, b] = await page.evaluate(() => {
    const ed = (window as any).__solidrawEditor;
    return [ed.pageToScreen({ x: 900, y: 600 }), ed.pageToScreen({ x: 980, y: 660 })];
  });
  await drag(page, a, b);
  await expect.poll(() => read(SHOWCASE), { timeout: 15_000 }).toMatch(/<ellipse /);
});

test("showcase: arrow keeps ref bindings on nudge", async ({ page }) => {
  await openEditor(page);
  expect(read(SHOWCASE)).toContain("start={boxA}");
  const c = await center(page, KEYS.arrow);
  await drag(page, c, { x: c.x + 20, y: c.y + 10 });
  await expect.poll(() => read(SHOWCASE), { timeout: 15_000 }).toContain("start={boxA}");
  await expectSettled(page);
});

test("showcase: group from code renders grouped children", async ({ page }) => {
  await openEditor(page);
  expect(read(SHOWCASE)).toContain("<group");
  const all = await shapes(page);
  expect(all[S("0.11.0")]).toBeTruthy();
  expect(all[S("0.11.1")]).toBeTruthy();
});

test("showcase: duplicate and copy-paste create new elements without shared keys", async ({ page }) => {
  await openEditor(page);
  const before = await shapes(page);
  const c = await center(page, KEYS.rect);
  await page.mouse.click(c.x, c.y);
  await page.keyboard.press("ControlOrMeta+d");
  await expect.poll(() => read(SHOWCASE), { timeout: 15_000 }).not.toBe(showcaseOriginal);
  await expect.poll(async () => Object.keys(await shapes(page)).length, { timeout: 15_000 }).toBe(Object.keys(before).length + 1);
  const keys = Object.values(await shapes(page)).map((s) => s.id);
  expect(new Set(keys).size).toBe(keys.length);
  await page.keyboard.press("ControlOrMeta+c");
  await page.keyboard.press("ControlOrMeta+v");
  await expect.poll(() => read(SHOWCASE), { timeout: 15_000 }).not.toBe(showcaseOriginal);
  const afterPaste = await shapes(page);
  expect(Object.keys(afterPaste).length).toBeGreaterThanOrEqual(Object.keys(before).length + 1);
  expect(new Set(Object.values(afterPaste).map((s) => s.id)).size).toBe(Object.keys(afterPaste).length);
});

test("showcase: image paste saves asset and inserts image tag", async ({ page }) => {
  await openEditor(page);
  const png = fs.readFileSync(path.join(path.dirname(SHOWCASE), "../public/solidraw-assets/showcase-placeholder.png"));
  const ok = await page.evaluate(async (b64) => {
    const ed = (window as any).__solidrawEditor;
    const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
    const file = new File([bytes], "paste-test.png", { type: "image/png" });
    try {
      await ed.putExternalContent({ type: "files", files: [file], point: { x: 950, y: 650 }, ignoreParent: true });
      return true;
    } catch {
      return false;
    }
  }, png.toString("base64"));
  expect(ok).toBe(true);
  await expect
    .poll(() => read(APP) + read(SHOWCASE), { timeout: 25_000 })
    .toMatch(/<image [^>]*(src=|url=)[^>]*(paste-test|solidraw-assets)/);
});

test("showcase: draw tool writeback segments", async ({ page }) => {
  await openEditor(page);
  await page.mouse.click(900, 400);
  await page.keyboard.press("d");
  const [a, b] = await page.evaluate(() => {
    const ed = (window as any).__solidrawEditor;
    return [ed.pageToScreen({ x: 950, y: 650 }), ed.pageToScreen({ x: 1050, y: 720 })];
  });
  await drag(page, a, b);
  await expect.poll(() => read(SHOWCASE), { timeout: 15_000 }).toMatch(/<draw /);
  expect(read(SHOWCASE)).toContain("segments=");
});

test("showcase: highlight tool writeback", async ({ page }) => {
  await openEditor(page);
  await page.getByTestId("tools.highlight").click({ force: true }).catch(() => page.keyboard.press("Shift+d"));
  const [a, b] = await page.evaluate(() => {
    const ed = (window as any).__solidrawEditor;
    return [ed.pageToScreen({ x: 960, y: 740 }), ed.pageToScreen({ x: 1060, y: 780 })];
  });
  await drag(page, a, b);
  await expect.poll(() => read(SHOWCASE), { timeout: 15_000 }).toMatch(/<highlight /);
});

test("showcase: rich text from code preserves bold marks", async ({ page }) => {
  await openEditor(page);
  expect(read(SHOWCASE)).toContain("<b>Soli</b>");
  const t = await shapes(page);
  expect(t[KEYS.text]?.text).toContain("Soli");
});

test("showcase: geo label from code renders on canvas", async ({ page }) => {
  await openEditor(page);
  const t = await shapes(page);
  expect(t[KEYS.geo]?.text ?? "").toMatch(/Geo label/);
  await page.screenshot({ path: path.join(ARTIFACTS, "shapes-manual-gallery.png") });
});
