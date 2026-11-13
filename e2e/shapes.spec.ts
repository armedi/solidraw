import { expect, test } from "@playwright/test";
import path from "node:path";
import fs from "node:fs";
import { pristineShowcase, registerExampleIsolation, SHOWCASE, ASSETS_DIR } from "./example-isolation.ts";
import {
  APP, ARTIFACTS, center, expectCanvasQuiescent, expectEditorSyncIdle, expectNoUnmanagedShapes, expectParses, expectSettled, focusTldrawApplication, openEditor, openEditorFresh, read, shapes,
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

async function canvasBox(page: import("@playwright/test").Page) {
  const canvas = page.getByTestId("canvas");
  const box = await canvas.boundingBox();
  if (!box) throw new Error("tldraw canvas not found");
  return { canvas, box };
}

async function drag(page: import("@playwright/test").Page, from: { x: number; y: number }, to: { x: number; y: number }) {
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  for (let i = 1; i <= 10; i++) await page.mouse.move(from.x + ((to.x - from.x) * i) / 10, from.y + ((to.y - from.y) * i) / 10);
  await page.mouse.up();
}

async function dragOnCanvas(
  page: import("@playwright/test").Page,
  fromScreen: { x: number; y: number },
  toScreen: { x: number; y: number },
) {
  const { canvas, box } = await canvasBox(page);
  const from = { x: fromScreen.x - box.x, y: fromScreen.y - box.y };
  const to = { x: toScreen.x - box.x, y: toScreen.y - box.y };
  await canvas.hover({ position: from });
  await page.waitForTimeout(80);
  await page.mouse.down();
  for (let i = 1; i <= 16; i++) {
    const p = { x: from.x + ((to.x - from.x) * i) / 16, y: from.y + ((to.y - from.y) * i) / 16 };
    await canvas.hover({ position: p });
    await page.mouse.move(box.x + p.x, box.y + p.y);
  }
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
  await expect.poll(() => read(SHOWCASE), { timeout: 15_000 }).toContain("start={boxA}");
  const c = await center(page, KEYS.arrow);
  await drag(page, c, { x: c.x + 20, y: c.y + 10 });
  await expect.poll(() => read(SHOWCASE), { timeout: 15_000 }).toContain("start={boxA}");
  await expectSettled(page);
});

test("showcase: group from code renders grouped children", async ({ page }) => {
  await openEditor(page);
  expect(read(SHOWCASE)).toContain("<group");
  await expect.poll(async () => (await shapes(page))[S("0.11.0")], { timeout: 30_000 }).toBeTruthy();
  await expect.poll(async () => (await shapes(page))[S("0.11.1")], { timeout: 30_000 }).toBeTruthy();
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
  const tldrawUngroup = await focusTldrawApplication(page, gc!, { escape: false });
  await tldrawUngroup.press("ControlOrMeta+Shift+g");
  await expectSettled(page, { timeout: 1500 });
  await expect.poll(() => (read(SHOWCASE).match(/<group/g) ?? []).length, { timeout: 20_000 }).toBe(beforeGroups);
  expectParses(SHOWCASE);
  await page.screenshot({ path: path.join(ARTIFACTS, "shapes-03-canvas-ungroup.png"), fullPage: true });
});

test("showcase: duplicate and copy-paste create new elements without shared keys", async ({ page }) => {
  await openEditor(page);
  const before = await shapes(page);
  const c = await center(page, KEYS.rect);
  await page.mouse.click(c.x, c.y);
  const rectTagsBefore = (read(SHOWCASE).match(/<rect\b/g) ?? []).length;
  await page.evaluate((key) => {
    const ed = (window as any).__solidrawEditor;
    const s = ed.getCurrentPageShapes().find((sh: any) => sh.meta?.solidrawKey === key);
    if (!s) throw new Error("rect shape not found");
    ed.select(s.id);
    ed.markHistoryStoppingPoint("duplicate");
    ed.duplicateShapes([s.id], { x: 10, y: 10 });
    ed.focus();
  }, KEYS.rect);
  await expect.poll(() => read(SHOWCASE), { timeout: 25_000 }).toMatch(/x=\{50\}[\s\S]*?y=\{50\}/);
  await expect.poll(async () => Object.keys(await shapes(page)).length, { timeout: 25_000 }).toBeGreaterThan(Object.keys(before).length);
  const keys = Object.values(await shapes(page)).map((s) => s.id);
  expect(new Set(keys).size).toBe(keys.length);
  const afterDup = await shapes(page);
  expect(new Set(Object.values(afterDup).map((s) => s.id)).size).toBe(Object.keys(afterDup).length);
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
  const assetsDir = ASSETS_DIR;
  const beforeFiles = new Set(fs.readdirSync(assetsDir));
  const pngPath = path.join(assetsDir, "showcase-placeholder.png");
  await page.mouse.click(900, 400);
  const fileChooser = page.waitForEvent("filechooser");
  await clickInsertMediaTool(page);
  await (await fileChooser).setFiles({
    name: "paste-test.png",
    mimeType: "image/png",
    buffer: fs.readFileSync(pngPath),
  });
  await expect
    .poll(() => read(APP) + read(SHOWCASE), { timeout: 35_000 })
    .toMatch(/<image [^>]*(src=|url=)[^>]*(paste-test|solidraw-assets)/);
  await expect.poll(() => fs.readdirSync(assetsDir).length, { timeout: 35_000 }).toBeGreaterThan(beforeFiles.size);
  await page.screenshot({ path: path.join(ARTIFACTS, "shapes-04-image-paste.png"), fullPage: true });
});

