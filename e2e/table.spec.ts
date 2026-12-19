import { expect, test, type Page } from "@playwright/test";
import path from "node:path";
import { registerExampleIsolation } from "./example-isolation.ts";
import {
  ARTIFACTS, delayHmr, dragOnCanvas, expectEditorSyncIdle, expectNoUnmanagedShapes, expectParses,
  openEditor, read, reloadEditor, save, shapes,
} from "./helpers.ts";

registerExampleIsolation();
const FILE = path.resolve("examples/basic/pages/canvas.tsx");
const K = (id: string) => `pages/canvas.tsx#${id}`;
const scene = (jsx: string) => `/** @solidraw-page-id solidraw-e2e000000000001 */
export default function CanvasPage() { return (<>
${jsx}
</>); }\n`;

/** The table's cells as the canvas holds them (plain text, for assertions). */
async function tableModel(page: Page, key = K("0")) {
  return page.evaluate((k) => {
    const ed = (window as any).__solidrawEditor;
    const s = ed.getCurrentPageShapes().find((s: any) => s.meta?.solidrawKey === k);
    if (!s) return null;
    const bounds = ed.getShapeGeometry(s).bounds;
    return {
      id: s.id,
      type: s.type,
      x: s.x,
      y: s.y,
      props: s.props,
      w: bounds.w,
      h: bounds.h,
      rows: (s.props.rows ?? []).map((row: any[]) => row.map((cell: any) => ({
        text: (cell.richText?.content ?? []).flatMap((b: any) => (b.content ?? []).map((t: any) => t.text ?? "")).join(""),
        span: cell.span,
        header: cell.header,
        path: cell.path ?? null,
        bare: cell.bare === true,
        color: cell.color ?? null,
        textAlign: cell.textAlign ?? null,
      }))),
    };
  }, key);
}

/**
 * Double click a table cell (by flat index, as the canvas renders it) and type
 * a new value. The cell's own DOM box is the truth about where it is, which
 * keeps the helper independent of the layout maths under test.
 */
async function editCell(page: Page, key: string, index: number, text: string) {
  await expect.poll(async () => (await tableModel(page, key))?.type).toBe("solidraw-table");
  const box = await page.evaluate(({ k, i }) => {
    const ed = (window as any).__solidrawEditor;
    const s = ed.getCurrentPageShapes().find((s: any) => s.meta?.solidrawKey === k)!;
    // Select first so the shape's DOM is mounted and culling cannot hide it.
    ed.select(s.id);
    const host = ed.getContainer();
    const cell = host.querySelector(`[data-table-cell="${i}"]`) as HTMLElement | null;
    if (!cell) return null;
    const r = cell.getBoundingClientRect();
    return { x: r.x + Math.min(r.width / 2, 24), y: r.y + r.height / 2 };
  }, { k: key, i: index });
  if (!box) throw new Error(`table cell ${index} is not rendered`);
  await page.mouse.dblclick(box.x, box.y);
  await page.waitForFunction(() => !!(window as any).__solidrawEditor.getEditingShapeId(), null, { timeout: 15_000 });
  // The editing id is set before the rich-text editor takes focus; select-all
  // and typing sent in between land nowhere (or append to the old text).
  await page.waitForFunction(() => (document.activeElement as HTMLElement | null)?.isContentEditable === true, null, {
    timeout: 15_000,
  });
  await page.keyboard.press("ControlOrMeta+a");
  await page.keyboard.type(text);
  // Escape completes the rich-text edit (tldraw's own "click away" path).
  await page.keyboard.press("Escape");
  await expect
    .poll(() => page.evaluate(() => (window as any).__solidrawEditor.getEditingShapeId()), { timeout: 15_000 })
    .toBe(null);
}

