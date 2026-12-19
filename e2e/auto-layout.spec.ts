import { expect, test } from "@playwright/test";
import path from "node:path";
import { registerExampleIsolation } from "./example-isolation.ts";
import {
  createExportProject,
  exportPageUrl,
  removeExportProject,
  startExportServer,
} from "./export-harness.ts";
import {
  dragOnCanvas,
  expectEditorSyncIdle,
  expectParses,
  focusTldrawApplication,
  openEditor,
  read,
  save,
  shapes,
} from "./helpers.ts";

registerExampleIsolation();

const FILE = path.resolve("examples/basic/pages/diagrams.tsx");
const K = (id: string) => `pages/diagrams.tsx#${id}`;
const scene = (jsx: string) =>
  `/** @solidraw-page-id solidraw-e2e000000000004 */\nexport const name = "Diagrams";\nexport default function Page() { return (<>${jsx}</>); }\n`;
const tag = (id: string) => {
  const src = read(FILE);
  const m = src.match(new RegExp(`<[^>]*id="${id}"[^>]*>`));
  return m?.[0] ?? "";
};

test("loading a flow page writes nothing, creates no undo entries, and lays out cleanly", async ({ page }) => {
  const source = scene(`
    <frame id="board" direction="column" w={500} padding={20} gap={10} h="hug">
      <text id="title" w="fill" size="l"><b>Header</b></text>
      <stack id="cards" direction="row" gap={10} w="fill" h="hug">
        <rect id="a" w="fill" h={60} color="blue" fill="semi" dash="solid" />
        <rect id="b" w="fill" h={60} color="green" fill="semi" dash="solid" />
      </stack>
    </frame>
  `);
  save(FILE, source);
  await page.goto("/?page=diagrams");
  await page.waitForFunction(() => {
    const ed = (window as any).__solidrawEditor;
    return ed && ed.getCurrentPage().name === "Diagrams" && ed.getCurrentPageShapes().some((s: any) => s.meta?.solidrawKey);
  }, { timeout: 45_000 });
  await expectEditorSyncIdle(page, { ms: 500 });
  expect(read(FILE)).toBe(source);
  expect(await page.evaluate(() => (window as any).__solidrawEditor.canUndo())).toBe(false);
  const all = await shapes(page);
  // Local x/y are parent-relative: cards stack at frame padding 20, each card
  // fills (460 - 10) / 2 = 225, the second card starts at 225 + 10 = 235.
  expect(all[K("0.1")]?.x).toBeCloseTo(20, 1);
  expect(all[K("0.1")]?.w).toBeCloseTo(460, 0);
  expect(all[K("0.1.0")]?.x).toBeCloseTo(0, 1);
  expect(all[K("0.1.0")]?.w).toBeCloseTo(225, 0);
  expect(all[K("0.1.1")]?.x).toBeCloseTo(235, 1);
  expect(all[K("0.1")]?.y).toBeGreaterThan(20);
});

