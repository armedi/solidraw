/**
 * Edit the converted native parts through the live canvas and prove the source
 * writes ordinary JSX and survives a reload. This is the follow-on contract T4
 * builds on: no retained Mermaid mode, ordinary shapes only.
 */
import { randomUUID } from "node:crypto";
import path from "node:path";
import { expect, test, type Page } from "@playwright/test";
import { registerExampleIsolation } from "./example-isolation.ts";
import { dragOnCanvas, expectEditorSyncIdle, expectParses, openEditor, read, reloadEditor, save } from "./helpers.ts";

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
  // The canvas must follow the conversion write without a scene refresh.
  await expect.poll(exists, { timeout: 15_000, message: "the canvas did not follow the conversion write" }).toBe(true);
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

test("a label typed while a slow commit of its first part is in flight is written in full", async ({ page }) => {
  test.setTimeout(120_000);
  await setupDiagram(page);
  await expectEditorSyncIdle(page);
  const start = await shapeByText(page, "Database");
  expect(start).toBeTruthy();
  const known = new Set(["Cluster", "yes", "no", "retry", "Decide", "Done", "Later", "Hex", "Para"]);
  const fileLabel = () => [...read(FILE).matchAll(/<text[^>]*>([^<]*)<\/text>/g)].map((m) => m[1]).filter((x) => !known.has(x));
  // The first flush starts after the scene root resolves; delaying that puts
  // its capture in the middle of the second typing. The server commits that
  // capture at once but answers slower than the scene budget.
  let armed = false;
  let batches = 0;
  await page.route("**/__solidraw/api/resolveSceneRoot", async (route) => {
    if (armed) await new Promise((resolve) => setTimeout(resolve, 600));
    await route.continue().catch(() => {});
  });
  await page.route("**/__solidraw/api/applySourceBatch", async (route) => {
    if (armed && ++batches === 1) {
      const response = await route.fetch();
      await new Promise((resolve) => setTimeout(resolve, 6_500));
      await route.fulfill({ response }).catch(() => {});
      return;
    }
    await route.continue().catch(() => {});
  });
  const center = await page.evaluate((id) => {
    const ed = (window as any).__solidrawEditor;
    const b = ed.getShapePageBounds(id);
    return ed.pageToScreen({ x: b.x + b.w / 2, y: b.y + b.h / 2 });
  }, start!.id);
  const type = async (text: string, delay: number) => {
    await page.evaluate((id) => { (window as any).__solidrawEditor.select(id); }, start!.id);
    await page.waitForTimeout(150);
    await page.mouse.dblclick(center.x, center.y);
    await expect.poll(() => page.evaluate(() => (window as any).__solidrawEditor.getEditingShapeId()), { timeout: 10_000 }).toBe(start!.id);
    await expect.poll(() => page.evaluate(() => !!document.activeElement?.classList.contains("ProseMirror"))).toBe(true);
    await page.keyboard.press("ControlOrMeta+a");
    await page.keyboard.type(text, { delay });
    await page.keyboard.press("Escape");
  };
  armed = true;
  await type("Launch", 20);
  await type("Launch", 150);
  await expect.poll(fileLabel, { timeout: 30_000 }).toEqual(["Launch"]);
  await expectEditorSyncIdle(page);

  expect(batches).toBeGreaterThan(1);
  expect(fileLabel()).toEqual(["Launch"]);
  // Idle is not "the canvas has applied the last write": wait for the canvas
  // labels to agree with the file.
  await expect.poll(() => page.evaluate((known) => {
    const ed = (window as any).__solidrawEditor;
    const flatten = (rt: any) => (rt?.content ?? []).flatMap((b: any) => (b.content ?? []).map((c: any) => c.text ?? "")).join("");
    return ed.getCurrentPageShapes().filter((s: any) => s.type === "text").map((s: any) => flatten(s.props.richText).trim()).filter((x: string) => !known.includes(x));
  }, [...known]), { timeout: 20_000 }).toEqual(["Launch"]);
  await expect(page.getByTestId("scene-error")).toHaveCount(0);
});

test("dragging a long converted line's vertex writes points JSX and survives reload", async ({ page }) => {
  test.setTimeout(120_000);
  await setupDiagram(page);
  // Pick the line with the most vertices: its structural id depends on the
  // converter's output order, which is not this test's contract.
  const line = await page.evaluate(() => {
    const ed = (window as any).__solidrawEditor;
    const lines = ed.getCurrentPageShapes().filter((x: any) => x.type === "line");
    const s = lines.sort((a: any, b: any) =>
      Object.keys(b.props.points ?? {}).length - Object.keys(a.props.points ?? {}).length)[0];
    return s ? { id: s.id, stable: s.meta.solidrawStableId, points: Object.values(s.props.points ?? {}).map((p: any) => [p.x, p.y]) } : null;
  });
  expect(line).toBeTruthy();
  const sourceBefore = read(FILE);
  // A vertex drag that misses the handle translates the whole line, leaving its
  // relative points unchanged. Try a few interior vertices until one moves.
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