test("a table renders as one shape from bare and sectioned rows, with colSpan and per-cell overrides", async ({ page }) => {
  save(FILE, scene(`
  <table x={40} y={40} w={420}>
    <thead><tr><th>Endpoint</th><th colSpan={2}>Latency</th></tr></thead>
    <tbody>
      <tr><td>Auth</td><td><text textAlign="end" color="green">12ms</text></td><td>OK</td></tr>
      <tr><td><b>Search</b></td><td><text textAlign="end">30ms</text></td><td>Slow</td></tr>
    </tbody>
  </table>`));
  await openEditor(page);
  const table = await tableModel(page);
  expect(table?.type).toBe("solidraw-table");
  expect(table!.rows.map((r: any[]) => r.length)).toEqual([2, 3, 3]);
  expect(table!.rows[0][1].span).toBe(2);
  expect(table!.rows[0][0].header).toBe(true);
  expect(table!.rows[1][0].header).toBe(false);
  expect(table!.rows[1][1]).toMatchObject({ text: "12ms", textAlign: "end", color: "green" });
  // `w` is the source's width, and the height is computed from the wrapped rows.
  expect(table!.props.w).toBe(420);
  expect(table!.w).toBeCloseTo(420, 0);
  expect(table!.h).toBeGreaterThan(0);
  // One shape, no stray text shapes for the cells.
  expect(await page.evaluate(() => (window as any).__solidrawEditor.getCurrentPageShapes().filter((s: any) => s.meta?.solidrawKey).map((s: any) => s.type))).toEqual(["solidraw-table"]);
  await expectNoUnmanagedShapes(page);
  await page.screenshot({ path: path.join(ARTIFACTS, "table-render.png") });
});

test("a table without w sizes columns to content up to a soft cap", async ({ page }) => {
  save(FILE, scene(`
  <table x={40} y={40}><tr><td>A</td><td>${"Very long header ".repeat(12)}</td></tr></table>`));
  await openEditor(page);
  await expect.poll(async () => (await tableModel(page))?.type).toBe("solidraw-table");
  const table = await tableModel(page);
  expect(table!.props.w).toBe(0);
  // Capped at the soft wrap width, so the table cannot explode off the frame.
  expect(table!.w).toBeLessThan(280 + 120);
  expect(table!.h).toBeGreaterThan(20);
});

test("horizontal resize writes w to source and reflows the height", async ({ page }) => {
  save(FILE, scene(`<table x={40} y={40} w={360}><tr><td>Name</td><td>A longer description that must wrap</td></tr><tr><td>x</td><td>y</td></tr></table>`));
  await openEditor(page);
  await expect.poll(async () => (await tableModel(page))?.type).toBe("solidraw-table");
  const before = await tableModel(page);
  const id = before!.id;
  // Resize through the editor's own resize path (what dragging a side handle
  // commits), so the test asserts onResize and the writeback, not on pointer
  // coordinates relative to the canvas viewport.
  await page.evaluate((shapeId) => {
    const ed = (window as any).__solidrawEditor;
    ed.select(shapeId);
    const bounds = ed.getShapeGeometry(shapeId).bounds;
    ed.resizeShape(shapeId, { x: (bounds.w - 160) / bounds.w, y: 1 }, { dragHandle: "right" });
  }, id);
  const declaredWidth = () => Number((read(FILE).match(/<table[^>]*w=\{([\d.]+)\}/) ?? [])[1]);
  await expect.poll(declaredWidth, { timeout: 20_000 }).toBeLessThan(359);
  const narrowed = declaredWidth();
  expect(narrowed).toBeGreaterThan(100);
  await expectEditorSyncIdle(page);
  expectParses(FILE);
  const resized = await tableModel(page);
  expect(resized!.props.w).toBeLessThan(360);
  // Narrower means taller: the text wraps more.
  expect(resized!.h).toBeGreaterThanOrEqual(before!.h);
  await reloadEditor(page);
  expect((await tableModel(page))!.props.w).toBeCloseTo(resized!.props.w, 1);
});

test("a left-handle resize keeps the right edge fixed and clamps at the minimum", async ({ page }) => {
  save(FILE, scene(`<table x={40} y={40} w={360}><tr><td>a</td><td>b</td></tr></table>`));
  await openEditor(page);
  await expect.poll(async () => (await tableModel(page))?.type).toBe("solidraw-table");
  const before = await tableModel(page);
  const id = before!.id;
  const after = await page.evaluate((shapeId) => {
    const ed = (window as any).__solidrawEditor;
    ed.select(shapeId);
    const bounds = ed.getShapeGeometry(shapeId).bounds;
    ed.resizeShape(shapeId, { x: (bounds.w - 120) / bounds.w, y: 1 }, { dragHandle: "left" });
    const s = ed.getShape(shapeId)!;
    return { x: s.x, w: s.props.w as number, right: ed.getShapePageBounds(shapeId)!.maxX };
  }, id);
  const beforeRight = await page.evaluate((shapeId) => (window as any).__solidrawEditor.getShapePageBounds(shapeId)!.maxX, id);
  // The right edge does not move; the origin absorbs the change.
  expect(after.right).toBeCloseTo(beforeRight, 1);
  expect(after.w).toBeLessThan(360);
  expect(after.x).toBeGreaterThan(before!.x);
  // Squeezing far below the minimum clamps rather than inverting the table.
  const clamped = await page.evaluate((shapeId) => {
    const ed = (window as any).__solidrawEditor;
    ed.resizeShape(shapeId, { x: 0.01, y: 1 }, { dragHandle: "left" });
    const s = ed.getShape(shapeId)!;
    return { w: s.props.w as number, x: s.x };
  }, id);
  expect(clamped.w).toBeGreaterThan(0);
  await expectEditorSyncIdle(page);
  expectParses(FILE);
});