test("dragging a flow child detaches with x/y, closes the gap, and undo restores flow", async ({ page }) => {
  const source = scene(`
    <frame id="board" direction="column" w={500} padding={20} gap={10} h="hug">
      <rect id="a" w="fill" h={60} color="blue" fill="semi" dash="solid" />
      <rect id="b" w="fill" h={60} color="green" fill="semi" dash="solid" />
      <rect id="c" w="fill" h={60} color="red" fill="semi" dash="solid" />
    </frame>
  `);
  save(FILE, source);
  await openEditor(page, { pageName: "Diagrams" });
  await expectEditorSyncIdle(page, { ms: 400 });
  const before = await shapes(page);
  expect(before[K("0.1")]?.y).toBeCloseTo(90, 1);
  expect(before[K("0.2")]?.y).toBeCloseTo(160, 1);
  await page.evaluate(() => { (window as any).__solidrawEditor.clearHistory(); });
  await expect.poll(() => shapes(page)).toBeTruthy();

  const from = await page.evaluate((key) => {
    const ed = (window as any).__solidrawEditor;
    const s = ed.getCurrentPageShapes().find((x: any) => x.meta?.solidrawKey === key);
    const b = ed.getShapePageBounds(s.id);
    return ed.pageToScreen({ x: b.x + b.w / 2, y: b.y + b.h / 2 });
  }, K("0.1"));
  await dragOnCanvas(page, from, { x: from.x + 20, y: from.y + 70 });
  await expect.poll(() => tag("b")).toMatch(/\bx=\{/);
  await expect.poll(() => tag("b")).toMatch(/\by=\{/);
  await expectEditorSyncIdle(page);
  expectParses(FILE);
  // Layout no longer sizes a detached child, so its fill width is pinned.
  expect(tag("b")).toMatch(/\bw=\{460\}/);
  const detached = await shapes(page);
  expect(detached[K("0.1")]?.w).toBeCloseTo(460, 1);
  expect(detached[K("0.2")]?.y).toBeCloseTo(90, 1);

  await focusTldrawApplication(page, undefined, { escape: false });
  await page.keyboard.press("ControlOrMeta+z");
  await expect.poll(() => tag("b")).not.toMatch(/\bx=\{/);
  await expect.poll(() => tag("b")).not.toMatch(/\by=\{/);
  await expect.poll(() => tag("b")).toMatch(/\bw="fill"/);
  await expectEditorSyncIdle(page);
  const restored = await shapes(page);
  expect(restored[K("0.1")]?.y).toBeCloseTo(90, 1);
  expect(restored[K("0.2")]?.y).toBeCloseTo(160, 1);

  // A fresh render of the saved source shows the detached geometry.
  await page.keyboard.press("ControlOrMeta+Shift+z");
  await expect.poll(() => tag("b")).toMatch(/\bw=\{460\}/);
  await expectEditorSyncIdle(page);
  await page.reload();
  await openEditor(page, { pageName: "Diagrams" });
  await expectEditorSyncIdle(page, { ms: 400 });
  expect((await shapes(page))[K("0.1")]?.w).toBeCloseTo(460, 1);
});

test("dragging wrapped fill text out of flow keeps its width across a reload", async ({ page }) => {
  const words = "Auto layout keeps this sentence wrapped at the width of its frame ".repeat(3).trim();
  const source = scene(`
    <frame id="board" direction="column" w={500} padding={20} gap={10} h="hug">
      <text id="t" w="fill">${words}</text>
      <rect id="b" w="fill" h={60} color="green" />
    </frame>
  `);
  save(FILE, source);
  await openEditor(page, { pageName: "Diagrams" });
  await expectEditorSyncIdle(page, { ms: 400 });
  expect((await shapes(page))[K("0.0")]?.w).toBeCloseTo(460, 1);
  await page.evaluate(() => { (window as any).__solidrawEditor.clearHistory(); });

  const textId = (await shapes(page))[K("0.0")]!.id;
  await page.evaluate((shapeId) => {
    const ed = (window as any).__solidrawEditor;
    const s = ed.getShape(shapeId);
    ed.markHistoryStoppingPoint("detach");
    ed.updateShape({ id: shapeId, type: "text", x: s.x + 20, y: s.y + 30 });
  }, textId);
  await expect.poll(() => tag("t")).toMatch(/\bx=\{/);
  await expectEditorSyncIdle(page);
  expectParses(FILE);
  expect(tag("t")).toMatch(/\bw=\{460\}/);
  expect(tag("t")).toMatch(/\bautoSize=\{false\}/);

  await focusTldrawApplication(page, undefined, { escape: false });
  await page.keyboard.press("ControlOrMeta+z");
  await expect.poll(() => tag("t")).not.toMatch(/\bx=\{/);
  await expect.poll(() => tag("t")).toMatch(/\bw="fill"/);
  expect(tag("t")).not.toMatch(/\bautoSize=/);
  await expectEditorSyncIdle(page);

  await page.keyboard.press("ControlOrMeta+Shift+z");
  await expect.poll(() => tag("t")).toMatch(/\bw=\{460\}/);
  await expectEditorSyncIdle(page);
  await page.reload();
  await openEditor(page, { pageName: "Diagrams" });
  await expectEditorSyncIdle(page, { ms: 400 });
  expect((await shapes(page))[K("0.0")]?.w).toBeCloseTo(460, 1);
});

test("undoing a restyle of a plain stack removes its border attributes", async ({ page }) => {
  save(FILE, scene(`<stack id="s" direction="row" gap={10}><rect id="a" w={40} h={40} color="blue" /></stack>`));
  await openEditor(page, { pageName: "Diagrams" });
  await expectEditorSyncIdle(page, { ms: 400 });
  await page.evaluate(() => { (window as any).__solidrawEditor.clearHistory(); });
  const id = (await shapes(page))[K("0")]!.id;
  await page.evaluate((shapeId) => {
    const ed = (window as any).__solidrawEditor;
    ed.markHistoryStoppingPoint("restyle");
    ed.updateShape({ id: shapeId, type: "solidraw-stack", props: { color: "red" } });
  }, id);
  await expect.poll(() => tag("s")).toMatch(/\bcolor="red"/);
  await expectEditorSyncIdle(page);
  await focusTldrawApplication(page, undefined, { escape: false });
  await page.keyboard.press("ControlOrMeta+z");
  await expect.poll(() => tag("s")).not.toMatch(/\b(color|dash|size)=/);
  await expectEditorSyncIdle(page);
  expectParses(FILE);
  const outline = await page.evaluate((shapeId) => (window as any).__solidrawEditor.getShape(shapeId).props.outline, id);
  expect(outline).toBe(false);
});

test("resizing a flow child writes literal w and reflows siblings; undo restores fill", async ({ page }) => {
  const source = scene(`
    <frame id="board" direction="row" w={600} padding={10} gap={10} h={100}>
      <rect id="a" w="fill" h="fill" color="blue" fill="semi" dash="solid" />
      <rect id="b" w="fill" h="fill" color="green" fill="semi" dash="solid" />
      <rect id="c" w="fill" h="fill" color="red" fill="semi" dash="solid" />
    </frame>
  `);
  save(FILE, source);
  await openEditor(page, { pageName: "Diagrams" });
  await expectEditorSyncIdle(page, { ms: 400 });
  await page.evaluate(() => { (window as any).__solidrawEditor.clearHistory(); });
  const id = (await shapes(page))[K("0.0")]!.id;
  await page.evaluate((shapeId) => {
    const ed = (window as any).__solidrawEditor;
    ed.updateShape({ id: shapeId, type: "geo", props: { w: 120 } });
  }, id);
  await expect.poll(() => tag("a")).toMatch(/\bw=\{120\}/);
  await expectEditorSyncIdle(page);
  expectParses(FILE);
  const after = await shapes(page);
  expect(after[K("0.0")]?.w).toBeCloseTo(120, 1);
  expect(after[K("0.1")]?.w).toBeCloseTo(220, 1);
  expect(after[K("0.2")]?.x).toBeCloseTo(370, 1);

  await focusTldrawApplication(page, undefined, { escape: false });
  await page.keyboard.press("ControlOrMeta+z");
  await expect.poll(() => tag("a")).toMatch(/\bw="fill"/);
  await expectEditorSyncIdle(page);
  const undone = await shapes(page);
  expect(undone[K("0.0")]?.w).toBeCloseTo(186.67, 1);
});

test("editing hug text in a stack keeps its hug sizing", async ({ page }) => {
  save(FILE, scene(`<stack id="s" direction="row" gap={10}><text id="t">A</text><rect id="r" w={40} h={40} /></stack>`));
  await openEditor(page, { pageName: "Diagrams" });
  await expectEditorSyncIdle(page, { ms: 400 });
  const id = (await shapes(page))[K("0.0")]!.id;
  // Auto-sized text's `props.w` is tldraw's measurement at edit time, which can
  // predate the font load; its geometry (what the layout measures) is current.
  const textWidth = (shapeId: string): Promise<number> =>
    page.evaluate((s) => (window as any).__solidrawEditor.getShapePageBounds(s).w, shapeId);
  const before = await textWidth(id);
  await page.evaluate((shapeId) => {
    const ed = (window as any).__solidrawEditor;
    ed.updateShape({
      id: shapeId,
      type: "text",
      props: { richText: { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "A much longer label" }] }] } },
    });
  }, id);
  await expect.poll(() => read(FILE)).toContain(">A much longer label</text>");
  await expectEditorSyncIdle(page);
  expectParses(FILE);
  expect(tag("t")).not.toMatch(/\bw=/);
  const after = await shapes(page);
  const afterW = await textWidth(id);
  expect(afterW).toBeGreaterThan(before);
  // The sibling reflows past the wider text.
  expect(after[K("0.1")]!.x).toBeCloseTo(after[K("0.0")]!.x + afterW + 10, 0);
});

test("restyling or editing centered hug text in a stack keeps it attached", async ({ page }) => {
  save(FILE, scene(`<stack id="s" direction="row" gap={10}><text id="t">A</text><text id="u" textAlign="middle">B</text><rect id="r" w={40} h={40} /></stack>`));
  await openEditor(page, { pageName: "Diagrams" });
  await expectEditorSyncIdle(page, { ms: 400 });
  const all = await shapes(page);
  const t = all[K("0.0")]!.id;
  const u = all[K("0.1")]!.id;
  await page.evaluate(({ t, u }) => {
    const ed = (window as any).__solidrawEditor;
    ed.updateShape({ id: t, type: "text", props: { size: "xl" } });
    ed.updateShape({
      id: u,
      type: "text",
      props: { richText: { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "A much longer label" }] }] } },
    });
  }, { t, u });
  await expect.poll(() => tag("t")).toMatch(/\bsize="xl"/);
  await expect.poll(() => read(FILE)).toContain(">A much longer label</text>");
  await expectEditorSyncIdle(page);
  expectParses(FILE);
  for (const id of ["t", "u"]) expect(tag(id)).not.toMatch(/\b[xyw]=/);
  const after = await shapes(page);
  expect(after[K("0.1")]!.x).toBeGreaterThan(after[K("0.0")]!.x);
  expect(after[K("0.2")]!.x).toBeGreaterThan(after[K("0.1")]!.x);
});

