/**
 * Edit the converted native parts through the live canvas and prove the source
 * writes ordinary JSX and survives a reload. This is the follow-on contract T4
 * builds on: no retained Mermaid mode, ordinary shapes only.
 */
import { randomUUID } from "node:crypto";
import path from "node:path";
import { expect, test, type Page } from "@playwright/test";
import { registerExampleIsolation } from "./example-isolation.ts";
import {
  ARTIFACTS, dragOnCanvas, expectEditorSyncIdle, expectParses,
  focusTldrawApplication, openEditor, read, reloadEditor, save,
} from "./helpers.ts";

registerExampleIsolation();
const FILE = path.resolve("examples/basic/pages/diagrams.tsx");
const file = "pages/diagrams.tsx";

const FLOWCHART = `flowchart LR
  A[(Database)] --> B{Decide}
  B -->|yes| C((Done))
  B -.->|no| D([Later])
  C --> E{{Hex}}
  subgraph grp [Cluster]
    E --> F[/Para/]
  end
  D -->|retry| A`;

function scene(source: string) {
  return `/** @solidraw-page-id mermaid-convert-editing */\nexport const name = "Diagrams";\nexport default function Diagrams() { return (<><mermaid x={40} y={40}>{\`${source}\`}</mermaid></>); }\n`;
}

async function call(page: Page, method: string, body: Record<string, unknown>) {
  const response = await page.request.post(`/__solidraw/api/${method}`, { data: body });
  expect(response.ok()).toBe(true);
  return response.json();
}

async function convert(page: Page) {
  const shape = await page.evaluate(() => {
    const ed = (window as any).__solidrawEditor;
    const s = ed.getCurrentPageShapes().find((x: any) => x.type === "solidraw-mermaid");
    return s ? { id: s.id, meta: s.meta } : null;
  });
  expect(shape).toBeTruthy();
  const converted = await page.evaluate((id) => (window as any).__solidrawConvertDiagram(id), shape!.id);
  expect(converted.ok, JSON.stringify(converted)).toBe(true);
  const result = await call(page, "convertMermaidToShapes", {
    file, line: shape!.meta.solidrawLine, column: shape!.meta.solidrawColumn,
    stableId: shape!.meta.solidrawStableId, txId: randomUUID(),
    expectedSource: converted.source, children: converted.children,
  });
  expect(result.ok, JSON.stringify(result)).toBe(true);
  const exists = () => page.evaluate((ids) => {
    const ed = (window as any).__solidrawEditor;
    return ids.every((id: string) => ed.getCurrentPageShapes().some((s: any) => s.meta?.solidrawStableId === id));
  }, result.ids);
  try {
    await expect.poll(exists, { timeout: 15_000 }).toBe(true);
  } catch {
    await page.evaluate(() => (window as any).__solidrawRefreshScene?.());
    await expect.poll(exists, { timeout: 30_000 }).toBe(true);
  }
  return { ids: result.ids as string[], converted };
}

function shapeByText(page: Page, text: string) {
  return page.evaluate((wanted) => {
    const ed = (window as any).__solidrawEditor;
    const flatten = (rt: any) => (rt?.content ?? []).flatMap((b: any) => (b.content ?? []).map((c: any) => c.text ?? "")).join("");
    const s = ed.getCurrentPageShapes().find((x: any) => x.type === "text" && flatten(x.props.richText).trim() === wanted);
    if (!s) return null;
    const b = ed.getShapePageBounds(s.id);
    return { id: s.id, parentId: s.parentId, x: s.x, y: s.y, bounds: [b.x, b.y, b.w, b.h], text: flatten(s.props.richText) };
  }, text);
}

test("the replacement group inherits the diagram tag transform", async ({ page }) => {
  test.setTimeout(120_000);
  save(FILE, `/** @solidraw-page-id mermaid-convert-transform */\nexport const name = "Diagrams";\nexport default function Diagrams() { return (<><mermaid x={40} y={40} rotation={30} opacity={0.5}>{\`flowchart LR\n  A[One] --> B{Two}\`}</mermaid></>); }\n`);
  await openEditor(page, { pageName: "Diagrams" });
  await expect.poll(() => page.evaluate(() => {
    const ed = (window as any).__solidrawEditor;
    const s = ed.getCurrentPageShapes().find((x: any) => x.type === "solidraw-mermaid");
    return Boolean(s && s.props.fontReady && s.props.w > 0);
  }), { timeout: 45_000 }).toBe(true);
  const converted = await convert(page);
  const group = await page.evaluate((id) => {
    const ed = (window as any).__solidrawEditor;
    const s = ed.getCurrentPageShapes().find((x: any) => x.meta?.solidrawStableId === id);
    return s ? { x: s.x, y: s.y, rotation: s.rotation, opacity: s.opacity, bounds: (() => { const b = ed.getShapePageBounds(s.id); return [b.x, b.y, b.w, b.h]; })() } : null;
  }, converted.ids[0]);
  expect(group).toBeTruthy();
  expect(group!.x).toBeCloseTo(40, 6);
  expect(group!.y).toBeCloseTo(40, 6);
  expect(group!.rotation).toBeCloseTo(Math.PI / 6, 6);
  expect(group!.opacity).toBeCloseTo(0.5, 6);
  const source = expectParses(FILE);
  expect(source).toContain("<group x={40} y={40} rotation={30} opacity={0.5}>");
  expect(source).not.toContain("<mermaid");
  await page.screenshot({ path: path.join(ARTIFACTS, "mermaid-convert-transform-group.png") });
});

