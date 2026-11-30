import { expect, test } from "@playwright/test";
import path from "node:path";
import fs from "node:fs";
import { pristineShowcase, registerExampleIsolation, SHOWCASE, ASSETS_DIR } from "./example-isolation.ts";
import {
  APP, ARTIFACTS, expectCanvasQuiescent, expectEditorSyncIdle, expectNoUnmanagedShapes, expectParses, expectSettled, focusTldrawApplication, openEditor, openEditorFresh, read, shapes,
} from "./helpers.ts";

registerExampleIsolation();

const S = (id: string) => `components/Showcase.tsx#${id}`;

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
  // A geo's label prop renders as the shape's text.
  expect(all[KEYS.geo]?.text ?? "").toMatch(/Geo label/);
  await page.screenshot({ path: path.join(ARTIFACTS, "shapes-01-code-to-canvas.png"), fullPage: true });
});

async function readyShowcaseCanvas(page: import("@playwright/test").Page) {
  await expect
    .poll(() => page.evaluate(() => (window as any).__solidrawEditor.getCurrentPage().name === "canvas"), { timeout: 15_000 })
    .toBe(true);
  await expect.poll(async () => (await shapes(page))["components/Showcase.tsx#0.0"], { timeout: 15_000 }).toBeTruthy();
  await expect.poll(() => read(SHOWCASE), { timeout: 30_000 }).toBe(pristineShowcase());
  await expectEditorSyncIdle(page, { timeout: 90_000, ms: 800 });
  await expectNoUnmanagedShapes(page, 60_000);
}

test("showcase: canvas group Ctrl+G and ungroup writeback", async ({ page }) => {
  await openEditorFresh(page);
  await readyShowcaseCanvas(page);
  const beforeGroups = (read(SHOWCASE).match(/<group/g) ?? []).length;
  await page.mouse.click(900, 400);
  await page.keyboard.press("r");
  const tb1 = await page.evaluate(() => {
    const ed = (window as any).__solidrawEditor;
    return [ed.pageToScreen({ x: 900, y: 700 }), ed.pageToScreen({ x: 980, y: 760 })];
  });
  await drag(page, tb1[0], tb1[1]);
  await expect.poll(() => (read(SHOWCASE).match(/y=\{700\}/g) ?? []).length, { timeout: 60_000 }).toBeGreaterThanOrEqual(1);
  await expectCanvasQuiescent(page);
  await page.keyboard.press("r");
  const tb2 = await page.evaluate(() => {
    const ed = (window as any).__solidrawEditor;
    return [ed.pageToScreen({ x: 1000, y: 700 }), ed.pageToScreen({ x: 1080, y: 760 })];
  });
  await drag(page, tb2[0], tb2[1]);
  await expect.poll(() => (read(SHOWCASE).match(/y=\{700\}/g) ?? []).length, { timeout: 60_000 }).toBeGreaterThanOrEqual(2);
  await expectCanvasQuiescent(page);
  await expectNoUnmanagedShapes(page, 60_000);
  await page.keyboard.press("v");
  await expectSettled(page, { timeout: 800 });
  await expect.poll(() => read(SHOWCASE), { timeout: 20_000 }).toMatch(/x=\{300\}[\s\S]*?y=\{700\}/);
  await expectSettled(page, { timeout: 15_000 });

  await expect
    .poll(
      () =>
        page.evaluate(() => {
          const ed = (window as any).__solidrawEditor;
          const isTailGeo = (s: any) =>
            (s.type === "geo" || s.type === "solidraw-rect") &&
            String(s.meta?.solidrawFile ?? "").includes("Showcase") &&
            s.meta?.solidrawStableId &&
            s.y > 650;
          return ed.getCurrentPageShapes().filter(isTailGeo).sort((a: any, b: any) => a.x - b.x).length;
        }),
      { timeout: 30_000 },
    )
    .toBe(2);

  const [c1, c2] = await page.evaluate(() => {
    const ed = (window as any).__solidrawEditor;
    const isTailGeo = (s: any) =>
      (s.type === "geo" || s.type === "solidraw-rect") &&
      String(s.meta?.solidrawFile ?? "").includes("Showcase") &&
      s.meta?.solidrawStableId &&
      s.y > 650;
    const tail = ed.getCurrentPageShapes().filter(isTailGeo).sort((a: any, b: any) => a.x - b.x);
    const a = tail[0];
    const b = tail[1];
    const center = (s: any) => {
      const box = ed.getShapePageBounds(s.id);
      return ed.pageToScreen({ x: box.x + box.w / 2, y: box.y + box.h / 2 });
    };
    return [center(a), center(b)];
  });
  await page.mouse.click(c1.x, c1.y);
  await page.keyboard.down("Shift");
  await page.mouse.click(c2.x, c2.y);
  await page.keyboard.up("Shift");
  await expect
    .poll(() => page.evaluate(() => (window as any).__solidrawEditor.getSelectedShapeIds().length), { timeout: 10_000 })
    .toBe(2);
  await expectSettled(page, { timeout: 20_000 });
  await expect
    .poll(() => page.evaluate(() => (window as any).__solidrawEditor.getSelectedShapeIds().length), { timeout: 10_000 })
    .toBe(2);
  await expectNoUnmanagedShapes(page, 60_000);
  await expectCanvasQuiescent(page);
  await focusTldrawApplication(page, undefined, { escape: false });
  await page.keyboard.press("ControlOrMeta+KeyG");
  await expect
    .poll(
      async () => {
        const busy = await page.evaluate(() => (window as any).__solidrawGroupWrapBusy?.() ?? false);
        const groups = (read(SHOWCASE).match(/<group/g) ?? []).length;
        return !busy && groups > beforeGroups;
      },
      { timeout: 90_000 },
    )
    .toBe(true);
  await expectCanvasQuiescent(page, 90_000);
  await expectSettled(page, { timeout: 15_000 });
  expectParses(SHOWCASE);
  await page.screenshot({ path: path.join(ARTIFACTS, "shapes-02-canvas-group.png"), fullPage: true });

  const wrappedGroupCenter = () =>
    page.evaluate(() => {
      const ed = (window as any).__solidrawEditor;
      const groups = ed
        .getCurrentPageShapes()
        .filter((s: any) => s.type === "group" && String(s.meta?.solidrawFile ?? "").includes("Showcase"));
      for (const g of groups) {
        if (String(g.meta?.solidrawStableId ?? "") === "0.11") continue;
        const kids = ed.getCurrentPageShapes().filter((s: any) => String(s.parentId) === String(g.id));
        if (kids.length < 2) continue;
        const b = ed.getShapePageBounds(g.id);
        return ed.pageToScreen({ x: b.x + b.w / 2, y: b.y + b.h / 2 });
      }
      return null;
    });

  await expect
    .poll(async () => {
      const c = await wrappedGroupCenter();
      if (c) return c;
      await page.evaluate(() => (window as any).__solidrawRefreshScene?.());
      await page.waitForTimeout(500);
      return wrappedGroupCenter();
    }, { timeout: 25_000 })
    .not.toBeNull();

  const gc = await wrappedGroupCenter();
  expect(gc).toBeTruthy();
  // tldraw 5 lowered the shape hit margin (8px in v3, 4.5px now), so the empty
  // gap between the two grouped rects is no longer a hit. Click a child of the
  // wrapped group: in tldraw, clicking a child of an unfocused group selects it.
  const groupChildCenter = await page.evaluate(() => {
    const ed = (window as any).__solidrawEditor;
    const group = ed
      .getCurrentPageShapes()
      .find(
        (g: any) =>
          g.type === "group" &&
          String(g.meta?.solidrawFile ?? "").includes("Showcase") &&
          String(g.meta?.solidrawStableId ?? "") !== "0.11" &&
          ed.getCurrentPageShapes().filter((s: any) => String(s.parentId) === String(g.id)).length >= 2,
      );
    const child = ed.getCurrentPageShapes().find((s: any) => String(s.parentId) === String(group.id));
    const b = ed.getShapePageBounds(child.id);
    return ed.pageToScreen({ x: b.x + b.w / 2, y: b.y + b.h / 2 });
  });
  const tldrawUngroup = await focusTldrawApplication(page, groupChildCenter, { escape: false });
  await expect.poll(() => page.evaluate(() => (window as any).__solidrawEditor.getSelectedShapeIds().length), { timeout: 10_000 }).toBe(1);
  await tldrawUngroup.press("ControlOrMeta+Shift+g");
  await expectSettled(page, { timeout: 1500 });
  await expect.poll(() => (read(SHOWCASE).match(/<group/g) ?? []).length, { timeout: 20_000 }).toBe(beforeGroups);
  expectParses(SHOWCASE);
  await page.screenshot({ path: path.join(ARTIFACTS, "shapes-03-canvas-ungroup.png"), fullPage: true });
});