test("a fixed-height rect whose label grows it keeps the gap to its sibling", async ({ page }) => {
  save(FILE, scene(`<stack id="s" direction="column" gap={8}><rect id="a" w={40} h={40} color="blue">OK OK OK</rect><rect id="b" w={80} h={40} color="red" /></stack>`));
  await openEditor(page, { pageName: "Diagrams" });
  await expectEditorSyncIdle(page, { ms: 400 });
  const geometry = () => page.evaluate((keys) => {
    const ed = (window as any).__solidrawEditor;
    const find = (key: string) => ed.getCurrentPageShapes().find((x: any) => x.meta?.solidrawKey === key);
    const a = ed.getShapePageBounds(find(keys[0]).id);
    const b = ed.getShapePageBounds(find(keys[1]).id);
    const s = ed.getShapePageBounds(find(keys[2]).id);
    return { aH: a.h, gap: b.y - (a.y + a.h), stackBottom: s.y + s.h, bBottom: b.y + b.h, aProp: find(keys[0]).props.h };
  }, [K("0.0"), K("0.1"), K("0")]);
  const g = await geometry();
  expect(g.aH).toBeGreaterThan(40);
  expect(g.aProp).toBeCloseTo(40, 1);
  expect(g.gap).toBeCloseTo(8, 1);
  expect(g.stackBottom).toBeGreaterThanOrEqual(g.bBottom - 0.5);
  expect(tag("a")).toMatch(/\bh=\{40\}/);
});