/** Drag an arrow terminal handle with real Playwright mouse (same path as sync resize-handle drags). */
async function dragArrowHandle(
  page: import("@playwright/test").Page,
  terminal: "start" | "end",
  toPage: { x: number; y: number },
  solidrawKey?: string,
) {
  const screen = await page.evaluate(
    ({ terminal, toPage, solidrawKey }) => {
      const ed = (window as any).__solidrawEditor;
      const arrows = ed
        .getCurrentPageShapes()
        .filter(
          (s: any) =>
            s.type === "arrow" &&
            String(s.meta?.solidrawFile ?? "").includes("Showcase") &&
            String(s.meta?.solidrawStableId ?? "") !== "0.9" &&
            (!solidrawKey || s.meta?.solidrawKey === solidrawKey),
        )
        .sort((a: any, b: any) => Number(b.meta?.solidrawLine ?? 0) - Number(a.meta?.solidrawLine ?? 0));
      const inBand = arrows.filter((s: any) => s.y > 480 && s.y < 620);
      const arrow = inBand[0] ?? arrows[0];
      if (!arrow) throw new Error("toolbar showcase arrow not found");
      ed.setCurrentTool("select");
      ed.select(arrow.id);
      ed.focus();
      const handle = ed.getShapeHandles(arrow)?.find((h: any) => h.id === terminal);
      if (!handle) throw new Error(`arrow handle ${terminal} not found`);
      const pageFrom = ed.getShapePageTransform(arrow.id).applyToPoint({ x: handle.x, y: handle.y });
      return { from: ed.pageToScreen(pageFrom), to: ed.pageToScreen(toPage) };
    },
    { terminal, toPage, solidrawKey },
  );
  await page.waitForTimeout(150);
  await dragOnCanvas(page, screen.from, screen.to);
  await page.waitForTimeout(3500);
}