async function setupDiagram(page: Page) {
  save(FILE, scene(FLOWCHART));
  await openEditor(page, { pageName: "Diagrams" });
  await expect.poll(() => page.evaluate(() => {
    const ed = (window as any).__solidrawEditor;
    const s = ed.getCurrentPageShapes().find((x: any) => x.type === "solidraw-mermaid");
    return Boolean(s && s.props.fontReady && s.props.w > 0);
  }), { timeout: 45_000 }).toBe(true);
  return convert(page);
}

test("moving a converted node group writes JSX, keeps arrows unbound, and persists", async ({ page }) => {
  test.setTimeout(120_000);
  await setupDiagram(page);
  const start = await shapeByText(page, "Database");
  expect(start).toBeTruthy();
  const groupId = start!.parentId as string;
  const stable = await page.evaluate((id) => (window as any).__solidrawEditor.getShape(id).meta.solidrawStableId, groupId);
  const arrowsBefore = await page.evaluate(() => {
    const ed = (window as any).__solidrawEditor;
    return ed.getCurrentPageShapes().filter((s: any) => s.type === "arrow").map((s: any) => ({ id: s.id, start: s.props.start, end: s.props.end, bend: s.props.bend, rotation: s.rotation, bindings: ed.getBindingsFromShape(s.id, "arrow").length }));
  });
  const before = await page.evaluate((id) => {
    const ed = (window as any).__solidrawEditor;
    const s = ed.getShape(id);
    const b = ed.getShapePageBounds(id);
    return { x: s.x, y: s.y, screen: ed.pageToScreen({ x: b.x + b.w / 2, y: b.y + b.h / 2 }) };
  }, groupId);
  const sourceBefore = read(FILE);
  await page.evaluate((id) => { (window as any).__solidrawEditor.select(id); }, groupId);
  await dragOnCanvas(page, before.screen, { x: before.screen.x + 70, y: before.screen.y + 35 });
  await expect.poll(() => page.evaluate((id) => (window as any).__solidrawEditor.getShape(id).x, groupId), { timeout: 20_000 }).not.toBe(before.x);
  await expectEditorSyncIdle(page);
  const moved = await page.evaluate((id) => {
    const ed = (window as any).__solidrawEditor;
    const s = ed.getShape(id);
    return { x: s.x, y: s.y };
  }, groupId);
  expect(read(FILE)).not.toBe(sourceBefore);
  expectParses(FILE);
  const arrowsAfter = await page.evaluate(() => {
    const ed = (window as any).__solidrawEditor;
    return ed.getCurrentPageShapes().filter((s: any) => s.type === "arrow").map((s: any) => ({ id: s.id, start: s.props.start, end: s.props.end, bend: s.props.bend, rotation: s.rotation, bindings: ed.getBindingsFromShape(s.id, "arrow").length }));
  });
  expect(arrowsAfter).toEqual(arrowsBefore);
  await reloadEditor(page, { pageName: "Diagrams" });
  const reloaded = await page.evaluate((stableId) => {
    const ed = (window as any).__solidrawEditor;
    const s = ed.getCurrentPageShapes().find((x: any) => x.meta?.solidrawStableId === stableId);
    return s ? { x: s.x, y: s.y } : null;
  }, stable);
  expect(reloaded).toBeTruthy();
  expect(reloaded!.x).toBeCloseTo(moved.x, 2);
  expect(reloaded!.y).toBeCloseTo(moved.y, 2);
  await page.screenshot({ path: path.join(ARTIFACTS, "mermaid-convert-editing-01-moved-node.png") });
});