for (const container of [
  { name: "stack", jsx: `<stack id="s" direction="row" gap={10}><rect id="a" w={40} h={40} color="blue" /><rect id="b" w={40} h={40} color="red" /></stack>`, tag: /<stack\b/ },
  { name: "freeform frame", jsx: `<frame id="s" x={0} y={0} w={300} h={200}><rect id="a" x={10} y={10} w={40} h={40} color="blue" /><rect id="b" x={60} y={10} w={40} h={40} color="red" /></frame>`, tag: /<frame\b/ },
]) {
  test(`deleting a ${container.name} with children removes its whole subtree from source`, async ({ page }) => {
    save(FILE, scene(container.jsx + `<rect id="keep" x={400} y={0} w={40} h={40} color="green" />`));
    await openEditor(page, { pageName: "Diagrams" });
    await expectEditorSyncIdle(page, { ms: 400 });
    const id = (await shapes(page))[K("0")]!.id;
    await page.evaluate((shapeId) => { (window as any).__solidrawEditor.deleteShapes([shapeId]); }, id);
    await expect.poll(() => read(FILE)).not.toMatch(container.tag);
    await expectEditorSyncIdle(page);
    expectParses(FILE);
    expect(read(FILE)).not.toMatch(/id="[ab]"/);
    expect(tag("keep")).toMatch(/color="green"/);
    expect(await shapes(page)).not.toHaveProperty(K("0"));
  });
}

