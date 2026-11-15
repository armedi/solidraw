/**
 * A canvas-created shape is provisional from the moment its insert batch is
 * built until the server returns its locator. There is no source locator in
 * that window, so a follow-up edit has nothing to name: it must be queued and
 * replayed once the shape is adopted, or refused visibly with the canvas
 * restored. Each test holds the real insert request with a Playwright route and
 * makes the follow-up edit with real pointer and keyboard events; the file
 * bytes, the canvas and the refusal banner are the assertions.
 */
import path from "node:path";
import { expect, test, type Page } from "@playwright/test";
import { registerExampleIsolation } from "./example-isolation.ts";
import { delayHmr, dragOnCanvas, expectEditorSyncIdle, expectParses, openEditor, read, save, shapes } from "./helpers.ts";

registerExampleIsolation();
const FILE = path.resolve("examples/basic/pages/diagrams.tsx");
const fixture = (jsx: string) => `/** @solidraw-page-id solidraw-e2e000000000004 */
export const name = "Diagrams";
export default function DiagramsPage() {
  return <>${jsx}</>;
}
`;
const ONE_GEO = fixture(`<geo x={100} y={100} w={100} h={60} />`);

/**
 * Hold the first `hold` batch requests before they reach the server. A held
 * request is a real in-flight insert; later requests pass through untouched.
 */
async function holdBatches(page: Page, hold = 1) {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  const state = { requests: 0 };
  await page.route("**/__solidraw/api/applySourceBatch", async (route) => {
    state.requests++;
    if (state.requests <= hold) await gate;
    await route.continue().catch(() => {});
  });
  return { release, count: () => state.requests };
}

/**
 * Commit the held insert on the server, but keep the answer until `reply()`.
 * This is the HMR-before-receipt window the reviewer used.
 */
async function commitThenHold(page: Page) {
  let commit!: () => void;
  let reply!: () => void;
  const gate = new Promise<void>((resolve) => (commit = resolve));
  const answer = new Promise<void>((resolve) => (reply = resolve));
  const state = { requests: 0 };
  await page.route("**/__solidraw/api/applySourceBatch", async (route) => {
    if (++state.requests === 1) {
      await gate;
      const response = await route.fetch();
      await answer;
      await route.fulfill({ response });
      return;
    }
    await route.continue().catch(() => {});
  });
  return { commit, reply, count: () => state.requests };
}

async function dragScreen(page: Page, from: { x: number; y: number }, to: { x: number; y: number }) {
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  await page.mouse.move(to.x, to.y, { steps: 32 });
  await page.mouse.up();
}

/** Create a rectangle with the toolbar and a real drag; returns its unmanaged (provisional) id. */
async function createRect(page: Page, at?: { x: number; y: number }) {
  const from = at ?? (await page.evaluate(() => {
    const ed = (window as any).__solidrawEditor;
    const b = ed.getViewportPageBounds();
    return ed.pageToScreen({ x: b.x + b.w * 0.6, y: b.y + b.h * 0.5 });
  }));
  const to = { x: from.x + 130, y: from.y + 90 };
  await page.getByTestId("tools.rectangle").click();
  await dragScreen(page, from, to);
  await expect
    .poll(() =>
      page.evaluate(() =>
        (window as any).__solidrawEditor.getCurrentPageShapes().filter((s: any) => s.type === "geo" && !s.meta?.solidrawKey).length),
    )
    .toBe(1);
  const id = await page.evaluate(() => {
    const ed = (window as any).__solidrawEditor;
    return ed.getCurrentPageShapes().find((s: any) => s.type === "geo" && !s.meta?.solidrawKey)!.id as string;
  });
  return { id, from, to };
}

/** The canvas shape now at `x`, whatever key an unrelated reorder gave it. */
async function geoNear(page: Page, x: number) {
  return Object.values(await shapes(page)).find((s) => s.type === "geo" && Math.abs(s.x - x) < 0.02);
}

function selectAndFocus(page: Page, id: string) {
  return page.evaluate((id) => {
    const ed = (window as any).__solidrawEditor;
    ed.setCurrentTool("select");
    ed.select(id);
    ed.focus();
  }, id);
}

async function moveShape(page: Page, id: string, dx: number) {
  await selectAndFocus(page, id);
  await page.waitForTimeout(300);
  const center = await page.evaluate((id) => {
    const ed = (window as any).__solidrawEditor;
    const b = ed.getShapePageBounds(id);
    return ed.pageToScreen({ x: b.x + b.w / 2, y: b.y + b.h / 2 });
  }, id);
  await dragOnCanvas(page, center, { x: center.x + dx, y: center.y });
  return page.evaluate((id) => (window as any).__solidrawEditor.getShape(id).x as number, id);
}

/** Bindings of the live arrow (the fixture arrow can be re-created by HMR). */
async function liveArrowBindings(page: Page) {
  return page.evaluate(() => {
    const ed = (window as any).__solidrawEditor;
    const arrow = ed.getCurrentPageShapes().find((s: any) => s.type === "arrow");
    if (!arrow) return [];
    return ed.getBindingsFromShape(arrow.id, "arrow").map((b: any) => ({
      term: b.props.terminal as "start" | "end",
      target: String(b.toId),
      key: (ed.getShape(b.toId)?.meta?.solidrawKey as string | undefined) ?? null,
    }));
  });
}

test("deleting a shape while its insert is in flight removes it from source after adoption", async ({ page }) => {
  save(FILE, ONE_GEO);
  await openEditor(page, { pageName: "Diagrams" });
  await expectEditorSyncIdle(page, { ms: 300 });

  const hold = await holdBatches(page);
  const { id } = await createRect(page);
  await expect.poll(hold.count).toBeGreaterThan(0);

  await selectAndFocus(page, id);
  await page.keyboard.press("Delete");
  await expect.poll(() => page.evaluate((id) => !!(window as any).__solidrawEditor.getShape(id), id)).toBe(false);

  hold.release();
  await expectEditorSyncIdle(page, { ms: 600 });

  // The insert was accepted and then deleted; only formatting whitespace may
  // differ from the fixture (the same bytes an insert-then-delete would leave).
  const src = expectParses(FILE);
  expect(src.match(/<geo\b/g)?.length).toBe(1);
  expect(src).not.toMatch(/<rect\b/);
  expect(Object.values(await shapes(page)).map((s) => s.type)).toEqual(["geo"]);
  await expect(page.getByTestId("scene-error")).toHaveCount(0);
});

test("dragging a shape while its insert is in flight writes the drag after adoption", async ({ page }) => {
  save(FILE, ONE_GEO);
  await openEditor(page, { pageName: "Diagrams" });
  await expectEditorSyncIdle(page, { ms: 300 });

  const hold = await holdBatches(page);
  const { id } = await createRect(page);
  await expect.poll(hold.count).toBeGreaterThan(0);

  const center = await page.evaluate((id) => {
    const ed = (window as any).__solidrawEditor;
    const b = ed.getShapePageBounds(id);
    return ed.pageToScreen({ x: b.x + b.w / 2, y: b.y + b.h / 2 });
  }, id);
  await selectAndFocus(page, id);
  await page.waitForTimeout(300);
  await dragOnCanvas(page, center, { x: center.x + 55, y: center.y + 35 });
  const desired = await page.evaluate((id) => (window as any).__solidrawEditor.getShape(id).x, id);

  hold.release();
  await expectEditorSyncIdle(page, { ms: 600 });

  const x = Math.round(desired * 100) / 100;
  expect(read(FILE)).toContain(`x={${x}}`);
  expect(await geoNear(page, x), "the canvas shows the dragged position").toBeTruthy();
  expect(await geoNear(page, 100), "the source shape was not moved").toBeTruthy();
  await expect(page.getByTestId("scene-error")).toHaveCount(0);
});