test("editing a converted label writes text JSX and survives reload", async ({ page }) => {
  test.setTimeout(120_000);
  await setupDiagram(page);
  const start = await shapeByText(page, "Database");
  expect(start).toBeTruthy();
  const center = await page.evaluate((id) => {
    const ed = (window as any).__solidrawEditor;
    const b = ed.getShapePageBounds(id);
    return ed.pageToScreen({ x: b.x + b.w / 2, y: b.y + b.h / 2 });
  }, start!.id);
  const editLabel = async () => {
    await page.evaluate((id) => { (window as any).__solidrawEditor.select(id); }, start!.id);
    await page.waitForTimeout(150);
    await page.mouse.dblclick(center.x, center.y);
    await expect.poll(() => page.evaluate(() => (window as any).__solidrawEditor.getEditingShapeId()), { timeout: 10_000 }).toBe(start!.id);
    const content = page.locator(`[data-shape-id="${start!.id}"] [contenteditable="true"]`).first();
    if (await content.count()) await content.click();
    await page.keyboard.press("ControlOrMeta+a");
    await page.keyboard.type("Launch", { delay: 20 });
    await page.keyboard.press("Escape");
  };
  await editLabel();
  if (!read(FILE).includes('text="Launch"')) await editLabel();
  await expect.poll(() => read(FILE), { timeout: 20_000 }).toContain('text="Launch"');
  expectParses(FILE);
  await reloadEditor(page, { pageName: "Diagrams" });
  await expect.poll(() => page.evaluate(() => {
    const ed = (window as any).__solidrawEditor;
    const flatten = (rt: any) => (rt?.content ?? []).flatMap((b: any) => (b.content ?? []).map((c: any) => c.text ?? "")).join("");
    return ed.getCurrentPageShapes().some((s: any) => s.type === "text" && flatten(s.props.richText).trim() === "Launch");
  }), { timeout: 30_000 }).toBe(true);
});