async function clickInsertMediaTool(page: import("@playwright/test").Page) {
  const direct = page.getByTestId("tools.asset");
  if (await direct.count()) {
    await direct.click({ force: true });
    return;
  }
  await page.getByTestId("tools.more-button").click();
  await page.getByTestId("tools.more.asset").click();
}

test("showcase: image upload via file chooser saves asset and inserts image tag", async ({ page }) => {
  await openEditor(page);
  const imageCount = () => ((read(APP) + read(SHOWCASE)).match(/<image\b/g) ?? []).length;
  const beforeImages = imageCount();
  const png = fs.readFileSync(path.join(ASSETS_DIR, "showcase-placeholder.png"));
  await page.mouse.click(900, 400);
  const fileChooser = page.waitForEvent("filechooser");
  const upload = page.waitForResponse((response) => new URL(response.url()).pathname === "/__solidraw/api/saveAsset");
  await clickInsertMediaTool(page);
  await (await fileChooser).setFiles({
    name: "paste-test.png",
    mimeType: "image/png",
    buffer: png,
  });
  const { ok, src } = await (await upload).json();
  expect(ok).toBe(true);
  expect(src).toMatch(/^\/assets\/[^/]+\.png$/);
  expect(fs.readFileSync(path.join(ASSETS_DIR, path.basename(src)))).toEqual(png);
  await expect.poll(imageCount, { timeout: 35_000 }).toBeGreaterThan(beforeImages);
  await page.screenshot({ path: path.join(ARTIFACTS, "shapes-04-image-paste.png"), fullPage: true });
});

test("showcase: rich text from code preserves bold marks", async ({ page }) => {
  await openEditor(page);
  expect(read(SHOWCASE)).toContain("<b>Soli</b>");
  const rich = await page.evaluate((key) => {
    const ed = (window as any).__solidrawEditor;
    const s = ed.getCurrentPageShapes().find((x: any) => x.meta?.solidrawKey === key);
    return s?.props?.richText ?? null;
  }, KEYS.text);
  // The compiled `<b>` must survive as a bold mark span, not flattened text.
  const spans = rich?.content?.[0]?.content ?? [];
  const soli = spans.find((span: any) => String(span.text ?? "").includes("Soli"));
  expect(soli, JSON.stringify(rich)).toBeTruthy();
  expect(soli.marks ?? []).toContainEqual({ type: "bold" });
});