test("the style panel edits table color, fill, dash, font and size into source", async ({ page }) => {
  save(FILE, scene(`<table x={40} y={40} w={360}><tr><th>Header</th></tr><tr><td>Body</td></tr></table>`));
  await openEditor(page);
  await expect.poll(async () => (await tableModel(page))?.type).toBe("solidraw-table");
  const id = (await tableModel(page))!.id;
  await page.evaluate((shapeId) => { (window as any).__solidrawEditor.select(shapeId); }, id);
  await page.waitForTimeout(300);
  // Drive tldraw's own style panel buttons: they use the same code path a
  // person does, and prove the panel offers the control for this shape type.
  const click = async (testId: string) => {
    const button = page.getByTestId(testId);
    await button.waitFor({ state: "visible", timeout: 15_000 });
    await button.click();
  };
  await click("style.color.blue");
  await click("style.fill.semi");
  await click("style.dash.dashed");
  await click("style.font.mono");
  await click("style.size.l");
  await expect.poll(() => read(FILE), { timeout: 20_000 }).toMatch(/<table[^>]*color="blue"/);
  await expect.poll(() => read(FILE)).toContain('fill="semi"');
  await expect.poll(() => read(FILE)).toContain('dash="dashed"');
  await expect.poll(() => read(FILE)).toContain('font="mono"');
  await expect.poll(() => read(FILE)).toContain('size="l"');
  await expectEditorSyncIdle(page);
  expectParses(FILE);
  await page.screenshot({ path: path.join(ARTIFACTS, "table-style-panel.png") });
});

test("editing a jagged table addresses the clicked cell, never a padding gap", async ({ page }) => {
  save(FILE, scene(`<table x={40} y={40} w={360}><tr><td>only</td></tr><tr><td>a</td><td>b</td><td>c</td></tr></table>`));
  await openEditor(page);
  await expect.poll(async () => (await tableModel(page))?.type).toBe("solidraw-table");
  // Row 0 has one cell; the layout pads it to three. Editing the pad must be
  // ignored rather than writing to the second row's cells.
  const pad = await page.evaluate((k) => {
    const ed = (window as any).__solidrawEditor;
    const s = ed.getCurrentPageShapes().find((s: any) => s.meta?.solidrawKey === k)!;
    ed.select(s.id);
    const host = ed.getContainer();
    const boxes = [...host.querySelectorAll("[data-table-cell]")] as HTMLElement[];
    // The last two boxes of row 0 are padding.
    const r = boxes[1]!.getBoundingClientRect();
    return { x: r.x + Math.min(r.width / 2, 24), y: r.y + r.height / 2 };
  }, K("0"));
  await page.mouse.dblclick(pad.x, pad.y);
  await page.waitForTimeout(600);
  const editing = await page.evaluate(() => (window as any).__solidrawEditor.getEditingShapeId());
  if (editing) {
    await page.keyboard.press("ControlOrMeta+a");
    await page.keyboard.type("WRONG");
    await page.keyboard.press("Escape");
    await page.waitForTimeout(500);
  }
  expect(read(FILE)).not.toContain("WRONG");
  // Editing the real cells of the second row still lands on the right cell.
  await editCell(page, K("0"), 4, "middle");
  await expect.poll(() => read(FILE), { timeout: 20_000 }).toContain("<td>a</td><td>middle</td><td>c</td>");
  await expectEditorSyncIdle(page);
  expectParses(FILE);
});