test("rotating a converted unbound arrow writes JSX and keeps it unbound", async ({ page }) => {
  test.setTimeout(120_000);
  await setupDiagram(page);
  const arrow = await page.evaluate(() => {
    const ed = (window as any).__solidrawEditor;
    const s = ed.getCurrentPageShapes().find((x: any) => x.type === "arrow");
    return s ? { id: s.id, stable: s.meta.solidrawStableId, bindings: ed.getBindingsFromShape(s.id, "arrow").length } : null;
  });
  expect(arrow).toBeTruthy();
  expect(arrow!.bindings).toBe(0);
  for (let attempt = 0; attempt < 3; attempt++) {
    await page.evaluate((id) => {
      const ed = (window as any).__solidrawEditor;
      ed.updateShape({ id, type: "arrow", rotation: Math.PI / 3 });
    }, arrow!.id);
    await page.waitForTimeout(300);
    if (read(FILE).match(/rotation=\{60\}|rotation=\{59\.9/)) break;
  }
  await expect.poll(() => read(FILE), { timeout: 20_000 }).toMatch(/rotation=\{60\}|rotation=\{59\.9/);
  expectParses(FILE);
  await reloadEditor(page, { pageName: "Diagrams" });
  const reloaded = await page.evaluate((stableId) => {
    const ed = (window as any).__solidrawEditor;
    const s = ed.getCurrentPageShapes().find((x: any) => x.meta?.solidrawStableId === stableId);
    return s ? { rotation: s.rotation, bindings: ed.getBindingsFromShape(s.id, "arrow").length } : null;
  }, arrow!.stable);
  expect(reloaded).toBeTruthy();
  expect(reloaded!.rotation).toBeCloseTo(Math.PI / 3, 6);
  expect(reloaded!.bindings).toBe(0);
});

test("dragging a long converted line's vertex writes points JSX and survives reload", async ({ page }) => {
  test.setTimeout(120_000);
  await setupDiagram(page);
  const line = await page.evaluate(() => {
    const ed = (window as any).__solidrawEditor;
    const s = ed.getCurrentPageShapes().find((x: any) => x.type === "line" && x.meta?.solidrawStableId === "0.3.0");
    return s ? { id: s.id, stable: s.meta.solidrawStableId, points: Object.values(s.props.points ?? {}).map((p: any) => [p.x, p.y]) } : null;
  });
  expect(line).toBeTruthy();
  const sourceBefore = read(FILE);
  let afterPoints: any = null;
  for (let attempt = 0; attempt < 4 && !afterPoints; attempt++) {
    const handle = await page.evaluate(({ id, attempt }) => {
      const ed = (window as any).__solidrawEditor;
      ed.select(id);
      const shape = ed.getShape(id);
      const handles = ed.getShapeHandles(id).filter((h: any) => h.type === "vertex");
      const index = Math.max(1, Math.min(handles.length - 2, Math.floor(handles.length * (0.3 + attempt * 0.15))));
      const pt = handles[index];
      const m = ed.getShapePageTransform(shape.id);
      return ed.pageToScreen(m.applyToPoint({ x: pt.x, y: pt.y }));
    }, { id: line!.id, attempt });
    await page.waitForTimeout(200);
    await dragOnCanvas(page, handle, { x: handle.x + 30 + attempt * 6, y: handle.y + 20 + attempt * 6 });
    await expectEditorSyncIdle(page);
    const after = await page.evaluate((id) => {
      const s = (window as any).__solidrawEditor.getShape(id);
      return Object.values(s.props.points ?? {}).map((p: any) => [p.x, p.y]);
    }, line!.id);
    if (JSON.stringify(after) !== JSON.stringify(line!.points)) afterPoints = after;
  }
  expect(afterPoints, "vertex drag changed points").toBeTruthy();
  expect(read(FILE)).not.toBe(sourceBefore);
  expectParses(FILE);
  await page.screenshot({ path: path.join(ARTIFACTS, "mermaid-convert-editing-02-line-vertex.png") });
  await reloadEditor(page, { pageName: "Diagrams" });
  const reloaded = await page.evaluate((stableId) => {
    const ed = (window as any).__solidrawEditor;
    const s = ed.getCurrentPageShapes().find((x: any) => x.meta?.solidrawStableId === stableId);
    return s ? Object.values(s.props.points ?? {}).map((p: any) => [p.x, p.y]) : null;
  }, line!.stable);
  expect(reloaded).toBeTruthy();
  const rounded = afterPoints.map((p: any) => p.map((n: number) => Math.round(n * 100) / 100));
  expect(reloaded).toEqual(rounded);
});

test("restyling a converted filled draw writes style JSX and survives reload", async ({ page }) => {
  test.setTimeout(120_000);
  await setupDiagram(page);
  const draw = await page.evaluate(() => {
    const ed = (window as any).__solidrawEditor;
    const s = ed.getCurrentPageShapes().find((x: any) => x.type === "draw");
    return s ? { id: s.id, stable: s.meta.solidrawStableId } : null;
  });
  expect(draw).toBeTruthy();
  await page.evaluate((id) => {
    const ed = (window as any).__solidrawEditor;
    ed.select(id);
    ed.updateShape({ id, type: "draw", props: { color: "green", fill: "solid" } });
  }, draw!.id);
  await expect.poll(() => page.evaluate((id) => (window as any).__solidrawEditor.getShape(id)?.props?.color, draw!.id), { timeout: 10_000 }).toBe("green");
  await expect.poll(() => read(FILE), { timeout: 20_000 }).toMatch(/<draw[^>]*color="green"/);
  expectParses(FILE);
  await reloadEditor(page, { pageName: "Diagrams" });
  const reloaded = await page.evaluate((stableId) => {
    const ed = (window as any).__solidrawEditor;
    const s = ed.getCurrentPageShapes().find((x: any) => x.meta?.solidrawStableId === stableId);
    return s ? { color: s.props.color, fill: s.props.fill } : null;
  }, draw!.stable);
  expect(reloaded).toEqual({ color: "green", fill: "solid" });
});

test("ungrouping a converted node writes child JSX and survives reload", async ({ page }) => {
  test.setTimeout(120_000);
  await setupDiagram(page);
  const text = await shapeByText(page, "Database");
  expect(text).toBeTruthy();
  const groupId = text!.parentId as string;
  const groupsBefore = await page.evaluate(() => (window as any).__solidrawEditor.getCurrentPageShapes().filter((s: any) => s.type === "group").length);
  await page.evaluate((id) => { (window as any).__solidrawEditor.select(id); }, groupId);
  await focusTldrawApplication(page, undefined, { escape: false });
  await page.keyboard.press("ControlOrMeta+Shift+g");
  await expect.poll(() => page.evaluate(() => (window as any).__solidrawEditor.getCurrentPageShapes().filter((s: any) => s.type === "group").length), { timeout: 20_000 }).toBe(groupsBefore - 1);
  await expectEditorSyncIdle(page);
  expectParses(FILE);
  await page.screenshot({ path: path.join(ARTIFACTS, "mermaid-convert-editing-03-ungrouped.png") });
  await reloadEditor(page, { pageName: "Diagrams" });
  const persisted = await page.evaluate(() => {
    const ed = (window as any).__solidrawEditor;
    const flatten = (rt: any) => (rt?.content ?? []).flatMap((b: any) => (b.content ?? []).map((c: any) => c.text ?? "")).join("");
    return {
      groups: ed.getCurrentPageShapes().filter((s: any) => s.type === "group").length,
      database: ed.getCurrentPageShapes().some((s: any) => s.type === "text" && flatten(s.props.richText).trim() === "Database"),
    };
  });
  expect(persisted.groups).toBe(groupsBefore - 1);
  expect(persisted.database).toBe(true);
});
