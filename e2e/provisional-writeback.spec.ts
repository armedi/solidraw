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
  save(FILE, ONE_GEO);
  await openEditor(page, { pageName: "Diagrams" });
  await expectEditorSyncIdle(page, { ms: 300 });

  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  const state = { requests: 0 };
  await page.route("**/__solidraw/api/applySourceBatch", async (route) => {
    state.requests++;
    await gate;
    await route.continue().catch(() => {});
  });

  const { id } = await createRect(page);
  await expect.poll(() => state.requests).toBeGreaterThan(0);
  await page.waitForTimeout(7000);

  const status = await page.evaluate(() => ({
    flushing: (window as any).__solidrawCanvasSyncFlushing?.() ?? false,
    pending: (window as any).__solidrawPendingProvisionals?.() ?? 0,
  }));
  const banner = await page.getByTestId("scene-error").allTextContents();
  expect(status).toEqual({ flushing: false, pending: 0 });
  expect(banner.join(" ")).toContain("may already have been applied");
  expect(read(FILE)).toBe(ONE_GEO);

  release();
  await expectEditorSyncIdle(page, { timeout: 20_000, ms: 300 });
  expect(await page.evaluate((id) => !!(window as any).__solidrawEditor.getShape(id), id)).toBe(false);
});