test("showcase: toolbar arrow binds shapes with auto refs", async ({ page }) => {
  await openEditorFresh(page);
  await readyShowcaseCanvas(page);
  await page.mouse.click(900, 400);
  await page.keyboard.press("r");
  const r1 = await page.evaluate(() => {
    const ed = (window as any).__solidrawEditor;
    return [ed.pageToScreen({ x: 820, y: 520 }), ed.pageToScreen({ x: 900, y: 580 })];
  });
  await drag(page, r1[0], r1[1]);
  await page.keyboard.press("r");
  const r2 = await page.evaluate(() => {
    const ed = (window as any).__solidrawEditor;
    return [ed.pageToScreen({ x: 980, y: 520 }), ed.pageToScreen({ x: 1060, y: 580 })];
  });
  await drag(page, r2[0], r2[1]);
  await page.keyboard.press("r");
  const r3 = await page.evaluate(() => {
    const ed = (window as any).__solidrawEditor;
    return [ed.pageToScreen({ x: 1140, y: 520 }), ed.pageToScreen({ x: 1220, y: 580 })];
  });
  await drag(page, r3[0], r3[1]);
  await expect.poll(() => (read(SHOWCASE).match(/y=\{520\}/g) ?? []).length, { timeout: 60_000 }).toBeGreaterThanOrEqual(3);
  await expectNoUnmanagedShapes(page, 45_000);

  await page.getByTestId("tools.arrow").click({ force: true }).catch(() => page.keyboard.press("a"));
  const [aFrom, aTo] = await page.evaluate(() => {
    const ed = (window as any).__solidrawEditor;
    return [ed.pageToScreen({ x: 860, y: 550 }), ed.pageToScreen({ x: 1020, y: 550 })];
  });
  await drag(page, aFrom, aTo);

  await expect.poll(() => read(SHOWCASE), { timeout: 25_000 }).toMatch(/let \w+;/);
  await expect.poll(() => read(SHOWCASE), { timeout: 25_000 }).toMatch(/ref=\{\w+\}/);
  await expect.poll(() => read(SHOWCASE), { timeout: 45_000 }).toMatch(/<arrow [^>]*start=\{\w+\}[^>]*end=\{\w+\}/);
  expectParses(SHOWCASE);

  let toolbarArrowKey = "";
  await expect
    .poll(async () => {
      toolbarArrowKey = await page.evaluate(() => {
        const ed = (window as any).__solidrawEditor;
        const a = ed
          .getCurrentPageShapes()
          .filter(
            (s: any) =>
              s.type === "arrow" &&
              String(s.meta?.solidrawFile ?? "").includes("Showcase") &&
              String(s.meta?.solidrawStableId ?? "") !== "0.9" &&
              s.meta?.solidrawKey,
          )
          .sort((x: any, y: any) => Number(y.meta?.solidrawLine ?? 0) - Number(x.meta?.solidrawLine ?? 0))[0];
        return (a?.meta?.solidrawKey as string | undefined) ?? "";
      });
      return toolbarArrowKey;
    }, { timeout: 90_000 })
    .not.toBe("");

  await expectCanvasQuiescent(page, 90_000);
  await expectNoUnmanagedShapes(page, 45_000);
  await page.screenshot({ path: path.join(ARTIFACTS, "shapes-05-arrow-bind-flow.png"), fullPage: true });
  // Drag the end to empty canvas so tldraw removes the end binding. A point
  // inside a frame would bind to that frame instead (frame0 here, or the page
  // file's own Canvas frame, which Showcase.tsx cannot reference), so pick an
  // on-screen point with no shape under it, frames included.
  const emptyPagePoint = await page.evaluate(() => {
    const ed = (window as any).__solidrawEditor;
    const box = document.querySelector('[data-testid="canvas"]')!.getBoundingClientRect();
    for (let y = box.top + 80; y < box.bottom - 80; y += 40) {
      for (let x = box.left + 80; x < box.right - 80; x += 40) {
        const p = ed.screenToPage({ x, y });
        if (!ed.getShapeAtPoint(p, { hitInside: true, margin: 24 })) return p;
      }
    }
    throw new Error("No empty canvas point on screen");
  });
  for (let attempt = 0; attempt < 2; attempt++) {
    if (/end=\{\{\s*x:/.test(read(SHOWCASE))) break;
    // The structural key can change between attempts; locate the sole toolbar arrow each time.
    await dragArrowHandle(page, "end", emptyPagePoint);
    await expectSettled(page, 1500);
  }
  await expect.poll(() => read(SHOWCASE), { timeout: 60_000 }).toMatch(/end=\{\{\s*x:/);
  expectParses(SHOWCASE);
  await page.screenshot({ path: path.join(ARTIFACTS, "shapes-06-arrow-unbind-point.png"), fullPage: true });

  // Unbinding can move the arrow in tldraw's z-order. Native JSX reorder now
  // persists that order, so its structural key can change after HMR. Locate
  // the sole toolbar arrow again rather than following the old source slot.
  await expectCanvasQuiescent(page, 90_000);
  toolbarArrowKey = await page.evaluate(() => {
    const ed = (window as any).__solidrawEditor;
    const arrows = ed.getCurrentPageShapes().filter((s: any) =>
      s.type === "arrow" && String(s.meta?.solidrawFile ?? "").includes("Showcase") && s.y > 480 && s.y < 620,
    );
    if (arrows.length !== 1) throw new Error(`Expected one toolbar arrow, got ${arrows.length}`);
    if (!ed.getBindingsFromShape(arrows[0].id, "arrow").some((b: any) => b.props.terminal === "start")) {
      throw new Error("Unbinding the end lost the arrow's start binding");
    }
    return String(arrows[0].meta.solidrawKey);
  });

  const thirdCenter = await page.evaluate(() => {
    const ed = (window as any).__solidrawEditor;
    const rects = ed
      .getCurrentPageShapes()
      .filter(
        (s: any) =>
          s.type === "geo" &&
          String(s.meta?.solidrawKey ?? "").includes("Showcase") &&
          Math.abs(s.y - 520) < 40 &&
          s.x > 400,
      )
      .sort((a: any, b: any) => a.x - b.x);
    const r = rects[rects.length - 1];
    const b = ed.getShapePageBounds(r.id);
    return { x: b.x + b.w / 2, y: b.y + b.h / 2 };
  });
  await dragArrowHandle(page, "end", thirdCenter, toolbarArrowKey);
  await expect.poll(() => read(SHOWCASE), { timeout: 25_000 }).toMatch(/<arrow [^>]*end=\{\w+\}/);
  expectParses(SHOWCASE);
  await page.screenshot({ path: path.join(ARTIFACTS, "shapes-07-arrow-rebind-third.png"), fullPage: true });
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
  await expect.poll(() => read(SHOWCASE), { timeout: 15_000 }).toMatch(/<draw\b/);
  expect(read(SHOWCASE)).toContain("segments=");
});

test("showcase: highlight tool writeback", async ({ page }) => {
  await openEditorFresh(page);
  await readyShowcaseCanvas(page);
  await page.getByTestId("tools.highlight").click({ force: true }).catch(() => page.keyboard.press("Shift+d"));
  const [a, b] = await page.evaluate(() => {
    const ed = (window as any).__solidrawEditor;
    return [ed.pageToScreen({ x: 960, y: 740 }), ed.pageToScreen({ x: 1060, y: 780 })];
  });
  await drag(page, a, b);
  await expect.poll(() => read(SHOWCASE), { timeout: 45_000 }).toMatch(/<highlight\b/);
  await expectCanvasQuiescent(page, 30_000);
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