test("binding an arrow terminal to a shape whose insert is in flight survives adoption", async ({ page }) => {
  // Keep the scene on the canvas that made the binding until both writes are
  // in the file; the reviewer's reproduction used the same slow-server hold.
  const hmr = await delayHmr(page);
  save(FILE, fixture(`<arrow x={100} y={100} start={{x:0,y:0}} end={{x:200,y:0}} />`));
  await openEditor(page, { pageName: "Diagrams" });
  await expectEditorSyncIdle(page, { ms: 300 });
  hmr.hold();

  const hold = await holdBatches(page);
  const { id: targetId } = await createRect(page);
  await expect.poll(hold.count).toBeGreaterThan(0);

  const points = await page.evaluate((targetId) => {
    const ed = (window as any).__solidrawEditor;
    const arrow = ed.getCurrentPageShapes().find((s: any) => s.type === "arrow");
    ed.setCurrentTool("select");
    ed.select(arrow.id);
    ed.focus();
    const handle = ed.getShapeHandles(arrow.id).find((h: any) => h.id === "end");
    const b = ed.getShapePageBounds(targetId);
    return {
      arrowId: arrow.id as string,
      from: ed.pageToScreen(ed.getShapePageTransform(arrow.id).applyToPoint(handle)),
      to: ed.pageToScreen({ x: b.x + b.w / 2, y: b.y + b.h / 2 }),
    };
  }, targetId);
  await page.waitForTimeout(300);
  await dragOnCanvas(page, points.from, points.to);

  const bound = () =>
    page.evaluate((arrowId) => {
      const ed = (window as any).__solidrawEditor;
      return ed.getBindingsFromShape(arrowId, "arrow").map((b: any) => ({
        term: b.props.terminal,
        target: b.toId,
        key: ed.getShape(b.toId)?.meta?.solidrawKey ?? null,
      }));
    }, points.arrowId);
  expect(await bound()).toEqual([{ term: "end", target: targetId, key: null }]);

  // Two flushes: the insertion, then the terminal recorded while it was in
  // flight. Let the writer build the next flush's intent before the scene is
  // allowed to apply the insert revision it is waiting for.
  hold.release();
  await expect.poll(() => read(FILE)).toContain("<rect");
  hmr.release();
  await expectEditorSyncIdle(page, { ms: 600 });

  // The terminal is written as a ref, and the canvas binding still reaches the
  // new element (it may be renumbered by an unrelated z-order write).
  expect(read(FILE)).toMatch(/<arrow[^>]*end=\{\w+\}/);
  const [binding] = await bound();
  expect(binding!.term).toBe("end");
  expect(await page.evaluate((id) => {
    const ed = (window as any).__solidrawEditor;
    const s = ed.getShape(id);
    return { type: s?.type, key: s?.meta?.solidrawKey ?? null };
  }, binding!.target)).toMatchObject({ type: "geo", key: expect.stringMatching(/^pages\/diagrams\.tsx#\d+$/) });
  await expect(page.getByTestId("scene-error")).toHaveCount(0);
});

test("a failed insert refuses the queued edit visibly and removes the shape", async ({ page }) => {
  save(FILE, ONE_GEO);
  await openEditor(page, { pageName: "Diagrams" });
  await expectEditorSyncIdle(page, { ms: 300 });

  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  const state = { requests: 0 };
  await page.route("**/__solidraw/api/applySourceBatch", async (route) => {
    if (++state.requests === 1) {
      await gate;
      await route.fulfill({
        status: 500,
        contentType: "application/json",
        body: JSON.stringify({ ok: false, error: "insert refused by the test server" }),
      });
      return;
    }
    await route.continue();
  });

  const { id } = await createRect(page);
  await expect.poll(() => state.requests).toBeGreaterThan(0);
  const center = await page.evaluate((id) => {
    const ed = (window as any).__solidrawEditor;
    const b = ed.getShapePageBounds(id);
    return ed.pageToScreen({ x: b.x + b.w / 2, y: b.y + b.h / 2 });
  }, id);
  await selectAndFocus(page, id);
  await page.waitForTimeout(300);
  await dragOnCanvas(page, center, { x: center.x + 55, y: center.y + 35 });

  release();
  await expect(page.getByTestId("scene-error")).toContainText("insert refused by the test server", { timeout: 15_000 });
  await expectEditorSyncIdle(page, { ms: 600 });

  expect(read(FILE)).toBe(ONE_GEO);
  expect(Object.values(await shapes(page)).map((s) => s.type)).toEqual(["geo"]);
  expect(await page.evaluate(() => (window as any).__solidrawEditor.getCurrentPageShapes().filter((s: any) => !s.meta?.solidrawKey).length)).toBe(0);
});

test("a lost insert response is retried without duplicating the element, and the queued drag is written", async ({ page }) => {
  save(FILE, ONE_GEO);
  await openEditor(page, { pageName: "Diagrams" });
  await expectEditorSyncIdle(page, { ms: 300 });

  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  const state = { requests: 0 };
  await page.route("**/__solidraw/api/applySourceBatch", async (route) => {
    if (++state.requests === 1) {
      // Reach the server (the insert commits), then lose the answer.
      await route.fetch();
      await route.abort();
      return;
    }
    if (state.requests === 2) await gate;
    await route.continue();
  });

  const { id } = await createRect(page);
  await expect.poll(() => state.requests).toBeGreaterThan(0);
  const center = await page.evaluate((id) => {
    const ed = (window as any).__solidrawEditor;
    const b = ed.getShapePageBounds(id);
    return ed.pageToScreen({ x: b.x + b.w / 2, y: b.y + b.h / 2 });
  }, id);
  await selectAndFocus(page, id);
  await page.waitForTimeout(300);
  await dragOnCanvas(page, center, { x: center.x + 55, y: center.y + 35 });
  const desired = await page.evaluate((id) => (window as any).__solidrawEditor.getShape(id).x, id);
  await expect.poll(() => state.requests).toBeGreaterThan(1);

  release();
  await expectEditorSyncIdle(page, { timeout: 45_000, ms: 600 });

  const x = Math.round(desired * 100) / 100;
  const src = read(FILE);
  expect(src.match(/<rect\b/g)?.length ?? 0).toBe(1);
  expect(src).toContain(`x={${x}}`);
  expect(await geoNear(page, x), "the retried insert shows the queued drag").toBeTruthy();
  expect(await geoNear(page, 100), "the source shape was not moved").toBeTruthy();
  expect(Object.values(await shapes(page)).filter((s) => s.type === "geo")).toHaveLength(2);
  await expect(page.getByTestId("scene-error")).toHaveCount(0);
});

test("resizing, restyling and labelling a provisional shape are all written after adoption", async ({ page }) => {
  save(FILE, ONE_GEO);
  await openEditor(page, { pageName: "Diagrams" });
  await expectEditorSyncIdle(page, { ms: 300 });

  const hold = await holdBatches(page);
  const { id } = await createRect(page);
  await expect.poll(hold.count).toBeGreaterThan(0);
  const before = await page.evaluate((id) => {
    const s = (window as any).__solidrawEditor.getShape(id);
    return { w: s.props.w as number, h: s.props.h as number };
  }, id);
  const center = await page.evaluate((id) => {
    const ed = (window as any).__solidrawEditor;
    const b = ed.getShapePageBounds(id);
    return ed.pageToScreen({ x: b.x + b.w / 2, y: b.y + b.h / 2 });
  }, id);
  await selectAndFocus(page, id);
  const corner = await page.evaluate((id) => {
    const ed = (window as any).__solidrawEditor;
    const b = ed.getShapePageBounds(id);
    return ed.pageToScreen({ x: b.maxX, y: b.maxY });
  }, id);
  await dragOnCanvas(page, corner, { x: corner.x + 120, y: corner.y + 60 });

  await page.mouse.click(center.x, center.y);
  await page.getByTestId("style.color.red").click();

  await page.mouse.dblclick(center.x, center.y);
  await expect.poll(() => page.evaluate(() => !!(window as any).__solidrawEditor.getEditingShapeId())).toBe(true);
  await page.waitForTimeout(300);
  // Type only once the label editor has focus, or the keys go to the canvas.
  // Editing can start without DOM focus; then click into the label editor.
  const labelFocused = () => page.evaluate(() => !!document.activeElement?.classList.contains("ProseMirror"));
  if (!await labelFocused()) await page.locator(`[data-shape-id="${id}"] [contenteditable="true"]`).first().click();
  await expect.poll(labelFocused).toBe(true);
  await page.keyboard.press("ControlOrMeta+a");
  await page.waitForTimeout(100);
  await page.keyboard.type("Queued label", { delay: 20 });
  await page.keyboard.press("Escape");
  await page.waitForTimeout(300);
  const desired = await page.evaluate((id) => {
    const s = (window as any).__solidrawEditor.getShape(id);
    return { x: Math.round(s.x * 100) / 100, w: Math.round(s.props.w * 100) / 100, h: Math.round(s.props.h * 100) / 100, color: s.props.color };
  }, id);
  expect(desired.w).toBeGreaterThan(before.w);
  expect(desired.h).toBeGreaterThan(before.h);
  expect(desired.color).toBe("red");
  expect(await page.evaluate((id) => JSON.stringify((window as any).__solidrawEditor.getShape(id).props.richText), id)).toContain("Queued label");

  hold.release();
  await expectEditorSyncIdle(page, { ms: 600 });

  const src = expectParses(FILE);
  const rect = src.match(/<rect\b[^>]*\/>/)?.[0] ?? "";
  expect(rect).toContain(`w={${desired.w}}`);
  expect(rect).toContain(`h={${desired.h}}`);
  expect(rect).toContain('color="red"');
  expect(rect).toContain('text="Queued label"');
  const after = await geoNear(page, desired.x);
  expect(after).toMatchObject({ w: desired.w, h: desired.h, color: "red" });
  expect(after?.text).toContain("Queued label");
  await expect(page.getByTestId("scene-error")).toHaveCount(0);
});

test("moving a provisional shape into a frame writes the move after adoption", async ({ page }) => {
  save(FILE, fixture(`<frame x={400} y={100} w={400} h={300}><text x={20} y={20} text="In frame" /></frame>`));
  await openEditor(page, { pageName: "Diagrams" });
  await expectEditorSyncIdle(page, { ms: 300 });

  const hold = await holdBatches(page);
  const at = await page.evaluate(() => {
    const ed = (window as any).__solidrawEditor;
    const b = ed.getViewportPageBounds();
    return ed.pageToScreen({ x: b.x + b.w * 0.06, y: b.y + b.h * 0.9 });
  });
  const { id } = await createRect(page, at);
  await expect.poll(hold.count).toBeGreaterThan(0);
  const setup = await page.evaluate((id) => {
    const ed = (window as any).__solidrawEditor;
    const frame = ed.getCurrentPageShapes().find((s: any) => s.type === "frame");
    const sb = ed.getShapePageBounds(id);
    const fb = ed.getShapePageBounds(frame.id);
    return {
      parent: String(ed.getShape(id).parentId),
      pageId: String(ed.getCurrentPageId()),
      frameId: frame.id as string,
      from: ed.pageToScreen({ x: sb.x + sb.w / 2, y: sb.y + sb.h / 2 }),
      to: ed.pageToScreen({ x: fb.x + fb.w / 2, y: fb.y + fb.h / 2 }),
    };
  }, id);
  expect(setup.parent).toBe(setup.pageId);

  await selectAndFocus(page, id);
  await page.waitForTimeout(300);
  await dragScreen(page, setup.from, setup.to);
  await expect
    .poll(() => page.evaluate((id) => String((window as any).__solidrawEditor.getShape(id).parentId), id))
    .toBe(setup.frameId);

  hold.release();
  await expectEditorSyncIdle(page, { ms: 600 });

  const src = expectParses(FILE);
  expect(src.match(/<rect\b/g)?.length ?? 0).toBe(1);
  const frameBlock = src.match(/<frame[\s\S]*?<\/frame>/)?.[0] ?? "";
  expect(frameBlock).toContain("<rect");
  expect(src.indexOf("<rect")).toBeGreaterThan(src.indexOf("<frame"));
  expect(src.indexOf("<rect")).toBeLessThan(src.indexOf("</frame>"));
  const canvas = await page.evaluate(() => {
    const ed = (window as any).__solidrawEditor;
    const frame = ed.getCurrentPageShapes().find((s: any) => s.type === "frame");
    const geo = ed.getCurrentPageShapes().find((s: any) => s.type === "geo");
    return { frameId: frame?.id, parent: geo ? String(geo.parentId) : null };
  });
  expect(canvas.parent).toBe(canvas.frameId);
  await expect(page.getByTestId("scene-error")).toHaveCount(0);
});

test("a z-order choice made while a shape is provisional is written after adoption", async ({ page }) => {
  save(FILE, ONE_GEO);
  await openEditor(page, { pageName: "Diagrams" });
  await expectEditorSyncIdle(page, { ms: 300 });

  const hold = await holdBatches(page);
  const { id } = await createRect(page);
  await expect.poll(hold.count).toBeGreaterThan(0);
  await selectAndFocus(page, id);
  await page.waitForTimeout(300);
  await page.getByRole("application", { name: "tldraw" }).press("[");
  const order = () =>
    page.evaluate(() => {
      const ed = (window as any).__solidrawEditor;
      return ed.getCurrentPageShapes().sort((a: any, b: any) => (a.index < b.index ? -1 : 1)).map((s: any) => s.id as string);
    });
  await expect.poll(async () => (await order())[0]).toBe(id);

  hold.release();
  await expectEditorSyncIdle(page, { ms: 600 });

  const src = expectParses(FILE);
  expect(src.indexOf("<rect")).toBeGreaterThanOrEqual(0);
  expect(src.indexOf("<rect")).toBeLessThan(src.indexOf("<geo"));
  const first = await page.evaluate(() => {
    const ed = (window as any).__solidrawEditor;
    const s = ed.getCurrentPageShapes().sort((a: any, b: any) => (a.index < b.index ? -1 : 1))[0];
    return { type: s.type as string, x: s.x as number };
  });
  expect(first.type).toBe("geo");
  expect(first.x).not.toBe(100);
  await expect(page.getByTestId("scene-error")).toHaveCount(0);
});

test("a free arrow endpoint edited while its insert is in flight is replayed", async ({ page }) => {
  save(FILE, ONE_GEO);
  await openEditor(page, { pageName: "Diagrams" });
  await expectEditorSyncIdle(page, { ms: 300 });

  const hold = await holdBatches(page);
  const id = await page.evaluate(() => {
    const ed = (window as any).__solidrawEditor;
    ed.createShape({ id: "shape:arrow-review", type: "arrow", x: 350, y: 100, props: { start: { x: 0, y: 0 }, end: { x: 200, y: 0 } } });
    ed.setCamera({ x: 0, y: 0, z: 1 });
    return "shape:arrow-review" as string;
  });
  await expect.poll(hold.count).toBeGreaterThan(0);

  const before = await page.evaluate((id) => (window as any).__solidrawEditor.getShape(id).props.end, id);
  const from = await page.evaluate((id) => {
    const ed = (window as any).__solidrawEditor;
    ed.setCurrentTool("select");
    ed.select(id);
    ed.focus();
    const handle = ed.getShapeHandles(ed.getShape(id)).find((h: any) => h.id === "end");
    return ed.pageToScreen(ed.getShapePageTransform(id).applyToPoint(handle));
  }, id);
  await page.waitForTimeout(300);
  await dragOnCanvas(page, from, { x: from.x + 80, y: from.y + 100 });
  const desired = await page.evaluate((id) => (window as any).__solidrawEditor.getShape(id).props.end, id);
  expect(desired).not.toEqual(before);

  hold.release();
  await expectEditorSyncIdle(page, { ms: 600 });

  const x = Math.round(desired.x * 100) / 100;
  const y = Math.round(desired.y * 100) / 100;
  expect(read(FILE)).toMatch(new RegExp(`<arrow[^>]*end=\\{\\{\\s*x:\\s*${x},\\s*y:\\s*${y}\\s*\\}\\}`));
  expect(await page.evaluate(() => {
    const ed = (window as any).__solidrawEditor;
    return ed.getCurrentPageShapes().find((s: any) => s.type === "arrow").props.end;
  })).toEqual(desired);
  await expect(page.getByTestId("scene-error")).toHaveCount(0);
});

test("a newer drag on the canonical shape wins over an earlier provisional drag", async ({ page }) => {
  save(FILE, ONE_GEO);
  await openEditor(page, { pageName: "Diagrams" });
  await expectEditorSyncIdle(page, { ms: 300 });

  const gate = await commitThenHold(page);
  const { id } = await createRect(page);
  await expect.poll(gate.count).toBe(1);
  const older = await moveShape(page, id, 55);

  gate.commit();
  const canonical = async () => {
    await expect
      .poll(
        () =>
          page.evaluate((id) => {
            const ed = (window as any).__solidrawEditor;
            return ed.getCurrentPageShapes().find((s: any) => s.id !== id && s.meta?.solidrawKey && s.type === "geo" && s.x !== 100)?.id ?? "";
          }, id),
        { timeout: 10_000 },
      )
      .not.toBe("");
    return page.evaluate((id) => {
      const ed = (window as any).__solidrawEditor;
      return ed.getCurrentPageShapes().find((s: any) => s.id !== id && s.meta?.solidrawKey && s.type === "geo" && s.x !== 100)!.id as string;
    }, id);
  };
  const desired = await moveShape(page, await canonical(), 120);
  gate.reply();
  await expectEditorSyncIdle(page, { ms: 600 });

  expect(desired).toBeGreaterThan(older + 1);
  expect(read(FILE)).toContain(`x={${Math.round(desired * 100) / 100}}`);
  await expect(page.getByTestId("scene-error")).toHaveCount(0);
});

test("a child drawn into a provisional frame survives the frame's canonical adoption", async ({ page }) => {
  save(FILE, ONE_GEO);
  await openEditor(page, { pageName: "Diagrams" });
  await expectEditorSyncIdle(page, { ms: 300 });

  const gate = await commitThenHold(page);
  await page.evaluate(() => {
    const ed = (window as any).__solidrawEditor;
    ed.createShape({ id: "shape:frame-review", type: "frame", x: 350, y: 100, props: { w: 400, h: 300 } });
    ed.zoomToFit({ animation: { duration: 0 } });
  });
  await expect.poll(gate.count).toBeGreaterThan(0);
  const at = await page.evaluate(() => {
    const ed = (window as any).__solidrawEditor;
    return ed.pageToScreen({ x: 430, y: 180 });
  });
  const { id: child } = await createRect(page, at);
  expect(await page.evaluate((id) => String((window as any).__solidrawEditor.getShape(id).parentId), child)).toBe("shape:frame-review");

  gate.commit();
  await expect
    .poll(() => page.evaluate(() => (window as any).__solidrawEditor.getCurrentPageShapes().filter((s: any) => s.type === "frame" && s.meta.solidrawKey).length), { timeout: 10_000 })
    .toBe(1);
  gate.reply();
  await expectEditorSyncIdle(page, { ms: 600 });

  const src = expectParses(FILE);
  expect(src).toMatch(/<frame[\s\S]*<rect[\s\S]*<\/frame>/);
  const canvas = await page.evaluate(() => {
    const ed = (window as any).__solidrawEditor;
    const frame = ed.getCurrentPageShapes().find((s: any) => s.type === "frame" && s.meta.solidrawKey);
    const geo = ed.getCurrentPageShapes().find((s: any) => s.type === "geo" && s.meta.solidrawKey && s.meta.solidrawKey !== "pages/diagrams.tsx#0");
    return { parent: geo ? String(geo.parentId) : null, frameId: frame?.id ?? null };
  });
  expect(canvas.frameId).toBeTruthy();
  expect(canvas.parent).toBe(canvas.frameId);
  await expect(page.getByTestId("scene-error")).toHaveCount(0);
});

test("a binding made while the receipt is held survives HMR creating the canonical target first", async ({ page }) => {
  save(FILE, fixture(`<arrow x={100} y={100} start={{x:0,y:0}} end={{x:200,y:0}} />`));
  await openEditor(page, { pageName: "Diagrams" });
  await expectEditorSyncIdle(page, { ms: 300 });

  const gate = await commitThenHold(page);
  const { id: targetId } = await createRect(page);
  await expect.poll(gate.count).toBeGreaterThan(0);

  const points = await page.evaluate((targetId) => {
    const ed = (window as any).__solidrawEditor;
    const arrow = ed.getCurrentPageShapes().find((s: any) => s.type === "arrow");
    ed.setCurrentTool("select");
    ed.select(arrow.id);
    ed.focus();
    const handle = ed.getShapeHandles(arrow.id).find((h: any) => h.id === "end");
    const b = ed.getShapePageBounds(targetId);
    return { from: ed.pageToScreen(ed.getShapePageTransform(arrow.id).applyToPoint(handle)), to: ed.pageToScreen({ x: b.x + b.w / 2, y: b.y + b.h / 2 }) };
  }, targetId);
  await page.waitForTimeout(300);
  await dragOnCanvas(page, points.from, points.to);
  expect(await liveArrowBindings(page)).toEqual([{ term: "end", target: targetId, key: null }]);

  gate.commit();
  await expect
    .poll(() => page.evaluate((id) => (window as any).__solidrawEditor.getCurrentPageShapes().filter((s: any) => s.id !== id && s.type === "geo" && s.meta.solidrawKey).length, targetId), { timeout: 10_000 })
    .toBe(1);
  gate.reply();
  await expectEditorSyncIdle(page, { ms: 600 });

  expect(read(FILE)).toMatch(/<arrow[^>]*end=\{\w+\}/);
  const bindings = await liveArrowBindings(page);
  expect(bindings).toHaveLength(1);
  expect(bindings[0]!.term).toBe("end");
  expect(bindings[0]!.key).toMatch(/^pages\/diagrams\.tsx#\d+$/);
  await expect(page.getByTestId("scene-error")).toHaveCount(0);
});

test("a deferred z-order keeps the surviving relative order after an unrelated sibling is deleted", async ({ page }) => {
  const hmr = await delayHmr(page);
  save(FILE, fixture(`<geo x={100} y={100} w={100} h={60}/><geo x={250} y={100} w={100} h={60}/><geo x={400} y={100} w={100} h={60}/>`));
  await openEditor(page, { pageName: "Diagrams" });
  await expectEditorSyncIdle(page, { ms: 300 });
  hmr.hold();

  const hold = await holdBatches(page);
  const { id } = await createRect(page);
  await expect.poll(hold.count).toBeGreaterThan(0);
  await selectAndFocus(page, id);
  await page.getByRole("application", { name: "tldraw" }).press("[");
  await expect
    .poll(() =>
      page.evaluate(() => {
        const ed = (window as any).__solidrawEditor;
        return ed.getCurrentPageShapes().sort((a: any, b: any) => (a.index < b.index ? -1 : 1))[0]?.id as string;
      }),
    )
    .toBe(id);
  const middle = await page.evaluate(() => {
    const ed = (window as any).__solidrawEditor;
    return ed.getCurrentPageShapes().find((s: any) => s.x === 250)!.id as string;
  });
  await selectAndFocus(page, middle);
  await page.keyboard.press("Delete");
  await expect.poll(() => page.evaluate((id) => !!(window as any).__solidrawEditor.getShape(id), middle)).toBe(false);

  hold.release();
  await expect.poll(() => read(FILE)).toContain("<rect");
  hmr.release();
  await expectEditorSyncIdle(page, { ms: 600 });

  const src = expectParses(FILE);
  expect(src).not.toMatch(/x=\{250\}/);
  const layout = [...src.matchAll(/<(rect|geo)\b[^>]*\bx=\{([\d.]+)\}/g)].map((m) => `${m[1]}@${m[2]}`);
  expect(layout[0]).toMatch(/^rect@/);
  expect(layout.slice(1)).toEqual(["geo@100", "geo@400"]);
  await expect(page.getByTestId("scene-error")).toHaveCount(0);
});

test("deleting then undoing a provisional shape keeps the restored element", async ({ page }) => {
  save(FILE, ONE_GEO);
  await openEditor(page, { pageName: "Diagrams" });
  await expectEditorSyncIdle(page, { ms: 300 });

  const hold = await holdBatches(page);
  const { id } = await createRect(page);
  await expect.poll(hold.count).toBeGreaterThan(0);
  await selectAndFocus(page, id);
  await page.keyboard.press("Delete");
  await expect.poll(() => page.evaluate((id) => !!(window as any).__solidrawEditor.getShape(id), id)).toBe(false);
  await page.keyboard.press("ControlOrMeta+z");
  await expect.poll(() => page.evaluate((id) => !!(window as any).__solidrawEditor.getShape(id), id)).toBe(true);

  hold.release();
  await expectEditorSyncIdle(page, { ms: 600 });

  const src = expectParses(FILE);
  expect(src.match(/<rect\b/g)?.length ?? 0).toBe(1);
  expect(src.match(/<geo\b/g)?.length ?? 0).toBe(1);
  const geos = Object.values(await shapes(page)).filter((s) => s.type === "geo");
  expect(geos).toHaveLength(2);
  expect(geos.some((s) => s.x !== 100)).toBe(true);
  await expect(page.getByTestId("scene-error")).toHaveCount(0);
});

test("an unanswered insert is bounded by the deadline and refused visibly", async ({ page }) => {
  // The real answer budget is a minute; this test injects a short one (the
  // writer's test-only __solidrawWriterBudget seam) instead of waiting for it.
  await page.addInitScript(() => { (window as any).__solidrawWriterBudget = { answerAttemptMs: 1_000, answerTotalMs: 3_000 }; });
  save(FILE, ONE_GEO);
  await openEditor(page, { pageName: "Diagrams" });
  await expectEditorSyncIdle(page, { ms: 300 });

  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  const state = { requests: 0, batchIds: [] as string[] };
  await page.route("**/__solidraw/api/applySourceBatch", async (route) => {
    state.requests++;
    state.batchIds.push(route.request().postDataJSON().batchId);
    await gate;
    await route.continue().catch(() => {});
  });

  const { id } = await createRect(page);
  await expect.poll(() => state.requests).toBeGreaterThan(0);
  await expect(page.getByTestId("scene-error")).toContainText("may already have been applied", { timeout: 15_000 });

  const status = await page.evaluate(() => ({
    flushing: (window as any).__solidrawCanvasSyncFlushing?.() ?? false,
    pending: (window as any).__solidrawPendingProvisionals?.() ?? 0,
  }));
  expect(status).toEqual({ flushing: false, pending: 0 });
  // Each aborted attempt was retried as the same batch.
  expect(state.requests).toBeGreaterThan(1);
  expect(new Set(state.batchIds).size).toBe(1);
  expect(read(FILE)).toBe(ONE_GEO);

  release();
  await expectEditorSyncIdle(page, { timeout: 20_000, ms: 300 });
  expect(await page.evaluate((id) => !!(window as any).__solidrawEditor.getShape(id), id)).toBe(false);
});

test("a server answer slower than the scene budget is waited for, not refused", async ({ page }) => {
  save(FILE, ONE_GEO);
  await openEditor(page, { pageName: "Diagrams" });
  await expectEditorSyncIdle(page, { ms: 300 });
  const state = { requests: 0 };
  await page.route("**/__solidraw/api/applySourceBatch", async (route) => {
    // The first answer takes longer than the old 6 s deadline.
    if (++state.requests === 1) await new Promise((resolve) => setTimeout(resolve, 8_000));
    await route.continue().catch(() => {});
  });
  await createRect(page);
  await expect.poll(() => state.requests).toBe(1);
  await page.waitForTimeout(7_000);
  await expect(page.getByTestId("scene-error")).toHaveCount(0);
  await expect.poll(() => read(FILE), { timeout: 15_000 }).toContain("<rect");
  await expectEditorSyncIdle(page, { ms: 600 });

  expect(expectParses(FILE).match(/<rect\b/g)).toHaveLength(1);
  expect(state.requests).toBe(1);
  expect(await page.evaluate(() => (window as any).__solidrawEditor.getCurrentPageShapes()
    .filter((s: any) => s.type === "geo").map((s: any) => !!s.meta.solidrawKey))).toEqual([true, true]);
  await expect(page.getByTestId("scene-error")).toHaveCount(0);
});

test("an aborted slow attempt is retried as the same batch and gets the committed result", async ({ page }) => {
  await page.addInitScript(() => { (window as any).__solidrawWriterBudget = { answerAttemptMs: 1_000, answerTotalMs: 20_000 }; });
  save(FILE, ONE_GEO);
  await openEditor(page, { pageName: "Diagrams" });
  await expectEditorSyncIdle(page, { ms: 300 });
  const state = { requests: 0, batchIds: [] as string[] };
  await page.route("**/__solidraw/api/applySourceBatch", async (route) => {
    state.requests++;
    state.batchIds.push(route.request().postDataJSON().batchId);
    if (state.requests === 1) {
      // The server commits at once, but the answer is slower than the attempt
      // budget: the client aborts and retries the same batch id.
      const response = await route.fetch();
      await new Promise((resolve) => setTimeout(resolve, 2_000));
      await route.fulfill({ response }).catch(() => {});
      return;
    }
    await route.continue().catch(() => {});
  });
  await createRect(page);
  await expect.poll(() => state.requests, { timeout: 10_000 }).toBeGreaterThan(1);
  await expectEditorSyncIdle(page, { ms: 600 });

  expect(new Set(state.batchIds.slice(0, 2)).size).toBe(1);
  expect(expectParses(FILE).match(/<rect\b/g)).toHaveLength(1);
  expect(await page.evaluate(() => (window as any).__solidrawEditor.getCurrentPageShapes()
    .filter((s: any) => s.type === "geo").map((s: any) => !!s.meta.solidrawKey))).toEqual([true, true]);
  await expect(page.getByTestId("scene-error")).toHaveCount(0);
});

test("adoption preserves an earlier provisional color and a later canonical position", async ({ page }) => {
  save(FILE, ONE_GEO);
  await openEditor(page, { pageName: "Diagrams" });
  await expectEditorSyncIdle(page, { ms: 300 });
  const gate = await commitThenHold(page);
  const { id } = await createRect(page);
  await expect.poll(gate.count).toBe(1);
  await selectAndFocus(page, id);
  await page.getByTestId("style.color.red").click();
  expect(await page.evaluate((id) => (window as any).__solidrawEditor.getShape(id).props.color, id)).toBe("red");

  gate.commit();
  let canonical = "";
  await expect.poll(async () => canonical = await page.evaluate((id) => {
    const ed = (window as any).__solidrawEditor;
    return ed.getCurrentPageShapes().find((s: any) => s.id !== id && s.type === "geo" && s.meta.solidrawKey && s.x !== 100)?.id ?? "";
  }, id)).not.toBe("");
  const desired = await moveShape(page, canonical, 120);
  gate.reply();
  await expectEditorSyncIdle(page, { ms: 600 });

  const rect = expectParses(FILE).match(/<rect\b[^>]*\/>/)?.[0] ?? "";
  expect(rect).toContain('color="red"');
  expect(rect).toContain(`x={${Math.round(desired * 100) / 100}}`);
  expect(await geoNear(page, Math.round(desired * 100) / 100)).toMatchObject({ color: "red" });
  await expect(page.getByTestId("scene-error")).toHaveCount(0);
});

test("an outside replacement cannot inherit a queued drag on its deleted predecessor", async ({ page }) => {
  save(FILE, fixture(`<geo x={100} y={100} w={100} h={60} /><geo x={300} y={100} w={100} h={60} /><text x={100} y={300} text="Anchor" />`));
  await openEditor(page, { pageName: "Diagrams" });
  await expect.poll(async () => Object.values(await shapes(page)).map((s) => `${s.type}:${s.x}:${s.y}`).sort())
    .toEqual(["geo:100:100", "geo:300:100", "text:100:300"]);
  await expectEditorSyncIdle(page, { ms: 300 });
  const a = (await geoNear(page, 100))!.id;
  const gate = await commitThenHold(page);
  await createRect(page);
  await expect.poll(gate.count).toBe(1);
  gate.commit();
  await expect.poll(() => read(FILE)).toContain("<rect");
  await expect.poll(async () => Object.values(await shapes(page)).filter((s) => s.type === "geo").length).toBe(3);

  const desired = await moveShape(page, a, 55);
  const outside = read(FILE).replace(`<geo x={100} y={100} w={100} h={60} />`, "").replace("<geo x={300}", "<geo x={100}");
  save(FILE, outside);
  await expect.poll(() => page.evaluate(() =>
    (window as any).__solidrawEditor.getCurrentPageShapes().filter((s: any) => s.meta.solidrawTag === "geo").length,
  )).toBe(1);
  gate.reply();
  await expectEditorSyncIdle(page, { ms: 600 });

  expect(expectParses(FILE)).toBe(outside);
  expect(await geoNear(page, 100)).toBeTruthy();
  expect(await geoNear(page, Math.round(desired * 100) / 100)).toBeUndefined();
  await expect(page.getByTestId("scene-error")).toContainText(/identity|outside this canvas/);
});

test("an outside deletion of a byte-identical sibling refuses its pending edit", async ({ page }) => {
  const geo = `<geo x={100} y={100} w={100} h={60} />`;
  save(FILE, fixture(geo + geo + `<text x={400} y={300} text="Anchor" />`));
  await openEditor(page, { pageName: "Diagrams" });
  await expectEditorSyncIdle(page, { ms: 300 });
  const gate = await commitThenHold(page);
  const setup = await page.evaluate(() => {
    const ed = (window as any).__solidrawEditor;
    const text = ed.getCurrentPageShapes().find((s: any) => s.type === "text");
    return { a: ed.getCurrentPageShapes().find((s: any) => s.meta.solidrawKey === "pages/diagrams.tsx#0").id, text: text.id, sig: text.meta.solidrawSig };
  });
  await moveShape(page, setup.text, 30);
  await expect.poll(gate.count).toBe(1);
  gate.commit();
  await expect.poll(() => page.evaluate((id) => (window as any).__solidrawEditor.getShape(id)?.meta.solidrawSig, setup.text)).not.toBe(setup.sig);

  await selectAndFocus(page, setup.a);
  await page.keyboard.press("ArrowRight");
  expect(await page.evaluate((id) => (window as any).__solidrawEditor.getShape(id).x, setup.a)).toBe(101);
  const outside = read(FILE).replace(geo, "");
  save(FILE, outside);
  await expect.poll(async () => Object.values(await shapes(page)).filter((s) => s.type === "geo").length).toBe(1);
  gate.reply();
  await expectEditorSyncIdle(page, { ms: 600 });

  expect(expectParses(FILE)).toBe(outside);
  expect(Object.values(await shapes(page)).filter((s) => s.type === "geo")).toMatchObject([{ x: 100 }]);
  await expect(page.getByTestId("scene-error")).toContainText(/identity|unrelated source revisions|outside this canvas/);
});

for (const heldReceipt of [false, true]) {
  test(`reorder then multi-select recolor preserves both elements (${heldReceipt ? "held receipt" : "ordinary flow"})`, async ({ page }) => {
    save(FILE, fixture(`<geo x={100} y={100} w={100} h={60} /><geo x={300} y={100} w={100} h={60} />`));
    await openEditor(page, { pageName: "Diagrams" });
    await expectEditorSyncIdle(page, { ms: 300 });
    const gate = heldReceipt ? await commitThenHold(page) : undefined;
    const ids = Object.values(await shapes(page)).sort((a, b) => a.x - b.x).map((s) => s.id);
    await selectAndFocus(page, ids[0]!);
    await page.getByRole("application", { name: "tldraw" }).press("]");
    if (gate) {
      await expect.poll(gate.count).toBe(1);
      gate.commit();
      await expect.poll(() => page.evaluate(() => {
        const ed = (window as any).__solidrawEditor;
        return ed.getCurrentPageShapes().find((s: any) => s.meta.solidrawKey === "pages/diagrams.tsx#0")?.x;
      })).toBe(300);
    } else {
      await expectEditorSyncIdle(page, { ms: 600 });
    }
    expect(read(FILE).indexOf("x={300}")).toBeLessThan(read(FILE).indexOf("x={100}"));
    await page.evaluate((ids) => {
      const ed = (window as any).__solidrawEditor;
      ed.select(...ids);
      ed.focus();
    }, ids);
    await page.getByTestId("style.color.red").click();
    gate?.reply();
    await expectEditorSyncIdle(page, { ms: 600 });

    expect(expectParses(FILE).match(/color="red"/g)).toHaveLength(2);
    expect(Object.values(await shapes(page))).toMatchObject([{ color: "red" }, { color: "red" }]);
    await expect(page.getByTestId("scene-error")).toHaveCount(0);
  });

  test(`returning to the original position survives the first write's HMR (${heldReceipt ? "held receipt" : "held request"})`, async ({ page }) => {
    save(FILE, ONE_GEO);
    await openEditor(page, { pageName: "Diagrams" });
    await expectEditorSyncIdle(page, { ms: 300 });
    const gate = await commitThenHold(page);
    const id = (await geoNear(page, 100))!.id;
    const first = await moveShape(page, id, 80);
    await expect.poll(gate.count).toBe(1);
    if (heldReceipt) {
      gate.commit();
      await expect.poll(() => page.evaluate((id) => (window as any).__solidrawEditor.getShape(id)?.x, id)).toBeCloseTo(Math.round(first * 100) / 100, 2);
    }
    const desired = await moveShape(page, id, -80);
    expect(desired).toBeCloseTo(100, 2);
    if (!heldReceipt) {
      gate.commit();
      await expect.poll(() => page.evaluate((id) => (window as any).__solidrawEditor.getShape(id)?.x, id)).toBeCloseTo(Math.round(first * 100) / 100, 2);
    }
    gate.reply();
    await expectEditorSyncIdle(page, { ms: 600 });

    expect(expectParses(FILE)).toContain("x={100}");
    expect(await geoNear(page, 100)).toBeTruthy();
    await expect(page.getByTestId("scene-error")).toHaveCount(0);
  });
}

test("an outside-deleted arrow target cannot resolve to its positional successor", async ({ page }) => {
  save(FILE, fixture(`<geo x={100} y={100} w={100} h={60} /><geo x={300} y={100} w={100} h={60} /><arrow x={100} y={300} start={{x:0,y:0}} end={{x:200,y:0}} />`));
  await openEditor(page, { pageName: "Diagrams" });
  await expectEditorSyncIdle(page, { ms: 300 });
  const gate = await commitThenHold(page);
  await createRect(page);
  await expect.poll(gate.count).toBe(1);
  gate.commit();
  await expect.poll(async () => Object.values(await shapes(page)).filter((s) => s.type === "geo").length).toBe(3);
  const points = await page.evaluate(() => {
    const ed = (window as any).__solidrawEditor;
    const arrow = ed.getCurrentPageShapes().find((s: any) => s.type === "arrow");
    const target = ed.getCurrentPageShapes().find((s: any) => s.meta.solidrawKey === "pages/diagrams.tsx#0");
    const b = ed.getShapePageBounds(target.id);
    ed.setCurrentTool("select");
    ed.select(arrow.id);
    ed.focus();
    const handle = ed.getShapeHandles(arrow.id).find((h: any) => h.id === "end");
    return { target: target.id, from: ed.pageToScreen(ed.getShapePageTransform(arrow.id).applyToPoint(handle)), to: ed.pageToScreen({ x: b.x + b.w / 2, y: b.y + b.h / 2 }) };
  });
  await page.waitForTimeout(300);
  await dragOnCanvas(page, points.from, points.to);
  expect(await liveArrowBindings(page)).toMatchObject([{ target: points.target, term: "end" }]);
  const outside = read(FILE).replace(`<geo x={100} y={100} w={100} h={60} />`, "");
  save(FILE, outside);
  await expect.poll(() => page.evaluate((id) => !!(window as any).__solidrawEditor.getShape(id), points.target)).toBe(false);
  gate.reply();
  await expectEditorSyncIdle(page, { ms: 600 });

  expect(expectParses(FILE)).toBe(outside);
  expect(await liveArrowBindings(page)).toEqual([]);
  await expect(page.getByTestId("scene-error")).not.toHaveCount(0);
});

test("returning to the original order survives the first reorder's HMR and receipt", async ({ page }) => {
  save(FILE, fixture(`<geo x={100} y={100} w={100} h={60} /><geo x={300} y={100} w={100} h={60} />`));
  await openEditor(page, { pageName: "Diagrams" });
  await expectEditorSyncIdle(page, { ms: 300 });
  const gate = await commitThenHold(page);
  const a = (await geoNear(page, 100))!.id;
  const firstX = () => page.evaluate(() => {
    const ed = (window as any).__solidrawEditor;
    return ed.getCurrentPageShapes().sort((a: any, b: any) => a.index < b.index ? -1 : 1)[0]?.x;
  });

  await selectAndFocus(page, a);
  await page.getByRole("application", { name: "tldraw" }).press("]");
  await expect.poll(gate.count).toBe(1);
  await expect.poll(firstX).toBe(300);
  await page.getByRole("application", { name: "tldraw" }).press("[");
  await expect.poll(firstX).toBe(100);

  gate.commit();
  await expect.poll(firstX).toBe(300);
  gate.reply();
  await expectEditorSyncIdle(page, { ms: 600 });

  const src = expectParses(FILE);
  expect(src.indexOf("x={100}")).toBeLessThan(src.indexOf("x={300}"));
  expect(await firstX()).toBe(100);
  await expect(page.getByTestId("scene-error")).toHaveCount(0);
});

test("two provisionals in one insert batch replay their own properties", async ({ page }) => {
  save(FILE, ONE_GEO);
  await openEditor(page, { pageName: "Diagrams" });
  await expect.poll(async () => Object.values(await shapes(page)).map(({ type, x, y, w, h }) => ({ type, x, y, w, h })))
    .toEqual([{ type: "geo", x: 100, y: 100, w: 100, h: 60 }]);
  await expectEditorSyncIdle(page, { ms: 300 });
  const hold = await holdBatches(page);
  const request = page.waitForRequest((r) => r.url().endsWith("/__solidraw/api/applySourceBatch"));
  await page.evaluate(() => {
    (window as any).__solidrawEditor.createShapes([
      { id: "shape:first-review", type: "geo", x: 350, y: 100, props: { w: 100, h: 60, color: "red" } },
      { id: "shape:second-review", type: "geo", x: 550, y: 100, props: { w: 100, h: 60, color: "blue" } },
    ]);
  });
  expect((await request).postDataJSON().operations.filter((op: any) => op.method === "insertJsxChild")).toHaveLength(2);
  await expect.poll(hold.count).toBe(1);

  const canvas = page.getByRole("application", { name: "tldraw" });
  await selectAndFocus(page, "shape:first-review");
  for (let i = 0; i < 3; i++) await canvas.press("Shift+ArrowRight");
  await selectAndFocus(page, "shape:second-review");
  for (let i = 0; i < 4; i++) await canvas.press("Shift+ArrowRight");
  expect(await page.evaluate(() => {
    const ed = (window as any).__solidrawEditor;
    return [ed.getShape("shape:first-review").x, ed.getShape("shape:second-review").x];
  })).toEqual([380, 590]);
  expect(read(FILE)).toBe(ONE_GEO);
  hold.release();
  await expectEditorSyncIdle(page, { ms: 600 });

  const src = expectParses(FILE);
  expect(src).toMatch(/<rect[^>]*x=\{380\}[^>]*color="red"/);
  expect(src).toMatch(/<rect[^>]*x=\{590\}[^>]*color="blue"/);
  expect(src.match(/<rect\b/g)).toHaveLength(2);
  expect(await geoNear(page, 380)).toMatchObject({ color: "red" });
  expect(await geoNear(page, 590)).toMatchObject({ color: "blue" });
  await expect(page.getByTestId("scene-error")).toHaveCount(0);
});

test("a child created while its frame request is held keeps its parent after adoption", async ({ page }) => {
  save(FILE, ONE_GEO);
  await openEditor(page, { pageName: "Diagrams" });
  await expect.poll(async () => Object.values(await shapes(page)).map(({ type, x, y, w, h }) => ({ type, x, y, w, h })))
    .toEqual([{ type: "geo", x: 100, y: 100, w: 100, h: 60 }]);
  await expectEditorSyncIdle(page, { ms: 300 });
  const hold = await holdBatches(page);
  await page.evaluate(() => {
    const ed = (window as any).__solidrawEditor;
    ed.createShape({ id: "shape:frame-review", type: "frame", x: 350, y: 100, props: { w: 400, h: 300 } });
    ed.zoomToFit({ animation: { duration: 0 } });
  });
  await expect.poll(hold.count).toBe(1);
  const at = await page.evaluate(() => (window as any).__solidrawEditor.pageToScreen({ x: 430, y: 180 }));
  const { id } = await createRect(page, at);
  expect(await page.evaluate((id) => String((window as any).__solidrawEditor.getShape(id).parentId), id)).toBe("shape:frame-review");
  hold.release();
  await expectEditorSyncIdle(page, { ms: 600 });

  const src = expectParses(FILE);
  expect(src).toMatch(/<frame[^>]*>[\s\S]*<rect[\s\S]*<\/frame>/);
  expect(src.match(/<rect\b/g)).toHaveLength(1);
  const canvas = await page.evaluate(() => {
    const ed = (window as any).__solidrawEditor;
    const frame = ed.getCurrentPageShapes().find((s: any) => s.type === "frame");
    const child = ed.getCurrentPageShapes().find((s: any) => s.meta.solidrawTag === "rect");
    return { frame: frame?.id ?? null, parent: child?.parentId ?? null };
  });
  expect(canvas.frame).toBeTruthy();
  expect(canvas.parent).toBe(canvas.frame);
  await expect(page.getByTestId("scene-error")).toHaveCount(0);
});

test("an outside swap of two siblings cannot transplant a pending color to the one now in its place", async ({ page }) => {
  const a100 = `<geo x={100} y={100} w={100} h={60} />`;
  const b300 = `<geo x={300} y={100} w={100} h={60} />`;
  save(FILE, fixture(a100 + b300 + `<text x={100} y={300} text="Anchor" />`));
  await openEditor(page, { pageName: "Diagrams" });
  await expect.poll(async () => Object.values(await shapes(page)).map((s) => `${s.type}:${s.x}:${s.y}`).sort())
    .toEqual(["geo:100:100", "geo:300:100", "text:100:300"]);
  await expectEditorSyncIdle(page, { ms: 300 });
  const a = (await geoNear(page, 100))!.id;
  const gate = await commitThenHold(page);
  await createRect(page);
  await expect.poll(gate.count).toBe(1);
  gate.commit();
  await expect.poll(() => read(FILE)).toContain("<rect");
  await expect.poll(async () => Object.values(await shapes(page)).filter((s) => s.type === "geo").length).toBe(3);

  await selectAndFocus(page, a);
  await page.getByTestId("style.color.red").click();
  expect(await page.evaluate((id) => (window as any).__solidrawEditor.getShape(id).props.color, a)).toBe("red");
  const outside = read(FILE).replace(a100 + b300, b300 + a100);
  save(FILE, outside);
  await expect.poll(() => page.evaluate(() =>
    (window as any).__solidrawEditor.getCurrentPageShapes().find((s: any) => s.meta.solidrawKey === "pages/diagrams.tsx#0")?.x,
  )).toBe(300);
  gate.reply();
  await expectEditorSyncIdle(page, { ms: 600 });

  // The pending color named the element at x=100. Identity across an outside
  // edit cannot be proven, so it is refused and the canvas is restored from
  // source: no red anywhere, and never on x=300.
  const src = expectParses(FILE);
  expect(src.match(/<geo x=\{300\}[^>]*>/)?.[0]).not.toContain('color="red"');
  expect(src).toBe(outside);
  expect(await geoNear(page, 300)).toMatchObject({ type: "geo" });
  expect((await geoNear(page, 300))!.color).not.toBe("red");
  expect((await geoNear(page, 100))!.color).not.toBe("red");
  await expect(page.getByTestId("scene-error")).toContainText(/identity|outside this canvas/);
});

test("an ordinary multi-select drag writes both elements", async ({ page }) => {
  save(FILE, fixture(`<geo x={100} y={100} w={100} h={60} color="red" /><geo x={300} y={100} w={100} h={60} color="green" />`));
  await openEditor(page, { pageName: "Diagrams" });
  await expect.poll(async () => Object.values(await shapes(page)).filter((s) => s.type === "geo").length).toBe(2);
  await expectEditorSyncIdle(page, { ms: 300 });
  const setup = await page.evaluate(() => {
    const ed = (window as any).__solidrawEditor;
    const all = ed.getCurrentPageShapes().sort((a: any, b: any) => a.x - b.x);
    ed.setCurrentTool("select");
    ed.select(...all.map((s: any) => s.id));
    ed.focus();
    const b = ed.getShapePageBounds(all[0].id);
    return { ids: all.map((s: any) => s.id as string), from: ed.pageToScreen({ x: b.x + b.w / 2, y: b.y + b.h / 2 }) };
  });
  await page.waitForTimeout(300);
  await dragOnCanvas(page, setup.from, { x: setup.from.x + 80, y: setup.from.y + 40 });
  const desired = await page.evaluate((ids) => ids.map((id) => {
    const s = (window as any).__solidrawEditor.getShape(id);
    return { x: Math.round(s.x * 100) / 100, y: Math.round(s.y * 100) / 100, color: s.props.color as string };
  }), setup.ids);
  expect(desired.map((d) => d.color)).toEqual(["red", "green"]);
  expect(desired[0]!.x).not.toBe(100);
  await expectEditorSyncIdle(page, { ms: 600 });

  const src = expectParses(FILE);
  for (const d of desired) {
    expect(src).toMatch(new RegExp(`<geo x=\\{${d.x}\\} y=\\{${d.y}\\}[^>]*color="${d.color}"`));
    const live = await geoNear(page, d.x);
    expect(live?.color).toBe(d.color);
    expect(live?.y).toBeCloseTo(d.y, 1);
  }
  await expect(page.getByTestId("scene-error")).toHaveCount(0);
});

test("a real clipboard copy and paste creates an independent source element", async ({ page, context }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  save(FILE, ONE_GEO);
  await openEditor(page, { pageName: "Diagrams" });
  await expect.poll(async () => Object.values(await shapes(page)).filter((s) => s.type === "geo").length).toBe(1);
  await expectEditorSyncIdle(page, { ms: 300 });
  const original = (await geoNear(page, 100))!.id;
  await selectAndFocus(page, original);
  const canvas = page.getByRole("application", { name: "tldraw" });
  await canvas.press("ControlOrMeta+c");
  // tldraw writes the system clipboard asynchronously; paste only once it holds the copy.
  await expect.poll(() => page.evaluate(async () => {
    const items = await navigator.clipboard.read();
    return items.reduce((n, item) => n + item.types.length, 0);
  })).toBeGreaterThan(0);
  await canvas.press("ControlOrMeta+v");
  await expect.poll(async () => Object.values(await shapes(page)).filter((s) => s.type === "geo").length).toBe(2);
  await expectEditorSyncIdle(page, { ms: 600 });

  expect(expectParses(FILE).match(/<(?:geo|rect)\b/g)).toHaveLength(2);
  expect(read(FILE)).toContain(`<geo x={100} y={100} w={100} h={60} />`);
  const keys = await page.evaluate(() =>
    (window as any).__solidrawEditor.getCurrentPageShapes().filter((s: any) => s.type === "geo").map((s: any) => s.meta.solidrawKey ?? null));
  expect(keys.every(Boolean)).toBe(true);
  expect(new Set(keys).size).toBe(2);
  await expect(page.getByTestId("scene-error")).toHaveCount(0);
});

test("an outside deletion cannot retarget a pending arrow binding through an unproven positional locator", async ({ page }) => {
  save(FILE, fixture(`<geo x={100} y={100} w={100} h={60} /><geo x={300} y={100} w={100} h={60} /><arrow x={100} y={300} start={{x:0,y:0}} end={{x:200,y:0}} /><text x={400} y={300} text="Anchor" />`));
  await openEditor(page, { pageName: "Diagrams" });
  await expect.poll(async () => Object.values(await shapes(page)).filter((s) => s.type === "text").length).toBe(1);
  await expectEditorSyncIdle(page, { ms: 300 });
  const gate = await commitThenHold(page);
  const text = Object.values(await shapes(page)).find((s) => s.type === "text")!.id;
  await moveShape(page, text, 30);
  await expect.poll(gate.count).toBe(1);
  gate.commit();
  await expect.poll(() => read(FILE)).not.toContain("<text x={400}");
  await expect.poll(() => page.evaluate((id) => Math.round((window as any).__solidrawEditor.getShape(id).x * 100) / 100, text)).not.toBe(400);

  const points = await page.evaluate(() => {
    const ed = (window as any).__solidrawEditor;
    const arrow = ed.getCurrentPageShapes().find((s: any) => s.type === "arrow");
    const target = ed.getCurrentPageShapes().find((s: any) => s.meta.solidrawKey === "pages/diagrams.tsx#0");
    const b = ed.getShapePageBounds(target.id);
    ed.setCurrentTool("select");
    ed.select(arrow.id);
    ed.focus();
    const handle = ed.getShapeHandles(arrow.id).find((h: any) => h.id === "end");
    return { target: target.id, from: ed.pageToScreen(ed.getShapePageTransform(arrow.id).applyToPoint(handle)), to: ed.pageToScreen({ x: b.x + b.w / 2, y: b.y + b.h / 2 }) };
  });
  await page.waitForTimeout(300);
  await dragOnCanvas(page, points.from, points.to);
  expect(await liveArrowBindings(page)).toMatchObject([{ target: points.target, term: "end" }]);
  const outside = read(FILE).replace(`<geo x={100} y={100} w={100} h={60} />`, "");
  save(FILE, outside);
  await expect.poll(() => page.evaluate((id) => !!(window as any).__solidrawEditor.getShape(id), points.target)).toBe(false);
  gate.reply();
  await expectEditorSyncIdle(page, { ms: 600 });

  expect(expectParses(FILE)).toBe(outside);
  expect(await liveArrowBindings(page)).toEqual([]);
  await expect(page.getByTestId("scene-error")).not.toHaveCount(0);
});

test("two different colors set after our own held-receipt reorder stay on their own elements", async ({ page }) => {
  save(FILE, fixture(`<geo x={100} y={100} w={100} h={60} /><geo x={300} y={100} w={100} h={60} />`));
  await openEditor(page, { pageName: "Diagrams" });
  await expect.poll(async () => Object.values(await shapes(page)).filter((s) => s.type === "geo").length).toBe(2);
  await expectEditorSyncIdle(page, { ms: 300 });
  const gate = await commitThenHold(page);
  const ids = Object.values(await shapes(page)).sort((a, b) => a.x - b.x).map((s) => s.id);
  await selectAndFocus(page, ids[0]!);
  await page.getByRole("application", { name: "tldraw" }).press("]");
  await expect.poll(gate.count).toBe(1);
  gate.commit();
  await expect.poll(() => page.evaluate(() =>
    (window as any).__solidrawEditor.getCurrentPageShapes().find((s: any) => s.meta.solidrawKey === "pages/diagrams.tsx#0")?.x,
  )).toBe(300);

  await selectAndFocus(page, ids[0]!);
  await page.getByTestId("style.color.red").click();
  await selectAndFocus(page, ids[1]!);
  await page.getByTestId("style.color.green").click();
  gate.reply();
  await expectEditorSyncIdle(page, { ms: 600 });

  const src = expectParses(FILE);
  expect(src.match(/<geo x=\{100\}[^>]*>/)?.[0]).toContain('color="red"');
  expect(src.match(/<geo x=\{300\}[^>]*>/)?.[0]).toContain('color="green"');
  expect(src.indexOf("x={300}")).toBeLessThan(src.indexOf("x={100}"));
  expect(await geoNear(page, 100)).toMatchObject({ color: "red" });
  expect(await geoNear(page, 300)).toMatchObject({ color: "green" });
  await expect(page.getByTestId("scene-error")).toHaveCount(0);
});

const canvasColors = (page: Page, ids: string[]) =>
  page.evaluate((ids) => ids.map((id) => (window as any).__solidrawEditor.getShape(id)?.props.color as string | undefined), ids);

test("after an ABA of our own writes, a later recolor stays on its element", async ({ page }) => {
  const A = `<geo x={100} y={100} w={100} h={60} color="red" />`;
  const B = `<geo x={100} y={100} w={100} h={60} color="blue" />`;
  const R0 = fixture(A + B);
  save(FILE, R0);
  await openEditor(page, { pageName: "Diagrams" });
  await expect.poll(async () => Object.values(await shapes(page)).length).toBe(2);
  await expectEditorSyncIdle(page, { ms: 300 });
  const all = await shapes(page);
  const a = all["pages/diagrams.tsx#0"]!.id, b = all["pages/diagrams.tsx#1"]!.id;
  const canvas = page.getByRole("application", { name: "tldraw" });

  await selectAndFocus(page, a);
  await page.getByTestId("style.color.blue").click();
  await expectEditorSyncIdle(page, { ms: 600 });
  await selectAndFocus(page, b);
  await page.getByTestId("style.color.red").click();
  await expectEditorSyncIdle(page, { ms: 600 });
  await selectAndFocus(page, a);
  await canvas.press("]");
  await expectEditorSyncIdle(page, { ms: 600 });
  // The same bytes as the start, with the elements permuted: B (red) first, A (blue) second.
  expect(read(FILE)).toBe(R0);

  await selectAndFocus(page, a);
  await page.getByTestId("style.color.green").click();
  await expectEditorSyncIdle(page, { ms: 600 });

  expect(expectParses(FILE)).toBe(fixture(A + B.replace('"blue"', '"green"')));
  expect(await canvasColors(page, [a, b])).toEqual(["green", "red"]);
  await expect(page.getByTestId("scene-error")).toHaveCount(0);
});

test("a refusal restores the canvas from source, and a later edit writes only itself", async ({ page }) => {
  save(FILE, fixture(`<geo x={100} y={100} w={100} h={60} /><geo x={300} y={100} w={100} h={60} /><text x={100} y={300} text="Anchor" />`));
  await openEditor(page, { pageName: "Diagrams" });
  await expect.poll(async () => Object.values(await shapes(page)).length).toBe(3);
  await expectEditorSyncIdle(page, { ms: 300 });
  const all = await shapes(page);
  const a = all["pages/diagrams.tsx#0"]!.id, b = all["pages/diagrams.tsx#1"]!.id;
  const before = await canvasColors(page, [a, b]);
  const hold = await holdBatches(page);
  await selectAndFocus(page, a);
  await page.getByTestId("style.color.red").click();
  await expect.poll(hold.count).toBe(1);
  await selectAndFocus(page, b);
  await page.getByTestId("style.color.green").click();
  expect(await canvasColors(page, [a, b])).toEqual(["red", "green"]);
  const outside = read(FILE).replace('text="Anchor"', 'text="Anchor2"');
  save(FILE, outside);
  await expect.poll(() => page.evaluate(() => (window as any).__solidrawEditor.getCurrentPageShapes()
    .some((s: any) => s.type === "text" && JSON.stringify(s.props.richText).includes("Anchor2")))).toBe(true);
  hold.release();
  await expectEditorSyncIdle(page, { ms: 800 });

  // REFUSAL_RESTORE: the in-flight red and the queued green are both refused and gone from the canvas.
  expect(read(FILE)).toBe(outside);
  await expect(page.getByTestId("scene-error")).toContainText(/identity|outside this canvas/);
  expect(await canvasColors(page, [a, b])).toEqual(before);

  // REFUSAL_LATER: a later ordinary edit writes only itself; no refused color comes back.
  await selectAndFocus(page, a);
  await page.getByRole("application", { name: "tldraw" }).press("Shift+ArrowRight");
  await expectEditorSyncIdle(page, { ms: 800 });
  expect(expectParses(FILE)).toBe(outside.replace("<geo x={100} y={100}", "<geo x={110} y={100}"));
  expect(await canvasColors(page, [a, b])).toEqual(before);
});

test("a duplicate recolored while its insert is held is written once, with its color", async ({ page }) => {
  save(FILE, ONE_GEO);
  await openEditor(page, { pageName: "Diagrams" });
  await expect.poll(async () => Object.values(await shapes(page)).length).toBe(1);
  await expectEditorSyncIdle(page, { ms: 300 });
  const a = Object.values(await shapes(page))[0]!.id;
  const hold = await holdBatches(page);
  await selectAndFocus(page, a);
  await page.getByRole("application", { name: "tldraw" }).press("ControlOrMeta+d");
  await expect.poll(() => page.evaluate(() => (window as any).__solidrawEditor.getCurrentPageShapes().length)).toBe(2);
  const dup = await page.evaluate((a) => (window as any).__solidrawEditor.getCurrentPageShapes().find((s: any) => s.id !== a).id as string, a);
  await expect.poll(hold.count).toBe(1);
  await selectAndFocus(page, dup);
  await page.getByTestId("style.color.red").click();
  hold.release();
  await expectEditorSyncIdle(page, { ms: 800 });

  const src = expectParses(FILE);
  expect(src.match(/<(?:geo|rect)\b/g)).toHaveLength(2);
  expect(src).toContain(`<geo x={100} y={100} w={100} h={60} />`);
  expect(src.match(/color="red"/g)).toHaveLength(1);
  expect(src).toMatch(/<rect[^>]*color="red"/);
  const geos = await page.evaluate(() => (window as any).__solidrawEditor.getCurrentPageShapes()
    .map((s: any) => ({ key: s.meta.solidrawKey ?? null, color: s.props.color })));
  expect(geos.every((g: any) => g.key)).toBe(true);
  expect(geos.filter((g: any) => g.color === "red")).toHaveLength(1);
  await expect(page.getByTestId("scene-error")).toHaveCount(0);
});

test("a multi-select recolor of an adopted and a provisional shape writes both", async ({ page }) => {
  save(FILE, ONE_GEO);
  await openEditor(page, { pageName: "Diagrams" });
  await expect.poll(async () => Object.values(await shapes(page)).length).toBe(1);
  await expectEditorSyncIdle(page, { ms: 300 });
  const a = Object.values(await shapes(page))[0]!.id;
  const hold = await holdBatches(page);
  await page.evaluate(() => (window as any).__solidrawEditor.createShapes([{ id: "shape:probe-new", type: "geo", x: 400, y: 100, props: { w: 100, h: 60 } }]));
  await expect.poll(hold.count).toBe(1);
  await page.evaluate((a) => {
    const ed = (window as any).__solidrawEditor;
    ed.setCurrentTool("select");
    ed.select(a, "shape:probe-new");
    ed.focus();
  }, a);
  await page.getByTestId("style.color.violet").click();
  hold.release();
  await expectEditorSyncIdle(page, { ms: 800 });

  const src = expectParses(FILE);
  expect(src.match(/color="violet"/g)).toHaveLength(2);
  expect(src).toContain(`<geo x={100} y={100} w={100} h={60} color="violet" />`);
  expect(await geoNear(page, 100)).toMatchObject({ color: "violet" });
  expect(await geoNear(page, 400)).toMatchObject({ color: "violet" });
  await expect(page.getByTestId("scene-error")).toHaveCount(0);
});

test("an outside edit that recreates bytes we wrote earlier is not bridged through a stale receipt", async ({ page }) => {
  const hmr = await delayHmr(page);
  const A = `<geo x={100} y={100} w={100} h={60} color="red" />`;
  const B = `<geo x={100} y={100} w={100} h={60} color="blue" />`;
  const R0 = fixture(A + B);
  save(FILE, R0);
  await openEditor(page, { pageName: "Diagrams" });
  await expect.poll(async () => Object.values(await shapes(page)).length).toBe(2);
  await expectEditorSyncIdle(page, { ms: 300 });
  const all = await shapes(page);
  const a = all["pages/diagrams.tsx#0"]!.id, b = all["pages/diagrams.tsx#1"]!.id;
  await selectAndFocus(page, a);
  await page.getByTestId("style.color.blue").click();
  await expectEditorSyncIdle(page, { ms: 600 });
  const R1 = read(FILE);
  await selectAndFocus(page, b);
  await page.getByTestId("style.color.red").click();
  await expectEditorSyncIdle(page, { ms: 600 });
  await selectAndFocus(page, a);
  await page.getByRole("application", { name: "tldraw" }).press("]");
  await expectEditorSyncIdle(page, { ms: 600 });
  expect(read(FILE)).toBe(R0); // [B red, A blue]: an ABA of our own writes

  // While the scene lags, an outside edit deletes B and appends a new blue geo:
  // [A blue, new blue] is byte-identical to R1, which we wrote earlier.
  hmr.hold();
  const outside = fixture(B + B);
  expect(outside).toBe(R1);
  save(FILE, outside);
  await selectAndFocus(page, a);
  const request = page.waitForRequest((r) => r.url().endsWith("/__solidraw/api/applySourceBatch"));
  await page.getByTestId("style.color.green").click();
  await (await request).response();
  await page.waitForTimeout(500);
  hmr.release();
  await expectEditorSyncIdle(page, { ms: 800 });

  // The earlier R0 receipt maps A onto R1's second element, which is now the new
  // geo. Nothing proves A's identity across the outside edit: refuse, do not guess.
  expect(expectParses(FILE)).toBe(outside);
  await expect(page.getByTestId("scene-error")).toContainText(/identity|outside this canvas/);
  expect(Object.values(await shapes(page)).filter((s) => s.color === "green")).toEqual([]);
});

test("binding an arrow to an in-flight target survives ordinary HMR", async ({ page }) => {
  save(FILE, fixture(`<arrow x={100} y={100} start={{x:0,y:0}} end={{x:200,y:0}} />`));
  await openEditor(page, { pageName: "Diagrams" });
  await expectEditorSyncIdle(page, { ms: 300 });
  const hold = await holdBatches(page);
  const { id: targetId } = await createRect(page);
  await expect.poll(hold.count).toBeGreaterThan(0);

  const points = await page.evaluate((targetId) => {
    const ed = (window as any).__solidrawEditor;
    const arrow = ed.getCurrentPageShapes().find((s: any) => s.type === "arrow");
    ed.setCurrentTool("select");
    ed.select(arrow.id);
    ed.focus();
    const handle = ed.getShapeHandles(arrow.id).find((h: any) => h.id === "end");
    const b = ed.getShapePageBounds(targetId);
    return {
      from: ed.pageToScreen(ed.getShapePageTransform(arrow.id).applyToPoint(handle)),
      to: ed.pageToScreen({ x: b.x + b.w / 2, y: b.y + b.h / 2 }),
    };
  }, targetId);
  await page.waitForTimeout(300);
  await dragOnCanvas(page, points.from, points.to);
  expect(await liveArrowBindings(page)).toEqual([{ term: "end", target: targetId, key: null }]);

  hold.release();
  await expect.poll(() => read(FILE)).toContain("<rect");
  await expectEditorSyncIdle(page, { ms: 600 });

  const src = expectParses(FILE);
  const ref = src.match(/<arrow[^>]*end=\{(\w+)\}/)?.[1];
  expect(ref).toBeTruthy();
  expect(src).toMatch(new RegExp(`<rect[^>]*ref=\\{${ref}\\}`));
  const [binding] = await liveArrowBindings(page);
  expect(binding).toMatchObject({ term: "end", key: expect.stringMatching(/^pages\/diagrams\.tsx#\d+$/) });
  expect(await page.evaluate((id) => (window as any).__solidrawEditor.getShape(id)?.type, binding!.target)).toBe("geo");
  await expect(page.getByTestId("scene-error")).toHaveCount(0);
});