test("double-click editing a bare cell rewrites its JSX children; a marked edit upgrades to <text richText>", async ({ page }) => {
  save(FILE, scene(`<table x={40} y={40} w={360}><tr><td>Auth</td><td>OK</td></tr></table>`));
  await openEditor(page);
  await expect.poll(async () => (await tableModel(page))?.type).toBe("solidraw-table");
  await editCell(page, K("0"), 0, "Login");
  await expect.poll(() => read(FILE), { timeout: 20_000 }).toContain("<td>Login</td>");
  await expectEditorSyncIdle(page);
  expectParses(FILE);
  expect(read(FILE)).not.toContain("<text");
  // A second edit on the neighbouring cell stays independent.
  await editCell(page, K("0"), 1, "Fine");
  await expect.poll(() => read(FILE), { timeout: 20_000 }).toMatch(/<td>Login<\/td><td>Fine<\/td>/);
  await expectEditorSyncIdle(page);
  // Formatting the active cell (Ctrl+B) must upgrade it to richText markup.
  const point = await page.evaluate((k) => {
    const ed = (window as any).__solidrawEditor;
    const s = ed.getCurrentPageShapes().find((s: any) => s.meta?.solidrawKey === k)!;
    const b = ed.getShapePageBounds(s.id);
    const p = ed.pageToScreen({ x: b.x + Math.min(b.w / 2, 24), y: b.y + b.h / 2 });
    return { x: p.x, y: p.y };
  }, K("0"));
  await page.mouse.dblclick(point.x, point.y);
  await page.waitForFunction(() => !!(window as any).__solidrawEditor.getEditingShapeId(), null, { timeout: 15_000 });
  // Apply bold through the editor's own rich-text API: the same call the
  // formatting toolbar makes. The mark, not the typing, is what upgrades the
  // cell to `richText` source.
  await page.evaluate(() => {
    const ed = (window as any).__solidrawEditor;
    ed.getRichTextEditor()?.chain().focus().selectAll().toggleBold().run();
  });
  await page.waitForTimeout(300);
  // Escape completes the rich-text edit (tldraw's own "click away" path).
  await page.keyboard.press("Escape");
  await expect.poll(() => read(FILE), { timeout: 20_000 }).toContain("richText");
  await expectEditorSyncIdle(page);
  expectParses(FILE);
  await page.screenshot({ path: path.join(ARTIFACTS, "table-cell-edit.png") });
});

test("double-click edits an explicit <text> cell and an empty cell", async ({ page }) => {
  save(FILE, scene(`<table x={40} y={40} w={360}><tr><td><text textAlign="end" color="green">12ms</text></td><td /></tr></table>`));
  await openEditor(page);
  await expect.poll(async () => (await tableModel(page))?.type).toBe("solidraw-table");
  await editCell(page, K("0"), 0, "9ms");
  await expect.poll(() => read(FILE), { timeout: 20_000 }).toContain('>9ms</text>');
  await expectEditorSyncIdle(page);
  // The explicit cell keeps its own props.
  expect(read(FILE)).toContain('textAlign="end"');
  expect(read(FILE)).toContain('color="green"');
  await editCell(page, K("0"), 1, "Filled");
  await expect.poll(() => read(FILE), { timeout: 20_000 }).toContain("<td>Filled</td>");
  await expectEditorSyncIdle(page);
  expectParses(FILE);
});

test("a dynamic cell refuses the edit and restores the canvas, while the table still moves", async ({ page }) => {
  save(FILE, `/** @solidraw-page-id solidraw-e2e000000000001 */
export default function CanvasPage() {
  const label = "computed";
  return (<table x={40} y={40} w={360}><tr><td>{label}</td><td>Literal</td></tr></table>);
}\n`);
  await openEditor(page);
  await expect.poll(async () => (await tableModel(page))?.type).toBe("solidraw-table");
  const before = await tableModel(page);
  const refused = page.evaluate(() => new Promise<string>((resolve) => {
    window.addEventListener("solidraw:source-edit-refused", (e) => resolve((e as CustomEvent<string>).detail), { once: true });
  }));
  await editCell(page, K("0"), 0, "Should not land").catch(() => undefined);
  const message = await Promise.race([refused, page.waitForTimeout(12_000).then(() => "timeout")]);
  expect(message).not.toBe("timeout");
  await expect.poll(async () => (await tableModel(page))!.rows[0][0].text, { timeout: 20_000 }).toBe("computed");
  expect(read(FILE)).toContain('{label}');
  // The table itself is still movable because its own props are literal.
  await page.evaluate((id) => { (window as any).__solidrawEditor.select(id); }, before!.id);
  const center = await page.evaluate((id) => {
    const ed = (window as any).__solidrawEditor;
    const b = ed.getShapePageBounds(id);
    const p = ed.pageToScreen({ x: b.x + b.w / 2, y: b.y + b.h / 2 });
    return { x: p.x, y: p.y };
  }, before!.id);
  await dragOnCanvas(page, center, { x: center.x + 70, y: center.y + 40 });
  await expect.poll(() => read(FILE), { timeout: 20_000 }).not.toContain("x={40} y={40}");
  await expectEditorSyncIdle(page);
  expectParses(FILE);
});