test("duplicating a stack keeps it a flow container with its children", async ({ page }) => {
  save(FILE, scene(`<stack id="s" x={20} y={20} direction="row" gap={10} padding={[8, 16]} w={300}><rect id="a" w="fill" h={40} color="blue" /><rect id="b" w="fill" h={40} color="red" /></stack>`));
  await openEditor(page, { pageName: "Diagrams" });
  await expectEditorSyncIdle(page, { ms: 400 });
  const id = (await shapes(page))[K("0")]!.id;
  await page.evaluate((shapeId) => {
    const ed = (window as any).__solidrawEditor;
    ed.duplicateShapes([shapeId], { x: 0, y: 200 });
  }, id);
  await expect.poll(() => (read(FILE).match(/<stack\b/g) ?? []).length).toBe(2);
  await expectEditorSyncIdle(page);
  expectParses(FILE);
  const src = read(FILE);
  const copy = src.slice(src.lastIndexOf("<stack"));
  const copyTag = copy.slice(0, copy.indexOf(">") + 1);
  expect(copyTag).toMatch(/\bdirection="row"/);
  expect(copyTag).toMatch(/\bgap=\{10\}/);
  expect(copyTag).toMatch(/\bpadding=\{\[8,16\]\}/);
  expect(copyTag).toMatch(/\bw=\{300\}/);
  expect(copyTag).not.toMatch(/\bh=/);
  expect(copyTag).not.toMatch(/\b(color|dash|size)=/);
  const outlines = () => page.evaluate(() => {
    const ed = (window as any).__solidrawEditor;
    return ed.getCurrentPageShapes().filter((s: any) => s.type === "solidraw-stack").map((s: any) => s.props.outline);
  });
  await expect.poll(outlines).toEqual([false, false]);
  const inner = copy.slice(0, copy.indexOf("</stack>"));
  expect((inner.match(/<rect\b/g) ?? []).length).toBe(2);
  expect((inner.match(/\bw="fill"/g) ?? []).length).toBe(2);
  expect(inner).not.toMatch(/<rect\b[^>]*\b[xy]=/);
  expect(inner.indexOf('color="blue"')).toBeLessThan(inner.indexOf('color="red"'));
  expect((src.match(/<rect\b/g) ?? []).length).toBe(4);

  // The copy lays out like the original: (300 - 2*16 - 10) / 2 per child.
  const rects = () => page.evaluate(() => {
    const ed = (window as any).__solidrawEditor;
    return ed.getCurrentPageShapes()
      .filter((s: any) => s.type !== "solidraw-stack" && ed.getShape(s.parentId)?.type === "solidraw-stack" && !s.meta?.solidrawKey?.endsWith("#0.0") && !s.meta?.solidrawKey?.endsWith("#0.1"))
      .map((s: any) => s.props.w);
  });
  await expect.poll(rects).toEqual([129, 129]);
});

