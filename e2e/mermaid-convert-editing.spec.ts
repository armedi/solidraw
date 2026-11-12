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
  }), { timeout: 30_000 }).toBe(true);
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

test("converted native parts edit as ordinary JSX and survive reload", async ({ page }) => {
  test.setTimeout(240_000);
  save(FILE, scene(FLOWCHART));
  await openEditor(page, { pageName: "Diagrams" });
  await expect.poll(() => page.evaluate(() => {
    const ed = (window as any).__solidrawEditor;
    const s = ed.getCurrentPageShapes().find((x: any) => x.type === "solidraw-mermaid");
    return Boolean(s && s.props.fontReady && s.props.w > 0);
  }), { timeout: 30_000 }).toBe(true);
  await convert(page);

  const sourceAfterConvert = expectParses(FILE);
  expect(sourceAfterConvert).toContain("<group");
  expect(sourceAfterConvert).not.toContain("<mermaid");

  // 1. Move the Start node's group.
  const start = await shapeByText(page, "Database");
  expect(start).toBeTruthy();
  const groupId = start!.parentId as string;
  const arrowsBeforeMove = await page.evaluate(() => {
    const ed = (window as any).__solidrawEditor;
    return ed.getCurrentPageShapes().filter((s: any) => s.type === "arrow").map((s: any) => ({ id: s.id, start: s.props.start, end: s.props.end, bend: s.props.bend, rotation: s.rotation, bindings: ed.getBindingsFromShape(s.id, "arrow").length }));
  });
  const beforeGroup = await page.evaluate((id) => {
    const ed = (window as any).__solidrawEditor;
    const s = ed.getShape(id);
    const b = ed.getShapePageBounds(id);
    return { x: s.x, y: s.y, screen: ed.pageToScreen({ x: b.x + b.w / 2, y: b.y + b.h / 2 }) };
  }, groupId);
  await page.evaluate((id) => { (window as any).__solidrawEditor.select(id); }, groupId);
  await dragOnCanvas(page, beforeGroup.screen, { x: beforeGroup.screen.x + 70, y: beforeGroup.screen.y + 35 });
  await expect.poll(() => page.evaluate((id) => (window as any).__solidrawEditor.getShape(id).x, groupId), { timeout: 20_000 })
    .not.toBe(beforeGroup.x);
  await expectEditorSyncIdle(page);
  const afterGroup = await page.evaluate((id) => {
    const ed = (window as any).__solidrawEditor;
    const s = ed.getShape(id);
    return { x: s.x, y: s.y };
  }, groupId);
  const arrowsAfterMove = await page.evaluate(() => {
    const ed = (window as any).__solidrawEditor;
    return ed.getCurrentPageShapes().filter((s: any) => s.type === "arrow").map((s: any) => ({ id: s.id, start: s.props.start, end: s.props.end, bend: s.props.bend, rotation: s.rotation, bindings: ed.getBindingsFromShape(s.id, "arrow").length }));
  });
  expect(arrowsAfterMove).toEqual(arrowsBeforeMove);
  const movedSource = expectParses(FILE);
  expect(movedSource).not.toBe(sourceAfterConvert);
  await page.screenshot({ path: path.join(ARTIFACTS, "mermaid-convert-editing-01-moved-node.png") });

  // 2. Edit a label's text on canvas.
  const startMoved = await shapeByText(page, "Database");
  const startCenter = await page.evaluate((id) => {
    const ed = (window as any).__solidrawEditor;
    const b = ed.getShapePageBounds(id);
    return ed.pageToScreen({ x: b.x + b.w / 2, y: b.y + b.h / 2 });
  }, startMoved!.id);
  await page.mouse.dblclick(startCenter.x, startCenter.y);
  await expect.poll(() => page.evaluate(() => !!(window as any).__solidrawEditor.getEditingShapeId())).toBe(true);
  await page.keyboard.press("ControlOrMeta+a");
  await page.keyboard.type("Launch", { delay: 20 });
  await page.keyboard.press("Escape");
  await expect.poll(() => read(FILE), { timeout: 20_000 }).toContain('text="Launch"');

  // 3. Rotate the unbound arrow as a whole. It must stay unbound.
  const arrow = await page.evaluate(() => {
    const ed = (window as any).__solidrawEditor;
    const s = ed.getCurrentPageShapes().find((x: any) => x.type === "arrow");
    return s ? { id: s.id, rotation: s.rotation, bindings: ed.getBindingsFromShape(s.id, "arrow").length } : null;
  });
  expect(arrow).toBeTruthy();
  expect(arrow!.bindings).toBe(0);
  await page.evaluate((id) => {
    const ed = (window as any).__solidrawEditor;
    ed.updateShape({ id, type: "arrow", rotation: Math.PI / 3 });
  }, arrow!.id);
  await expect.poll(() => read(FILE), { timeout: 20_000 }).toMatch(/rotation=\{59?\.?9*\d*\}|rotation=\{60\}/);
  await expectEditorSyncIdle(page);

  // 4. Drag a vertex of the long curved route line.
  const line = await page.evaluate(() => {
    const ed = (window as any).__solidrawEditor;
    const s = ed.getCurrentPageShapes().filter((x: any) => x.type === "line").sort((a: any, b: any) => b.props.points ? Object.keys(b.props.points).length - Object.keys(a.props.points).length : 0)[0];
    if (!s) return null;
    const handles = ed.getShapeHandles(s.id).filter((h: any) => h.type === "vertex");
    const m = ed.getShapePageTransform(s.id);
    const mid = handles[Math.floor(handles.length / 2)];
    return { id: s.id, handle: mid ? ed.pageToScreen(m.applyToPoint({ x: mid.x, y: mid.y })) : null, count: handles.length };
  });
  expect(line).toBeTruthy();
  if (line!.handle) {
    await dragOnCanvas(page, line!.handle, { x: line!.handle.x + 24, y: line!.handle.y + 18 });
    await expectEditorSyncIdle(page);
    await page.screenshot({ path: path.join(ARTIFACTS, "mermaid-convert-editing-02-line-vertex.png") });
  }

  // 5. Restyle a filled draw shape (Hex/Para fill is a draw).
  const draw = await page.evaluate(() => {
    const ed = (window as any).__solidrawEditor;
    const s = ed.getCurrentPageShapes().find((x: any) => x.type === "draw");
    return s ? { id: s.id, color: s.props.color } : null;
  });
  if (draw) {
    await page.evaluate((id) => {
      const ed = (window as any).__solidrawEditor;
      ed.select(id);
      ed.updateShape({ id, type: "draw", props: { color: "green", fill: "solid" } });
    }, draw!.id);
    await expect.poll(() => read(FILE), { timeout: 20_000 }).toMatch(/<draw[^>]*color="green"/);
    await expectEditorSyncIdle(page);
  }

  // 6. Ungroup the moved node group.
  const groupsBeforeUngroup = await page.evaluate(() => (window as any).__solidrawEditor.getCurrentPageShapes().filter((s: any) => s.type === "group").length);
  await page.evaluate((id) => { (window as any).__solidrawEditor.select(id); }, groupId);
  await focusTldrawApplication(page, undefined, { escape: false });
  await page.keyboard.press("ControlOrMeta+Shift+g");
  await expect.poll(() => page.evaluate(() => {
    const ed = (window as any).__solidrawEditor;
    return ed.getCurrentPageShapes().some((s: any) => s.type === "text" && (s.props.richText?.content ?? []).some((b: any) => (b.content ?? []).some((c: any) => c.text === "Launch")));
  }), { timeout: 20_000 }).toBe(true);
  await expectEditorSyncIdle(page);
  await page.screenshot({ path: path.join(ARTIFACTS, "mermaid-convert-editing-03-ungrouped.png") });

  const editedSource = expectParses(FILE);
  expect(editedSource).not.toContain("<mermaid");

  // Reload: everything above must be persistent ordinary JSX.
  await reloadEditor(page, { pageName: "Diagrams" });
  const persisted = await page.evaluate(() => {
    const ed = (window as any).__solidrawEditor;
    const flatten = (rt: any) => (rt?.content ?? []).flatMap((b: any) => (b.content ?? []).map((c: any) => c.text ?? "")).join("");
    const arrows = ed.getCurrentPageShapes().filter((s: any) => s.type === "arrow").map((s: any) => ({ rotation: s.rotation, bindings: ed.getBindingsFromShape(s.id, "arrow").length }));
    const draws = ed.getCurrentPageShapes().filter((s: any) => s.type === "draw").map((s: any) => ({ color: s.props.color, fill: s.props.fill }));
    return {
      launch: ed.getCurrentPageShapes().some((s: any) => s.type === "text" && flatten(s.props.richText).trim() === "Launch"),
      mermaid: ed.getCurrentPageShapes().filter((s: any) => s.type === "solidraw-mermaid").length,
      arrows, draws,
      groups: ed.getCurrentPageShapes().filter((s: any) => s.type === "group").length,
    };
  });
  expect(persisted.launch).toBe(true);
  expect(persisted.mermaid).toBe(0);
  expect(persisted.arrows.every((a: any) => a.bindings === 0)).toBe(true);
  expect(persisted.arrows.some((a: any) => Math.abs(a.rotation - Math.PI / 3) < 1e-6)).toBe(true);
  if (draw) expect(persisted.draws.some((d: any) => d.color === "green")).toBe(true);
  expect(persisted.groups).toBe(groupsBeforeUngroup - 1);
  await page.screenshot({ path: path.join(ARTIFACTS, "mermaid-convert-editing-04-reloaded.png") });
});