test("a late scene update for an earlier move never pulls the table back from a newer one", async ({ page }) => {
  save(FILE, scene(`<table x={40} y={40} w={360}><tr><th>Name</th></tr><tr><td>Value</td></tr></table>`));
  const hmr = await delayHmr(page);
  await openEditor(page);
  await expect.poll(async () => (await tableModel(page))?.type).toBe("solidraw-table");
  const position = () => page.evaluate((k) => {
    const ed = (window as any).__solidrawEditor;
    const s = ed.getCurrentPageShapes().find((s: any) => s.meta?.solidrawKey === k);
    const b = ed.getShapePageBounds(s.id);
    return { x: s.x as number, y: s.y as number, center: ed.pageToScreen({ x: b.x + b.w / 2, y: b.y + b.h / 2 }) as { x: number; y: number } };
  }, K("0"));
  // The first move is written, but its module update is held back so it
  // arrives only after the second move has been released.
  hmr.hold();
  const start = await position();
  await dragOnCanvas(page, start.center, { x: start.center.x + 100, y: start.center.y + 60 });
  await expect.poll(() => read(FILE), { timeout: 20_000 }).not.toContain("x={40} y={40}");
  const first = await position();
  // Press again only after tldraw's double-click window: a second press on the
  // same spot would open the cell editor instead of starting a drag.
  await page.waitForTimeout(600);
  await dragOnCanvas(page, first.center, { x: first.center.x + 100, y: first.center.y + 60 });
  const second = await position();
  expect(second.x - first.x).toBeGreaterThan(20);
  await page.evaluate((k) => {
    const ed = (window as any).__solidrawEditor;
    const seen: Array<{ x: number; y: number }> = ((window as any).__tablePositions = []);
    ed.store.listen((e: any) => {
      for (const [, to] of Object.values(e.changes.updated) as any[]) {
        if (to.meta?.solidrawKey === k) seen.push({ x: to.x, y: to.y });
      }
    });
  }, K("0"));
  // Let the second move's write-back start while the first update is still late.
  await page.waitForTimeout(1500);
  hmr.release();
  await expect.poll(() => read(FILE), { timeout: 20_000 }).toContain(`x={${Math.round(second.x * 100) / 100}}`);
  await expectEditorSyncIdle(page);
  const seen = await page.evaluate(() => (window as any).__tablePositions as Array<{ x: number; y: number }>);
  for (const p of seen) {
    expect(Math.abs(p.x - second.x)).toBeLessThan(1);
    expect(Math.abs(p.y - second.y)).toBeLessThan(1);
  }
  expectParses(FILE);
});

test("a late scene update for an earlier move never reverts a newer width change", async ({ page }) => {
  save(FILE, scene(`<table x={40} y={40} w={360}><tr><th>Name</th></tr><tr><td>Value</td></tr></table>`));
  const hmr = await delayHmr(page);
  await openEditor(page);
  await expect.poll(async () => (await tableModel(page))?.type).toBe("solidraw-table");
  const update = (patch: Record<string, unknown>) => page.evaluate(([k, patch]) => {
    const ed = (window as any).__solidrawEditor;
    const s = ed.getCurrentPageShapes().find((s: any) => s.meta?.solidrawKey === k);
    ed.updateShape({ id: s.id, type: s.type, ...(patch as object) });
  }, [K("0"), patch] as const);
  // The move is written, but its module update (which still has w={360}) is
  // held back until after the width change.
  hmr.hold();
  await update({ x: 140 });
  await expect.poll(() => read(FILE), { timeout: 20_000 }).toContain("x={140}");
  await update({ props: { w: 480 } });
  await page.evaluate((k) => {
    const ed = (window as any).__solidrawEditor;
    const seen: number[] = ((window as any).__tableWidths = []);
    ed.store.listen((e: any) => {
      for (const [, to] of Object.values(e.changes.updated) as any[]) {
        if (to.meta?.solidrawKey === k) seen.push(to.props.w);
      }
    });
  }, K("0"));
  await page.waitForTimeout(1500);
  hmr.release();
  await expect.poll(() => read(FILE), { timeout: 20_000 }).toContain("w={480}");
  await expectEditorSyncIdle(page);
  const seen = await page.evaluate(() => (window as any).__tableWidths as number[]);
  for (const w of seen) expect(w).toBe(480);
  expectParses(FILE);
});