test("duplicating a flow child adds an attached sibling", async ({ page }) => {
  save(FILE, scene(`<stack id="s" direction="column" gap={10}><rect id="a" w={80} h="fill" color="blue" /><rect id="b" w={120} h={40} color="red" /></stack>`));
  await openEditor(page, { pageName: "Diagrams" });
  await expectEditorSyncIdle(page, { ms: 400 });
  const id = (await shapes(page))[K("0.0")]!.id;
  await page.evaluate((shapeId) => {
    const ed = (window as any).__solidrawEditor;
    ed.duplicateShapes([shapeId], { x: 300, y: 0 });
  }, id);
  await expect.poll(() => (read(FILE).match(/<rect\b/g) ?? []).length).toBe(3);
  await expectEditorSyncIdle(page);
  expectParses(FILE);
  const src = read(FILE);
  const inner = src.slice(src.indexOf("<stack"), src.indexOf("</stack>"));
  expect((inner.match(/<rect\b/g) ?? []).length).toBe(3);
  expect((inner.match(/\bh="fill"/g) ?? []).length).toBe(2);
  expect(inner).not.toMatch(/<rect\b[^>]*\b[xy]=/);
});

test("restore to auto layout action removes x/y and reopens the gap", async ({ page }) => {
  const source = scene(`
    <frame id="board" direction="column" w={500} padding={20} gap={10} h="hug">
      <rect id="a" w="fill" h={60} color="blue" fill="semi" dash="solid" />
      <rect id="b" x={5} y={300} w="fill" h={60} color="green" fill="semi" dash="solid" />
      <rect id="c" w="fill" h={60} color="red" fill="semi" dash="solid" />
    </frame>
  `);
  save(FILE, source);
  await openEditor(page, { pageName: "Diagrams" });
  await expectEditorSyncIdle(page, { ms: 400 });
  const id = (await shapes(page))[K("0.1")]!.id;
  await page.evaluate((shapeId) => {
    const ed = (window as any).__solidrawEditor;
    ed.select(shapeId);
  }, id);
  await expect(page.getByTestId("auto-layout-restore-toolbar")).toBeVisible();
  await page.getByTestId("auto-layout-restore-toolbar").click();
  await expect.poll(() => tag("b")).not.toMatch(/\bx=\{/);
  await expect.poll(() => tag("b")).not.toMatch(/\by=\{/);
  await expectEditorSyncIdle(page);
  const after = await shapes(page);
  expect(after[K("0.1")]?.y).toBeCloseTo(90, 1);
  expect(after[K("0.2")]?.y).toBeCloseTo(160, 1);
});

test("stack with a single child persists, paints its style, and drags as a unit", async ({ page }) => {
  const source = scene(`
    <stack id="box" direction="column" padding={16} w={320} color="blue" fill="semi" dash="solid">
      <rect id="one" w="fill" h={60} color="yellow" fill="semi" dash="solid" />
    </stack>
  `);
  save(FILE, source);
  await openEditor(page, { pageName: "Diagrams" });
  await expectEditorSyncIdle(page, { ms: 400 });
  const initial = await shapes(page);
  expect(initial[K("0")]?.type).toBe("solidraw-stack");
  const shapeId = initial[K("0")]!.id;
  const stackProps = await page.evaluate((id) => (window as any).__solidrawEditor.getShape(id)?.props, shapeId);
  expect(stackProps).toMatchObject({ w: 320, h: 92, color: "blue", fill: "semi", dash: "solid", outline: true });
  expect(initial[K("0.0")]?.x).toBeCloseTo(16, 1);
  expect(initial[K("0.0")]?.y).toBeCloseTo(16, 1);
  expect(initial[K("0.0")]?.w).toBeCloseTo(288, 1);
  await page.evaluate((id) => {
    const ed = (window as any).__solidrawEditor;
    ed.clearHistory();
    ed.select(id);
  }, shapeId);
  const from = await page.evaluate((id) => {
    const ed = (window as any).__solidrawEditor;
    const s = ed.getShape(id)!;
    return ed.pageToScreen({ x: s.x + 8, y: s.y + 8 });
  }, shapeId);
  await dragOnCanvas(page, from, { x: from.x + 60, y: from.y + 40 });
  await expect.poll(() => tag("box")).toMatch(/\bx=\{/);
  await expect.poll(() => tag("box")).toMatch(/\by=\{/);
  await expectEditorSyncIdle(page);
  const moved = await shapes(page);
  expect(moved[K("0")]?.type).toBe("solidraw-stack");
  expect(moved[K("0")]?.x).not.toBeCloseTo(0, 1);
  expect(moved[K("0.0")]?.x).toBeCloseTo(16, 1);
  expect(moved[K("0.0")]?.y).toBeCloseTo(16, 1);
});

test("dragging a flow child out of a stack reparents it to the page and closes the gap", async ({ page }) => {
  const source = scene(`
    <stack id="box" direction="column" gap={10} padding={16} w={300} color="blue" fill="semi" dash="solid">
      <rect id="a" w="fill" h={40} color="green" fill="semi" dash="solid" />
      <rect id="b" w="fill" h={40} color="red" fill="semi" dash="solid" />
    </stack>
  `);
  save(FILE, source);
  await page.goto("/?page=diagrams");
  await page.waitForFunction(() => {
    const ed = (window as any).__solidrawEditor;
    return ed && ed.getCurrentPage().name === "Diagrams" && ed.getCurrentPageShapes().some((s: any) => s.meta?.solidrawKey);
  }, { timeout: 45_000 });
  await expectEditorSyncIdle(page, { ms: 500 });
  const snapshot = await shapes(page);
  const stackId = snapshot[K("0")]!.id;
  const childId = snapshot[K("0.1")]!.id;
  const canvas = await page.getByTestId("canvas").boundingBox();
  const { from, to } = await page.evaluate(({ stackId, childId, right, bottom }) => {
    const ed = (window as any).__solidrawEditor;
    const b = ed.getShapePageBounds(childId);
    return {
      from: ed.pageToScreen({ x: b.x + b.w / 2, y: b.y + b.h / 2 }),
      to: { x: right, y: bottom },
    };
  }, { stackId, childId, right: canvas!.x + canvas!.width - 80, bottom: canvas!.y + canvas!.height - 80 });
  await dragOnCanvas(page, from, to);
  await expect.poll(() => {
    const src = read(FILE);
    const bAt = src.indexOf('id="b"');
    const stackEnd = src.indexOf("</stack>");
    return bAt > stackEnd && stackEnd >= 0;
  }, { timeout: 15_000 }).toBe(true);
  await expectEditorSyncIdle(page);
  expectParses(FILE);
  // The stack's hug height shrinks to its remaining one child.
  const after = await page.evaluate((id) => (window as any).__solidrawEditor.getShape(id)?.props, stackId);
  expect(after.h).toBeCloseTo(16 + 40 + 16, 1);
});

test("resizing a stack writes literal w/h, reflows children, and undo restores hug", async ({ page }) => {
  const source = scene(`
    <stack id="box" direction="column" padding={16} gap={10} w={300} color="blue" fill="semi" dash="solid">
      <rect id="a" w="fill" h={40} color="green" fill="semi" dash="solid" />
      <rect id="b" w="fill" h={40} color="red" fill="semi" dash="solid" />
    </stack>
  `);
  save(FILE, source);
  await openEditor(page, { pageName: "Diagrams" });
  await expectEditorSyncIdle(page, { ms: 400 });
  await page.evaluate(() => { (window as any).__solidrawEditor.clearHistory(); });
  const before = await shapes(page);
  expect(before[K("0")]?.h).toBeCloseTo(122, 1);
  expect(before[K("0.0")]?.w).toBeCloseTo(268, 1);
  const id = before[K("0")]!.id;
  await page.evaluate((shapeId) => {
    const ed = (window as any).__solidrawEditor;
    ed.updateShape({ id: shapeId, type: "solidraw-stack", props: { w: 420, h: 160 } });
  }, id);
  await expect.poll(() => tag("box")).toMatch(/\bw=\{420\}/);
  await expect.poll(() => tag("box")).toMatch(/\bh=\{160\}/);
  await expectEditorSyncIdle(page);
  const resized = await shapes(page);
  expect(resized[K("0.0")]?.w).toBeCloseTo(388, 1);
  await focusTldrawApplication(page, undefined, { escape: false });
  await page.keyboard.press("ControlOrMeta+z");
  await expect.poll(() => tag("box")).not.toMatch(/\bh=\{/);
  await expectEditorSyncIdle(page);
  const undone = await shapes(page);
  expect(undone[K("0")]?.w).toBeCloseTo(300, 1);
  expect(undone[K("0")]?.h).toBeCloseTo(122, 1);
});

test("headless export waits for flow layout after async mermaid, text and table measurement", async ({ page }) => {
  const originalTmp = process.env.TMPDIR;
  if (originalTmp?.startsWith("/var/")) process.env.TMPDIR = `/private${originalTmp}`;
  const project = createExportProject({
    extraPages: {
      "flow-export.tsx": `/** @solidraw-page-id solidraw-flow-export-1 */
export const name = "Flow export";
export default function FlowExportPage() {
  return (
    <frame id="board" direction="column" w={700} padding={20} gap={16} name="Flow export">
      <mermaid id="diagram">{\`flowchart LR
  A[Link] --> B[Cookie] --> C[Signup]\`}</mermaid>
      <stack id="note" direction="column" gap={8} padding={12} w="fill" color="light-blue" fill="semi" dash="solid">
        <text w="fill" size="s" font="sans"><b>Browser capture</b>: stores attribution JSON in the session cookie.</text>
        <text w="fill" size="s" font="sans"><b>Transfer</b>: POSTs to /onboarding/attribution with credentials.</text>
      </stack>
      <table id="grid" w="fill" size="s" labelColor="black" color="blue">
        <thead><tr><th>Step</th><th>Outcome</th></tr></thead>
        <tr><td>Ref</td><td>Trimmed and lowercased</td></tr>
        <tr><td>Source</td><td>Final answer wins</td></tr>
      </table>
    </frame>
  );
}
`,
    },
  });
  process.env.TMPDIR = originalTmp;
  const server = await startExportServer(project);
  try {
    await page.goto(exportPageUrl(server, "pages/flow-export.tsx"));
    await page.waitForFunction(() => Boolean((window as any).__solidrawExport));
    const inventory = await page.evaluate(async () => (window as any).__solidrawExport.ready());
    expect(inventory.elements.map((e: { type: string }) => e.type)).toEqual([
      "frame",
      "solidraw-mermaid",
      "solidraw-stack",
      "text",
      "text",
      "solidraw-table",
    ]);
    const key = inventory.elements[0].key;
    const first = await page.evaluate(async (k) => (window as any).__solidrawExport.exportImage([k], {
      format: "png", background: true, darkMode: false, padding: 0, scale: 1,
    }), key);
    const second = await page.evaluate(async (k) => (window as any).__solidrawExport.exportImage([k], {
      format: "png", background: true, darkMode: false, padding: 0, scale: 1,
    }), key);
    // Fixed frame width; hug height includes the async Mermaid picture, both
    // wrapped note texts and the measured table, and is stable across calls.
    expect(first.width).toBe(700);
    expect(first.height).toBeGreaterThan(240);
    expect(second.height).toBe(first.height);

    const svg = await page.evaluate(async (k) => {
      const out = await (window as any).__solidrawExport.exportImage([k], {
        format: "svg", background: true, darkMode: false, padding: 0, scale: 1,
      });
      return atob(out.base64);
    }, key);
    expect(svg).toContain("<svg");
    expect(svg).toContain("<foreignObject");
    expect((svg.match(/<rect\b/g) ?? []).length).toBeGreaterThan(2);
  } finally {
    await server.close();
    removeExportProject(project);
  }
});
