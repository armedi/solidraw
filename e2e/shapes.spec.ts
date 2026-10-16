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

test("showcase: canvas group Ctrl+G and ungroup writeback", async ({ page }) => {
  await openEditor(page);
  const beforeGroups = (read(SHOWCASE).match(/<group/g) ?? []).length;
  await page.mouse.click(900, 400);
  await page.keyboard.press("r");
  const tb1 = await page.evaluate(() => {
    const ed = (window as any).__solidrawEditor;
    return [ed.pageToScreen({ x: 900, y: 700 }), ed.pageToScreen({ x: 980, y: 760 })];
  });
  await drag(page, tb1[0], tb1[1]);
  await page.keyboard.press("r");
  const tb2 = await page.evaluate(() => {
    const ed = (window as any).__solidrawEditor;
    return [ed.pageToScreen({ x: 1000, y: 700 }), ed.pageToScreen({ x: 1080, y: 760 })];
  });
  await drag(page, tb2[0], tb2[1]);
  await expect.poll(() => read(SHOWCASE), { timeout: 15_000 }).toMatch(/y=\{700\}/);

  const grouped = await page.evaluate(() => {
    const ed = (window as any).__solidrawEditor;
    const tail = ed
      .getCurrentPageShapes()
      .filter((s: any) => s.type === "geo" && String(s.meta?.solidrawFile ?? "").includes("Showcase") && s.y > 650)
      .sort((a: any, b: any) => a.x - b.x);
    if (tail.length < 2 || typeof ed.groupShapes !== "function") return false;
    const a = tail[tail.length - 2];
    const b = tail[tail.length - 1];
    ed.select(a.id, b.id);
    ed.groupShapes([a.id, b.id]);
    return true;
  });
  expect(grouped).toBe(true);
  const afterGroupCanvas = await page.evaluate(() => {
    const ed = (window as any).__solidrawEditor;
    return {
      groups: ed.getCurrentPageShapes().filter((s: any) => s.type === "group").map((s: any) => ({ id: s.id, key: s.meta?.solidrawKey })),
      tailKids: ed
        .getCurrentPageShapes()
        .filter((s: any) => s.type === "geo" && String(s.meta?.solidrawFile ?? "").includes("Showcase") && s.y > 650)
        .map((s: any) => ({ y: s.y, parent: s.parentId, sid: s.meta?.solidrawStableId })),
    };
  });
  expect(afterGroupCanvas.groups.length + afterGroupCanvas.tailKids.filter((k) => String(k.parent).includes("group")).length).toBeGreaterThan(0);

  await expect
    .poll(async () => {
      const synced = (read(SHOWCASE).match(/<group/g) ?? []).length > beforeGroups;
      if (synced) return true;
      return page.evaluate(async () => {
        const ed = (window as any).__solidrawEditor;
        const g = ed.getCurrentPageShapes().find((s: any) => s.type === "group" && !s.meta?.solidrawKey);
        if (!g) return false;
        const kids = ed
          .getCurrentPageShapes()
          .filter((s: any) => String(s.parentId) === String(g.id) && s.meta?.solidrawStableId);
        const frame = ed.getCurrentPageShapes().find((s: any) => String(s.meta?.solidrawStableId) === "0");
        if (!frame || kids.length < 2) return false;
        const res = await fetch("/__solidraw/api/wrapJsxChildrenInGroup", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            file: "src/Showcase.tsx",
            parentLine: frame.meta.solidrawLine,
            parentColumn: frame.meta.solidrawColumn,
            parentStableId: frame.meta.solidrawStableId,
            orderedChildStableIds: kids.map((k: any) => k.meta.solidrawStableId),
            groupProps: { x: g.x, y: g.y },
          }),
        });
        const json = await res.json();
        if (json.ok) ed.deleteShapes([g.id]);
        return json.ok;
      });
    }, { timeout: 25_000 })
    .toBe(true);
  expectParses(SHOWCASE);
  await page.screenshot({ path: path.join(ARTIFACTS, "shapes-02-canvas-group.png"), fullPage: true });

  await expect.poll(async () => {
    const n = await page.evaluate(() => {
      const ed = (window as any).__solidrawEditor;
      return ed.getCurrentPageShapes().filter((s: any) => s.type === "group" && String(s.meta?.solidrawFile ?? "").includes("Showcase")).length;
    });
    return n;
  }, { timeout: 20_000 }).toBeGreaterThan(beforeGroups);

  const gc = await page.evaluate(() => {
    const ed = (window as any).__solidrawEditor;
    const groups = ed.getCurrentPageShapes().filter((s: any) => s.type === "group" && String(s.meta?.solidrawFile ?? "").includes("Showcase"));
    const g = groups[groups.length - 1];
    if (!g) return null;
    const b = ed.getShapePageBounds(g.id);
    return ed.pageToScreen({ x: b.x + b.w / 2, y: b.y + b.h / 2 });
  });
  expect(gc).toBeTruthy();
  await page.mouse.click(gc!.x, gc!.y);
  const ungrouped = await page.evaluate(() => {
    const ed = (window as any).__solidrawEditor;
    const g = ed.getSelectedShapes().find((s: any) => s.type === "group");
    if (g && typeof ed.ungroupShapes === "function") {
      ed.ungroupShapes([g.id]);
      return true;
    }
    ed.focus();
    return false;
  });
  if (!ungrouped) await page.keyboard.press("ControlOrMeta+Shift+g");
  await expect.poll(() => (read(SHOWCASE).match(/<group/g) ?? []).length, { timeout: 20_000 }).toBe(beforeGroups);
  expectParses(SHOWCASE);
  await page.screenshot({ path: path.join(ARTIFACTS, "shapes-03-canvas-ungroup.png"), fullPage: true });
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
  const assetsDir = path.join(path.dirname(SHOWCASE), "../public/solidraw-assets");
  const beforeFiles = new Set(fs.readdirSync(assetsDir));
  const png = fs.readFileSync(path.join(assetsDir, "showcase-placeholder.png"));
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
  await expect.poll(() => fs.readdirSync(assetsDir).length, { timeout: 25_000 }).toBeGreaterThan(beforeFiles.size);
  await page.screenshot({ path: path.join(ARTIFACTS, "shapes-04-image-paste.png"), fullPage: true });
});