test("duplicate creates a second literal table and delete removes it", async ({ page }) => {
  save(FILE, scene(`<table x={40} y={40} w={360}><tr><th>Name</th></tr><tr><td>Value</td></tr></table>`));
  await openEditor(page);
  await expect.poll(async () => (await tableModel(page))?.type).toBe("solidraw-table");
  const id = (await tableModel(page))!.id;
  await page.evaluate((shapeId) => {
    const ed = (window as any).__solidrawEditor;
    ed.select(shapeId);
    ed.duplicateShapes([shapeId], { x: 40, y: 220 });
  }, id);
  await expect.poll(() => (read(FILE).match(/<table/g) ?? []).length, { timeout: 20_000 }).toBe(2);
  await expectEditorSyncIdle(page);
  expectParses(FILE);
  const tables = await page.evaluate(() => (window as any).__solidrawEditor.getCurrentPageShapes().filter((s: any) => s.type === "solidraw-table"));
  expect(tables).toHaveLength(2);
  expect((await tableModel(page, K("1")))?.rows).toEqual([[{ text: "Name", span: 1, header: true, path: "0.0", bare: true, color: null, textAlign: null }], [{ text: "Value", span: 1, header: false, path: "1.0", bare: true, color: null, textAlign: null }]]);
  await page.evaluate((shapeId) => (window as any).__solidrawEditor.deleteShapes([shapeId]), tables[1].id);
  await expect.poll(() => (read(FILE).match(/<table/g) ?? []).length, { timeout: 20_000 }).toBe(1);
  await expectEditorSyncIdle(page);
  expectParses(FILE);
});

test("solidraw export renders a table as crisp SVG and PNG with no foreignObject of its own", async ({ page }) => {
  const { createExportProject, exportPageUrl, removeExportProject, startExportServer } = await import("./export-harness.ts");
  const project = createExportProject({
    extraPages: {
      "table-export.tsx": `/** @solidraw-page-id solidraw-e2e000000000901 */
export default function TablePage() {
  return (
    <table x={40} y={40} w={420} color="blue" labelColor="black" fill="semi" dash="dashed" font="sans" size="m">
      <thead><tr><th>Endpoint</th><th colSpan={2}>Latency</th></tr></thead>
      <tbody>
        <tr><td>Auth</td><td><text textAlign="end" color="green">12ms</text></td><td>OK</td></tr>
        <tr><td>Search</td><td><text textAlign="end">30ms</text></td><td>Slow</td></tr>
      </tbody>
    </table>
  );
}
`,
    },
  });
  const server = await startExportServer(project);
  try {
    await page.goto(exportPageUrl(server, "pages/table-export.tsx"));
    await page.waitForFunction(() => Boolean((window as any).__solidrawExport));
    const inventory = await page.evaluate(async () => (window as any).__solidrawExport.ready());
    expect(inventory.elements.map((e: { type: string }) => e.type)).toEqual(["solidraw-table"]);
    const key = inventory.elements[0].key;

    const svg = await page.evaluate(async (k) => {
      const result = await (window as any).__solidrawExport.exportImage([k], { format: "svg", background: false, darkMode: false, padding: 8, scale: 1 });
      return { text: atob(result.base64), width: result.width, height: result.height };
    }, key);
    // Real vector output: grid lines, header tint and per-cell rich text.
    expect(svg.text).toContain("<svg");
    expect(svg.text).toContain("<line");
    expect(svg.text).toContain("Endpoint");
    expect(svg.text).toContain("12ms");
    expect(svg.width).toBeGreaterThan(400);
    expect(svg.height).toBeGreaterThan(40);
    // Our own SVG does not use a foreignObject; only tldraw's RichTextSVG may.
    const ourForeignObjects = (svg.text.match(/<foreignObject/g) ?? []).length;
    const richTextSvg = (svg.text.match(/tl-rich-text-svg/g) ?? []).length;
    expect(ourForeignObjects).toBe(richTextSvg);

    const png = await page.evaluate(async (k) => {
      const result = await (window as any).__solidrawExport.exportImage([k], { format: "png", background: false, darkMode: true, padding: 8, scale: 2 });
      return { width: result.width, height: result.height, bytes: result.base64.length };
    }, key);
    expect(png.width).toBeGreaterThan(800);
    expect(png.height).toBeGreaterThan(80);
    expect(png.bytes).toBeGreaterThan(1000);
  } finally {
    await server.close();
    removeExportProject(project);
  }
});