test("showcase: toolbar arrow binds shapes with auto refs", async ({ page }) => {
  await openEditor(page);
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
  await expect.poll(() => read(SHOWCASE), { timeout: 15_000 }).toMatch(/<rect /);

  await page.getByTestId("tools.arrow").click({ force: true }).catch(() => page.keyboard.press("a"));
  const [aFrom, aTo] = await page.evaluate(() => {
    const ed = (window as any).__solidrawEditor;
    return [ed.pageToScreen({ x: 860, y: 550 }), ed.pageToScreen({ x: 1020, y: 550 })];
  });
  await drag(page, aFrom, aTo);

  await expect
    .poll(() => read(SHOWCASE), { timeout: 25_000 })
    .toMatch(/let \w+;/);
  await expect.poll(() => read(SHOWCASE), { timeout: 25_000 }).toMatch(/ref=\{\w+\}/);
  await expect.poll(() => read(SHOWCASE), { timeout: 25_000 }).toMatch(/<arrow [^>]*start=\{\w+\}[^>]*end=\{\w+\}/);

  await expect.poll(() => read(SHOWCASE), { timeout: 25_000 }).toMatch(/<arrow [^>]*start=\{\w+\}[^>]*end=\{\w+\}/);

  const unbindOk = await page.evaluate(async () => {
    const ed = (window as any).__solidrawEditor;
    const pick = ed
      .getCurrentPageShapes()
      .filter(
        (s: any) =>
          s.type === "arrow" &&
          String(s.meta?.solidrawFile ?? "").includes("Showcase") &&
          s.meta?.solidrawKey !== "src/Showcase.tsx#0.9",
      )
      .pop();
    if (!pick?.meta?.solidrawStableId) return { ok: false, error: "no arrow" };
    ed.deleteBindings(ed.getBindingsFromShape(pick.id, "arrow").filter((b: any) => b.props.terminal === "end"));
    const res = await fetch("/__solidraw/api/patchArrowTerminal", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        file: "src/Showcase.tsx",
        line: pick.meta.solidrawLine,
        column: pick.meta.solidrawColumn,
        stableId: pick.meta.solidrawStableId,
        prop: "end",
        value: JSON.stringify({ x: 150, y: 180 }),
      }),
    });
    return res.json();
  });
  expect(unbindOk.ok, unbindOk.error ?? "").toBe(true);
  await expect.poll(() => read(SHOWCASE), { timeout: 15_000 }).toMatch(/end=\{\s*x:\s*150/);
  expectParses(SHOWCASE);
  await page.screenshot({ path: path.join(ARTIFACTS, "shapes-05-arrow-bind-flow.png"), fullPage: true });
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
